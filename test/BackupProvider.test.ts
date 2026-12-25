import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Fiber, Layer, Logger, Redacted, References } from "effect";
import { TestClock } from "effect/testing";
import {
  Backup,
  BackupProvider,
  BackupUnsupported,
  checkProps,
  type BackupAttributes,
  type BackupProps,
} from "../src/Backup.ts";
import { listBackupFiles, runBackup } from "../src/BackupActions.ts";
import { Destination, DestinationProvider } from "../src/Destination.ts";
import { Target } from "../src/internal/Target.ts";
import { compactMarker } from "../src/internal/WorkloadMarker.ts";
import { Postgres, PostgresProvider } from "../src/Postgres.ts";
import { Providers } from "../src/Providers.ts";
import { CANARY, fakeBackup, lost, managedBy, type Intercept } from "./fakeBackup.ts";
import { refusal } from "./fakeDokploy.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { exported, recordingLogger, recordingTracer } from "./telemetry.ts";

// The Backup provider driven by the Alchemy engine, against a fake Dokploy
// that keeps backups, the databases they dump, destinations, run rows and
// dump files in memory, with a secret canary wherever Dokploy sends one.

const fake = fakeBackup();

const layer = () =>
  Layer.effect(Providers, Provider.collection([Backup, Destination, Postgres])).pipe(
    Layer.provide(Layer.mergeAll(BackupProvider(), DestinationProvider(), PostgresProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

/**
 * A fresh instance with destination `dest1`, and a Postgres `pg1`, a MySQL
 * `my1`, a MariaDB `ma1` and a Mongo `mo1`, all local, all managed by
 * another stack.
 */
const reset = () => {
  fake.reset();
  fake.addDestination("dest1");
  fake.addDatabase("postgres", "pg1");
  fake.addDatabase("mysql", "my1");
  fake.addDatabase("mariadb", "ma1");
  fake.addDatabase("mongo", "mo1");
};

const props = (change: Partial<BackupProps> = {}): BackupProps =>
  ({
    database: { postgresId: "pg1" },
    destinationId: "dest1",
    schedule: "0 3 * * *",
    ...change,
  }) as BackupProps;

const declare = (change: Partial<BackupProps> = {}) => Backup("Nightly", props(change));

/**
 * A yearly schedule half a year after `now`, so none of its runs falls
 * near a manual run in any time zone, and the run's row can be tied to it.
 */
const quiet = (now = Date.now()) => {
  const day = new Date(now + 182 * 86_400_000);
  return `0 3 ${day.getUTCDate()} ${day.getUTCMonth() + 1} *`;
};

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Nightly`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Nightly",
    })) as unknown as Row | undefined;
  });

const markerOf = (stack: ScratchStack, backupId = "bk1") =>
  compactMarker({ stack: stack.name, stage: stack.stage, logicalId: "Nightly" }, backupId);

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The error the delete of `Nightly` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

/**
 * The create was applied and its answer lost, and the database stays
 * unreadable, so the row is not found, until {@link readable}.
 */
const createdThenUnseen: Intercept = (_body, _url, real) => {
  real();
  fake.intercepts["postgres.one"] = () => refusal("postgres.one", 400, "Unreadable");
  return lost;
};

const readable = () => {
  delete fake.intercepts["postgres.one"];
};

const TOKEN = /^alchemy-attempt-[0-9a-f]{32}$/;

describe("Backup across Dokploy releases", () => {
  test.provider("blocks a manual dump but not a listing on an unreviewed release", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare({ enabled: false }));
      fake.backupState.version = "v0.32.1";
      yield* Effect.gen(function* () {
        expect(yield* Effect.flip(runBackup(backup))).toMatchObject({
          _tag: "Dokploy.UntestedDokployVersion",
          version: "v0.32.1",
        });
        expect(fake.count("backup.manualBackupPostgres")).toBe(0);
        expect(yield* listBackupFiles(backup)).toEqual([]);
      }).pipe(
        Effect.provide(Layer.fresh(layer())),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      );
      fake.backupState.version = "v0.31.4";
      yield* stack.destroy();
    }),
  );

  test.provider("reuses the backup after a panel upgrade without moving old files", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.backupState.version = "v0.31.7";
      const backup = yield* stack.deploy(declare({ enabled: false }));
      yield* runBackup(backup);
      const [oldKey] = fake.files.keys();
      expect(oldKey).toContain(`${backup.databaseAppName}/${backup.prefix}/`);

      // A new provider process reads the upgraded panel with unchanged stack state.
      fake.backupState.version = "v0.31.12";
      const upgraded = Layer.fresh(layer());
      yield* Effect.gen(function* () {
        expect(yield* (yield* Target).version).toBe("v0.31.12");
        expect(yield* listBackupFiles(backup)).toEqual([]);
        yield* runBackup(backup);
        const [dump] = yield* listBackupFiles(backup);
        expect([...fake.files.keys()]).toEqual([
          oldKey,
          `${backup.prefix}/${backup.databaseAppName}/${dump!.name}`,
        ]);
      }).pipe(Effect.provide(upgraded));
      expect([...fake.backups.keys()]).toEqual([backup.backupId]);
      yield* stack.destroy();
      expect(fake.files.size).toBe(2);
    }),
  );

  for (let patch = 4; patch <= 12; patch++) {
    const version = `v0.31.${patch}`;
    test.provider(`checks the actual upload folder on ${version}`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.backupState.version = version;
        const backup = yield* stack.deploy(declare({ enabled: false }));
        const { prefix, databaseAppName, appName, markerValue } = backup;
        const folder =
          patch < 8 ? `${databaseAppName}/${prefix}/` : `${prefix}/${databaseAppName}/`;
        yield* runBackup(backup);
        const names = (yield* listBackupFiles(backup)).map((file) => file.name);
        expect(names).toHaveLength(1);
        expect(
          names[0]!.startsWith(patch < 8 ? `${markerValue}-` : `${appName}-${markerValue}-`),
        ).toBe(true);
        expect([...fake.files.keys()]).toEqual([`${folder}${names[0]}`]);

        // The dashboard default writes directly under the database name.
        // That contains this job's folder only on the older releases.
        fake.addBackup("peer", "postgres", "pg1", { prefix: "/" });
        if (patch >= 8) {
          expect(yield* listBackupFiles(backup)).toHaveLength(1);
          // A destination root equal to our prefix puts the peer in our exact folder.
          fake.addDestination("alias", { bucket: `alchemy-test-bucket/${prefix}` });
          fake.backups.get("peer")!.destinationId = "alias";
        }
        const conflict = { _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["peer"] };
        expect(yield* Effect.flip(runBackup(backup))).toMatchObject(conflict);
        expect(yield* Effect.flip(stack.deploy(declare({ enabled: false })))).toMatchObject(
          conflict,
        );
        expect(fake.files.size).toBe(1);
        yield* stack.destroy();
        expect([...fake.backups.keys()]).toEqual(["peer"]);
      }),
    );
  }
});

describe("Backup create, update and destroy", () => {
  test.provider("creates disabled with a token, then writes the whole backup", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
      const [create] = fake.bodies("backup.create");
      expect(create).toMatchObject({
        enabled: false,
        databaseType: "postgres",
        backupType: "database",
        postgresId: "pg1",
        database: "app",
        schedule: "0 3 * * *",
        destinationId: "dest1",
      });
      expect(create.customName).toMatch(TOKEN);
      expect(create).not.toHaveProperty("keepLatestCount");
      expect(fake.bodies("backup.update")).toEqual([
        {
          backupId: "bk1",
          schedule: "0 3 * * *",
          enabled: true,
          prefix: backup.prefix,
          customName: markerOf(stack),
          destinationId: "dest1",
          database: "app",
          databaseType: "postgres",
          keepLatestCount: null,
          serviceName: null,
          metadata: null,
        },
      ]);
      expect(backup).toMatchObject({
        backupId: "bk1",
        appName: "backup-hack-neural-card-bk1",
        database: { postgresId: "pg1" },
        databaseAppName: "pg1-x1y2z3",
        destinationId: "dest1",
        schedule: "0 3 * * *",
        enabled: true,
        databaseName: "app",
        markerValue: markerOf(stack),
        target: stamp,
      });
      expect(backup.prefix).toMatch(/^[a-z0-9-]+$/);
      expect(create.customName).toBe(`alchemy-attempt-${backup.attempt}`);
      expect([...fake.jobs]).toEqual(["bk1"]);

      // Unchanged props write nothing.
      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(2);

      yield* stack.destroy();
      expect(fake.writes().slice(2)).toEqual(["backup.remove"]);
      expect(fake.backups.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("writes every field again when the database's revision changes", (stack) =>
    Effect.gen(function* () {
      reset();
      const database = { mysqlId: "my1" };
      yield* stack.deploy(declare({ database, databaseRevision: "r1" } as never));
      const backup = yield* stack.deploy(declare({ database, databaseRevision: "r2" } as never));
      expect(fake.writes()).toEqual(["backup.create", "backup.update", "backup.update"]);
      expect(fake.bodies("backup.update").at(-1)).toMatchObject({
        databaseType: "mysql",
        customName: markerOf(stack),
        keepLatestCount: null,
      });
      expect(backup).toMatchObject({ databaseRevision: "r2", database });
    }),
  );

  test.provider("clears a retention set in the dashboard, and checks it is gone", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.backups.get("bk1")!.keepLatestCount = 2;
      yield* stack.deploy(declare());
      expect(fake.backups.get("bk1")!.keepLatestCount).toBeNull();
      once("backup.update", (_body, _url, real) => {
        const reply = real();
        fake.backups.get("bk1")!.keepLatestCount = 1;
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupWriteNotApplied",
        backupId: "bk1",
        fields: ["keepLatestCount"],
      });
    }),
  );

  test.provider("writes back a backup changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.backups.get("bk1")!.enabled = false;
      fake.backups.get("bk1")!.database = "other";
      yield* stack.deploy(declare());
      expect(fake.backups.get("bk1")).toMatchObject({ enabled: true, database: "app" });
    }),
  );

  test.provider("makes a backup gone outside the stack again, in its own folder", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare());
      fake.backups.delete("bk1");
      fake.jobs.clear();
      const again = yield* stack.deploy(declare());
      expect(again.backupId).toBe("bk2");
      expect(again.prefix).not.toBe(first.prefix);
    }),
  );

  test.provider("follows an output reference to its database, and goes before it", (stack) =>
    Effect.gen(function* () {
      reset();
      const declared = Effect.gen(function* () {
        const db = yield* Postgres("Db", {
          environmentId: "e1",
          password: Redacted.make("canarypassword0123456789"),
          settle: "10 millis",
          image: "postgres:17.5-alpine",
          databaseName: "app",
          databaseUser: "app",
        });
        return yield* Backup("Nightly", {
          database: { postgresId: db.postgresId },
          databaseRevision: db.passwordRevision,
          destinationId: "dest1",
          schedule: "0 3 * * *",
        });
      });
      const backup = yield* stack.deploy(declared);
      expect(backup.database).toEqual({ postgresId: "pg1" });
      yield* stack.destroy();
      const sent = fake.sent.map((call) => call.procedure);
      expect(sent.indexOf("backup.remove")).toBeGreaterThan(-1);
      expect(sent.indexOf("backup.remove")).toBeLessThan(sent.indexOf("postgres.remove"));
    }),
  );

  test.provider("reads the destination through a lookup", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(
        declare({
          destinationId: Destination.lookup({ destinationId: "dest1" }).destinationId as never,
        }),
      );
      expect(backup.destinationId).toBe("dest1");
    }),
  );
});

describe("Backup interruptions", () => {
  test.provider("keeps the token and folder in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", () => lost);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupCreateUnconfirmed" });
      const attr = (yield* recorded(stack))!.attr;
      expect(attr).toMatchObject({ target: stamp, database: { postgresId: "pg1" } });
      expect(attr.backupId).toBeUndefined();
      const backup = yield* stack.deploy(declare());
      expect(fake.bodies("backup.create").map((body) => body.customName)).toEqual([
        `alchemy-attempt-${attr.attempt}`,
        `alchemy-attempt-${attr.attempt}`,
      ]);
      expect(fake.bodies("backup.create").map((body) => body.prefix)).toEqual([
        attr.prefix,
        attr.prefix,
      ]);
      expect(backup).toMatchObject({ backupId: "bk1", prefix: attr.prefix });
    }),
  );

  test.provider("claims the backup a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", appliedThenLost);
      const backup = yield* stack.deploy(declare());
      expect(backup.backupId).toBe("bk1");
      expect(fake.writes().filter((write) => write === "backup.create")).toHaveLength(1);
      expect(fake.backups.get("bk1")!.customName).toBe(markerOf(stack));
    }),
  );

  test.provider("fails a create Dokploy refused, with nothing made", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", () => refusal("backup.create", 400, "Command execution failed"));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("never claims a backup without the token", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addBackup("theirs", "postgres", "pg1", {
        prefix: "elsewhere",
        customName: "alchemy-attempt-0",
        destinationId: "dest2",
      });
      fake.addDestination("dest2", { bucket: "alchemy-test-other" });
      once("backup.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const backup = yield* stack.deploy(declare());
      expect(backup.backupId).toBe("bk1");
      expect(fake.backups.get("theirs")!.customName).toBe("alchemy-attempt-0");
    }),
  );

  test.provider("claims none of two backups holding the token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", (body, url, real) => {
        real();
        real();
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupOwnershipAmbiguous",
        backupIds: ["bk1", "bk2"],
      });
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("writes again a backup saved enabled before its job was scheduled", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.backupState.stopBeforeJob = true;
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.backups.get("bk1")).toMatchObject({
        enabled: true,
        customName: markerOf(stack),
      });
      expect(fake.jobs.size).toBe(0);
      yield* stack.deploy(declare());
      expect([...fake.jobs]).toEqual(["bk1"]);
      // The same after an update that stopped there.
      fake.backupState.stopBeforeJob = true;
      yield* Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" })));
      expect(fake.backups.get("bk1")).toMatchObject({ schedule: "0 4 * * *" });
      expect(fake.jobs.size).toBe(0);
      yield* stack.deploy(declare({ schedule: "0 4 * * *" }));
      expect([...fake.jobs]).toEqual(["bk1"]);
    }),
  );

  test.provider("finishes a backup whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const backup = yield* stack.deploy(declare());
      expect(backup.markerValue).toBe(markerOf(stack));
      expect(fake.writes()).toEqual(["backup.create", "backup.update", "backup.update"]);
    }),
  );

  test.provider("destroys nothing at the token checkpoint when nothing was made", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
      expect(fake.writes()).toEqual(["backup.create"]);
    }),
  );

  test.provider("claims the backup a lost create made on the next deploy", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", createdThenUnseen);
      yield* Effect.flip(stack.deploy(declare()));
      readable();
      expect((yield* recorded(stack))!.attr.backupId).toBeUndefined();
      expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
      expect(fake.jobs.size).toBe(0);
      const backup = yield* stack.deploy(declare());
      expect(backup.backupId).toBe("bk1");
      expect(fake.writes().filter((write) => write === "backup.create")).toHaveLength(1);
    }),
  );

  /**
   * Deploy `Nightly` after a first create whose answer was lost, and insert
   * that create's row once the retry has made and enabled its own.
   */
  const lateDuplicate = (stack: ScratchStack) =>
    Effect.gen(function* () {
      let late: (() => unknown) | undefined;
      once("backup.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const backup = yield* stack.deploy(declare());
      expect(backup.backupId).toBe("bk1");
      late!();
      expect(fake.backups.get("bk2")).toMatchObject({
        customName: fake.bodies("backup.create")[0].customName,
        prefix: backup.prefix,
        enabled: false,
      });
      fake.sent.length = 0;
    });

  test.provider(
    "deletes a backup a lost create made after its retry, on the next deploy",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* lateDuplicate(stack);
        yield* stack.deploy(declare());
        expect([...fake.backups.keys()]).toEqual(["bk1"]);
        expect(fake.writes()).toEqual(["backup.remove", "backup.update"]);
        expect([...fake.jobs]).toEqual(["bk1"]);
      }),
  );

  test.provider("deletes a backup a lost create made after its retry, on destroy", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
      expect(fake.writes()).toEqual(["backup.remove", "backup.remove"]);
    }),
  );

  for (const [title, change] of [
    ["in another folder", { prefix: "elsewhere" }],
    ["that is enabled", { enabled: true }],
  ] as const) {
    test.provider(`leaves a backup holding the token ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        yield* lateDuplicate(stack);
        Object.assign(fake.backups.get("bk2")!, change);
        yield* Effect.ignore(stack.deploy(declare()));
        yield* stack.destroy();
        expect([...fake.backups.keys()]).toEqual(["bk2"]);
      }),
    );
  }

  test.provider("destroys the backup a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", createdThenUnseen);
      yield* Effect.flip(stack.deploy(declare()));
      readable();
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("destroys a backup recorded by id before its marker write", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.update", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* recorded(stack))!.attr).toMatchObject({ backupId: "bk1" });
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("destroys a backup whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("destroys nothing recorded on another target", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", createdThenUnseen);
      yield* Effect.flip(stack.deploy(declare()));
      readable();
      const state = yield* yield* State.State;
      const row = (yield* recorded(stack))!;
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Nightly",
        value: {
          ...row,
          attr: { ...row.attr, target: { ...stamp, organizationId: "org-2" } },
        } as never,
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "organizationId" });
      expect(fake.backups.size).toBe(1);
    }),
  );
});

