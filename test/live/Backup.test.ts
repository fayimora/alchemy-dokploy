import { gunzipSync } from "node:zlib";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import * as DokployPostgres from "@distilled.cloud/dokploy/postgres";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import { MongoClient } from "mongodb";
import * as BackupApi from "../../src/api/backup.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DestinationApi from "../../src/api/destination.ts";
import { getDokployVersion } from "../../src/api/settings.ts";
import { Backup } from "../../src/Backup.ts";
import { listBackupFiles, runBackup } from "../../src/BackupActions.ts";
import { Destination } from "../../src/Destination.ts";
import { MariaDB } from "../../src/MariaDB.ts";
import { Mongo } from "../../src/Mongo.ts";
import { MySQL } from "../../src/MySQL.ts";
import { Postgres } from "../../src/Postgres.ts";
import { Project } from "../../src/Project.ts";
import {
  failure,
  guardResolvedCredentials,
  liveTest,
  removeDatabase,
  TEST_PREFIX,
} from "./helpers.ts";
import { BUCKET, endpointOf, Minio, minioKeys, startBucket, type MinioKeys } from "./minio.ts";
import { backupPath, getObject, listObjects, REGION } from "./s3.ts";

const { test } = liveTest();

/** The second port published on the Dokploy server and tunnelled to this host. */
const DB_PORT = 30081;

const password = () =>
  Redacted.make(
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  );

/** Create the test's destination through the API, once MinIO serves its bucket. */
const createDestination = (keys: MinioKeys) =>
  Effect.gen(function* () {
    yield* startBucket(keys);
    const made = yield* DestinationApi.create({
      name: `${TEST_PREFIX}destination`,
      provider: "Minio",
      accessKey: keys.access,
      secretAccessKey: keys.secret,
      bucket: BUCKET,
      region: REGION,
      endpoint: endpointOf(keys),
    });
    return made.destinationId;
  });

/** What a test leaves once its stack is destroyed: the destination and the data volumes. */
interface Leftovers {
  destinationId?: string;
  minio?: string;
  databases: Array<{
    engine: "postgres" | "mysql" | "mariadb" | "mongo";
    id: string;
    appName: string;
    /** The service the stack recorded, which lets the volume go once the stack deleted the row. */
    serviceId?: string;
    /** The test's backups of it, which go before it. */
    backupIds?: Array<string>;
  }>;
}

const removeLeft = (left: Leftovers) =>
  Effect.gen(function* () {
    if (left.destinationId !== undefined) {
      yield* DestinationApi.remove(left.destinationId).pipe(Effect.ignore);
    }
    for (const database of left.databases) {
      yield* removeDatabase(database.engine, database.id, database.appName, database.serviceId, {
        backupIds: database.backupIds ?? [],
      }).pipe(Effect.ignore);
    }
    if (left.minio !== undefined) {
      yield* DokployDockerVolume.removeDockerVolume({ volumeName: `${left.minio}_data` }).pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
        Effect.ignore,
      );
    }
  });

/** The backup's run rows, newest first. */
const runsOf = (backupId: string) => DeploymentApi.allByType("backup", backupId);

/**
 * Wait up to 75 seconds for a run row that is not in `known` and has
 * finished. A read that fails is made again: through v0.31.12 the panel
 * exits, and starts again, when a scheduled backup fails.
 */
const awaitScheduledRun = (backupId: string, known: ReadonlySet<string>) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < 75; waited += 3) {
      const rows = yield* runsOf(backupId).pipe(Effect.orElseSucceed(() => []));
      const fresh = rows.find((row) => !known.has(row.deploymentId) && row.status !== "running");
      if (fresh !== undefined) return fresh.status;
      yield* Effect.sleep("3 seconds");
    }
    return "none";
  });

const knownRuns = (backupId: string) =>
  Effect.map(runsOf(backupId), (rows) => new Set(rows.map((row) => row.deploymentId)));

/** The run rows of a backup that is gone: Dokploy answers that it is not found. */
const backupGone = (backupId: string) =>
  Effect.map(failure(BackupApi.one(backupId)), (error) =>
    typeof error === "object" && error !== null && "_tag" in error ? error._tag : "found",
  );

