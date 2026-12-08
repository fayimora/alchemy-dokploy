import { randomBytes, randomUUID } from "node:crypto";
import type { Input } from "alchemy/Input";
import { Effect, Redacted, Schedule } from "effect";
import { Compose } from "../../../src/Compose.ts";
import { TEST_PREFIX } from "../helpers.ts";
import { VOLUME_RUN_LABEL } from "../ledger.ts";
import { BUCKET, MINIO_IMAGE } from "../minio.ts";
import { createBucket, type S3Keys } from "../s3.ts";

// A MinIO for remote live backup tests, deployed by the provider's own
// Compose on the remote test server, as test/live/minio.ts deploys one on
// the Dokploy server. A container there reaches it over the server's
// `dokploy-network` by an alias. Dokploy runs a backup's or a volume
// backup's rclone in the server's own shell over SSH, outside any
// container, where no alias on `dokploy-network` resolves (`backupVolume`
// in `utils/volume-backups/backup.ts`, Dokploy v0.31.4), so rclone reaches
// MinIO at its port published on the server's loopback, and only there.
// The test reaches the same port through the remote tunnel.

/** MinIO's S3 port, published on the remote server's loopback and tunnelled to this host. */
const PORT = 33081;

/**
 * Made-up keys for one run, the alias a container reaches MinIO by, the
 * tunnel port, and the run label of MinIO's data volume: `run` when given,
 * so a test that labels all its volumes with one run can share it.
 */
const keys = (run: string = randomUUID()) => ({
  access: Redacted.make(`alchemy-test-${randomBytes(6).toString("hex")}`),
  secret: Redacted.make(randomBytes(18).toString("hex")),
  alias: `${TEST_PREFIX}minio-${randomBytes(4).toString("hex")}`,
  port: PORT,
  run,
});

export type RemoteMinioKeys = ReturnType<typeof keys>;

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
    `      - "127.0.0.1:${PORT}:9000"`,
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

/** The endpoint rclone on the remote server reaches a port of its own loopback at. */
const endpointAt = (port: number) => `http://127.0.0.1:${port}`;

const live = async () => {
  const response = await fetch(`${endpointAt(PORT)}/minio/health/live`, {
    signal: AbortSignal.timeout(3_000),
  });
  if (response.status !== 200) throw new Error("not live");
};

export const remoteMinio = {
  bucket: BUCKET,
  port: PORT,
  keys,
  /** The MinIO Compose `Minio` on `serverId`, in `environmentId`, its data volume labelled with the keys' run. */
  Minio: (environmentId: Input<string>, serverId: Input<string>, minio: RemoteMinioKeys) =>
    Compose("Minio", {
      name: `${TEST_PREFIX}remote-minio`,
      environmentId,
      serverId,
      composeFile: file(minio.alias, minio.run),
      env: { MINIO_ROOT_USER: minio.access, MINIO_ROOT_PASSWORD: minio.secret },
      rollout: { timeout: "3 minutes", settle: "3 seconds" },
    }),
  /** The named volumes the ledger records for the Compose, with their run label. */
  composeVolumes: (minio: RemoteMinioKeys) => ({ keys: ["data"], run: minio.run }),
  /** The endpoint rclone on the remote server reaches MinIO at. */
  endpoint: endpointAt(PORT),
  /** Wait for MinIO's S3 port to answer through the tunnel, then create the bucket. */
  startBucket: (minio: S3Keys) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(live).pipe(
        Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
      );
      yield* createBucket({ ...minio, port: PORT }, BUCKET);
    }),
};