describe("Backup drift repair", () => {
  /** Drift repair of `stack`, with the providers the deploys use. */
  const repair = (stack: ScratchStack) =>
    Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  test.provider("creates nothing it cannot record, so a deploy makes one backup", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.backups.delete("bk1");
      fake.jobs.clear();
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.BackupRepairNeedsDeploy" });
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
      const backup = yield* stack.deploy(declare());
      expect(backup.backupId).toBe("bk2");
    }),
  );

  test.provider("moves no backup to a prefix it cannot record first", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ prefix: "production" }));
      // Props that name another prefix than the row and attributes, as a
      // deploy that failed before its write leaves them.
      const state = yield* yield* State.State;
      const row = (yield* recorded(stack))!;
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Nightly",
        value: { ...row, props: { ...(row.props as object), prefix: "staging" } } as never,
      });
      // A job turned off in the dashboard is drift.
      fake.backups.get("bk1")!.enabled = false;
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.BackupRepairNeedsDeploy",
        change: "prefix",
      });
      expect(error.cause.message).toContain("would get a new prefix");
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
      expect(fake.backups.get("bk1")!.prefix).toBe("production");
    }),
  );
});

describe("Backup database changes", () => {
  test.provider("makes the new backup before it deletes the old one", (stack) =>
    Effect.gen(function* () {
      reset();
      const old = yield* stack.deploy(declare());
      const moved = yield* stack.deploy(
        declare({ database: { mariadbId: "ma1" }, databaseRevision: undefined } as never),
      );
      expect(fake.writes()).toEqual([
        "backup.create",
        "backup.update",
        "backup.create",
        "backup.update",
        "backup.remove",
      ]);
      expect(moved).toMatchObject({ backupId: "bk2", database: { mariadbId: "ma1" } });
      expect(moved.prefix).not.toBe(old.prefix);
      expect([...fake.backups.keys()]).toEqual(["bk2"]);
    }),
  );

  test.provider("asks to finish a refused destroy, not to deploy again, for a move", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      // The delete gets no answer, so the destroy fails and the next
      // deploy resumes the generation it left.
      once("backup.remove", () => lost);
      yield* destroyFailure(stack);
      const error = yield* Effect.flip(
        stack.deploy(declare({ database: { mysqlId: "my1" }, databaseRevision: "r" } as never)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupUnsupported",
        reason: "move",
        destroyUnfinished: true,
      });
      expect(error.message).toContain("destroy did not finish");
      expect(error.message).not.toContain("Deploy again");
    }),
  );

  test.provider("refuses at plan a move under retain()", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const error = yield* Effect.flip(
        stack.deploy(
          declare({ database: { mysqlId: "my1" }, databaseRevision: "r" } as never).pipe(
            RemovalPolicy.retain(),
          ),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupUnsupported",
        reason: "retained",
        id: "bk1",
      });
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
      // A move without retain() replaces it.
      const backup = yield* stack.deploy(
        declare({ database: { mysqlId: "my1" }, databaseRevision: "r" } as never),
      );
      expect([...fake.backups.keys()]).toEqual([backup.backupId]);
    }),
  );

  test.provider("refuses at plan a retained move whose database is known only at apply", (stack) =>
    Effect.gen(function* () {
      reset();
      const declared = (schedule: string, moved: boolean) =>
        Effect.gen(function* () {
          const upstream = yield* Backup("Upstream", props({ schedule }));
          const postgresId = moved ? Output.map(upstream.schedule, () => "pg2") : "pg1";
          return yield* Backup("Nightly", props({ database: { postgresId } as never })).pipe(
            RemovalPolicy.retain(),
          );
        });
      fake.addDatabase("postgres", "pg2");
      yield* stack.deploy(declared("0 3 * * *", false));
      const before = fake.writes();
      const error = yield* Effect.flip(stack.deploy(declared("0 4 * * *", true)));
      expect(error).toMatchObject({ reason: "retained" });
      expect(fake.writes()).toEqual(before);
    }),
  );

  test.provider("creates nothing under retain() while an old generation is still there", (stack) =>
    Effect.gen(function* () {
      reset();
      const moved = { mysqlId: "my1" };
      yield* stack.deploy(declare());
      // The replacement is made, and the delete of the old one fails.
      once("backup.remove", () => lost);
      yield* Effect.flip(
        stack.deploy(declare({ database: moved, databaseRevision: "r" } as never)),
      );
      expect([...fake.backups.keys()]).toEqual(["bk1", "bk2"]);
      const error = yield* Effect.flip(
        stack.deploy(
          declare({ database: moved, databaseRevision: "r", schedule: "0 4 * * *" } as never).pipe(
            RemovalPolicy.retain(),
          ),
        ),
      );
      expect(error).toMatchObject({ reason: "retained", id: "bk1" });
      expect(fake.backups.get("bk2")!.schedule).toBe("0 3 * * *");
    }),
  );

  test.provider("refuses at plan retain() added alone while an old generation is there", (stack) =>
    Effect.gen(function* () {
      reset();
      const moved = declare({ database: { mysqlId: "my1" }, databaseRevision: "r" } as never);
      yield* stack.deploy(declare());
      // The replacement is made, and the delete of the old one fails.
      once("backup.remove", () => lost);
      yield* Effect.flip(stack.deploy(moved));
      expect([...fake.backups.keys()]).toEqual(["bk1", "bk2"]);
      const before = fake.writes();
      const error = yield* Effect.flip(stack.deploy(moved.pipe(RemovalPolicy.retain())));
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupUnsupported",
        reason: "retained",
        id: "bk1",
      });
      expect(fake.writes()).toEqual(before);
      expect((yield* recorded(stack))!.status).toBe("replaced");
      // Without retain() the old one is deleted.
      yield* stack.deploy(moved);
      expect([...fake.backups.keys()]).toEqual(["bk2"]);
    }),
  );

  test.provider("updates a retained backup that stays on its database", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const backup = yield* stack.deploy(
        declare({ schedule: "0 4 * * *" }).pipe(RemovalPolicy.retain()),
      );
      expect(backup).toMatchObject({ backupId: "bk1", schedule: "0 4 * * *" });
    }),
  );

  test.provider("writes nothing to a backup moved to another database or folder", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.backups.get("bk1")!.prefix = "elsewhere";
      const error = yield* Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" })));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "prefix" });
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );

  test.provider("writes nothing to a backup whose customName changed", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.backups.get("bk1")!.customName = "someone-else";
      const error = yield* Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" })));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "marker" });
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );
});

describe("Backup schedules of earlier provider versions", () => {
  test.provider("plans no change for one stored with blanks around it", (stack) =>
    Effect.gen(function* () {
      reset();
      const schedule = " 0 3 * * * ";
      const made = yield* stack.deploy(declare({ schedule }));
      const row = fake.backups.get(made.backupId)!;
      row.schedule = schedule;
      const plan = yield* stack.plan(declare({ schedule }));
      expect(Object.values(plan.resources).map((node) => node?.action)).toEqual(["noop"]);
      row.schedule = "0 4 * * *";
      yield* stack.deploy(declare({ schedule }));
      expect(row.schedule).toBe("0 3 * * *");
    }),
  );
});