test.provider(
  "dumps Postgres and MySQL to MinIO, on demand and on its cron, and keeps the dumps on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const keys = minioKeys();
      const left: Leftovers = { databases: [] };
      const [pgPassword, myPassword, myRoot] = [password(), password(), password()];
      const services = Effect.gen(function* () {
        const project = yield* Project("BackupProject", { name: `${TEST_PREFIX}backup-project` });
        const environmentId = project.defaultEnvironmentId;
        const minio = yield* Minio(environmentId, keys);
        const pg = yield* Postgres("Pg", {
          name: `${TEST_PREFIX}backup-pg`,
          environmentId,
          image: "postgres:17.5-alpine",
          databaseName: "alchemy_test",
          databaseUser: "alchemy_test",
          password: pgPassword,
          settle: "5 seconds",
        });
        const my = yield* MySQL("My", {
          name: `${TEST_PREFIX}backup-mysql`,
          environmentId,
          image: "mysql:8.4.13",
          databaseName: "alchemy_test",
          databaseUser: "alchemy_test",
          password: myPassword,
          rootPassword: myRoot,
          settle: "5 seconds",
        });
        return { minio, pg, my };
      });
      const withBackups = (destination: string, pgEnabled: boolean) =>
        Effect.gen(function* () {
          const { pg, my } = yield* services;
          const destinationOf = Destination.lookup({ destinationId: destination }).destinationId;
          const pgBackup = yield* Backup("PgNightly", {
            database: { postgresId: pg.postgresId },
            destinationId: destinationOf,
            schedule: "* * * * *",
            enabled: pgEnabled,
          });
          const myBackup = yield* Backup("MyNightly", {
            database: { mysqlId: my.mysqlId },
            databaseRevision: my.passwordRevision,
            destinationId: destinationOf,
            schedule: "0 3 * * *",
            // Off, so its manual run's row can be tied to the run: a daily
            // schedule has a run near any time in some time zone.
            enabled: false,
          });
          return { pg, pgBackup, myBackup };
        });
      yield* Effect.gen(function* () {
        const made = yield* stack.deploy(services);
        left.minio = made.minio.appName;
        left.databases.push(
          {
            engine: "postgres",
            id: made.pg.postgresId,
            appName: made.pg.appName,
            serviceId: made.pg.serviceId,
          },
          {
            engine: "mysql",
            id: made.my.mysqlId,
            appName: made.my.appName,
            serviceId: made.my.serviceId,
          },
        );
        const destinationId = yield* createDestination(keys);
        left.destinationId = destinationId;
        // The Postgres job starts disabled, so no scheduled run adds a dump.
        const { pg, pgBackup, myBackup } = yield* stack.deploy(withBackups(destinationId, false));
        left.databases[0]!.backupIds = [pgBackup.backupId];
        left.databases[1]!.backupIds = [myBackup.backupId];
        expect(yield* BackupApi.one(pgBackup.backupId)).toMatchObject({
          customName: pgBackup.markerValue,
          enabled: false,
          keepLatestCount: null,
          prefix: pgBackup.prefix,
        });

        // A manual run uploads one dump named by the marker.
        const pgRun = yield* runBackup(pgBackup);
        expect(pgRun.deploymentId).toEqual(expect.any(String));
        const {
          folder: pgFolder,
          filePrefix,
          fileSuffix,
        } = backupPath(pg.appName, pgBackup.prefix, pgBackup.appName);
        const pgObjects = yield* listObjects(keys, BUCKET, pgFolder);
        expect(pgObjects).toHaveLength(1);
        expect(pgObjects[0]!.key).toMatch(
          new RegExp(
            `^${pgFolder}${filePrefix}${pgBackup.markerValue}-.+${fileSuffix}\\.sql\\.gz$`,
          ),
        );
        const dump = gunzipSync(yield* getObject(keys, BUCKET, pgObjects[0]!.key));
        // pg_dump's custom format, of the declared database.
        expect(dump.subarray(0, 5).toString("latin1")).toBe("PGDMP");
        expect(dump.toString("latin1").includes("CREATE DATABASE alchemy_test")).toBe(true);
        expect((yield* listBackupFiles(pgBackup)).map((file) => file.name)).toEqual([
          pgObjects[0]!.key.slice(pgFolder.length),
        ]);

        // Once enabled, the cron leaves a finished run row and a dump of its own.
        const known = yield* knownRuns(pgBackup.backupId);
        const enabled = yield* stack.deploy(withBackups(destinationId, true));
        expect(enabled.pgBackup.backupId).toBe(pgBackup.backupId);
        expect(yield* BackupApi.one(pgBackup.backupId)).toMatchObject({ enabled: true });
        expect(yield* awaitScheduledRun(pgBackup.backupId, known)).toBe("done");
        expect(yield* listObjects(keys, BUCKET, pgFolder)).toHaveLength(2);

        // Only now: MySQL takes a while after its deploy to accept a login.
        const myRun = yield* runBackup(myBackup);
        expect(myRun.deploymentId).toEqual(expect.any(String));
        expect(yield* listBackupFiles(myBackup)).toHaveLength(1);

        // Without the backups, their rows go and the dumps stay.
        yield* stack.deploy(services);
        expect(yield* backupGone(pgBackup.backupId)).toBe("Dokploy.BackupNotFound");
        expect(yield* backupGone(myBackup.backupId)).toBe("Dokploy.BackupNotFound");
        expect((yield* listObjects(keys, BUCKET, pgFolder)).length).toBeGreaterThanOrEqual(2);

        // A backup this stack does not manage keeps its database.
        yield* BackupApi.create("postgres", pg.postgresId, {
          schedule: "0 3 * * *",
          enabled: false,
          prefix: `${TEST_PREFIX}foreign`,
          customName: `${TEST_PREFIX}foreign`,
          destinationId,
          database: "alchemy_test",
        });
        const refused = yield* failure(stack.destroy());
        expect(refused).toMatchObject({ _tag: "Dokploy.DatabaseHasDependents" });
        const foreign = yield* DokployPostgres.getPostgres({ postgresId: pg.postgresId });
        for (const backup of (foreign as { readonly backups: ReadonlyArray<{ backupId: string }> })
          .backups) {
          yield* BackupApi.remove(backup.backupId);
        }
        yield* stack.destroy();
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            yield* removeLeft(left);
          }),
        ),
      );
    }),
  { timeout: 900_000 },
);

