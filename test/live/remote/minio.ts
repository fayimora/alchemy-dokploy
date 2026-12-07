import { randomBytes } from "node:crypto";
import type { Input } from "alchemy/Input";
import { Effect, Redacted, Schedule } from "effect";
import { Compose } from "../../../src/Compose.ts";
import { TEST_PREFIX } from "../helpers.ts";
import { VOLUME_RUN_LABEL } from "../ledger.ts";
import { createBucket, type S3Keys } from "../s3.ts";

// A MinIO for remote live backup tests, deployed by the provider's own
// Compose on the remote test server, as test/live/minio.ts deploys one on
// the Dokploy server. A container there reaches it over the server's
// `dokploy-network` by an alias. Dokploy runs a backup's rclone in the
// server's own shell, outside any container (`backupVolume` in
// `utils/volume-backups/backup.ts`, Dokploy v0.31.4), so the destination
// reaches it on the server's loopback, at the port it is published on;
// the test reaches the same port through the remote tunnel.

/** The pinned image test/live/minio.ts runs. */
const MINIO_IMAGE =
  "pgsty/minio:RELEASE.2026-06-18T00-00-00Z@sha256:dacff8306a6e0a734518533992dbdcca26bc1ca47f77cf47cb9945725f92b29b";

/** MinIO's S3 port on the server's loopback, tunnelled to this host under the same number. */
export const REMOTE_S3_PORT = 33081;

const BUCKET = `${TEST_PREFIX}bucket`;

/** Made-up keys for one run, the alias a container reaches MinIO by, and the tunnelled port. */
const minioKeys = () => ({
  access: Redacted.make(`alchemy-test-${randomBytes(6).toString("hex")}`),
  secret: Redacted.make(randomBytes(18).toString("hex")),
  alias: `${TEST_PREFIX}minio-${randomBytes(4).toString("hex")}`,
  port: REMOTE_S3_PORT,
});

export type RemoteMinioKeys = ReturnType<typeof minioKeys>;

/** The file, with its data volume labelled for the run so a fixture ledger can remove it. */
const file = (alias: string, run: string) =>
  [
    "services:",
    "  minio:",
    `    image: ${MINIO_IMAGE}`,
    '    command: ["server", "/data"]',
    "    environment:",
    "      MINIO_ROOT_USER: ${MINIO_ROOT_USER}",
    "      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD}",
    "    ports:",
    `      - "127.0.0.1:${REMOTE_S3_PORT}:9000"`,
    "    volumes:",
    "      - data:/data",
    "    networks:",
    "      dokploy-network:",
    "        aliases:",
    `          - ${alias}`,
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "volumes:",
    "  data:",
    "    labels:",
    `      ${VOLUME_RUN_LABEL}: ${run}`,
    "",
  ].join("\n");

/**
 * The MinIO Compose `Minio` in `environmentId` on server `serverId`, its
 * data volume labelled with `run`.
 */
const Minio = (
  environmentId: Input<string>,
  keys: RemoteMinioKeys,
  serverId: string,
  run: string,
) =>
  Compose("Minio", {
    name: `${TEST_PREFIX}remote-minio`,
    environmentId,
    serverId,
    composeFile: file(keys.alias, run),
    env: { MINIO_ROOT_USER: keys.access, MINIO_ROOT_PASSWORD: keys.secret },
    rollout: { timeout: "3 minutes", settle: "3 seconds" },
  });

/** The endpoint a backup on the server uploads to: MinIO's port on the server's loopback. */
const endpointOf = (_keys: RemoteMinioKeys) => `http://127.0.0.1:${REMOTE_S3_PORT}`;

const live = async () => {
  const response = await fetch(`http://127.0.0.1:${REMOTE_S3_PORT}/minio/health/live`, {
    signal: AbortSignal.timeout(3_000),
  });
  if (response.status !== 200) throw new Error("not live");
};

/** Wait for MinIO's S3 port to answer through the tunnel, then create the bucket. */
const startBucket = (keys: S3Keys) =>
  Effect.gen(function* () {
    yield* Effect.tryPromise(live).pipe(
      Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
    );
    yield* createBucket(keys, BUCKET);
  });

/** What test/live/minio.ts exports, for a MinIO on the remote test server. */
export const remoteMinio = { BUCKET, minioKeys, Minio, endpointOf, startBucket };