describe("Backup refusals before any write", () => {
  for (const [title, change, expected] of [
    ["a cron that runs every second", { schedule: "* * * * * *" }, { field: "schedule" }],
    ["a cron that never runs", { schedule: "0 0 30 2 *" }, { field: "schedule" }],
    ["a cron that names a value twice", { schedule: "*,5 * * * *" }, { field: "schedule" }],
    ["a cron of two fields", { schedule: "0 *" }, { field: "schedule" }],
    ["a date in place of a cron", { schedule: "2027-01-01T00:00:00Z" }, { field: "schedule" }],
    ["a prefix that climbs out of its folder", { prefix: "../mine" }, { field: "prefix" }],
    ["a retention count", { keepLatestCount: 3 }, { field: "keepLatestCount" }],
    ["turnOff", { turnOff: true }, { field: "turnOff" }],
    ["a Redis database", { database: { redisId: "rd1" } }, { field: "database" }],
    ["two databases", { database: { postgresId: "pg1", mysqlId: "my1" } }, { field: "database" }],
    ["a Mongo backup without a databaseName", { database: { mongoId: "mo1" } }, {}],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as never)));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupInvalidProps", ...expected });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  for (const [title, setup, reason, id] of [
    [
      "a database no Alchemy stack manages",
      () => fake.addDatabase("postgres", "pg1", { labelsSwarm: null }),
      "unmanaged",
      "pg1",
    ],
    [
      "a database whose marker names another id",
      () => fake.addDatabase("postgres", "pg1", { labelsSwarm: managedBy("pg0") }),
      "unmanaged",
      "pg1",
    ],
    [
      "a destination with extra rclone flags",
      () => fake.addDestination("dest1", { additionalFlags: [`--s3-sse-customer-key=${CANARY}`] }),
      "destination-flags",
      "dest1",
    ],
    [
      "a destination whose endpoint holds user info",
      () => fake.addDestination("dest1", { endpoint: `http://${CANARY}:${CANARY}@minio.invalid` }),
      "destination-endpoint",
      "dest1",
    ],
    [
      "a destination whose endpoint holds a query",
      () => fake.addDestination("dest1", { endpoint: `http://minio.invalid/?token=${CANARY}` }),
      "destination-endpoint",
      "dest1",
    ],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        setup();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupUnsupported", reason, id });
        expect(String(error.message)).not.toContain(CANARY);
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  for (const [title, setup, expected] of [
    [
      "a dashboard backup of the same database writing to its root",
      () => fake.addBackup("theirs", "postgres", "pg1", { prefix: "/" }),
      { backupIds: ["theirs"], volumeBackupIds: [] },
    ],
    [
      "a web server backup writing to the bucket root",
      () =>
        fake.webServerBackups.push({
          backupId: "web1",
          appName: "",
          prefix: "",
          destinationId: "dest1",
          keepLatestCount: 2,
          destination: { endpoint: "http://minio.invalid:9000", bucket: "alchemy-test-bucket" },
        }),
      { backupIds: ["web1"], volumeBackupIds: [] },
    ],
  ] as const) {
    test.provider(`refuses a folder that overlaps ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        setup();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", ...expected });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("refuses a folder inside another backup's through a path in its bucket", (stack) =>
    Effect.gen(function* () {
      reset();
      // Theirs writes to `ma1-x1y2z3/` in the bucket; the bucket field of
      // dest2 puts this backup's folder under it.
      fake.addBackup("theirs", "mariadb", "ma1", { prefix: "/" });
      fake.addDestination("dest2", { bucket: "alchemy-test-bucket/ma1-x1y2z3" });
      const error = yield* Effect.flip(stack.deploy(declare({ destinationId: "dest2" })));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "refuses a deploy with nothing to change once a backup shares the folder",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.addBackup("theirs", "postgres", "pg1", { prefix: "/" });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
        expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
        // Destroy stays open.
        yield* stack.destroy();
        expect([...fake.backups.keys()]).toEqual(["theirs"]);
      }),
  );

  test.provider(
    "refuses a deploy with nothing to change once the destination's endpoint holds a key",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.destinations.get("dest1")!.endpoint = `http://minio.invalid:9000/?key=${CANARY}`;
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ reason: "destination-endpoint", id: "dest1" });
        expect(String(error.message)).not.toContain(CANARY);
        expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
        // Destroy stays open.
        yield* stack.destroy();
        expect([...fake.backups.keys()]).toEqual([]);
      }),
  );

  test.provider(
    "leaves the backup disabled when a backup sharing the folder comes first",
    (stack) =>
      Effect.gen(function* () {
        reset();
        once("backup.create", (_body, _url, real) => {
          const reply = real();
          fake.addBackup("theirs", "postgres", "pg1", { prefix: "/" });
          return reply;
        });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
        expect(fake.writes()).toEqual(["backup.create"]);
        expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
        expect(fake.jobs.has("bk1")).toBe(false);
      }),
  );

  test.provider(
    "reads a web-server backup of another organization by its own destination",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.webServerBackups.push({
          backupId: "web-org-2",
          appName: "",
          prefix: "",
          destinationId: "dest-org-2",
          keepLatestCount: 2,
          destination: { endpoint: "http://minio.invalid:9000", bucket: "alchemy-test-org-2" },
        });
        const backup = yield* stack.deploy(declare());
        expect(backup.backupId).toBe("bk1");
      }),
  );

  test.provider("refuses a backup next to one whose bucket field starts with a slash", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addDestination("dest2", { bucket: "/alchemy-test-bucket" });
      fake.addBackup("theirs", "postgres", "pg1", { prefix: "/", destinationId: "dest2" });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a destination whose bucket field names no bucket", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addDestination("dest1", { bucket: "/" });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ reason: "destination-bucket", id: "dest1" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("allows the same folder name in another bucket", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addDestination("dest2", { bucket: "alchemy-test-other" });
      fake.addBackup("theirs", "postgres", "pg1", { prefix: "/", destinationId: "dest2" });
      yield* stack.deploy(declare());
    }),
  );

  test.provider("refuses an API key that cannot read every backup", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.backupState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupInventoryIncomplete", reason: "role" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses to adopt a backup", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(
        stack.deploy(Backup("Nightly", { ...props(), backupId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.BackupUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a backupId added to a backup it created", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.deploy(Backup("Nightly", { ...props(), backupId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.BackupUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );

  test.provider("refuses Dokploy Cloud", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.backupState.cloud = true;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupUnsupported", reason: "cloud" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect("needs a databaseRevision for every engine but Postgres", () =>
    Effect.gen(function* () {
      const rest = { destinationId: "d", schedule: "@daily" };
      // @ts-expect-error MySQL needs the database's revision.
      const mysql: BackupProps = { ...rest, database: { mysqlId: "m" } };
      // @ts-expect-error MariaDB needs the database's revision.
      const mariadb: BackupProps = { ...rest, database: { mariadbId: "m" } };
      // @ts-expect-error Mongo needs the database's revision.
      const mongo: BackupProps = { ...rest, database: { mongoId: "m" }, databaseName: "app" };
      const postgres: BackupProps = { ...rest, database: { postgresId: "p" } };
      const declared: BackupProps = {
        ...rest,
        database: { mysqlId: "m" },
        databaseRevision: undefined,
      };
      for (const value of [mysql, mariadb, mongo, postgres, declared]) {
        expect(yield* checkProps(value)).toMatchObject({ enabled: true });
      }
    }),
  );

  it("still lets a consumer's switch name the remote-server reason it used to handle", () => {
    // A consumer written against the earlier reasons, ending in an exhaustive check.
    const handled = (error: BackupUnsupported) => {
      switch (error.reason) {
        case "remote-server":
          return "remote";
        case "adoption":
        case "cloud":
        case "placement-unknown":
        case "unmanaged":
        case "destination-flags":
        case "destination-endpoint":
        case "destination-bucket":
        case "retention":
        case "move":
        case "retained":
          return "other";
        default: {
          const never: never = error.reason;
          return never;
        }
      }
    };
    const old = new BackupUnsupported({ reason: "remote-server", id: "pg1" });
    expect(handled(old)).toBe("remote");
    expect(old.message).toContain("pg1");
  });
});

describe("Backup of a database transferred to a remote server", () => {
  const act = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer()));
  /** Move `pg1` to server `srv1`, as a transfer in the dashboard does. */
  const transfer = () => {
    fake.pg.rows.get("pg1")!.serverId = "srv1";
  };
  const remote = {
    _tag: "Dokploy.BackupDatabaseMoved",
    databaseId: "pg1",
    recorded: null,
    live: "srv1",
  };

  test.provider(
    "refuses a noop plan, a manual run and a file listing, and sends nothing",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare());
        transfer();
        const before = fake.writes();
        expect(yield* Effect.flip(stack.plan(declare()))).toMatchObject(remote);
        expect(yield* Effect.flip(act(runBackup(backup)))).toMatchObject(remote);
        expect(yield* Effect.flip(act(listBackupFiles(backup)))).toMatchObject(remote);
        expect(fake.writes()).toEqual(before);
        expect(fake.files.size).toBe(0);
      }),
  );

  test.provider("still disables and destroys an existing backup", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      transfer();
      yield* stack.deploy(declare({ enabled: false }));
      expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject(remote);
      expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider(
    "refuses a manual run, a noop plan and an enabling write when the backup row lacks its database",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare());
        transfer();
        // An incomplete answer with the database id but not the database.
        fake.intercepts["backup.one"] = (_body, _url, real) => {
          const reply = real();
          return { ...reply, body: { ...(reply.body as object), postgres: null } };
        };
        // The database row read at admission still shows the Dokploy server.
        fake.intercepts["postgres.one"] = (_body, _url, real) => {
          const reply = real();
          return { ...reply, body: { ...(reply.body as object), serverId: null } };
        };
        const unknown = { _tag: "Dokploy.BackupUnsupported", reason: "placement-unknown" };
        const before = fake.writes();
        const count = fake.count("backup.manualBackupPostgres");
        expect(yield* Effect.flip(act(runBackup(backup)))).toMatchObject(unknown);
        expect(fake.count("backup.manualBackupPostgres")).toBe(count);
        expect(yield* Effect.flip(stack.plan(declare()))).toMatchObject(unknown);
        expect(fake.writes()).toEqual(before);
        // Turning it off stays possible, and turning it on again is refused.
        yield* stack.deploy(declare({ enabled: false }));
        expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
        const disabled = fake.writes();
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject(unknown);
        expect(fake.writes()).toEqual(disabled);
        expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
        yield* stack.destroy();
        expect(fake.backups.size).toBe(0);
        delete fake.intercepts["backup.one"];
        delete fake.intercepts["postgres.one"];
      }),
  );

  test.provider("refuses to enable the job when the backup row shows the transfer", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ enabled: false }));
      transfer();
      // The database row read at admission still shows the Dokploy server.
      fake.intercepts["postgres.one"] = (_body, _url, real) => {
        const reply = real();
        return { ...reply, body: { ...(reply.body as object), serverId: null } };
      };
      const before = fake.writes();
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject(remote);
      delete fake.intercepts["postgres.one"];
      expect(fake.writes()).toEqual(before);
      expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
    }),
  );
});

