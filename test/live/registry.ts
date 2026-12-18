import { randomBytes } from "node:crypto";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import * as DokployRegistry from "@distilled.cloud/dokploy/registry";
import type { Input } from "alchemy/Input";
import { Effect, Redacted, Schedule, Schema } from "effect";
import { mutation, whenNotFound } from "../../src/api/operation.ts";
import { RegistryNotFound, RegistryRow } from "../../src/api/registry.ts";
import { Compose } from "../../src/Compose.ts";
import { TEST_PREFIX } from "./helpers.ts";

// A private registry for live tests: `registry:2` with basic auth,
// deployed by the provider's own Compose on the Dokploy server and
// published on 30081. Dokploy's Docker daemon reaches it as
// `127.0.0.1:30081`, and so does the test, through the tunnel. Registry
// rows are made and removed here through the API, since the provider only
// looks them up.

const REGISTRY_IMAGE =
  "registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
/** Writes the bcrypt htpasswd file the registry reads, then keeps running. */
const HTPASSWD_IMAGE =
  "httpd:2.4-alpine@sha256:32bd0639bcc4917ef1fd9363a1d9dd2dd9c498565118b062a10d51e43a5c3a24";

export const REGISTRY_PORT = 30081;
/** The registry's host as Dokploy's Docker daemon and the test reach it. */
export const REGISTRY_URL = `127.0.0.1:${REGISTRY_PORT}`;
export const REGISTRY_USER = `${TEST_PREFIX}user`;

/** A made-up password for one run. */
export const registryPassword = () => Redacted.make(`canary-${randomBytes(12).toString("hex")}`);

// Both services keep running, as the Compose rollout requires: the auth
// one serves the healthcheck the registry waits for.
const file = [
  "services:",
  "  auth:",
  `    image: ${HTPASSWD_IMAGE}`,
  '    entrypoint: ["sh", "-c", "htpasswd -Bbn $$REGISTRY_USER $$REGISTRY_PASSWORD > /auth/htpasswd && exec httpd-foreground"]',
  "    environment:",
  `      REGISTRY_USER: ${REGISTRY_USER}`,
  "      REGISTRY_PASSWORD: ${REGISTRY_PASSWORD}",
  "    healthcheck:",
  '      test: ["CMD", "test", "-s", "/auth/htpasswd"]',
  "      interval: 2s",
  "      retries: 30",
  "    volumes:",
  "      - auth:/auth",
  "  registry:",
  `    image: ${REGISTRY_IMAGE}`,
  "    depends_on:",
  "      auth:",
  "        condition: service_healthy",
  "    environment:",
  "      REGISTRY_AUTH: htpasswd",
  `      REGISTRY_AUTH_HTPASSWD_REALM: ${TEST_PREFIX}registry`,
  "      REGISTRY_AUTH_HTPASSWD_PATH: /auth/htpasswd",
  "    ports:",
  `      - "${REGISTRY_PORT}:5000"`,
  "    volumes:",
  "      - auth:/auth:ro",
  "      - data:/var/lib/registry",
  "volumes:",
  "  auth: {}",
  "  data: {}",
  "",
].join("\n");

/** The registry Compose `Registry` in `environmentId`. Destroy keeps its volumes. */
export const RegistryService = (
  environmentId: Input<string>,
  password: Redacted.Redacted<string>,
) =>
  Compose("Registry", {
    name: `${TEST_PREFIX}registry`,
    environmentId,
    composeFile: file,
    env: { REGISTRY_PASSWORD: password },
    rollout: { timeout: "3 minutes", settle: "3 seconds" },
  });

/**
 * One request to the registry's HTTP API (`/v2/<path>`), with basic auth
 * when a password is given. Only the status and the body are read.
 */
export const registryRequest = (path: string, init: RegistryRequestInit = {}) =>
  Effect.tryPromise(() => send(path, init));

export interface RegistryRequestInit {
  readonly password?: Redacted.Redacted<string>;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array<ArrayBuffer>;
}

const send = async (path: string, init: RegistryRequestInit) => {
  const auth: Record<string, string> =
    init.password === undefined
      ? {}
      : {
          authorization: `Basic ${Buffer.from(`${REGISTRY_USER}:${Redacted.value(init.password)}`).toString("base64")}`,
        };
  const response = await fetch(`http://${REGISTRY_URL}/v2/${path}`, {
    method: init.method ?? "GET",
    headers: { ...auth, ...init.headers },
    ...(init.body === undefined ? {} : { body: init.body }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
};

/** Wait up to 90 seconds for the registry to answer an authenticated request. */
export const awaitRegistry = (password: Redacted.Redacted<string>) =>
  registryRequest("", { password }).pipe(
    Effect.filterOrFail((answer) => answer.status === 200),
    Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
  );

/**
 * Create a registry row for the fixture. Dokploy logs the server in to the
 * registry first and stores nothing when that fails. The answer carries the
 * password, which is dropped while decoding. Sent once.
 */
export const createRegistryRow = (
  password: Redacted.Redacted<string>,
  imagePrefix: string | null = null,
) =>
  DokployRegistry.createRegistry({
    registryName: `${TEST_PREFIX}registry-${randomBytes(4).toString("hex")}`,
    username: REGISTRY_USER,
    password,
    registryUrl: REGISTRY_URL,
    registryType: "cloud",
    imagePrefix,
  }).pipe(mutation("registry.create", RegistryRow));

/**
 * Remove a registry row; one already gone counts as removed. Dokploy logs
 * the server out of the registry's host after the delete. Sent once.
 */
export const removeRegistryRow = (registryId: string) =>
  DokployRegistry.deleteRegistry({ registryId }).pipe(
    mutation(
      "registry.remove",
      Schema.Struct({ registryId: Schema.String }),
      whenNotFound(/^Registry not found$/, () => new RegistryNotFound({ registryId })),
    ),
    Effect.asVoid,
    Effect.catchTag("Dokploy.RegistryNotFound", () => Effect.void),
  );

/** Remove the Compose's named volumes, which its destroy keeps, retrying while a container holds them. */
export const removeRegistryVolumes = (volumes: ReadonlyArray<string>) =>
  Effect.forEach(volumes, (volumeName) =>
    DokployDockerVolume.removeDockerVolume({ volumeName }).pipe(
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
      Effect.ignore,
    ),
  );
