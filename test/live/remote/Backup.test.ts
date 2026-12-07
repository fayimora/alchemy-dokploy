import { randomBytes, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as DestinationApi from "../../../src/api/destination.ts";
import { Compose } from "../../../src/Compose.ts";
import { Destination } from "../../../src/Destination.ts";
import { Backup, listBackupFiles, runBackup } from "../../../src/index.ts";
import { Postgres } from "../../../src/Postgres.ts";
import { Project } from "../../../src/Project.ts";
import { cleanLedger, failure, liveTest, openLedger, TEST_PREFIX } from "../helpers.ts";
import {
  recordComposeCreate,
  recordCreate,
  type RemoteServer,
  settleFixture,
  VOLUME_RUN_LABEL,
} from "../ledger.ts";
import { BUCKET } from "../minio.ts";
import { createBucket, getObject, listObjects, REGION } from "../s3.ts";
import { guardRemote } from "./fixtures.ts";

// Dokploy.Backup of a Postgres on the remote test server. Dokploy runs the
// dump and the upload on that server's host shell, so the destination is a
// MinIO on the same server, at its published port on the server's loopback,
// which also answers at 127.0.0.1:33081 here through the remote tunnel.

const { test } = liveTest();

const LIVE_TIMEOUT = { timeout: 900_000 };

/** MinIO's S3 port, published on the remote server and tunnelled to this host. */
const S3_PORT = 33081;

/** A loopback port on the remote server nothing listens on. */
const CLOSED_PORT = 9;

/** The value of {@link VOLUME_RUN_LABEL} on MinIO's data volume. */
const RUN = randomUUID();

const MINIO_IMAGE =
  "pgsty/minio:RELEASE.2026-06-18T00-00-00Z@sha256:dacff8306a6e0a734518533992dbdcca26bc1ca47f77cf47cb9945725f92b29b";

const minioFile = [
  "services:",
  "  minio:",
  `    image: ${MINIO_IMAGE}`,
  '    command: ["server", "/data"]',
  "    environment:",
  "      MINIO_ROOT_USER: ${MINIO_ROOT_USER}",
  "      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD}",
  "    ports:",
  `      - "${S3_PORT}:9000"`,
  "    volumes:",
  "      - data:/data",
  "volumes:",
  "  data:",
  "    labels:",
  `      ${VOLUME_RUN_LABEL}: ${RUN}`,
  "",
].join("\n");

const secret = () => Redacted.make(randomBytes(18).toString("hex"));

/** The Postgres and the MinIO on `serverId`. */
const services = (
  serverId: string,
  keys: { access: Redacted.Redacted<string>; secret: Redacted.Redacted<string> },
  password: Redacted.Redacted<string>,
) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteBackupProject", {
      name: `${TEST_PREFIX}remote-backup`,
    });
    const environmentId = project.defaultEnvironmentId;
    const minio = yield* Compose("Minio", {
      name: `${TEST_PREFIX}remote-minio`,
      environmentId,
      serverId,
      composeFile: minioFile,
      env: { MINIO_ROOT_USER: keys.access, MINIO_ROOT_PASSWORD: keys.secret },
      rollout: { timeout: "3 minutes", settle: "3 seconds" },
    });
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
    return { minio, pg };
  });

/**
 * Run `body` with the Compose and the database it creates recorded in a
 * fixture ledger as their creates answer, then destroy the stack, whatever
 * `body` did, and clean the ledger only once that destroy succeeded.
 * The stack's backups go with its destroy, before their database.
 */
const withLedger = <A, E, R, R2>(
  remote: RemoteServer,
  destroy: Effect.Effect<unknown, unknown, R2>,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const open = yield* openLedger(`remote-backup-${randomUUID().slice(0, 8)}`);
    const nodes = new Map([[remote.serverId, remote.nodeId]]);
    const recording = <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
          const response = await globalThis.fetch(input, init);
          if (procedure === "compose.create") {
            await recordComposeCreate(open, response, nodes, { keys: ["data"], run: RUN });
          }
          if (procedure === "postgres.create")
            await recordCreate(open, "postgres", response, nodes);
          return response;
        }),
      );
    const ran = yield* Effect.exit(recording(body));
    const destroyed = yield* Effect.exit(recording(destroy));
    return yield* settleFixture(ran, destroyed, cleanLedger(open.path));
  });

