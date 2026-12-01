import { expect } from "@effect/vitest";
import * as Output from "alchemy/Output";
import { Effect, Schedule } from "effect";
import * as NetworkApi from "../../src/api/network.ts";
import { Compose } from "../../src/Compose.ts";
import { Network } from "../../src/Network.ts";
import { Project } from "../../src/Project.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

/** The port the probe publishes, reached through the tunnel. */
const PORT = 30081;

const external = (network: string) =>
  ["networks:", "  shared:", "    external: true", `    name: ${network}`, ""].join("\n");

/** whoami, on the shared network only. */
const pongFile = (network: string) =>
  [
    "services:",
    "  pong:",
    "    image: traefik/whoami:v1.11",
    "    environment:",
    `      WHOAMI_NAME: ${TEST_PREFIX}pong`,
    "    networks: [shared]",
    external(network),
  ].join("\n");

/**
 * Busybox that fetches `http://pong/` over the shared network every second
 * and serves the last answer on {@link PORT}, so the answer shows the two
 * Compose projects reach each other.
 */
const probeFile = (network: string) =>
  [
    "services:",
    "  probe:",
    "    image: busybox:1.37",
    `    command: ["sh", "-c", "mkdir -p /www; while true; do wget -qO /www/next http://pong/ && mv /www/next /www/index.html; sleep 1; done & exec httpd -f -p 80 -h /www"]`,
    "    ports:",
    `      - "${PORT}:80"`,
    "    networks: [shared]",
    external(network),
  ].join("\n");

/**
 * The project, the network and the two Compose services that use it. With
 * `name`, the network is left out and the files name it directly.
 */
const program = (input: { readonly name?: string; readonly attachable?: boolean } = {}) =>
  Effect.gen(function* () {
    const { name, attachable } = input;
    const project = yield* Project("NetworkProject", { name: `${TEST_PREFIX}network-project` });
    const network =
      name === undefined
        ? yield* Network("Shared", attachable === undefined ? {} : { attachable })
        : undefined;
    const file = (render: (name: string) => string) =>
      network === undefined ? render(name!) : Output.map(network.name, render);
    const rollout = { timeout: "3 minutes", settle: "3 seconds" } as const;
    const pong = yield* Compose("Pong", {
      environmentId: project.defaultEnvironmentId,
      composeFile: file(pongFile),
      rollout,
    });
    const probe = yield* Compose("Probe", {
      environmentId: project.defaultEnvironmentId,
      composeFile: file(probeFile),
      rollout,
    });
    return { network, pong, probe };
  });

/** What the probe serves, once it holds `text`, within a minute. */
const probeAnswers = (text: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.text();
  }).pipe(
    Effect.flatMap((body) => (body.includes(text) ? Effect.succeed(body) : Effect.fail(body))),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
  );

// The stack name, and so the generated network name, starts with the
// test's name.
test.provider(
  "alchemy-test network shared by two Compose services",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const created = yield* stack.deploy(program());
      const network = created.network!;
      expect(network.name.startsWith(TEST_PREFIX)).toBe(true);
      expect(network).toMatchObject({
        driver: "bridge",
        internal: false,
        attachable: true,
        ipv6: false,
        generatedName: true,
      });
      const docker = yield* NetworkApi.inspect(network.networkId);
      expect(docker).toEqual({
        Id: network.dockerId,
        Name: network.name,
        Driver: "bridge",
        Internal: false,
        Attachable: true,
        EnableIPv6: false,
        Containers: expect.any(Object),
      });
      // pong and probe, which carry this stack's marker, so the
      // replacement below goes ahead.
      expect(Object.keys(docker.Containers ?? {})).toHaveLength(2);
      expect(yield* probeAnswers(`Name: ${TEST_PREFIX}pong`)).toContain("Hostname");

      // A change replaces the network: the services move to the new one
      // before the old one goes.
      const replaced = yield* stack.deploy(program({ attachable: false }));
      const second = replaced.network!;
      expect(second).toMatchObject({ attachable: false, generatedName: true });
      expect(second.name).not.toBe(network.name);
      expect(yield* failure(NetworkApi.one(network.networkId))).toMatchObject({
        _tag: "Dokploy.NetworkNotFound",
      });
      // whoami's hostname is its container's short id: the probe reaches
      // the new pong container.
      const [pong] = replaced.pong.containers?.pong ?? [];
      expect(pong).not.toBe(created.pong.containers?.pong?.[0]);
      yield* probeAnswers(`Hostname: ${pong!.slice(0, 12)}`);

      // Without the network in the stack, the deploy removes it, which
      // Docker refuses while the Compose services use it.
      expect(yield* failure(stack.deploy(program({ name: second.name })))).toMatchObject({
        _tag: "Dokploy.NetworkInUse",
        networkId: second.networkId,
      });
      expect((yield* NetworkApi.one(second.networkId)).name).toBe(second.name);

      // Destroy removes the Compose services first, then the network.
      yield* stack.destroy();
      expect(yield* failure(NetworkApi.one(second.networkId))).toMatchObject({
        _tag: "Dokploy.NetworkNotFound",
      });
    }),
  { timeout: 900_000 },
);
