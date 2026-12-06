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
import { fakePostgres, pgRow } from "./fakePostgres.ts";
import { noteTaker, provide, providerOf, stamp } from "./providerHarness.ts";

// A database's delete refuses while backups or volume backups still
// reference it, since Dokploy deletes them with it. Each engine's resource
// is driven by the Alchemy engine against the fake Dokploy of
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
      expect(error).toMatchObject({ engine, databaseId, backupIds: [], volumeBackupIds: ["vb-1"] });
      expect(error.message).toContain("1 volume backups (vb-1)");
      expect(fake.writes()).not.toContain(`${engine}.remove`);
      expect(fake.rows.has(databaseId)).toBe(true);

      fake.volumeBackups.length = 0;
      yield* stack.destroy();
      expect(fake.rows.has(databaseId)).toBe(false);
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
});