/** A MinIO destination at `port` on the loopback of the host that runs rclone. */
const createDestination = (
  name: string,
  keys: { access: Redacted.Redacted<string>; secret: Redacted.Redacted<string> },
  port: number,
) =>
  Effect.map(
    DestinationApi.create({
      name: `${TEST_PREFIX}${name}`,
      provider: "Minio",
      accessKey: keys.access,
      secretAccessKey: keys.secret,
      bucket: BUCKET,
      region: REGION,
      endpoint: `http://127.0.0.1:${port}`,
    }),
    (made) => made.destinationId,
  );

test.provider(
  "dumps a Postgres on the server to a MinIO there, lists it, and reports a destination the server cannot reach as a failed run",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      const keys = {
        access: Redacted.make(`alchemy-test-${randomBytes(6).toString("hex")}`),
        secret: secret(),
      };
      const s3 = { ...keys, port: S3_PORT };
      const password = secret();
      const destinations: Array<string> = [];
      const withBackup = (destinationId: string) =>
        Effect.gen(function* () {
          const { pg } = yield* services(remote.serverId, keys, password);
          const backup = yield* Backup("PgNightly", {
            database: { postgresId: pg.postgresId },
            destinationId: Destination.lookup({ destinationId }).destinationId,
            schedule: "0 3 * * *",
            enabled: false,
          });
          return { pg, backup };
        });
      yield* withLedger(
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          yield* stack.deploy(services(remote.serverId, keys, password));
          yield* createBucket(s3, BUCKET).pipe(
            Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
          );
          const reachable = yield* createDestination("remote-destination", keys, S3_PORT);
          destinations.push(reachable);

          // The backup takes its server from the database and records it.
          const { pg, backup } = yield* stack.deploy(withBackup(reachable));
          expect(backup).toMatchObject({ serverId: remote.serverId, nodeId: remote.nodeId });
          expect((yield* stack.plan(withBackup(reachable))).resources.PgNightly?.action).toBe(
            "noop",
          );

          // The run dumps on the server and uploads to the MinIO there.
          const run = yield* runBackup(backup);
          expect(run.deploymentId).toEqual(expect.any(String));
          const folder = `${pg.appName}/${backup.prefix}/`;
          const objects = yield* listObjects(s3, BUCKET, folder);
          expect(objects).toHaveLength(1);
          const dump = gunzipSync(yield* getObject(s3, BUCKET, objects[0]!.key));
          expect(dump.subarray(0, 5).toString("latin1")).toBe("PGDMP");
          // Dokploy lists the folder from the server too.
          expect((yield* listBackupFiles(backup)).map((file) => file.name)).toEqual([
            objects[0]!.key.slice(folder.length),
          ]);

          // Nothing listens on this port of the server's loopback: the run
          // fails there and is reported as failed, never as a success.
          const closed = yield* createDestination("closed-destination", keys, CLOSED_PORT);
          destinations.push(closed);
          const { backup: unreachable } = yield* stack.deploy(withBackup(closed));
          expect(yield* failure(runBackup(unreachable))).toMatchObject({
            _tag: "Dokploy.BackupRunFailed",
            backupId: unreachable.backupId,
          });
          expect(yield* failure(listBackupFiles(unreachable))).toBeDefined();

          yield* stack.destroy();
        }),
      ).pipe(
        Effect.ensuring(
          Effect.forEach(destinations, (id) => Effect.ignore(DestinationApi.remove(id))),
        ),
      );
    }),
  LIVE_TIMEOUT,
);
