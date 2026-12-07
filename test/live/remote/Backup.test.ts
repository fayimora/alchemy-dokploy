import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect } from "@effect/vitest";
import { Cause, Data, Effect, Exit, Redacted } from "effect";
import * as DestinationApi from "../../../src/api/destination.ts";
import { Destination } from "../../../src/Destination.ts";
import { Backup, listBackupFiles, runBackup } from "../../../src/index.ts";
import { readInventory } from "../../../src/internal/BackupInventory.ts";
import { Postgres } from "../../../src/Postgres.ts";
import { Project } from "../../../src/Project.ts";
import { failure, liveTest, TEST_PREFIX } from "../helpers.ts";
import { getObject, listObjects, REGION } from "../s3.ts";
import { guardRemote, withLedger } from "./fixtures.ts";
import { remoteMinio, type RemoteMinioKeys } from "./minio.ts";

// Dokploy.Backup of a Postgres on the remote test server. Dokploy runs the
// dump and the upload on that server's host shell, `docker exec` piped into
// `rclone rcat` over SSH (`utils/backups/utils.ts:267-310`, v0.31.4), where
// no alias on `dokploy-network` resolves. So the destination is the MinIO of
// `./minio.ts` on the same server, at its port on the server's loopback,
// which also answers here through the remote tunnel. Only Postgres runs
// here: the fake tests cover each engine, and the panel's live tests cover
// each engine's dump.

const { test } = liveTest();

const LIVE_TIMEOUT = { timeout: 900_000 };

/** A loopback port on the remote server nothing listens on. */
const CLOSED_PORT = 9;

const secret = () => Redacted.make(randomBytes(18).toString("hex"));

/** The Postgres and the MinIO on `serverId`. */
const services = (serverId: string, minio: RemoteMinioKeys, password: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteBackupProject", {
      name: `${TEST_PREFIX}remote-backup`,
    });
    const environmentId = project.defaultEnvironmentId;
    const store = yield* remoteMinio.Minio(environmentId, serverId, minio);
    const pg = yield* Postgres("Pg", {
      name: `${TEST_PREFIX}remote-backup-pg`,
      environmentId,
      serverId,
      image: "postgres:17.5-alpine",
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      password,
      settle: "5 seconds",
    });
    return { minio: store, pg };
  });

/** A MinIO destination at `endpoint`, as rclone on the server reaches it, writing to `bucket`. */
const createDestination = (
  name: string,
  minio: RemoteMinioKeys,
  endpoint: string,
  bucket: string = remoteMinio.bucket,
) =>
  Effect.map(
    DestinationApi.create({
      name: `${TEST_PREFIX}${name}`,
      provider: "Minio",
      accessKey: minio.access,
      secretAccessKey: minio.secret,
      bucket,
      region: REGION,
      endpoint,
    }),
    (made) => made.destinationId,
  );

/** A destination the test made still has backups or volume backups, so it was kept. */
class DestinationInUse extends Data.TaggedError("Test.DestinationInUse")<{
  readonly destinationId: string;
  readonly ids: ReadonlyArray<string>;
}> {
  override get message() {
    return `The test destination ${this.destinationId} still has backups or volume backups (${this.ids.join(", ")}), which Dokploy would delete with it, so it was kept. Remove them first, then the destination.`;
  }
}

/**
 * Remove each destination the test made, once the organization's backups
 * and volume backups show none that writes to it: Dokploy deletes those
 * with it, bypassing their own delete. Every failure is reported.
 */
const removeDestinations = (destinationIds: ReadonlyArray<string>) =>
  Effect.forEach(
    destinationIds,
    (destinationId) =>
      Effect.gen(function* () {
        const users = (yield* readInventory()).filter((row) => row.destinationId === destinationId);
        if (users.length > 0) {
          return yield* new DestinationInUse({ destinationId, ids: users.map((row) => row.id) });
        }
        yield* DestinationApi.remove(destinationId);
      }),
    { discard: true },
  );