describe("Backup of a database on a remote server", () => {
  const act = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer()));

  type Engine = "postgres" | "mysql" | "mariadb" | "mongo";

  /** Put database `id` of `engine` on `serverId`, `null` for the Dokploy server, as a transfer does. */
  const moveTo = (engine: Engine, id: string, serverId: string | null) => {
    if (engine === "postgres") fake.pg.rows.get(id)!.serverId = serverId;
    else fake.others.get(id)!.serverId = serverId;
  };

  /**
   * A fresh instance whose database `id` of `engine` runs on server
   * `srv1`, node `node-remote`, with its Swarm service there.
   */
  const onServer = (engine: Engine, id: string) => {
    reset();
    fake.addServer("srv1");
    moveTo(engine, id, "srv1");
    fake.addService(engine, id);
  };

  /** The servers `cluster.getNodes` was asked about, in order. */
  const nodeReads = () =>
    fake.asked.filter((read) => read.procedure === "cluster.getNodes").map((read) => read.serverId);

  const nodeChanged = {
    _tag: "Dokploy.WorkloadServerUnusable",
    serverId: "srv1",
    reason: "node-changed",
  };

  for (const [engine, id, change, manual] of [
    ["postgres", "pg1", { database: { postgresId: "pg1" } }, "backup.manualBackupPostgres"],
    [
      "mysql",
      "my1",
      { database: { mysqlId: "my1" }, databaseRevision: "r" },
      "backup.manualBackupMySql",
    ],
    [
      "mariadb",
      "ma1",
      { database: { mariadbId: "ma1" }, databaseRevision: "r" },
      "backup.manualBackupMariadb",
    ],
    [
      "mongo",
      "mo1",
      { database: { mongoId: "mo1" }, databaseName: "app", databaseRevision: "r" },
      "backup.manualBackupMongo",
    ],
  ] as const) {
    const declared = (more: Partial<BackupProps> = {}) => declare({ ...change, ...more } as never);

    describe(engine, () => {
      test.provider(
        "takes the server from the database, records it with its node, and runs there",
        (stack) =>
          Effect.gen(function* () {
            onServer(engine, id);
            const schedule = quiet();
            const backup = yield* stack.deploy(declared({ schedule }));
            expect(backup).toMatchObject({ serverId: "srv1", nodeId: "node-remote" });
            expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
            expect(fake.bodies("backup.create")[0]).not.toHaveProperty("serverId");
            // Read at admission, and again right before the create and the
            // write that enables the job.
            expect(nodeReads()).toEqual(["srv1", "srv1", "srv1"]);
            expect((yield* stack.plan(declared({ schedule }))).resources.Nightly?.action).toBe(
              "noop",
            );
            const run = yield* act(runBackup(backup));
            expect(run.deploymentId).toEqual(expect.any(String));
            expect((yield* act(listBackupFiles(backup))).length).toBe(1);
            expect(fake.ranOn).toEqual([
              { procedure: manual, serverId: "srv1" },
              { procedure: "backup.listBackupFilesByBackupId", serverId: "srv1" },
            ]);
          }),
      );

      test.provider(
        "refuses a database moved to another server or to the Dokploy server, and still disables and destroys its backup",
        (stack) =>
          Effect.gen(function* () {
            onServer(engine, id);
            const backup = yield* stack.deploy(declared());
            fake.addServer("srv2");
            for (const live of ["srv2", null]) {
              moveTo(engine, id, live);
              const moved = {
                _tag: "Dokploy.BackupDatabaseMoved",
                databaseId: id,
                recorded: "srv1",
                live,
              };
              const before = fake.writes();
              expect(yield* Effect.flip(stack.plan(declared()))).toMatchObject(moved);
              expect(yield* Effect.flip(act(runBackup(backup)))).toMatchObject(moved);
              expect(yield* Effect.flip(act(listBackupFiles(backup)))).toMatchObject(moved);
              expect(
                yield* Effect.flip(stack.deploy(declared({ schedule: "0 4 * * *" }))),
              ).toMatchObject(moved);
              expect(fake.writes()).toEqual(before);
            }
            expect(fake.ranOn).toEqual([]);
            const disabled = yield* stack.deploy(declared({ enabled: false }));
            expect(disabled).toMatchObject({ serverId: "srv1", nodeId: "node-remote" });
            expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
            expect(fake.jobs.has("bk1")).toBe(false);
            yield* stack.destroy();
            expect(fake.backups.size).toBe(0);
          }),
      );

      test.provider(
        "refuses a server whose node changed before any write or run, and still disables",
        (stack) =>
          Effect.gen(function* () {
            onServer(engine, id);
            const backup = yield* stack.deploy(declared());
            fake.servers.get("srv1")!.nodes = ["node-other"];
            const before = fake.writes();
            expect(yield* Effect.flip(stack.plan(declared()))).toMatchObject(nodeChanged);
            expect(yield* Effect.flip(act(runBackup(backup)))).toMatchObject(nodeChanged);
            expect(yield* Effect.flip(act(listBackupFiles(backup)))).toMatchObject(nodeChanged);
            expect(
              yield* Effect.flip(stack.deploy(declared({ schedule: "0 4 * * *" }))),
            ).toMatchObject(nodeChanged);
            expect(fake.writes()).toEqual(before);
            expect(fake.ranOn).toEqual([]);
            yield* stack.deploy(declared({ enabled: false }));
            expect(fake.jobs.has("bk1")).toBe(false);
            yield* stack.destroy();
            expect(fake.backups.size).toBe(0);
          }),
      );

      test.provider(
        "reports a run and a listing as failed when the server cannot reach the destination",
        (stack) =>
          Effect.gen(function* () {
            onServer(engine, id);
            // The destination answers from the Dokploy server alone, as one
            // the dashboard's connection test passes there would.
            fake.addDestination("dest1", { reachableFrom: [null] });
            const backup = yield* stack.deploy(declared({ schedule: quiet() }));
            const error = yield* Effect.flip(act(runBackup(backup)));
            expect(error).toMatchObject({
              _tag: "Dokploy.BackupRunFailed",
              backupId: "bk1",
              deploymentId: fake.runs.get("bk1")?.[0]?.deploymentId,
            });
            expect(fake.runs.get("bk1")?.map((run) => run.status)).toEqual(["error"]);
            expect(fake.files.size).toBe(0);
            const listing = yield* Effect.result(act(listBackupFiles(backup)));
            expect(listing._tag).toBe("Failure");
            expect(fake.ranOn.map((ran) => ran.serverId)).toEqual(["srv1", "srv1"]);
          }),
      );

      test.provider(
        "refuses a folder that a backup of a database on another server shares",
        (stack) =>
          Effect.gen(function* () {
            onServer(engine, id);
            fake.addServer("srv2");
            fake.addDatabase("postgres", "pgr", { serverId: "srv2" });
            fake.addBackup("theirs", "postgres", "pgr", { prefix: "/" });
            // This backup's folder sits inside theirs through dest2's bucket field.
            fake.addDestination("dest2", { bucket: "alchemy-test-bucket/pgr-x1y2z3" });
            const error = yield* Effect.flip(stack.deploy(declared({ destinationId: "dest2" })));
            expect(error).toMatchObject({
              _tag: "Dokploy.BackupFolderAtRisk",
              backupIds: ["theirs"],
            });
            expect(fake.writes()).toEqual([]);
          }),
      );
    });
  }

  test.provider(
    "refuses a folder on the Dokploy server that a backup of a database on a server shares",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addServer("srv1");
        fake.addDatabase("postgres", "pgr", { serverId: "srv1" });
        fake.addBackup("theirs", "postgres", "pgr", { prefix: "/" });
        fake.addDestination("dest2", { bucket: "alchemy-test-bucket/pgr-x1y2z3" });
        const error = yield* Effect.flip(stack.deploy(declare({ destinationId: "dest2" })));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider("sends nothing while the server cannot be reached", (stack) =>
    Effect.gen(function* () {
      onServer("postgres", "pg1");
      fake.servers.get("srv1")!.up = false;
      // Dokploy answers a 500 for the server's nodes while it cannot reach it.
      expect(yield* Effect.flip(stack.deploy(declare()).pipe(Retry.none))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "records no node on which the database's own service is not found, and sends nothing",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // The registration reaches a replacement machine, and the panel row
        // still names the server.
        fake.addServer("srv1", { nodes: ["replacement"] });
        moveTo("postgres", "pg1", "srv1");
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
          _tag: "Dokploy.BackupDatabaseUnplaced",
          databaseId: "pg1",
          serverId: "srv1",
        });
        expect(fake.writes()).toEqual([]);
        expect(fake.ranOn).toEqual([]);
        expect((yield* recorded(stack))?.attr).toBeUndefined();
        // A service of the name that carries another id is not the database's.
        fake.addService("postgres", "pg1");
        const labels = fake.pg.services.get("pg1-x1y2z3")!.inspect.Spec.TaskTemplate.ContainerSpec
          .Labels as Record<string, string>;
        labels["dokploy.application.id"] = "pg-other";
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
          _tag: "Dokploy.ServiceOwnershipUnclear",
        });
        expect(fake.writes()).toEqual([]);
        // Once the database's own service runs there, the node is recorded.
        labels["dokploy.application.id"] = "pg1";
        expect(yield* stack.deploy(declare())).toMatchObject({
          serverId: "srv1",
          nodeId: "replacement",
        });
      }),
  );

  test.provider("turns a job off, and destroys it, while the server cannot be reached", (stack) =>
    Effect.gen(function* () {
      onServer("postgres", "pg1");
      yield* stack.deploy(declare());
      fake.servers.get("srv1")!.up = false;
      yield* stack.deploy(declare({ enabled: false }));
      expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
      expect(fake.jobs.has("bk1")).toBe(false);
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider(
    "records the server with the create token, and finds a lost create again only there",
    (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        once("backup.create", createdThenUnseen);
        yield* Effect.flip(stack.deploy(declare()));
        expect((yield* recorded(stack))?.attr).toMatchObject({
          attempt: expect.stringMatching(/^[0-9a-f]{32}$/),
          serverId: "srv1",
          nodeId: "node-remote",
        });
        readable();
        fake.addServer("srv2");
        moveTo("postgres", "pg1", "srv2");
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
          _tag: "Dokploy.BackupDatabaseMoved",
          recorded: "srv1",
          live: "srv2",
        });
        expect(fake.writes()).toEqual(["backup.create"]);
        moveTo("postgres", "pg1", "srv1");
        const backup = yield* stack.deploy(declare());
        expect(backup).toMatchObject({ backupId: "bk1", serverId: "srv1", nodeId: "node-remote" });
        expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
      }),
  );

  test.provider("reads the node again right before the write that enables the job", (stack) =>
    Effect.gen(function* () {
      onServer("postgres", "pg1");
      // The organization's destinations are the last read before the
      // write; another machine takes the address while they are read.
      fake.intercepts["destination.all"] = (_body, _url, real) => {
        if (fake.count("backup.create") > 0) fake.servers.get("srv1")!.nodes = ["node-other"];
        return real();
      };
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject(nodeChanged);
      delete fake.intercepts["destination.all"];
      expect(fake.writes()).toEqual(["backup.create"]);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider(
    "sends no create, even of a disabled backup, once the database left the server its lost create was sent for",
    (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        // Dokploy never got this create.
        once("backup.create", () => lost);
        yield* Effect.flip(stack.deploy(declare()));
        fake.addServer("srv2");
        moveTo("postgres", "pg1", "srv2");
        expect(yield* Effect.flip(stack.deploy(declare({ enabled: false })))).toMatchObject({
          _tag: "Dokploy.BackupDatabaseMoved",
          recorded: "srv1",
          live: "srv2",
        });
        expect(fake.count("backup.create")).toBe(1);
      }),
  );

  test.provider("fails a write after which the row shows the database moved", (stack) =>
    Effect.gen(function* () {
      onServer("postgres", "pg1");
      fake.addServer("srv2");
      once("backup.update", (_body, _url, real) => {
        const reply = real();
        moveTo("postgres", "pg1", "srv2");
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupDatabaseMoved",
        recorded: "srv1",
        live: "srv2",
        written: true,
      });
      // The write was sent, so the message does not say otherwise.
      expect(error.message).not.toContain("nothing was written");
      expect(error.message).toContain("enabled: false");
    }),
  );

  test.provider(
    "sends a file listing once, so a lost answer is not retried on a server no check saw",
    (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        fake.addServer("srv2");
        const backup = yield* stack.deploy(declare({ enabled: false }));
        // Dokploy lists on the server, then the database moves, and the
        // answer is lost.
        once("backup.listBackupFilesByBackupId", (_body, _url, real) => {
          real();
          moveTo("postgres", "pg1", "srv2");
          return lost;
        });
        expect(yield* Effect.flip(act(listBackupFiles(backup)))).toMatchObject({
          _tag: "Dokploy.RequestFailed",
        });
        expect(fake.ranOn.map((ran) => ran.serverId)).toEqual(["srv1"]);
      }),
  );

  describe("drift detection", () => {
    const drift = (stack: ScratchStack) =>
      Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
        Effect.provide(stack.state),
        Effect.provide(layer()),
        Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
        Effect.provideService(Stage, stack.stage),
        inPlan,
      );
    const pinned = { serverId: "srv1", nodeId: "node-remote" };

    for (const [title, change, failure] of [
      [
        "whose database moved",
        () => {
          fake.addServer("srv2");
          moveTo("postgres", "pg1", "srv2");
        },
        { _tag: "Dokploy.BackupDatabaseMoved", recorded: "srv1", live: "srv2" },
      ],
      [
        "whose server now runs another node",
        () => {
          fake.servers.get("srv1")!.nodes = ["node-other"];
        },
        nodeChanged,
      ],
      [
        "whose server cannot be reached",
        () => {
          fake.servers.get("srv1")!.up = false;
        },
        { _tag: "Dokploy.RequestFailed" },
      ],
    ] as const) {
      test.provider(`reports a backup ${title}, and keeps its server and node`, (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          yield* stack.deploy(declare());
          change();
          const before = fake.writes();
          const error = yield* Effect.flip(drift(stack).pipe(Retry.none));
          expect(error).toMatchObject({ _tag: "DriftResourceError", operation: "read" });
          const cause = (error as { readonly cause: unknown }).cause;
          expect(Cause.isCause(cause) ? Cause.squash(cause) : cause).toMatchObject(failure);
          expect(fake.writes()).toEqual(before);
          expect((yield* recorded(stack))?.attr).toMatchObject(pinned);
        }),
      );
    }

    test.provider("reports a backup that stays where it was made as unchanged", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        yield* stack.deploy(declare());
        const result = yield* drift(stack);
        expect(result.resources.Nightly).toMatchObject({ action: "unchanged", attr: pinned });
      }),
    );

    test.provider("reads no Swarm node for a backup on the Dokploy server", (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        const result = yield* drift(stack);
        expect(result.resources.Nightly).toMatchObject({ action: "unchanged" });
        expect(fake.asked).toEqual([]);
      }),
    );

    /** Drift detection of `stack`, which reports and repairs nothing. */
    const detect = (stack: ScratchStack) =>
      Drift.detect({ name: stack.name, stage: stack.stage }).pipe(
        Effect.provide(stack.state),
        Effect.provide(layer()),
        Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
        Effect.provideService(Stage, stack.stage),
        inPlan,
      );
    /** The provider error a failed drift read carries. */
    const readFailure = (error: unknown) => {
      expect(error).toMatchObject({ _tag: "DriftResourceError", operation: "read" });
      const cause = (error as { readonly cause: unknown }).cause;
      return Cause.isCause(cause) ? Cause.squash(cause) : cause;
    };

    test.provider("reads the row once, and judges the row by that read", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        const backup = yield* stack.deploy(declare());
        let reads = 0;
        // Any second read would find the row and its job gone.
        fake.intercepts["backup.one"] = (_body, _url, real) => {
          if (++reads === 2) {
            fake.backups.delete(backup.backupId);
            fake.jobs.delete(backup.backupId);
          }
          return real();
        };
        const result = yield* detect(stack);
        delete fake.intercepts["backup.one"];
        expect(reads).toBe(1);
        expect(result.resources.Nightly).toMatchObject({ action: "unchanged", attr: pinned });
      }),
    );

    test.provider("checks where a row runs even when it is gone right after its read", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        fake.addServer("srv2");
        const backup = yield* stack.deploy(declare());
        moveTo("postgres", "pg1", "srv2");
        once("backup.one", (_body, _url, real) => {
          const reply = real();
          fake.backups.delete(backup.backupId);
          fake.jobs.delete(backup.backupId);
          return reply;
        });
        const error = yield* Effect.flip(detect(stack).pipe(Retry.none));
        expect(readFailure(error)).toMatchObject({
          _tag: "Dokploy.BackupDatabaseMoved",
          recorded: "srv1",
          live: "srv2",
        });
      }),
    );

    test.provider("reports a row its read and its database's list both miss as missing", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        const backup = yield* stack.deploy(declare());
        fake.backups.delete(backup.backupId);
        fake.jobs.delete(backup.backupId);
        const result = yield* detect(stack);
        expect(result.resources.Nightly).toMatchObject({ action: "missing" });
      }),
    );

    test.provider("fails when its read misses a row its database's list still shows", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        yield* stack.deploy(declare());
        once("backup.one", () => refusal("backup.one", 404, "Backup not found"));
        const error = yield* Effect.flip(detect(stack).pipe(Retry.none));
        expect(readFailure(error)).toMatchObject({
          _tag: "Dokploy.AbsenceNotConfirmed",
          object: "backup",
        });
      }),
    );

    describe("of a backup turned on or off in the dashboard", () => {
      test.provider("checks a job deployed disabled where it runs once it shows enabled", (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          const backup = yield* stack.deploy(declare({ enabled: false }));
          // The dashboard enabled the job; then the server stopped answering.
          fake.backups.get(backup.backupId)!.enabled = true;
          fake.jobs.add(backup.backupId);
          fake.servers.get("srv1")!.up = false;
          const before = nodeReads().length;
          const error = yield* Effect.flip(detect(stack).pipe(Retry.none));
          expect(readFailure(error)).toMatchObject({ _tag: "Dokploy.RequestFailed" });
          expect(nodeReads().length).toBeGreaterThan(before);
        }),
      );

      test.provider("refuses a job turned on in the dashboard for a moved database", (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          fake.addServer("srv2");
          const backup = yield* stack.deploy(declare({ enabled: false }));
          fake.backups.get(backup.backupId)!.enabled = true;
          fake.jobs.add(backup.backupId);
          moveTo("postgres", "pg1", "srv2");
          const error = yield* Effect.flip(detect(stack).pipe(Retry.none));
          expect(readFailure(error)).toMatchObject({
            _tag: "Dokploy.BackupDatabaseMoved",
            live: "srv2",
          });
        }),
      );

      test.provider("reports a job turned on where state records it as drifted", (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          const backup = yield* stack.deploy(declare({ enabled: false }));
          fake.backups.get(backup.backupId)!.enabled = true;
          fake.jobs.add(backup.backupId);
          const result = yield* detect(stack);
          expect(result.resources.Nightly).toMatchObject({
            action: "drifted",
            attr: { ...pinned, enabled: true },
          });
          expect(nodeReads()).toContain("srv1");
        }),
      );

      test.provider("reports a job turned off as drifted, without reading the node", (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          const backup = yield* stack.deploy(declare());
          fake.backups.get(backup.backupId)!.enabled = false;
          fake.jobs.delete(backup.backupId);
          fake.servers.get("srv1")!.up = false;
          const before = nodeReads().length;
          const result = yield* detect(stack);
          expect(result.resources.Nightly).toMatchObject({
            action: "drifted",
            attr: { ...pinned, enabled: false },
          });
          expect(nodeReads()).toHaveLength(before);
        }),
      );

      test.provider("turns a job turned off in the dashboard back on when repaired", (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          const backup = yield* stack.deploy(declare());
          fake.backups.get(backup.backupId)!.enabled = false;
          fake.jobs.delete(backup.backupId);
          const result = yield* drift(stack);
          expect(result.resources.Nightly).toMatchObject({ action: "repaired" });
          expect(fake.backups.get(backup.backupId)).toMatchObject({ enabled: true });
          expect(fake.jobs.has(backup.backupId)).toBe(true);
        }),
      );
    });
  });

  describe("an empty file listing", () => {
    const sent = () => fake.ranOn.map((ran) => `${ran.procedure}@${ran.serverId}`);

    test.provider("lists the bucket root with a search Dokploy receives", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        const backup = yield* stack.deploy(declare({ enabled: false }));
        const searched: Array<string | null> = [];
        // Dokploy's answer for an empty bucket: rclone lists `[]`, and the
        // route answers it as parsed.
        once("backup.listBackupFiles", (_body, url, real) => {
          searched.push(url.searchParams.get("search"));
          return real();
        });
        expect(yield* act(listBackupFiles(backup))).toEqual([]);
        expect(searched).toEqual(["/"]);
        expect(sent()).toEqual([
          "backup.listBackupFilesByBackupId@srv1",
          "backup.listBackupFiles@srv1",
        ]);
      }),
    );

    test.provider("lists an empty bucket the server reaches as no files", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        const backup = yield* stack.deploy(declare({ enabled: false }));
        // Another backup's dump elsewhere in the bucket, but none in this folder.
        fake.files.set("other-app/elsewhere/dump.sql.gz", 12);
        expect(yield* act(listBackupFiles(backup))).toEqual([]);
        expect(sent()).toEqual([
          "backup.listBackupFilesByBackupId@srv1",
          "backup.listBackupFiles@srv1",
        ]);
      }),
    );

    test.provider("says why the bucket listing failed, with no Dokploy text", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        fake.addDestination("dest1", { bucketMissing: true });
        const backup = yield* stack.deploy(declare({ enabled: false }));
        const error = yield* Effect.flip(act(listBackupFiles(backup)));
        expect(error).toMatchObject({
          _tag: "Dokploy.BackupListingUnconfirmed",
          backupId: "bk1",
          serverId: "srv1",
          cause: {
            _tag: "Dokploy.RequestFailed",
            operation: "backup.listBackupFiles",
            reason: "BadRequest",
            description:
              "rclone failed on the server: it could not reach the endpoint, or found no such bucket",
          },
        });
        expect(error.message).toContain("rclone failed on the server");
        expect(error.message).not.toContain("exit code");
        expect(sent()).toEqual([
          "backup.listBackupFilesByBackupId@srv1",
          "backup.listBackupFiles@srv1",
        ]);
      }),
    );

    for (const [title, message, description] of [
      [
        "an input Dokploy refused",
        "Input validation failed",
        "Dokploy refused the request's input",
      ],
      [
        "an SSH connection that failed",
        "SSH connection error: connect ECONNREFUSED 192.0.2.7:22",
        "Dokploy could not connect to the server over SSH",
      ],
      [
        "an unknown failure",
        `Command failed: rclone lsjson --s3-secret-access-key=${CANARY} :s3:bucket`,
        undefined,
      ],
    ] as const) {
      test.provider(`keeps only what the provider writes about ${title}`, (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          const backup = yield* stack.deploy(declare({ enabled: false }));
          once("backup.listBackupFiles", () => refusal("backup.listBackupFiles", 400, message));
          const error = yield* Effect.flip(act(listBackupFiles(backup)));
          expect(error).toMatchObject({
            _tag: "Dokploy.BackupListingUnconfirmed",
            cause: { _tag: "Dokploy.RequestFailed", reason: "BadRequest" },
          });
          const cause = (error as { readonly cause: { readonly description?: string } }).cause;
          expect(cause.description).toBe(description);
          expect(JSON.stringify(error)).not.toContain(CANARY);
          expect(error.message).not.toContain(CANARY);
          expect(error.message).not.toContain("192.0.2.7");
          expect(error.message).not.toContain("rclone lsjson");
        }),
      );
    }

    test.provider("checks where the database runs again before the bucket listing", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        fake.addServer("srv2");
        const backup = yield* stack.deploy(declare({ enabled: false }));
        once("backup.listBackupFilesByBackupId", (_body, _url, real) => {
          const reply = real();
          moveTo("postgres", "pg1", "srv2");
          return reply;
        });
        expect(yield* Effect.flip(act(listBackupFiles(backup)))).toMatchObject({
          _tag: "Dokploy.BackupDatabaseMoved",
          live: "srv2",
        });
        expect(sent()).toEqual(["backup.listBackupFilesByBackupId@srv1"]);
      }),
    );

    test.provider("on the Dokploy server needs no second listing", (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare({ enabled: false }));
        expect(yield* act(listBackupFiles(backup))).toEqual([]);
        expect(sent()).toEqual(["backup.listBackupFilesByBackupId@null"]);
        expect(fake.asked).toEqual([]);
      }),
    );
  });

  describe("a transfer during the organization's backup inventory", () => {
    /** Move `pg1` to `srv2` while the organization's projects are read, once `when` holds. */
    const moveDuringInventory = (when: () => boolean = () => true) => {
      fake.addServer("srv2");
      fake.intercepts["project.all"] = (_body, _url, real) => {
        if (when()) moveTo("postgres", "pg1", "srv2");
        return real();
      };
    };
    const moved = {
      _tag: "Dokploy.BackupDatabaseMoved",
      databaseId: "pg1",
      recorded: "srv1",
      live: "srv2",
    };

    for (const action of ["runBackup", "listBackupFiles"] as const) {
      test.provider(`refuses ${action}, and sends nothing to the new server`, (stack) =>
        Effect.gen(function* () {
          onServer("postgres", "pg1");
          const backup = yield* stack.deploy(declare({ enabled: false }));
          moveDuringInventory();
          const error =
            action === "runBackup"
              ? yield* Effect.flip(act(runBackup(backup)))
              : yield* Effect.flip(act(listBackupFiles(backup)));
          expect(error).toMatchObject(moved);
          delete fake.intercepts["project.all"];
          expect(fake.ranOn).toEqual([]);
        }),
      );
    }

    test.provider("refuses the write that enables the job", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        moveDuringInventory(() => fake.count("backup.create") > 0);
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject(moved);
        delete fake.intercepts["project.all"];
        expect(fake.writes()).toEqual(["backup.create"]);
        expect(fake.jobs.size).toBe(0);
      }),
    );

    test.provider("sends no create, even of a disabled backup", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        moveDuringInventory();
        expect(yield* Effect.flip(stack.deploy(declare({ enabled: false })))).toMatchObject(moved);
        delete fake.intercepts["project.all"];
        expect(fake.writes()).toEqual([]);
        // Nothing was sent, and state holds only the attempt, with the
        // recorded server.
        expect((yield* recorded(stack))?.attr).toMatchObject({ serverId: "srv1" });
        expect((yield* recorded(stack))?.attr.backupId).toBeUndefined();
      }),
    );

    test.provider("still lets a deploy turn the job off", (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        yield* stack.deploy(declare());
        moveDuringInventory();
        yield* stack.deploy(declare({ enabled: false }));
        delete fake.intercepts["project.all"];
        expect(fake.backups.get("bk1")).toMatchObject({ enabled: false });
        expect(fake.jobs.size).toBe(0);
      }),
    );
  });

  test.provider("reads the node again right before a manual run", (stack) =>
    Effect.gen(function* () {
      onServer("postgres", "pg1");
      const backup = yield* stack.deploy(declare());
      // The run rows are the last read before the run.
      once("deployment.allByType", (_body, _url, real) => {
        fake.servers.get("srv1")!.nodes = ["node-other"];
        return real();
      });
      expect(yield* Effect.flip(act(runBackup(backup)))).toMatchObject(nodeChanged);
      expect(fake.count("backup.manualBackupPostgres")).toBe(0);
    }),
  );

  test.provider(
    "refuses the enabling write when the row shows the database moved during admission",
    (stack) =>
      Effect.gen(function* () {
        onServer("postgres", "pg1");
        yield* stack.deploy(declare({ enabled: false }));
        fake.addServer("srv2");
        moveTo("postgres", "pg1", "srv2");
        // The database row read at admission still shows the recorded server.
        fake.intercepts["postgres.one"] = (_body, _url, real) => {
          const reply = real();
          return { ...reply, body: { ...(reply.body as object), serverId: "srv1" } };
        };
        const before = fake.writes();
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
          _tag: "Dokploy.BackupDatabaseMoved",
          recorded: "srv1",
          live: "srv2",
        });
        delete fake.intercepts["postgres.one"];
        expect(fake.writes()).toEqual(before);
        expect(fake.jobs.size).toBe(0);
      }),
  );
});

