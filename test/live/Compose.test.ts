import { randomUUID } from "node:crypto";
import { request } from "node:http";
import * as DokployDocker from "@distilled.cloud/dokploy/docker";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import * as ComposeApi from "../../src/api/compose.ts";
import * as DockerApi from "../../src/api/docker.ts";
import { Compose, type ComposeAttributes, type ComposeProps } from "../../src/Compose.ts";
import { Project } from "../../src/Project.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const NAME = `${TEST_PREFIX}compose`;
/** Traefik on the test instance, through the tunnel. */
const TRAEFIK = { host: "127.0.0.1", port: 13080 };

/** Writes a file to its volume, then sleeps and stops at once on SIGTERM. */
const BOX = `["sh", "-c", "echo kept > /data/kept; trap 'exit 0' TERM; sleep 86400 & wait"]`;

const file = (webName: string, boxImage = "busybox:1.37") =>
  [
    "services:",
    "  web:",
    "    image: traefik/whoami:v1.11",
    "    environment:",
    `      WHOAMI_NAME: ${webName}`,
    "  box:",
    `    image: ${boxImage}`,
    `    command: ${BOX}`,
    "    environment:",
    "      SECRET: ${SECRET:-unset}",
    "      MARK: ${MARK:-unset}",
    "    volumes:",
    "      - data:/data",
    "volumes:",
    "  data: {}",
    "",
  ].join("\n");

/** The Compose `Web` in the default environment of the stack's project. */
const web = (host: string, change: Partial<ComposeProps> = {}) =>
  Effect.gen(function* () {
    const project = yield* Project("ComposeProject", { name: `${TEST_PREFIX}compose-project` });
    return yield* Compose("Web", {
      name: NAME,
      environmentId: project.defaultEnvironmentId,
      composeFile: file("first"),
      env: { SECRET: Redacted.make("one"), MARK: "one" },
      domains: { main: { service: "web", host, port: 80 } },
      rollout: { timeout: "3 minutes", settle: "3 seconds" },
      ...change,
    });
  });

/** The `Name:` line whoami prints for GET / with `host`, -1 as status when Traefik is unreachable. */
const traefikGet = (host: string) =>
  Effect.promise(
    () =>
      new Promise<{ readonly status: number; readonly name: string | undefined }>((resolve) => {
        const sent = request(
          { ...TRAEFIK, path: "/", headers: { host }, agent: false, timeout: 5_000 },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("end", () => {
              const line = body.split("\n").find((item) => item.startsWith("Name: "));
              resolve({ status: response.statusCode ?? 0, name: line?.slice(6).trim() });
            });
          },
        );
        sent.on("timeout", () => sent.destroy());
        sent.on("error", () => resolve({ status: -1, name: undefined }));
        sent.end();
      }),
  );

/** Wait until Traefik routes `host` to a whoami named `name`, when the tunnel reaches Traefik. */
const expectRoute = (host: string, name: string) =>
  Effect.gen(function* () {
    if ((yield* traefikGet(host)).status === -1) return;
    let answer = yield* traefikGet(host);
    for (let tries = 0; tries < 30 && answer.name !== name; tries++) {
      yield* Effect.sleep("1 second");
      answer = yield* traefikGet(host);
    }
    expect(answer).toEqual({ status: 200, name });
  });

const containersOf = (attributes: ComposeAttributes) => attributes.containers ?? {};

/**
 * Whether the container's env holds `entry` after interpolation, read with
 * `docker inspect`. Only the answer is kept: the env holds the secret too.
 */
const containerEnvHas = (containerId: string, entry: string) =>
  Effect.map(DokployDocker.getDockerConfig({ containerId }), (inspect: any) => {
    const env: unknown = inspect?.Config?.Env;
    return Array.isArray(env) && env.includes(entry);
  });

test.provider(
  "creates, updates one service, recreates all on an env change, recovers a failed deploy and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const host = `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;
      let appName: string | undefined;
      yield* Effect.gen(function* () {
        const created = yield* stack.deploy(web(host));
        appName = created.appName;
        expect(created).toMatchObject({
          services: ["web", "box"],
          volumes: [`${created.appName}_data`],
        });
        expect(created.domains.main).toMatchObject({ service: "web", host, port: 80 });
        expect(containersOf(created).web).toHaveLength(1);
        expect(containersOf(created).box).toHaveLength(1);
        yield* expectRoute(host, "first");

        // Only web's config changes, so box keeps its container.
        const updated = yield* stack.deploy(web(host, { composeFile: file("second") }));
        expect(updated.revisions.box).toBe(created.revisions.box);
        expect(containersOf(updated).box).toEqual(containersOf(created).box);
        expect(containersOf(updated).web).not.toEqual(containersOf(created).web);
        yield* expectRoute(host, "second");

        // An env change gives every service a new revision and container,
        // and the new containers run with the new env.
        const env = { SECRET: Redacted.make("two"), MARK: "two" };
        const rotated = yield* stack.deploy(web(host, { composeFile: file("second"), env }));
        expect(containersOf(rotated).web).not.toEqual(containersOf(updated).web);
        expect(containersOf(rotated).box).not.toEqual(containersOf(updated).box);
        expect(yield* containerEnvHas(containersOf(rotated).box![0]!, "MARK=two")).toBe(true);

        // A missing image fails the deploy; the corrected file deploys.
        const missing = file("second", "busybox:alchemy-test-no-such-tag");
        const error = yield* failure(stack.deploy(web(host, { composeFile: missing, env })));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeDeploymentFailed",
          reason: "deployment-error",
        });
        const recovered = yield* stack.deploy(web(host, { composeFile: file("third"), env }));
        expect(recovered.pendingRevisions).toBeUndefined();
        expect(containersOf(recovered).web).toHaveLength(1);
        yield* expectRoute(host, "third");

        yield* stack.destroy();
        expect(yield* failure(ComposeApi.one(created.composeId))).toMatchObject({
          _tag: "Dokploy.ComposeNotFound",
        });
        const left = yield* DockerApi.serverContainers(DockerApi.LOCAL);
        expect(left.some(DockerApi.isDokployContainer)).toBe(true);
        expect(left.some((container) => container.name.startsWith(`${created.appName}-`))).toBe(
          false,
        );
        // Dokploy keeps the named volume, and the file box wrote to it. Listing
        // its files would make a missing volume, so it is inspected first.
        const volume = yield* DokployDockerVolume.getDockerVolumeConfig({
          volumeName: `${created.appName}_data`,
        });
        expect(volume).toMatchObject({ Name: `${created.appName}_data` });
        const files = yield* DokployDockerVolume.listDockerVolumeFiles({
          volumeName: `${created.appName}_data`,
          path: "/",
        });
        expect(JSON.stringify(files)).toContain("kept");
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            if (appName !== undefined) {
              yield* DokployDockerVolume.removeDockerVolume({ volumeName: `${appName}_data` }).pipe(
                Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
                Effect.orDie,
              );
            }
          }),
        ),
      );
    }),
  { timeout: 900_000 },
);
