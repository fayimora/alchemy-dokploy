import type { ScratchStack } from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Redacted } from "effect";
import { ID_FIELDS, type Engine } from "../src/api/database.ts";
import { DatabaseHasDependents } from "../src/internal/DatabaseChecks.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { MariaDB, MariaDBProvider } from "../src/MariaDB.ts";
import { Mongo, MongoProvider } from "../src/Mongo.ts";
import { MySQL, MySQLProvider } from "../src/MySQL.ts";
import { Postgres, PostgresProvider, type PostgresAttributes } from "../src/Postgres.ts";
import { Redis, RedisProvider } from "../src/Redis.ts";
import { databaseTest } from "./databaseProvider.ts";
import { refusal } from "./fakeDokploy.ts";
import { fakePostgres, pgRow } from "./fakePostgres.ts";
import { noteTaker, provide, providerOf, stamp } from "./providerHarness.ts";

// A database's delete refuses while backups, volume backups or schedules
// still reference it, since Dokploy deletes them with it. Each engine's
// resource is driven by the Alchemy engine against the fake Dokploy of
// `fakeDatabase.ts`; nuke goes through the delete hook with `force`.

const password = Redacted.make("canarypassword0123456789");
const base = { environmentId: "e1", password, settle: "10 millis" } as const;

const ENGINES = [
  {
    engine: "postgres",
    suite: databaseTest("postgres", Postgres, PostgresProvider()),
    declare: () =>
      Postgres("Db", {
        ...base,
        image: "postgres:17.5-alpine",
        databaseName: "app",
        databaseUser: "app",
      }),
  },
  {
    engine: "mysql",
    suite: databaseTest("mysql", MySQL, MySQLProvider()),
    declare: () =>
      MySQL("Db", {
        ...base,
        image: "mysql:8.4.3",
        databaseName: "app",
        databaseUser: "app",
        rootPassword: password,
      }),
  },
  {
    engine: "mariadb",
    suite: databaseTest("mariadb", MariaDB, MariaDBProvider()),
    declare: () =>
      MariaDB("Db", {
        ...base,
        image: "mariadb:11.4.5",
        databaseName: "app",
        databaseUser: "app",
        rootPassword: password,
      }),
  },
  {
    engine: "mongo",
    suite: databaseTest("mongo", Mongo, MongoProvider()),
    declare: () => Mongo("Db", { ...base, image: "mongo:8.0.12", databaseUser: "app" }),
  },
  {
    engine: "redis",
    suite: databaseTest("redis", Redis, RedisProvider()),
    declare: () => Redis("Db", { ...base, image: "redis:7.4.2-alpine" }),
  },
] as const;

/** A backup row as a database's `one` nests it. */
const backup = (backupId: string, databaseId: string) => ({
  backupId,
  appName: `backup-${backupId}`,
  schedule: "0 3 * * *",
  enabled: false,
  database: "app",
  prefix: "alchemy-test-prefix",
  customName: null,
  serviceName: null,
  destinationId: "dest-1",
  keepLatestCount: null,
  postgresId: databaseId,
  destination: { destinationId: "dest-1", accessKey: "AKIA-canary", secretAccessKey: "canary" },
});