describe("Backup destroy", () => {
  test.provider("deletes nothing whose customName is not this resource's marker", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.backups.get("bk1")!.customName = null;
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "marker" });
      expect(fake.backups.size).toBe(1);
      fake.backups.get("bk1")!.customName = markerOf(stack);
      yield* stack.destroy();
    }),
  );

  test.provider("deletes nothing moved to another database", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.addDatabase("postgres", "pg2");
      fake.backups.get("bk1")!.postgresId = "pg2";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "database" });
      fake.backups.get("bk1")!.postgresId = "pg1";
      yield* stack.destroy();
    }),
  );

  test.provider("keeps the dumps in the bucket", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare({ schedule: quiet() }));
      yield* runBackup(backup).pipe(Effect.provide(layer()));
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
      expect(fake.files.size).toBe(1);
    }),
  );

  test.provider("fails when the backup is still there after the delete", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("backup.remove", () => ({ status: 200, body: { backupId: "bk1" } }));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.BackupDeleteUnconfirmed", backupId: "bk1" });
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("counts a backup its database took with it as deleted", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.pg.rows.delete("pg1");
      yield* stack.destroy();
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );
});

describe("Backup actions", () => {
  const deployed = (stack: ScratchStack, change: Partial<BackupProps> = {}) =>
    stack.deploy(declare(change));
  const act = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer()));

  test.provider("runs a backup once and reports the run it left", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack, { schedule: quiet() });
      const run = yield* act(runBackup(backup));
      expect(run).toEqual({ deploymentId: "run1", finishedAt: expect.any(Number) });
      expect(fake.writes().at(-1)).toBe("backup.manualBackupPostgres");
      const files = yield* act(listBackupFiles(backup));
      expect(files).toHaveLength(1);
      expect(files[0]!.name).toMatch(new RegExp(`^${markerOf(stack)}-.*\\.sql\\.gz$`));
    }),
  );

  test.provider("runs a Mongo backup through Mongo's procedure", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack, {
        database: { mongoId: "mo1" },
        databaseName: "app",
        databaseRevision: "r",
        schedule: quiet(),
      } as never);
      yield* act(runBackup(backup));
      expect(fake.writes().at(-1)).toBe("backup.manualBackupMongo");
      expect((yield* act(listBackupFiles(backup)))[0]!.name).toMatch(/\.bson\.gz$/);
    }),
  );

  test.provider("fails a run Dokploy refused, with the one run row it left", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack, { schedule: quiet() });
      fake.backupState.runOutcome = "error";
      const error = yield* Effect.flip(act(runBackup(backup)));
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupRunFailed",
        backupId: "bk1",
        deploymentId: "run1",
      });
      expect(error.message).toContain("run1");
    }),
  );

  test.provider("reports a refusal that left no run row as that refusal, and reads once", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      const base = listings();
      once("backup.manualBackupPostgres", () =>
        refusal("backup.manualBackupPostgres", 400, "Backup not found"),
      );
      const error = yield* Effect.flip(act(runBackup(backup)));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupRunFailed", backupId: "bk1" });
      expect(error).not.toHaveProperty("deploymentId");
      // The rows read before the send, and once after the answer.
      expect(listings() - base).toBe(2);
      expect(manualRuns()).toBe(1);
    }),
  );

  for (const status of [401, 403] as const) {
    const code = status === 401 ? "UNAUTHORIZED" : "FORBIDDEN";
    test.provider(
      `returns Dokploy's ${status} denial of a run as it is, with no read after it`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const backup = yield* deployed(stack);
          let after = -1;
          once("backup.manualBackupPostgres", () => {
            after = listings();
            return {
              status,
              body: {
                message: code,
                code,
                data: { code, httpStatus: status, path: "backup.manualBackupPostgres" },
              },
            };
          });
          const error = yield* Effect.flip(act(runBackup(backup)));
          expect(error).toMatchObject({
            _tag: "Dokploy.RequestFailed",
            operation: "backup.manualBackupPostgres",
            reason: status === 401 ? "Unauthorized" : "Forbidden",
          });
          expect(listings()).toBe(after);
          expect(manualRuns()).toBe(1);
        }),
    );
  }

  test.provider("follows a run whose 403 is not Dokploy's, as an answer that never came", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack, { enabled: false });
      fake.backupState.runOutcome = "error";
      once("backup.manualBackupPostgres", (_body, _url, real) => {
        real();
        return { status: 403, body: "<html>403 Forbidden</html>" };
      });
      expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
        _tag: "Dokploy.BackupRunFailed",
        deploymentId: "run1",
      });
      expect(manualRuns()).toBe(1);
    }),
  );

  for (const [title, answer] of [
    ["whose answer was lost", appliedThenLost],
    ["that left no run row", () => ({ status: 200, body: true })],
    [
      "that left two run rows",
      (body: unknown, url: URL, real: () => unknown) => {
        real();
        return (real as () => any)();
      },
    ],
  ] as const) {
    test.provider(`reports a run ${title} as unconfirmed, and sends it once`, (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack, { schedule: quiet() });
        once("backup.manualBackupPostgres", answer as Intercept);
        const error = yield* Effect.flip(act(runBackup(backup)));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupRunUnconfirmed", backupId: "bk1" });
        expect(fake.writes().filter((write) => write.startsWith("backup.manual"))).toHaveLength(1);
      }),
    );
  }

  for (const [title, answer] of [
    [
      "after an upload that finished",
      (_body: unknown, _url: URL, real: () => unknown) => {
        real();
        return refusal("backup.manualBackupPostgres", 400, "Audit failed");
      },
    ],
    [
      "that left two error rows",
      (_body: unknown, _url: URL, real: () => unknown) => {
        fake.backupState.runOutcome = "error";
        real();
        return real();
      },
    ],
  ] as const) {
    test.provider(`reports a refusal ${title} as unconfirmed`, (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack, { schedule: quiet() });
        once("backup.manualBackupPostgres", answer as Intercept);
        const error = yield* Effect.flip(act(runBackup(backup)));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupRunUnconfirmed", backupId: "bk1" });
      }),
    );
  }

  test.provider(
    "fails a run Dokploy answered true whose one new row ended in error, with that row, while a tick could fall",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack, { schedule: "* * * * *" });
        once("backup.manualBackupPostgres", (_body, _url, real) => {
          fake.backupState.runOutcome = "error";
          real();
          fake.backupState.runOutcome = "done";
          return { status: 200, body: true };
        });
        const error = yield* Effect.flip(act(runBackup(backup)));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupRunFailed", deploymentId: "run1" });
      }),
  );

  /**
   * `effect` on a test clock that moves three seconds at a time, so the
   * reads of a run row and the action's deadline pass at once.
   */
  const advance = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(effect));
      for (let step = 0; fiber.pollUnsafe() === undefined && step < 280; step++) {
        yield* TestClock.adjust("3 seconds");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      expect(fiber.pollUnsafe()).toBeDefined();
      return yield* Effect.flatten(Fiber.join(fiber));
    }).pipe(Effect.provide(TestClock.layer()));
  const sentTo = (procedure: string) =>
    fake.sent.filter((call) => call.procedure === procedure).length;
  const listings = () => sentTo("deployment.allByType");
  const manualRuns = () => sentTo("backup.manualBackupPostgres");
  /** Set the run rows of `bk1`. */
  const setRuns = (rows: ReadonlyArray<{ deploymentId: string; status: string }>) =>
    fake.runs.set(
      "bk1",
      rows.map((row) => ({
        ...row,
        createdAt: "2026-12-01T06:00:00.000Z",
        finishedAt: "2026-12-01T06:00:00.000Z",
      })) as never,
    );
  /** Mark the newest run row of `bk1` with `status`. */
  const markRun = (status: string) => {
    (fake.runs.get("bk1")![0] as { status: string }).status = status;
  };

  test.provider("reads the run rows once after Dokploy answers, and takes no later run", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack, { enabled: false });
      fake.backupState.runOutcome = "error";
      let after = 0;
      once("backup.manualBackupPostgres", (_body, _url, real) => {
        const answer = real();
        // The run's error row is removed before it is read, and a scheduled
        // run's row would show on a later read.
        fake.runs.set("bk1", []);
        after = listings();
        fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
          if (listings() === after + 2) setRuns([{ deploymentId: "cron-next", status: "done" }]);
          return list();
        };
        return answer;
      });
      // The refusal and no row read as a refusal before any row, a limit
      // the action documents; the later row is never taken.
      const error = yield* advance(Effect.flip(act(runBackup(backup))));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupRunFailed", backupId: "bk1" });
      expect(error).not.toHaveProperty("deploymentId");
      expect(listings()).toBe(after + 1);
      expect(manualRuns()).toBe(1);
    }),
  );

  test.provider(
    "reads the run rows after Dokploy answers in one request, which a lost answer leaves unconfirmed",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack, { enabled: false });
        let after = 0;
        once("backup.manualBackupPostgres", (_body, _url, real) => {
          const answer = real();
          fake.runs.set("bk1", []);
          after = listings();
          fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
            // The first read after the answer is lost; a second one would
            // see a later run's row.
            if (listings() === after + 1) return lost;
            setRuns([{ deploymentId: "later", status: "done" }]);
            return list();
          };
          return answer;
        });
        expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
          _tag: "Dokploy.BackupRunUnconfirmed",
        });
        expect(listings()).toBe(after + 1);
        expect(manualRuns()).toBe(1);
      }),
  );

  test.provider(
    "never ties a refused run's one new row to it while a tick could have made it",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // A daily schedule has a run in any window in some time zone.
        const backup = yield* deployed(stack, { schedule: "0 3 * * *" });
        fake.backupState.runOutcome = "error";
        const error = yield* advance(Effect.flip(act(runBackup(backup))));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupRunUnconfirmed" });
        expect(fake.runs.get("bk1")?.map((run) => run.status)).toEqual(["error"]);
        expect(manualRuns()).toBe(1);
      }),
  );

  test.provider(
    "counts a tick up to five minutes before the run rows are first read, for a refused run",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // The test clock starts at midnight UTC on 1 January 1970: 11:57 on
        // 31 December is four minutes before it under UTC-12:00.
        const backup = yield* deployed(stack, { schedule: "57 11 31 12 *" });
        fake.backupState.runOutcome = "error";
        expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
          _tag: "Dokploy.BackupRunUnconfirmed",
        });
        expect(manualRuns()).toBe(1);
      }),
  );

  test.provider(
    "takes the one new row of a run Dokploy answered true, while a tick could have made a row",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // Dokploy inserts the run's row before it answers true, so a
        // scheduled run in the window would show as a second new row.
        const backup = yield* deployed(stack, { schedule: "0 3 * * *" });
        const run = yield* advance(act(runBackup(backup)));
        expect(run).toEqual({ deploymentId: "run1", finishedAt: expect.any(Number) });
        expect(manualRuns()).toBe(1);
      }),
  );

  test.provider(
    "reports a run Dokploy answered true with a scheduled run's row beside its own as unconfirmed",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack, { schedule: "* * * * *" });
        once("backup.manualBackupPostgres", (_body, _url, real) => {
          const answer = real();
          fake.runs.set("bk1", [
            {
              deploymentId: "cron-done",
              status: "done",
              createdAt: "2026-12-01T06:01:00.000Z",
              finishedAt: "2026-12-01T06:01:00.000Z",
            } as never,
            ...(fake.runs.get("bk1") ?? []),
          ]);
          return answer;
        });
        expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
          _tag: "Dokploy.BackupRunUnconfirmed",
        });
        expect(manualRuns()).toBe(1);
      }),
  );

  test.provider(
    "counts a tick up to when an answered run's row is read, not when the run was sent",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // 14:01 on 1 January is 00:01 UTC under UTC+14:00, after the send
        // at the test clock's start and before the answer five minutes on.
        const backup = yield* deployed(stack, { schedule: "1 14 1 1 *" });
        fake.backupState.runOutcome = "error";
        once(
          "backup.manualBackupPostgres",
          (_body, _url, real) => ({ ...(real() as object), delay: "5 minutes" }) as never,
        );
        expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
          _tag: "Dokploy.BackupRunUnconfirmed",
        });
      }),
  );

  test.provider("counts a tick of the schedule the read right before the send shows", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack, { schedule: quiet(0) });
      // The schedule is edited after the first read of the backup, and
      // before the one right before the send.
      once("deployment.allByType", (_body, _url, real) => {
        fake.backups.get("bk1")!.schedule = "* * * * *";
        return real();
      });
      once("backup.manualBackupPostgres", () => {
        setRuns([{ deploymentId: "cron-error", status: "error" }]);
        return lost;
      });
      expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
        _tag: "Dokploy.BackupRunUnconfirmed",
      });
      expect(manualRuns()).toBe(1);
    }),
  );

  test.provider("reports an answered run whose one new row still runs as unconfirmed", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      once("backup.manualBackupPostgres", (_body, _url, real) => {
        const answer = real();
        markRun("running");
        return answer;
      });
      expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
        _tag: "Dokploy.BackupRunUnconfirmed",
      });
      expect(manualRuns()).toBe(1);
    }),
  );

  for (const [title, change] of [
    ["a disabled job", { enabled: false }],
    // The test clock starts on 1 January, far from 15 June in any time zone.
    ["a job whose schedule has no run in the window", { schedule: "0 3 15 6 *" }],
  ] as const) {
    test.provider(
      `reports a failed send whose row then ends in error as failed, for ${title}`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const backup = yield* deployed(stack, change);
          fake.backupState.runOutcome = "error";
          let sent = -1;
          once("backup.manualBackupPostgres", (_body, _url, real) => {
            real();
            markRun("running");
            sent = listings();
            fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
              if (listings() === sent + 3) markRun("error");
              return list();
            };
            return lost;
          });
          expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
            _tag: "Dokploy.BackupRunFailed",
            backupId: "bk1",
            deploymentId: "run1",
          });
          expect(listings()).toBeGreaterThanOrEqual(sent + 3);
          expect(manualRuns()).toBe(1);
        }),
    );
  }

  test.provider("never reports a failed send whose row ended done as a success", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack, { enabled: false });
      once("backup.manualBackupPostgres", (_body, _url, real) => {
        real();
        markRun("running");
        const sent = listings();
        fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
          if (listings() === sent + 2) markRun("done");
          return list();
        };
        return lost;
      });
      expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
        _tag: "Dokploy.BackupRunUnconfirmed",
      });
    }),
  );

  for (const when of ["before", "after"] as const) {
    test.provider(
      `never takes a row a tick could have made ${when} a run that failed to send`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const backup = yield* deployed(stack, { schedule: "* * * * *" });
          const base = listings();
          fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
            const answer = list();
            if (listings() === base + (when === "before" ? 1 : 2)) {
              setRuns([{ deploymentId: "cron-error", status: "error" }]);
            }
            return answer;
          };
          once("backup.manualBackupPostgres", () => lost);
          const error = yield* advance(Effect.flip(act(runBackup(backup))));
          expect(error).toMatchObject({ _tag: "Dokploy.BackupRunUnconfirmed" });
          expect(manualRuns()).toBe(1);
        }),
    );
  }

  test.provider(
    "never takes a row a tick in the panel's own time zone could have made after a failed send",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // The test clock starts at midnight UTC, which is 09:00 in Tokyo.
        const backup = yield* deployed(stack, { schedule: "0 9 * * *" });
        once("backup.manualBackupPostgres", () => {
          setRuns([{ deploymentId: "tokyo-tick", status: "error" }]);
          return lost;
        });
        expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
          _tag: "Dokploy.BackupRunUnconfirmed",
        });
        expect(manualRuns()).toBe(1);
      }),
  );

  for (const [title, next] of [
    ["is replaced by another", [{ deploymentId: "other", status: "error" }]],
    [
      "has a scheduled run's row beside it",
      [
        { deploymentId: "run1", status: "error" },
        { deploymentId: "other", status: "error" },
      ],
    ],
  ] as const) {
    test.provider(`never reports the run once the row it follows ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack, { enabled: false });
        fake.backupState.runOutcome = "error";
        once("backup.manualBackupPostgres", (_body, _url, real) => {
          real();
          markRun("running");
          const sent = listings();
          fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
            if (listings() === sent + 2) setRuns(next);
            return list();
          };
          return lost;
        });
        expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
          _tag: "Dokploy.BackupRunUnconfirmed",
        });
        expect(manualRuns()).toBe(1);
      }),
    );
  }

  test.provider(
    "reports a failed send that leaves no new row as unconfirmed within ten minutes",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack);
        // A row from before the run that ends in error is never the run's.
        setRuns([{ deploymentId: "already-there", status: "running" }]);
        const base = listings();
        once("backup.manualBackupPostgres", () => {
          markRun("error");
          return lost;
        });
        const error = yield* advance(Effect.flip(act(runBackup(backup))));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupRunUnconfirmed", backupId: "bk1" });
        expect(listings() - base).toBeGreaterThan(100);
        expect(listings() - base).toBeLessThanOrEqual(202);
        expect(manualRuns()).toBe(1);
      }),
  );

  test.provider("sends no run once its checks took ten minutes", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      once(
        "backup.one",
        (_body, _url, real) => ({ ...(real() as object), delay: "11 minutes" }) as never,
      );
      expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "runBackup",
        reason: "Timeout",
      });
      expect(manualRuns()).toBe(0);
    }),
  );

  test.provider("reports a run whose request outlasts ten minutes as unconfirmed", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      once(
        "backup.manualBackupPostgres",
        (_body, _url, real) =>
          ({
            ...(real() as object),
            delay: "11 minutes",
          }) as never,
      );
      expect(yield* advance(Effect.flip(act(runBackup(backup))))).toMatchObject({
        _tag: "Dokploy.BackupRunUnconfirmed",
      });
      expect(manualRuns()).toBe(1);
    }),
  );

  for (const [title, change, expected] of [
    ["whose customName changed", { customName: "other" }, { reason: "marker" }],
    ["moved to another folder", { prefix: "elsewhere" }, { reason: "prefix" }],
    ["that dumps another database by name", { database: "other" }, { reason: "database" }],
    ["with a retention count", { keepLatestCount: 1 }, { reason: "retention" }],
  ] as const) {
    test.provider(`runs and lists nothing for a backup ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* deployed(stack);
        Object.assign(fake.backups.get("bk1")!, change);
        for (const action of [runBackup(backup), listBackupFiles(backup)]) {
          const error = yield* Effect.flip(act(action as Effect.Effect<unknown, any, any>));
          expect(error).toMatchObject(expected);
        }
        expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
      }),
    );
  }

  test.provider("runs and lists nothing for a backup moved to another destination", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      fake.addDestination("dest2", { bucket: "alchemy-test-other" });
      fake.backups.get("bk1")!.destinationId = "dest2";
      for (const action of [runBackup(backup), listBackupFiles(backup)]) {
        const error = yield* Effect.flip(act(action as Effect.Effect<unknown, any, any>));
        expect(error).toMatchObject({
          _tag: "Dokploy.BackupOwnershipChanged",
          reason: "destination",
        });
      }
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );

  test.provider("runs and lists nothing once the destination has extra flags", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      fake.destinations.get("dest1")!.additionalFlags = ["--dry-run"];
      for (const action of [runBackup(backup), listBackupFiles(backup)]) {
        const error = yield* Effect.flip(act(action as Effect.Effect<unknown, any, any>));
        expect(error).toMatchObject({ reason: "destination-flags", id: "dest1" });
      }
      expect(fake.sent.map((call) => call.procedure)).not.toContain(
        "backup.listBackupFilesByBackupId",
      );
    }),
  );

  test.provider("runs and lists nothing once the destination's endpoint holds a key", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      fake.destinations.get("dest1")!.endpoint = `http://minio.invalid:9000/?key=${CANARY}`;
      for (const action of [runBackup(backup), listBackupFiles(backup)]) {
        const error = yield* Effect.flip(act(action as Effect.Effect<unknown, any, any>));
        expect(error).toMatchObject({ reason: "destination-endpoint", id: "dest1" });
        expect(String(error.message)).not.toContain(CANARY);
      }
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );

  test.provider("runs and lists nothing once another backup shares the folder", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      fake.addBackup("theirs", "postgres", "pg1", { prefix: "/", enabled: false });
      for (const action of [runBackup(backup), listBackupFiles(backup)]) {
        const error = yield* Effect.flip(act(action as Effect.Effect<unknown, any, any>));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
      }
      const sent = fake.sent.map((call) => call.procedure);
      expect(sent).not.toContain("backup.manualBackupPostgres");
      expect(sent).not.toContain("backup.listBackupFilesByBackupId");
    }),
  );

  test.provider("acts only on the backup's recorded target", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* deployed(stack);
      const elsewhere: BackupAttributes = {
        ...backup,
        target: { ...stamp, origin: "https://other.invalid" },
      };
      const error = yield* Effect.flip(act(runBackup(elsewhere)));
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "origin" });
    }),
  );
});

