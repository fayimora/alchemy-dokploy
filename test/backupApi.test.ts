import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, References } from "effect";
import * as BackupApi from "../src/api/backup.ts";
import { against, failAgainst, fakeDokploy, fixtureReply, type Reply } from "./fakeDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// Fixtures are under `probes/fixtures/backups/`. They keep only some fields
// of the nested rows, so `full` adds the rest as the fixtures record them by
// type, with a canary wherever Dokploy sends a secret: the database's
// passwords and env, a Compose database's credentials in `metadata`, and the
// destination's flags and endpoint user info.

const CANARY = "alchemy-test-backup-canary-93be";

const fixture = (name: string) => fixtureReply(`backups/${name}`);

const RELATIONS = ["postgres", "mysql", "mariadb", "mongo", "libsql", "compose"] as const;

/** `backup.one` as Dokploy answers it, with every relation and a secret in each place it can hold one. */
const full = (reply: Reply, change: (body: any) => void = () => {}): Reply => {
  const body = structuredClone(reply.body) as any;
  for (const relation of RELATIONS) {
    body[`${relation}Id`] ??= null;
    body[relation] ??= null;
  }
  for (const relation of RELATIONS) {
    if (body[relation] !== null) {
      Object.assign(body[relation], {
        appName: body[relation].appName ?? `${relation}-app`,
        serverId: null,
        databasePassword: CANARY,
        databaseRootPassword: CANARY,
        env: `SECRET=${CANARY}`,
      });
    }
  }
  body.destination = {
    ...body.destination,
    endpoint: `http://user:${CANARY}@Minio.invalid:9000/`,
    additionalFlags: [`--token=${CANARY}`],
    encryptionEnabled: true,
  };
  change(body);
  return { ...reply, body };
};

describe("backup reads", () => {
  it.effect("decodes a backup without the database's secrets", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "backup.one",
        full(fixture("backup/backup.one")),
        BackupApi.one("lDSlAf2uRxLF4c-fXARyY"),
      );
      expect(read).toMatchObject({
        backupId: "lDSlAf2uRxLF4c-fXARyY",
        appName: "backup-override-virtual-array-md6chx",
        schedule: "0 0 1 1 *",
        enabled: false,
        database: "alchemy_test",
        prefix: "alchemy-test-backup-pg-89d68e6b",
        customName: "alchemy-test-backup-marker-ee624486",
        destinationId: "OGZD_QbHVUOMLsXlao4Nm",
        keepLatestCount: 3,
        databaseType: "postgres",
        postgresId: "bo63GV8b5U4NJxx9Wegg6",
        hasMetadata: false,
        postgres: { appName: "alchemy-test-backup-pg-zhpalj", serverId: null },
        mysql: null,
        destination: {
          endpoint: "http://minio.invalid:9000",
          bucket: "alchemy-test-backup-bucket",
        },
      });
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );

  it.effect("decodes a MySQL backup and leaves the root password out", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "backup.one",
        full(fixture("backup/backup.one.mysql")),
        BackupApi.one("62r_bxKsHLxnbq6T-GMkH"),
      );
      expect(read).toMatchObject({ mysqlId: "FkYMNXhcCuzP4p_ArvMV7", customName: null });
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );

  it.effect("decodes a backup made with defaults as not enabled", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "backup.one",
        full(fixture("backup/backup.one.defaults")),
        BackupApi.one("A_dHzbulijLgNAkKlDyIv"),
      );
      expect(read).toMatchObject({ enabled: null, keepLatestCount: null, customName: null });
    }),
  );

  it.effect("keeps only whether a Compose database backup has metadata", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "backup.one",
        full(fixture("backup/backup.one"), (body) => {
          body.metadata = { postgres: { databaseUser: "u", databasePassword: CANARY } };
        }),
        BackupApi.one("lDSlAf2uRxLF4c-fXARyY"),
      );
      expect(read.hasMetadata).toBe(true);
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );

  it.effect("reads a missing backup as BackupNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "backup.one",
        fixture("backup/backup.one.not-found"),
        BackupApi.one("gone"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.BackupNotFound", backupId: "gone" });
    }),
  );

  it.effect("lists a backup's dumps by name, size and time", () =>
    Effect.gen(function* () {
      const files = yield* against(
        "backup.listBackupFilesByBackupId",
        fixture("backup/backup.listBackupFilesByBackupId"),
        BackupApi.filesOf("lDSlAf2uRxLF4c-fXARyY"),
      );
      expect(files).toEqual([
        {
          name: "alchemy-test-backup-marker-ee624486-2026-12-01T06-08-12-828Z.sql.gz",
          size: 386,
          modifiedAt: "2026-12-01T06:08:13.012000000Z",
        },
      ]);
    }),
  );

  it.effect("keeps the names and order of legacy, app-prefixed and encrypted dumps", () =>
    Effect.gen(function* () {
      const names = [
        "backup-prod-x1y2z3-marker-2026-12-04T06-08-12-828Z.sql.gz.bin",
        "backup-prod-x1y2z3-marker-2026-12-03T06-08-12-828Z.bson.gz.bin",
        "backup-prod-x1y2z3-marker-2026-12-02T06-08-12-828Z.sql.gz",
        "marker-2026-12-01T06-08-12-828Z.sql.gz",
      ];
      const body = names.map((Name, index) => ({
        Name,
        Path: Name,
        Size: 500 - index,
        ModTime: `2026-12-0${4 - index}T06:08:13.012000000Z`,
        IsDir: false,
      }));
      const files = yield* against(
        "backup.listBackupFilesByBackupId",
        { status: 200, body },
        BackupApi.filesOf("b-1"),
      );
      expect(files).toEqual(
        body.map(({ Name, Size, ModTime }) => ({ name: Name, size: Size, modifiedAt: ModTime })),
      );
    }),
  );
});

