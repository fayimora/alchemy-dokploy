import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as ComposeApi from "../src/api/compose.ts";
import * as DatabaseApi from "../src/api/database.ts";
import * as DeploymentApi from "../src/api/deployment.ts";
import { against, failAgainst, fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";

// The backup rows a database or a Compose nests, and the run rows of a
// backup or a volume backup. Fixtures are under `probes/fixtures/backups/`;
// `postgres.one.with-backup` keeps only some fields, so `withBackups` adds
// the rest as the fixture records them by type, with a canary wherever
// Dokploy sends a secret.

const CANARY = "alchemy-test-rows-canary-c21e";

const fixture = (name: string) => fixtureReply(`backups/${name}`);

/** A backup row as a database or a Compose nests it, with its destination. */
const nested = (backup: any) => ({
  appName: "backup-x1y2z3",
  schedule: "0 0 1 1 *",
  database: "alchemy_test",
  serviceName: null,
  destinationId: backup.destination.destinationId,
  keepLatestCount: 3,
  metadata: { postgres: { databasePassword: CANARY } },
  ...backup,
  destination: { ...backup.destination, additionalFlags: [`--token=${CANARY}`] },
});

/** `<engine>.one` with backups, the database's secrets set to the canary. */
const withBackups = (idField: string, change: (body: any) => void = () => {}): Reply => {
  const reply = fixture("backup/postgres.one.with-backup");
  const sample = reply.body as any;
  const body: any = {
    [idField]: sample.postgresId,
    appName: "alchemy-test-backup-pg-zhpalj",
    serverId: null,
    labelsSwarm: null,
    databaseName: "alchemy_test",
    databasePassword: CANARY,
    env: `SECRET=${CANARY}`,
    environment: {
      env: `ENV=${CANARY}`,
      project: { organizationId: "Q0rhyolKxNbedLPQkai8I", env: `PROJECT=${CANARY}` },
    },
    backups: sample.backups.map(nested),
  };
  change(body);
  return { ...reply, body };
};

const BACKUP = {
  backupId: "lDSlAf2uRxLF4c-fXARyY",
  customName: "alchemy-test-backup-marker-ee624486",
  prefix: "alchemy-test-backup-pg-89d68e6b",
  enabled: false,
  keepLatestCount: 3,
  destinationId: "OGZD_QbHVUOMLsXlao4Nm",
  serviceName: null,
};

describe("a database's backups", () => {
  it.effect("decodes the backup rows and the database's place, without its secrets", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "postgres.one",
        withBackups("postgresId"),
        DatabaseApi.backupsOf("postgres", "bo63GV8b5U4NJxx9Wegg6"),
      );
      expect(read).toEqual({
        databaseId: "bo63GV8b5U4NJxx9Wegg6",
        appName: "alchemy-test-backup-pg-zhpalj",
        serverId: null,
        labelsSwarm: null,
        databaseName: "alchemy_test",
        environment: { project: { organizationId: "Q0rhyolKxNbedLPQkai8I" } },
        backups: [BACKUP],
      });
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );

  it.effect.each([
    ["mysql", "mysqlId"],
    ["mariadb", "mariadbId"],
    ["mongo", "mongoId"],
    ["libsql", "libsqlId"],
  ] as const)("reads %s's backups through its own one", ([engine, idField]) =>
    Effect.gen(function* () {
      const read = yield* against(
        `${engine}.one`,
        withBackups(idField, (body) => {
          if (engine === "mongo" || engine === "libsql") delete body.databaseName;
        }),
        DatabaseApi.backupsOf(engine, "db-1"),
      );
      expect(read.databaseId).toBe("bo63GV8b5U4NJxx9Wegg6");
      expect(read.backups.map((backup) => backup.backupId)).toEqual([BACKUP.backupId]);
    }),
  );

  it.effect("reads a missing database as DatabaseNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "libsql.one",
        refusal("libsql.one", 404, "Service not found"),
        DatabaseApi.backupsOf("libsql", "gone"),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseNotFound",
        engine: "libsql",
        databaseId: "gone",
      });
    }),
  );
});

describe("a Compose's backups", () => {
  it.effect("decodes the rows and the Compose's appName, without its env or file", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "compose.one",
        {
          status: 200,
          body: {
            composeId: "c-1",
            appName: "alchemy-test-box-pxt2ax",
            env: `SECRET=${CANARY}`,
            composeFile: `x: ${CANARY}`,
            backups: [nested({ ...BACKUP, destination: { destinationId: BACKUP.destinationId } })],
          },
        },
        ComposeApi.backupsOf("c-1"),
      );
      expect(read).toEqual({
        composeId: "c-1",
        appName: "alchemy-test-box-pxt2ax",
        backups: [BACKUP],
      });
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );
});

describe("run rows", () => {
  it.effect.each([
    ["backup", "backup/deployment.allByType.after-manual", "done"],
    ["backup", "backup/deployment.allByType.wrong-database", "error"],
    ["volumeBackup", "volume/deployment.allByType.compose", "done"],
  ] as const)("reads a %s's runs from %s", ([type, name, status]) =>
    Effect.gen(function* () {
      const reply = fixture(name);
      const runs = yield* against(
        "deployment.allByType",
        reply,
        DeploymentApi.allByType(type, "id-1"),
      );
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        deploymentId: (reply.body as any)[0].deploymentId,
        status,
        hasErrorMessage: false,
      });
    }),
  );

  it.effect.each([
    ["backup", "Backup not found", "Dokploy.BackupNotFound"],
    ["volumeBackup", "Volume backup not found", "Dokploy.VolumeBackupNotFound"],
  ] as const)("reads a missing %s as its own not-found", ([type, message, tag]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "deployment.allByType",
        refusal("deployment.allByType", 404, message),
        DeploymentApi.allByType(type, "gone"),
      );
      expect(error._tag).toBe(tag);
    }),
  );
});