describe("Destination lookup", () => {
  const hooks = providerOf<Destination>("Dokploy.Destination");
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => provide(effect);

  it.effect("reads a destination without its keys or flag values", () =>
    Effect.gen(function* () {
      reset();
      fake.addDestination("dest1", {
        endpoint: `http://${CANARY}:${CANARY}@minio.invalid:9000/`,
        additionalFlags: [`--s3-sse-customer-key=${CANARY}`],
      });
      const found = yield* run(
        Effect.flatMap(hooks, (provider) => provider.lookup!({ destinationId: "dest1" } as never)),
      );
      expect(found).toEqual({
        destinationId: "dest1",
        name: "alchemy-test-dest1",
        provider: expect.anything(),
        bucket: "alchemy-test-bucket",
        region: expect.any(String),
        endpoint: "http://minio.invalid:9000",
        hasUnsafeEndpoint: true,
        hasAdditionalFlags: true,
        target: stamp,
      });
      expect(JSON.stringify(found)).not.toContain(CANARY);
      expect(
        yield* run(
          Effect.flatMap(hooks, (provider) => provider.lookup!({ destinationId: "none" } as never)),
        ),
      ).toBeUndefined();
    }),
  );

  test.provider("refuses a managed destination", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(stack.deploy(Destination("Bucket", undefined as never)));
      expect(error).toMatchObject({ _tag: "Dokploy.DestinationUnsupported", fqn: "Bucket" });
    }),
  );
});