const write: BackupApi.BackupWrite = {
  schedule: "0 0 2 1 *",
  enabled: false,
  prefix: "alchemy-test-backup-pg-89d68e6b",
  customName: "alchemy-test-backup-marker-ee624486",
  destinationId: "OGZD_QbHVUOMLsXlao4Nm",
  database: "alchemy_test",
};

describe("backup writes", () => {
  it.effect("creates a database backup of the engine with no retention", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({ "backup.create": fixture("backup/backup.create") });
      yield* BackupApi.create("mysql", "my-1", write).pipe(Effect.provide(fake.layer));
      expect(fake.bodies["backup.create"]).toEqual([
        { ...write, databaseType: "mysql", backupType: "database", mysqlId: "my-1" },
      ]);
    }),
  );

  it.effect.each(["backup/backup.create.bad-custom-name", "backup/backup.create.missing-fields"])(
    "reads %s as BackupInputRefused",
    (name) =>
      Effect.gen(function* () {
        const error = yield* failAgainst(
          "backup.create",
          fixture(name),
          BackupApi.create("postgres", "pg-1", write),
        );
        expect(error._tag).toBe("Dokploy.BackupInputRefused");
      }),
  );

  it.effect("updates every field, with retention, service name and metadata null", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "backup.update": fixture("backup/backup.update.null-keep-latest-count"),
      });
      yield* BackupApi.update("b-1", "postgres", write).pipe(Effect.provide(fake.layer));
      expect(fake.bodies["backup.update"]).toEqual([
        {
          ...write,
          backupId: "b-1",
          databaseType: "postgres",
          keepLatestCount: null,
          serviceName: null,
          metadata: null,
        },
      ]);
    }),
  );

  it.effect(
    "reads the update's refusals: fields as BackupInputRefused, a missing backup as known",
    () =>
      Effect.gen(function* () {
        const refused = yield* failAgainst(
          "backup.update",
          fixture("backup/backup.update.partial"),
          BackupApi.update("b-1", "postgres", write),
        );
        expect(refused._tag).toBe("Dokploy.BackupInputRefused");
        const missing = yield* failAgainst(
          "backup.update",
          fixture("backup/backup.update.not-found"),
          BackupApi.update("gone", "postgres", write),
        );
        expect(missing).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          reason: "BadRequest",
          description: "Dokploy found no such backup",
        });
      }),
  );

  it.effect("removes a backup and answers its id", () =>
    Effect.gen(function* () {
      const removed = yield* against(
        "backup.remove",
        fixture("schedule/backup.remove.enabled"),
        BackupApi.remove("F5wpY6YjYRLsv5YoVW1mx"),
      );
      expect(removed).toBe("F5wpY6YjYRLsv5YoVW1mx");
    }),
  );
});

