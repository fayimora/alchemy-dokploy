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
// the Dokploy server. Dokploy runs rclone on that server's host shell over
// SSH, where no alias on `dokploy-network` resolves, so rclone reaches
// MinIO at its port published on the server's loopback, and only there.
// The test reaches the same port through the remote tunnel.

/** MinIO's S3 port, published on the remote server's loopback and tunnelled to this host. */
const PORT = 33081;

/** Made-up keys for one run, the tunnel port, and the run label of MinIO's data volume. */
const keys = () => ({
  access: Redacted.make(`alchemy-test-${randomBytes(6).toString("hex")}`),
  secret: Redacted.make(randomBytes(18).toString("hex")),
  port: PORT,
  run: randomUUID(),
});

export type RemoteMinioKeys = ReturnType<typeof keys>;

const file = (run: string) =>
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
  /** The MinIO Compose `Minio` on `serverId`, in `environmentId`. */
  Minio: (environmentId: Input<string>, serverId: Input<string>, minio: RemoteMinioKeys) =>
    Compose("Minio", {
      name: `${TEST_PREFIX}remote-minio`,
      environmentId,
      serverId,
      composeFile: file(minio.run),
      env: { MINIO_ROOT_USER: minio.access, MINIO_ROOT_PASSWORD: minio.secret },
      rollout: { timeout: "3 minutes", settle: "3 seconds" },
    }),
  /** The named volumes the ledger records for the Compose, with their run label. */
  composeVolumes: (minio: RemoteMinioKeys) => ({ keys: ["data"], run: minio.run }),
  /** The endpoint rclone on the remote server reaches MinIO at. */
  endpoint: endpointAt(PORT),
  endpointAt,
  /** Wait for MinIO's S3 port to answer through the tunnel, then create the bucket. */
  startBucket: (minio: S3Keys) =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(live).pipe(
        Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
      );
      yield* createBucket({ ...minio, port: PORT }, BUCKET);
    }),
};