test.provider(
  "dumps the declared Mongo database, and a MariaDB backup follows a password change",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const keys = minioKeys();
      const [mongoPassword, mariadbRoot] = [password(), password()];
      const left: Leftovers = { databases: [] };
      const services = (mariadbPassword: Redacted.Redacted<string>) =>
        Effect.gen(function* () {
          const project = yield* Project("BackupProject", {
            name: `${TEST_PREFIX}backup-project`,
          });
          const environmentId = project.defaultEnvironmentId;
          const minio = yield* Minio(environmentId, keys);
          const ma = yield* MariaDB("Ma", {
            name: `${TEST_PREFIX}backup-mariadb`,
            environmentId,
            image: "mariadb:11.4.14",
            databaseName: "alchemy_test",
            databaseUser: "alchemy_test",
            password: mariadbPassword,
            rootPassword: mariadbRoot,
            settle: "5 seconds",
          });
          const mo = yield* Mongo("Mo", {
            name: `${TEST_PREFIX}backup-mongo`,
            environmentId,
            image: "mongo:8.0.38",
            databaseUser: "alchemy_test",
            password: mongoPassword,
            externalPort: DB_PORT,
            settle: "5 seconds",
          });
          return { minio, ma, mo };
        });
      /**
       * The backups, the MariaDB one with `heldRevision` in place of the
       * database's revision when set, and the Mongo one with `moPrefix`
       * when set.
       */
      const withBackups = (
        destination: string,
        mariadbPassword: Redacted.Redacted<string>,
        heldRevision?: string,
        moPrefix?: string,
      ) =>
        Effect.gen(function* () {
          const { ma, mo } = yield* services(mariadbPassword);
          const maBackup = yield* Backup("MaNightly", {
            database: { mariadbId: ma.mariadbId },
            databaseRevision: heldRevision ?? ma.passwordRevision,
            destinationId: destination,
            schedule: "* * * * *",
          });
          const moBackup = yield* Backup("MoNightly", {
            database: { mongoId: mo.mongoId },
            databaseRevision: mo.passwordRevision,
            databaseName: "alchemy_test",
            destinationId: destination,
            schedule: "0 3 * * *",
            // Off, so its manual run's row can be tied to the run.
            enabled: false,
            ...(moPrefix === undefined ? {} : { prefix: moPrefix }),
          });
          return { maBackup, moBackup, mo };
        });
      yield* Effect.gen(function* () {
        const first = password();
        const made = yield* stack.deploy(services(first));
        left.minio = made.minio.appName;
        left.databases.push(
          {
            engine: "mariadb",
            id: made.ma.mariadbId,
            appName: made.ma.appName,
            serviceId: made.ma.serviceId,
          },
          {
            engine: "mongo",
            id: made.mo.mongoId,
            appName: made.mo.appName,
            serviceId: made.mo.serviceId,
          },
        );
        const destinationId = yield* createDestination(keys);
        left.destinationId = destinationId;
        const { maBackup, moBackup, mo } = yield* stack.deploy(withBackups(destinationId, first));
        left.databases[0]!.backupIds = [maBackup.backupId];
        left.databases[1]!.backupIds = [moBackup.backupId];

        // The Mongo archive holds the declared database and its collection.
        yield* Effect.acquireUseRelease(
          Effect.sync(
            () =>
              new MongoClient(`mongodb://127.0.0.1:${DB_PORT}/?directConnection=true`, {
                auth: { username: "alchemy_test", password: Redacted.value(mongoPassword) },
                authSource: "admin",
                serverSelectionTimeoutMS: 5000,
              }),
          ),
          (client) =>
            Effect.tryPromise(() =>
              client.db("alchemy_test").collection("alchemy_notes").insertOne({ body: "kept" }),
            ),
          (client) => Effect.promise(() => client.close()),
        ).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }));
        yield* runBackup(moBackup);
        const { folder: moFolder } = backupPath(mo.appName, moBackup.prefix);
        const moObjects = yield* listObjects(keys, BUCKET, moFolder);
        expect(moObjects).toHaveLength(1);
        expect(moObjects[0]!.key).toMatch(/\.bson\.gz$/);
        const archive = gunzipSync(yield* getObject(keys, BUCKET, moObjects[0]!.key)).toString(
          "latin1",
        );
        expect(archive.includes("alchemy_test")).toBe(true);
        expect(archive.includes("alchemy_notes")).toBe(true);

        // A declared prefix with two segments is written to the same
        // backup. The next dump goes to the new folder, and the first one
        // stays where it is.
        const moPrefix = `${TEST_PREFIX}prefix/mongo`;
        const prefixed = yield* stack.deploy(
          withBackups(destinationId, first, undefined, moPrefix),
        );
        expect(prefixed.moBackup).toMatchObject({ backupId: moBackup.backupId, prefix: moPrefix });
        expect(yield* BackupApi.one(moBackup.backupId)).toMatchObject({
          prefix: moPrefix,
          keepLatestCount: null,
        });
        yield* runBackup(prefixed.moBackup);
        const { folder: prefixedFolder } = backupPath(mo.appName, moPrefix);
        expect(yield* listObjects(keys, BUCKET, prefixedFolder)).toHaveLength(1);
        expect((yield* listObjects(keys, BUCKET, moFolder)).map((object) => object.key)).toEqual(
          moObjects.map((object) => object.key),
        );
        expect(yield* listBackupFiles(prefixed.moBackup)).toHaveLength(1);

        // Through v0.31.12 the scheduled MariaDB job runs with the password
        // it was scheduled with. Rotated while the backup holds the old
        // revision, the job is not rewritten, and its next run fails. Later
        // releases read the password at each run.
        const readsAtRun = !/^v0\.31\.(?:[4-9]|1[0-2])$/.test(yield* getDokployVersion());
        const before = yield* knownRuns(maBackup.backupId);
        expect(yield* awaitScheduledRun(maBackup.backupId, before)).toBe("done");
        const second = password();
        const held = yield* stack.deploy(
          withBackups(destinationId, second, maBackup.databaseRevision),
        );
        expect(held.maBackup.databaseRevision).toBe(maBackup.databaseRevision);
        const stale = yield* knownRuns(maBackup.backupId);
        expect(yield* awaitScheduledRun(maBackup.backupId, stale)).toBe(
          readsAtRun ? "done" : "error",
        );
        if (!readsAtRun) {
          // The failed run takes the panel down for a moment.
          yield* Effect.sleep("5 seconds");
          yield* getDokployVersion().pipe(
            Effect.retry({ schedule: Schedule.spaced("3 seconds"), times: 30 }),
          );
        }

        // The database's new revision rewrites the same backup, so the next
        // run logs in with the new password.
        const rotated = yield* stack.deploy(withBackups(destinationId, second));
        expect(rotated.maBackup.backupId).toBe(maBackup.backupId);
        expect(rotated.maBackup.databaseRevision).not.toBe(maBackup.databaseRevision);
        const after = yield* knownRuns(maBackup.backupId);
        expect(yield* awaitScheduledRun(maBackup.backupId, after)).toBe("done");

        yield* stack.destroy();
        expect(yield* backupGone(maBackup.backupId)).toBe("Dokploy.BackupNotFound");
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            yield* removeLeft(left);
          }),
        ),
      );
    }),
  { timeout: 900_000 },
);