test.provider(
  "dumps a Postgres on the server to a MinIO there, lists it, and reports a destination the server cannot reach as a failed run",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      const minio = remoteMinio.keys();
      const password = secret();
      const destinations: Array<string> = [];
      const withBackup = (destinationId: string) =>
        Effect.gen(function* () {
          const { pg } = yield* services(remote.serverId, minio, password);
          const backup = yield* Backup("PgNightly", {
            database: { postgresId: pg.postgresId },
            destinationId: Destination.lookup({ destinationId }).destinationId,
            schedule: "0 3 * * *",
            enabled: false,
          });
          return { pg, backup };
        });
      const settled = yield* Effect.exit(
        withLedger(
          "remote-backup",
          remote,
          stack.destroy(),
          Effect.gen(function* () {
            yield* stack.deploy(services(remote.serverId, minio, password));
            yield* remoteMinio.startBucket(minio);
            const reachable = yield* createDestination(
              "remote-destination",
              minio,
              remoteMinio.endpoint,
            );
            destinations.push(reachable);

            // The backup takes its server from the database and records it.
            const { pg, backup } = yield* stack.deploy(withBackup(reachable));
            expect(backup).toMatchObject({ serverId: remote.serverId, nodeId: remote.nodeId });
            expect((yield* stack.plan(withBackup(reachable))).resources.PgNightly?.action).toBe(
              "noop",
            );
            // No dump yet: the folder lists empty once the bucket lists from the server.
            expect(yield* listBackupFiles(backup)).toEqual([]);

            // The run dumps on the server and uploads to the MinIO there.
            const run = yield* runBackup(backup);
            expect(run.deploymentId).toEqual(expect.any(String));
            const folder = `${pg.appName}/${backup.prefix}/`;
            const objects = yield* listObjects(minio, remoteMinio.bucket, folder);
            expect(objects).toHaveLength(1);
            const dump = gunzipSync(yield* getObject(minio, remoteMinio.bucket, objects[0]!.key));
            // pg_dump's custom format, of the declared database.
            expect(dump.subarray(0, 5).toString("latin1")).toBe("PGDMP");
            expect(dump.toString("latin1").includes("CREATE DATABASE alchemy_test")).toBe(true);
            // Dokploy lists the folder from the server too.
            expect((yield* listBackupFiles(backup)).map((file) => file.name)).toEqual([
              objects[0]!.key.slice(folder.length),
            ]);

            // The MinIO answers, but holds no such bucket: Dokploy lists the
            // folder as empty, which is not reported as an empty folder.
            const missing = yield* createDestination(
              "missing-bucket-destination",
              minio,
              remoteMinio.endpoint,
              `${TEST_PREFIX}no-such-bucket-${randomBytes(4).toString("hex")}`,
            );
            destinations.push(missing);
            const { backup: bucketless } = yield* stack.deploy(withBackup(missing));
            // rclone exits with an error there, which Dokploy answers as a 400.
            expect(yield* failure(listBackupFiles(bucketless))).toMatchObject({
              _tag: "Dokploy.BackupListingUnconfirmed",
              serverId: remote.serverId,
              cause: {
                _tag: "Dokploy.RequestFailed",
                operation: "backup.listBackupFiles",
                reason: "BadRequest",
                description: expect.stringContaining("rclone failed on the server"),
              },
            });

            // Nothing listens on this port of the server's loopback: the run
            // fails there and is reported as failed, never as a success.
            const closed = yield* createDestination(
              "closed-destination",
              minio,
              remoteMinio.endpointAt(CLOSED_PORT),
            );
            destinations.push(closed);
            const { backup: unreachable } = yield* stack.deploy(withBackup(closed));
            expect(yield* failure(runBackup(unreachable))).toMatchObject({
              _tag: "Dokploy.BackupRunFailed",
              backupId: unreachable.backupId,
            });
            expect(yield* failure(listBackupFiles(unreachable))).toBeDefined();
          }),
          remoteMinio.composeVolumes(minio),
        ),
      );
      // Only once the backups are shown gone, so a destination's delete
      // never takes a backup with it.
      const cleaned = yield* Effect.exit(removeDestinations(destinations));
      if (Exit.isFailure(settled)) {
        return yield* Effect.failCause(
          Exit.isFailure(cleaned) ? Cause.combine(settled.cause, cleaned.cause) : settled.cause,
        );
      }
      return yield* cleaned;
    }),
  LIVE_TIMEOUT,
);