describe("manual runs", () => {
  it.effect.each([
    ["postgres", "backup.manualBackupPostgres", "backup/backup.manualBackupPostgres.success"],
    ["mysql", "backup.manualBackupMySql", "backup/backup.manualBackupMySql.mysql"],
  ] as const)("runs a %s backup through %s", ([engine, procedure, name]) =>
    Effect.gen(function* () {
      const fake = fakeDokploy({ [procedure]: fixture(name) });
      yield* BackupApi.manualRun(engine, "b-1").pipe(Effect.provide(fake.layer));
      expect(fake.bodies[procedure]).toEqual([{ backupId: "b-1" }]);
    }),
  );

  it.effect.each([
    [
      "postgres",
      "backup.manualBackupPostgres",
      "wrong database",
      "backup/backup.manualBackupPostgres.wrong-database",
    ],
    [
      "postgres",
      "backup.manualBackupPostgres",
      "missing bucket",
      "backup/backup.manualBackupPostgres.missing-bucket",
    ],
    [
      "mysql",
      "backup.manualBackupMySql",
      "wrong database",
      "backup/backup.manualBackupMySql.mysql-wrong-database",
    ],
  ] as const)(
    "reads a refused %s run (%s, %s) as BackupRunFailed, with no Dokploy text",
    ([engine, procedure, , name]) =>
      Effect.gen(function* () {
        const reply = fixture(name);
        const body = structuredClone(reply.body) as any;
        body.message = `${body.message} pg_dump: password ${CANARY}`;
        const error = yield* failAgainst(
          procedure,
          { ...reply, body },
          BackupApi.manualRun(engine, "b-1"),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.BackupRunFailed", backupId: "b-1" });
        expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("canary");
      }),
  );
});

describe("secrets in logs and spans", () => {
  it.effect("neither logs nor traces a password, metadata or a refused run's output", () =>
    Effect.gen(function* () {
      const { logger, logged } = recordingLogger();
      const failure = fixture("backup/backup.manualBackupPostgres.wrong-database");
      const failed = structuredClone(failure.body) as any;
      failed.message = `pg_dump: ${CANARY}`;
      const debug = Layer.mergeAll(
        fakeDokploy({
          "backup.create": {
            status: 200,
            body: { ...write, backupId: "b-1", metadata: { databasePassword: CANARY } },
          },
          "backup.one": full(fixture("backup/backup.one"), (body) => {
            body.metadata = { postgres: { databasePassword: CANARY } };
          }),
          "backup.manualBackupPostgres": { ...failure, body: failed },
        }).layer,
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const traced = recordingTracer();
      const run = <A, E>(call: Effect.Effect<A, E, any>) =>
        Effect.exit(call.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug)));
      const created = yield* run(BackupApi.create("postgres", "pg-1", write));
      expect(created).toMatchObject({ _tag: "Success", value: undefined });
      const read = yield* run(BackupApi.one("lDSlAf2uRxLF4c-fXARyY"));
      const ran = yield* run(BackupApi.manualRun("postgres", "lDSlAf2uRxLF4c-fXARyY"));
      expect(read._tag).toBe("Success");
      expect(ran._tag).toBe("Failure");
      expect(JSON.stringify([created, read, ran])).not.toContain("canary");
      expect(logged.some((line) => line.includes(CANARY))).toBe(false);
      expect(traced.spans.some((span) => exportedWithValue(span).includes(CANARY))).toBe(false);
      expect(traced.spans.map((span) => span.name)).toEqual(
        expect.arrayContaining([
          "Dokploy.backup.create",
          "Dokploy.backup.one",
          "Dokploy.backup.manualBackupPostgres",
        ]),
      );
    }),
  );
});
