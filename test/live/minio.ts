import { randomBytes } from "node:crypto";
import type { Input } from "alchemy/Input";
import { Effect, Redacted, Schedule } from "effect";
import { Compose } from "../../src/Compose.ts";
import { TEST_PREFIX } from "./helpers.ts";
import { createBucket, S3_PORT, type S3Keys } from "./s3.ts";

// A MinIO for live backup tests, deployed by the provider's own Compose on
// the Dokploy server. Dokploy reaches it over `dokploy-network` by an
// alias; the test reaches it through its published port.

/**
 * MinIO's own images are no longer pullable from Docker Hub or Quay; this
 * is the community-maintained build of MinIO from Pigsty, pinned by digest.
 */
export const MINIO_IMAGE =
  "pgsty/minio:RELEASE.2026-06-18T00-00-00Z@sha256:dacff8306a6e0a734518533992dbdcca26bc1ca47f77cf47cb9945725f92b29b";

export const BUCKET = `${TEST_PREFIX}bucket`;

/** Made-up keys for one run, and the alias Dokploy reaches MinIO by. */
export const minioKeys = () => ({
  access: Redacted.make(`alchemy-test-${randomBytes(6).toString("hex")}`),
  secret: Redacted.make(randomBytes(18).toString("hex")),
  alias: `${TEST_PREFIX}minio-${randomBytes(4).toString("hex")}`,
});

export type MinioKeys = ReturnType<typeof minioKeys>;

const file = (alias: string) =>
  [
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
    "    networks:",
    "      dokploy-network:",
    "        aliases:",
    `          - ${alias}`,
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "volumes:",
    "  data: {}",
    "",
  ].join("\n");

/** The MinIO Compose `Minio` in `environmentId`. */
export const Minio = (environmentId: Input<string>, keys: MinioKeys) =>
  Compose("Minio", {
    name: `${TEST_PREFIX}minio`,
    environmentId,
    composeFile: file(keys.alias),
    env: { MINIO_ROOT_USER: keys.access, MINIO_ROOT_PASSWORD: keys.secret },
    rollout: { timeout: "3 minutes", settle: "3 seconds" },
  });

/** The endpoint Dokploy reaches MinIO at. */
export const endpointOf = (keys: MinioKeys) => `http://${keys.alias}:9000`;

const live = async () => {
  const response = await fetch(`http://127.0.0.1:${S3_PORT}/minio/health/live`, {
    signal: AbortSignal.timeout(3_000),
  });
  if (response.status !== 200) throw new Error("not live");
};

/** Wait for MinIO's S3 port to answer, then create {@link BUCKET}. */
export const startBucket = (keys: S3Keys) =>
  Effect.gen(function* () {
    yield* Effect.tryPromise(live).pipe(
      Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
    );
    yield* createBucket(keys, BUCKET);
  });