describe("Backup secrets", () => {
  test.provider("keeps passwords and keys out of state, errors, logs and spans", (stack) =>
    Effect.gen(function* () {
      reset();
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
      once("backup.update", () => lost);
      const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
      const checkpoint = (yield* recorded(stack))!.attr;
      const backup = yield* telemetry(stack.deploy(declare({ schedule: quiet() })));
      const run = yield* telemetry(act(runBackup(backup)));
      const files = yield* telemetry(act(listBackupFiles(backup)));
      fake.destinations.get("dest1")!.additionalFlags = [`--s3-sse-customer-key=${CANARY}`];
      const refused = yield* telemetry(Effect.flip(act(runBackup(backup))));
      once("backup.update", (body, url, real) => {
        const reply = real();
        fake.backups.get("bk1")!.schedule = "0 5 * * *";
        return reply;
      });
      fake.destinations.get("dest1")!.additionalFlags = [];
      const notApplied = yield* telemetry(
        Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" }))),
      );
      expect(notApplied._tag).toBe("Dokploy.BackupWriteNotApplied");
      for (const text of [
        JSON.stringify(State.encodeState(backup)),
        JSON.stringify(checkpoint),
        JSON.stringify((yield* recorded(stack))!.attr),
        JSON.stringify(run),
        JSON.stringify(files),
        ...[lostError, refused, notApplied].flatMap((error) => [
          JSON.stringify(error),
          String(error.message),
        ]),
        ...logged,
        ...traced.spans.map(exported),
      ]) {
        expect(text).not.toContain(CANARY);
      }
      expect(traced.spans.length).toBeGreaterThan(0);
    }),
  );
});