/** The error the delete of `Db` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

describe.each(ENGINES)("$engine destroy", ({ engine, suite, declare }) => {
  const { fake, test } = suite;
  const idField = ID_FIELDS[engine as Engine];

  test.provider("refuses while a volume backup references the database", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = (yield* stack.deploy(declare() as never)) as Record<string, string>;
      const databaseId = db[idField]!;
      fake.volumeBackups.push(
        { volumeBackupId: "vb-1", [idField]: databaseId },
        { volumeBackupId: "vb-other", [idField]: "someone-else" },
      );

      const error = yield* destroyFailure(stack);
      expect(error).toBeInstanceOf(DatabaseHasDependents);
      expect(error).toMatchObject({
        engine,
        databaseId,
        backupIds: [],
        volumeBackupIds: ["vb-1"],
        scheduleIds: [],
      });
      expect(error.message).toContain("1 volume backups (vb-1)");
      expect(fake.writes()).not.toContain(`${engine}.remove`);
      expect(fake.rows.has(databaseId)).toBe(true);

      fake.volumeBackups.length = 0;
      yield* stack.destroy();
      expect(fake.rows.has(databaseId)).toBe(false);
    }),
  );

  test.provider("refuses while a schedule runs in the database, not one in another", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = (yield* stack.deploy(declare() as never)) as Record<string, string>;
      const databaseId = db[idField]!;
      const other = { scheduleId: "sch-other", [idField]: "someone-else" };
      fake.schedules.push({ scheduleId: "sch-1", [idField]: databaseId }, other);

      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseHasDependents",
        engine,
        databaseId,
        backupIds: [],
        volumeBackupIds: [],
        scheduleIds: ["sch-1"],
        nuke: false,
      });
      expect(error.message).toContain("1 schedules (sch-1), which Dokploy would delete with it");
      expect(error.message).toContain("Destroy them, or delete them in the dashboard, first.");
      expect(fake.writes()).not.toContain(`${engine}.remove`);
      expect(fake.rows.has(databaseId)).toBe(true);

      fake.schedules.splice(0, 2, other);
      yield* stack.destroy();
      expect(fake.rows.has(databaseId)).toBe(false);
    }),
  );

  test.provider("refuses for a schedule made while the service is read", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = (yield* stack.deploy(declare() as never)) as Record<string, string>;
      const databaseId = db[idField]!;
      fake.intercepts["docker.getConfig"] = (_body, _url, real) => {
        if (fake.schedules.length === 0) {
          fake.schedules.push({ scheduleId: "sch-late", [idField]: databaseId });
        }
        return real();
      };
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.DatabaseHasDependents",
        scheduleIds: ["sch-late"],
      });
      expect(fake.writes()).not.toContain(`${engine}.remove`);
      delete fake.intercepts["docker.getConfig"];
      fake.schedules.length = 0;
      yield* stack.destroy();
    }),
  );

  test.provider(
    "refuses once another service takes its name while the dependents are read",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare() as never);
        const [service] = fake.services.values();
        const own = service!.inspect;
        // The first check of the dependents comes before the service's, and
        // the second after it.
        fake.intercepts["volumeBackups.list"] = (_body, _url, real) => {
          const inspect = structuredClone(own);
          inspect.ID = "another-service";
          inspect.Spec.TaskTemplate.ContainerSpec.Labels = {};
          service!.inspect = inspect;
          return real();
        };
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.ServiceOwnershipUnclear",
        });
        expect(fake.writes()).not.toContain(`${engine}.remove`);
        delete fake.intercepts["volumeBackups.list"];
        service!.inspect = own;
        yield* stack.destroy();
      }),
  );

  test.provider("names an unsupported release before it lists what the release refuses", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare() as never);
      fake.state.version = "v0.32.0";
      // v0.32.0 has no schedules in databases, so it refuses the type.
      fake.intercepts["schedule.list"] = () =>
        refusal("schedule.list", 400, "Input validation failed");
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.UnsupportedDokployVersion",
        version: "v0.32.0",
      });
      expect(fake.writes()).not.toContain(`${engine}.remove`);
      delete fake.intercepts["schedule.list"];
      fake.state.version = "v0.32.1";
      yield* stack.destroy();
    }),
  );

  if (engine !== "redis") {
    test.provider("refuses while a backup references the database, naming ids only", (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const db = (yield* stack.deploy(declare() as never)) as Record<string, string>;
        const databaseId = db[idField]!;
        fake.rows.get(databaseId)!.backups = [backup("b-1", databaseId), backup("b-2", databaseId)];

        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseHasDependents",
          backupIds: ["b-1", "b-2"],
          volumeBackupIds: [],
        });
        expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("canary");
        expect(fake.writes()).not.toContain(`${engine}.remove`);

        fake.rows.get(databaseId)!.backups = [];
        yield* stack.destroy();
        expect(fake.rows.has(databaseId)).toBe(false);
      }),
    );
  }
});

describe("nuke", () => {
  const fake = fakePostgres();
  const hooks = providerOf<Postgres>("Dokploy.Postgres");
  const output = {
    postgresId: "pg1",
    appName: "db-x1y2z3",
    environmentId: "e1",
    markerValue: workloadMarker(
      { stack: "test-stack", stage: "test", logicalId: "Res" },
      "created",
      "pg1",
    ),
    target: stamp,
    adopted: false,
    claimed: true,
  } as unknown as PostgresAttributes;
  const nuke = Effect.flatMap(hooks, (provider) =>
    provider.delete({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      output,
      session: noteTaker().session,
      force: true,
      bindings: [],
    } as never),
  ).pipe(provide(fake));

  it.effect("refuses to delete a listed database that still has backups", () =>
    Effect.gen(function* () {
      fake.reset();
      const row = pgRow({
        postgresId: "pg1",
        appName: output.appName,
        labelsSwarm: { "run.alchemy.owner": output.markerValue! },
      });
      row.backups = [backup("b-1", "pg1")];
      fake.rows.set("pg1", row);
      fake.volumeBackups.push({ volumeBackupId: "vb-1", postgresId: "pg1" });

      const error = yield* Effect.flip(nuke);
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseHasDependents",
        backupIds: ["b-1"],
        volumeBackupIds: ["vb-1"],
      });
      expect(error.message).toContain("1 backups (b-1) and 1 volume backups (vb-1)");
      expect(fake.rows.has("pg1")).toBe(true);

      row.backups = [];
      fake.volumeBackups.length = 0;
      yield* nuke;
      expect(fake.rows.has("pg1")).toBe(false);
    }),
  );

  it.effect("refuses a listed database that has a schedule, which it cannot find itself", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "pg1",
        pgRow({
          postgresId: "pg1",
          appName: output.appName,
          labelsSwarm: { "run.alchemy.owner": output.markerValue! },
        }),
      );
      fake.schedules.push({ scheduleId: "sch-1", postgresId: "pg1" });

      const error = yield* Effect.flip(nuke);
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseHasDependents",
        scheduleIds: ["sch-1"],
        nuke: true,
      });
      expect(error.message).toContain("Nuke cannot find schedules");
      expect(error.message).toContain("alchemy destroy");
      expect(fake.rows.has("pg1")).toBe(true);

      fake.schedules.length = 0;
      yield* nuke;
      expect(fake.rows.has("pg1")).toBe(false);
    }),
  );
});