describe("Backup prefix", () => {
  const PREFIX = "production/my-app";

  it("types the prefix as an optional string", () => {
    const declared: BackupProps = { ...props(), prefix: PREFIX };
    const omitted: BackupProps = { ...props(), prefix: undefined };
    // @ts-expect-error A prefix is a string.
    const numbered: BackupProps = { ...props(), prefix: 1 };
    const attributes: Pick<BackupAttributes, "prefix"> = { prefix: PREFIX };
    expect([declared.prefix, omitted.prefix, numbered.prefix, attributes.prefix]).toEqual([
      PREFIX,
      undefined,
      1,
      PREFIX,
    ]);
  });

  for (let patch = 4; patch <= 12; patch++) {
    const version = `v0.31.${patch}`;
    test.provider(`writes a declared prefix where ${version} puts it`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.backupState.version = version;
        const backup = yield* stack.deploy(declare({ prefix: PREFIX, enabled: false }));
        expect(backup.prefix).toBe(PREFIX);
        expect(fake.bodies("backup.create")[0]).toMatchObject({ prefix: PREFIX });
        expect(fake.bodies("backup.update")[0]).toMatchObject({ prefix: PREFIX });
        yield* runBackup(backup);
        const [dump] = yield* listBackupFiles(backup);
        const folder = patch < 8 ? `pg1-x1y2z3/${PREFIX}/` : `${PREFIX}/pg1-x1y2z3/`;
        expect([...fake.files.keys()]).toEqual([`${folder}${dump!.name}`]);
        // The same props write nothing.
        yield* stack.deploy(declare({ prefix: PREFIX, enabled: false }));
        expect(fake.writes()).toEqual([
          "backup.create",
          "backup.update",
          "backup.manualBackupPostgres",
        ]);
        yield* stack.destroy();
        expect(fake.files.size).toBe(1);
      }),
    );
  }

  test.provider("changes the prefix in place, and leaves earlier dumps where they are", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare({ enabled: false }));
      expect(first.prefix).toMatch(/^[a-z0-9-]+$/);
      yield* runBackup(first);
      const [oldKey] = fake.files.keys();

      const moved = yield* stack.deploy(declare({ prefix: PREFIX, enabled: false }));
      expect(moved).toMatchObject({
        backupId: "bk1",
        prefix: PREFIX,
        markerValue: markerOf(stack),
      });
      expect(fake.writes()).toEqual([
        "backup.create",
        "backup.update",
        "backup.manualBackupPostgres",
        "backup.update",
      ]);
      expect(fake.bodies("backup.update").at(-1)).toMatchObject({
        prefix: PREFIX,
        keepLatestCount: null,
      });
      expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
      yield* runBackup(moved);
      const [dump] = yield* listBackupFiles(moved);
      expect([...fake.files.keys()]).toEqual([oldKey, `pg1-x1y2z3/${PREFIX}/${dump!.name}`]);
      // An action with the attributes from before the change refuses.
      expect(yield* Effect.flip(runBackup(first))).toMatchObject({
        _tag: "Dokploy.BackupOwnershipChanged",
        reason: "prefix",
      });

      // Without the prop, the backup keeps the prefix it has: the props
      // changed, so the whole backup is written again, to the same folder.
      const kept = yield* stack.deploy(declare({ enabled: false }));
      expect(kept.prefix).toBe(PREFIX);
      expect(fake.bodies("backup.update").at(-1)).toMatchObject({ prefix: PREFIX });
      expect(fake.backups.get("bk1")!.prefix).toBe(PREFIX);

      // Another prefix is written in place again.
      const again = yield* stack.deploy(declare({ prefix: "staging", enabled: false }));
      expect(again).toMatchObject({ backupId: "bk1", prefix: "staging" });
      expect([...fake.backups.keys()]).toEqual(["bk1"]);
      yield* stack.destroy();
      expect(fake.files.size).toBe(2);
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("changes the prefix of an enabled backup and keeps its job", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const moved = yield* stack.deploy(declare({ prefix: PREFIX }));
      expect(moved).toMatchObject({ backupId: "bk1", prefix: PREFIX, enabled: true });
      expect(fake.backups.get("bk1")).toMatchObject({ prefix: PREFIX, enabled: true });
      expect([...fake.jobs]).toEqual(["bk1"]);
    }),
  );

  test.provider("keeps a declared prefix for the backup that replaces it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ prefix: PREFIX }));
      const moved = yield* stack.deploy(
        declare({ prefix: PREFIX, database: { mariadbId: "ma1" } } as never),
      );
      expect(moved).toMatchObject({
        backupId: "bk2",
        prefix: PREFIX,
        databaseAppName: "ma1-x1y2z3",
      });
      expect([...fake.backups.keys()]).toEqual(["bk2"]);
    }),
  );

  for (const [title, theirs, change] of [
    ["the same folder", { prefix: PREFIX }, undefined],
    ["a folder around it on v0.31.7", { prefix: "production" }, "v0.31.7"],
    ["the dashboard default on v0.31.4", { prefix: "/" }, "v0.31.4"],
  ] as const) {
    test.provider(`refuses a prefix change into ${title}, and writes nothing`, (stack) =>
      Effect.gen(function* () {
        reset();
        if (change !== undefined) fake.backupState.version = change;
        const first = yield* stack.deploy(declare());
        fake.addBackup("theirs", "postgres", "pg1", theirs);
        const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
        expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
        expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
        expect(fake.backups.get("bk1")!.prefix).toBe(first.prefix);
        expect((yield* recorded(stack))!.attr).toMatchObject({ prefix: first.prefix });
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
      }),
    );
  }

  test.provider("refuses a prefix change into a folder a path in a bucket field reaches", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.backupState.version = "v0.31.12";
      yield* stack.deploy(declare());
      // Theirs writes straight into `production/my-app/pg1-x1y2z3/`.
      fake.addDestination("alias", { bucket: `alchemy-test-bucket/${PREFIX}` });
      fake.addBackup("theirs", "postgres", "pg1", { prefix: "/", destinationId: "alias" });
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );

  test.provider("refuses a new backup in a folder another backup writes to", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addBackup("theirs", "postgres", "pg1", { prefix: PREFIX });
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupFolderAtRisk", backupIds: ["theirs"] });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("takes the same prefix for two databases, whose folders differ", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addBackup("theirs", "mariadb", "ma1", { prefix: PREFIX });
      const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
      expect(backup.prefix).toBe(PREFIX);
    }),
  );

  for (const prefix of ["/production", "production/", "Production", "a//b", "a/../b", "", " a"]) {
    test.provider(
      `refuses the prefix ${JSON.stringify(prefix)} on a change, and writes nothing`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          yield* stack.deploy(declare());
          const error = yield* Effect.flip(stack.deploy(declare({ prefix })));
          expect(error).toMatchObject({ _tag: "Dokploy.BackupInvalidProps", field: "prefix" });
          expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
        }),
    );
  }

  test.provider(
    "records the new prefix before the write, and claims the row after a lost answer",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* stack.deploy(declare());
        once("backup.update", (_body, _url, real) => {
          // State records both prefixes before the write is sent.
          const row = fake.backups.get("bk1")!;
          expect(row.prefix).toBe(first.prefix);
          real();
          return lost;
        });
        yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
        expect((yield* recorded(stack))!.attr).toMatchObject({
          prefix: first.prefix,
          unconfirmedPrefixes: [PREFIX],
        });
        expect(fake.backups.get("bk1")!.prefix).toBe(PREFIX);
        const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
        expect(backup).toMatchObject({ backupId: "bk1", prefix: PREFIX });
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
        expect(fake.writes()).toEqual([
          "backup.create",
          "backup.update",
          "backup.update",
          "backup.update",
        ]);
        expect([...fake.backups.keys()]).toEqual(["bk1"]);
      }),
  );

  test.provider("finishes a prefix change whose write was lost before Dokploy saw it", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare());
      once("backup.update", () => lost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(fake.backups.get("bk1")!.prefix).toBe(first.prefix);
      const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
      expect(backup.prefix).toBe(PREFIX);
      expect(fake.backups.get("bk1")!.prefix).toBe(PREFIX);
    }),
  );

  test.provider(
    "goes back to the recorded prefix after a lost change once the prop is gone",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* stack.deploy(declare());
        once("backup.update", appliedThenLost);
        yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
        const backup = yield* stack.deploy(declare());
        expect(backup.prefix).toBe(first.prefix);
        expect(fake.backups.get("bk1")!.prefix).toBe(first.prefix);
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
      }),
  );

  test.provider("moves on to a third prefix after a lost change", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("backup.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      const backup = yield* stack.deploy(declare({ prefix: "staging" }));
      expect(backup).toMatchObject({ backupId: "bk1", prefix: "staging" });
      expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
    }),
  );

  test.provider("destroys a backup whose prefix change answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("backup.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("writes nothing once a lost change's row moved to a third folder", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("backup.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      fake.backups.get("bk1")!.prefix = "elsewhere";
      const writes = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "prefix" });
      expect(fake.writes()).toHaveLength(writes);
      const destroyed = yield* destroyFailure(stack);
      expect(destroyed).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "prefix" });
      expect(fake.backups.has("bk1")).toBe(true);
    }),
  );

  test.provider("writes nothing to a row the dashboard moved to the declared prefix", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.backups.get("bk1")!.prefix = PREFIX;
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "prefix" });
      expect(fake.writes()).toEqual(["backup.create", "backup.update"]);
    }),
  );

  test.provider("refuses a write that lands in another folder than the one it sent", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("backup.update", (_body, _url, real) => {
        const reply = real();
        fake.backups.get("bk1")!.prefix = "elsewhere";
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupOwnershipChanged",
        reason: "prefix",
        written: true,
      });
    }),
  );

  test.provider("creates a backup with a declared prefix after a lost create", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", appliedThenLost);
      const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
      expect(backup).toMatchObject({ backupId: "bk1", prefix: PREFIX });
      expect(fake.bodies("backup.create")).toHaveLength(1);
    }),
  );

  /**
   * Make bk1 after a first create whose answer was lost, and return the
   * thunk that lands that create late, as bk2.
   */
  const delayedCreate = (stack: ScratchStack) =>
    Effect.gen(function* () {
      let late: (() => unknown) | undefined;
      once("backup.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const first = yield* stack.deploy(declare());
      expect(first.backupId).toBe("bk1");
      return { first, land: () => late!() };
    });

  for (const [title, finish] of [
    ["on the next deploy", "deploy"],
    ["on destroy", "destroy"],
  ] as const) {
    test.provider(
      `deletes a late create in the folder it was sent to after a prefix change, ${title}`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const { first, land } = yield* delayedCreate(stack);
          yield* stack.deploy(declare({ prefix: PREFIX }));
          yield* stack.deploy(declare({ prefix: "staging" }));
          expect((yield* recorded(stack))!.attr).toMatchObject({
            prefix: "staging",
            createPrefix: first.prefix,
          });
          land();
          expect(fake.backups.get("bk2")).toMatchObject({
            customName: fake.bodies("backup.create")[0].customName,
            prefix: first.prefix,
            enabled: false,
          });
          if (finish === "deploy") {
            yield* stack.deploy(declare({ prefix: "staging" }));
            expect([...fake.backups.keys()]).toEqual(["bk1"]);
            expect(fake.backups.get("bk1")).toMatchObject({ prefix: "staging", enabled: true });
          } else {
            yield* stack.destroy();
            expect(fake.backups.size).toBe(0);
          }
        }),
    );
  }

  test.provider("leaves a token row in a folder the create was not sent to", (stack) =>
    Effect.gen(function* () {
      reset();
      const { land } = yield* delayedCreate(stack);
      yield* stack.deploy(declare({ prefix: PREFIX }));
      land();
      // The current prefix is not where the create went.
      fake.backups.get("bk2")!.prefix = PREFIX;
      yield* Effect.ignore(stack.deploy(declare({ prefix: PREFIX })));
      yield* stack.destroy();
      expect([...fake.backups.keys()]).toEqual(["bk2"]);
    }),
  );

  /** Change `Nightly` to `PREFIX` with an update whose answer is lost before Dokploy sees it, and return the thunk that lands it. */
  const delayedChange = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const first = yield* stack.deploy(declare());
      let late: (() => unknown) | undefined;
      once("backup.update", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(fake.backups.get("bk1")!.prefix).toBe(first.prefix);
      return { first, land: () => late!() };
    });

  for (const [title, next] of [
    ["the prop is removed", undefined],
    ["a third prefix is declared", "staging"],
  ] as const) {
    test.provider(`claims its own change that lands after ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const { first, land } = yield* delayedChange(stack);
        const settled = yield* stack.deploy(declare({ prefix: next }));
        const expected = next ?? first.prefix;
        expect(settled.prefix).toBe(expected);
        expect((yield* recorded(stack))!.attr.unconfirmedPrefixes).toEqual([PREFIX]);
        land();
        expect(fake.backups.get("bk1")!.prefix).toBe(PREFIX);
        // An action holds to the prefix of the attributes it is given.
        expect(yield* Effect.flip(runBackup(settled))).toMatchObject({
          _tag: "Dokploy.BackupOwnershipChanged",
          reason: "prefix",
        });
        const again = yield* stack.deploy(declare({ prefix: next }));
        expect(again).toMatchObject({ backupId: "bk1", prefix: expected });
        expect(fake.backups.get("bk1")!.prefix).toBe(expected);
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
        // Once seen landing, the change's prefix is no longer this backup's.
        fake.backups.get("bk1")!.prefix = PREFIX;
        expect(yield* Effect.flip(stack.deploy(declare({ prefix: next })))).toMatchObject({
          _tag: "Dokploy.BackupOwnershipChanged",
          reason: "prefix",
        });
      }),
    );
  }

  test.provider("destroys a backup its own late change moved", (stack) =>
    Effect.gen(function* () {
      reset();
      const { land } = yield* delayedChange(stack);
      yield* stack.deploy(declare());
      land();
      yield* stack.destroy();
      expect(fake.backups.size).toBe(0);
    }),
  );

  test.provider("refuses a third prefix while a lost change may still land", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* delayedChange(stack);
      yield* stack.deploy(declare());
      fake.backups.get("bk1")!.prefix = "elsewhere";
      const writes = fake.writes().length;
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.BackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.writes()).toHaveLength(writes);
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.BackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.backups.has("bk1")).toBe(true);
    }),
  );

  test.provider("moves a create whose answer was lost to a prefix declared since", (stack) =>
    Effect.gen(function* () {
      reset();
      once("backup.create", createdThenUnseen);
      yield* Effect.flip(stack.deploy(declare()));
      readable();
      const attempt = (yield* recorded(stack))!.attr;
      expect(attempt.prefix).toMatch(/^[a-z0-9-]+$/);
      const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
      expect(backup).toMatchObject({ backupId: "bk1", prefix: PREFIX });
      expect(fake.bodies("backup.create")).toHaveLength(1);
      expect([...fake.backups.keys()]).toEqual(["bk1"]);
    }),
  );
});

const act = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer()));

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing.

const hooks = providerOf<Backup>("Dokploy.Backup");

/** Run a hook as the engine runs it, against the fake, with no state. */
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

describe("Backup hooks", () => {
  it.effect("lists only backups a stack created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Nightly" };
      fake.addBackup("bk1", "postgres", "pg1", { customName: compactMarker(owner, "bk1") });
      fake.addBackup("bk2", "postgres", "pg1", { customName: compactMarker(owner, "bk1") });
      fake.addBackup("bk3", "mysql", "my1", { customName: null });
      fake.addBackup("bk4", "mongo", "mo1", { customName: compactMarker(owner, "bk4") });
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      const refused = yield* Effect.flip(provide(listing));
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* listing.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide,
      );
      expect(listed.map((item: BackupAttributes) => item.backupId)).toEqual(["bk1", "bk4"]);
      expect(listed[1]).toMatchObject({
        database: { mongoId: "mo1" },
        databaseAppName: "mo1-x1y2z3",
      });
      expect(JSON.stringify(listed)).not.toContain(CANARY);
      // Nuke deletes what it listed while the row still holds that marker
      // and dumps the same database to the same folder.
      const nuke = (output: BackupAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Nightly",
            fqn: "Nightly",
            instanceId: "i",
            olds: {} as never,
            output,
            session: {} as never,
            bindings: [],
            force: true,
          } as never),
        ).pipe(provide);
      const moved = yield* Effect.flip(nuke({ ...listed[0]!, prefix: "elsewhere" }));
      expect(moved).toMatchObject({ _tag: "Dokploy.BackupOwnershipChanged", reason: "prefix" });
      expect(fake.backups.has("bk1")).toBe(true);
      yield* nuke(listed[0]!);
      expect([...fake.backups.keys()]).toEqual(["bk2", "bk3", "bk4"]);
    }),
  );
});
