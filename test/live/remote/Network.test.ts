import { randomUUID } from "node:crypto";
import { expect } from "@effect/vitest";
import * as Output from "alchemy/Output";
import { Effect } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NetworkApi from "../../../src/api/network.ts";
import { Compose } from "../../../src/Compose.ts";
import { Network } from "../../../src/Network.ts";
import { Project } from "../../../src/Project.ts";
import { cleanLedger, failure, liveTest, openLedger, TEST_PREFIX } from "../helpers.ts";
import { recordComposeCreate, type RemoteServer, settleFixture } from "../ledger.ts";
import { guardRemote } from "./fixtures.ts";

// Dokploy.Network on the remote test server and on the Dokploy host, with
// the same name on both. Each host is its own Docker, so they are two
// networks: a Compose on the server joins only the server's, and removing
// one leaves the other. The sweep removes test networks left on either.
// Dokploy's listing of a server's Docker networks leaves out drivers other
// than bridge and overlay, so a name the server has no row of is left to
// Docker there rather than refused before the create.

const { test } = liveTest();

const LIVE_TIMEOUT = { timeout: 900_000 };

/** A whoami that joins the external network `network`. */
const file = (network: string) =>
  [
    "services:",
    "  web:",
    "    image: traefik/whoami:v1.11",
    "    networks: [shared]",
    "networks:",
    "  shared:",
    "    external: true",
    `    name: ${network}`,
    "",
  ].join("\n");

/**
 * Run `body` with each Compose it creates recorded in a fixture ledger
 * as its create answers, with the server its row names and that server's
 * node, and count the creates sent. Then destroy the stack, whatever
 * `body` did, and clean up the ledger once the destroy succeeded.
 */
const withLedger = <A, E, R, R2>(
  name: string,
  remote: RemoteServer,
  destroy: Effect.Effect<unknown, unknown, R2>,
  body: (composeCreates: () => number) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const open = yield* openLedger(`${name}-${randomUUID().slice(0, 8)}`);
    const nodes = new Map([[remote.serverId, remote.nodeId]]);
    let creates = 0;
    const recording = <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
          if (procedure === "compose.create") creates++;
          const response = await globalThis.fetch(input, init);
          if (procedure === "compose.create") await recordComposeCreate(open, response, nodes);
          return response;
        }),
      );
    const ran = yield* Effect.exit(recording(body(() => creates)));
    const destroyed = yield* Effect.exit(recording(destroy));
    return yield* settleFixture(ran, destroyed, cleanLedger(open.path));
  });

interface Declared {
  /** Declare the network on the Dokploy host. */
  readonly local?: boolean;
  /** Declare the network of the same name on the server, and a Compose there that joins it. */
  readonly remote?: boolean;
  /** Declare a Compose on the server that joins a network on the Dokploy host only. */
  readonly stray?: boolean;
}

/**
 * The networks named `name` on the host and the server, and what uses them.
 * The host-only network is named `hostOnly`, so a run killed before its
 * destroy leaves a network the sweep removes.
 */
const program = (serverId: string, name: string, hostOnly: string, declared: Declared) =>
  Effect.gen(function* () {
    const project = yield* Project("NetworkProject", {
      name: `${TEST_PREFIX}remote-network-project`,
    });
    const rollout = { timeout: "3 minutes", settle: "3 seconds" } as const;
    const local = declared.local === true ? yield* Network("Local", { name }) : undefined;
    const remote =
      declared.remote === true ? yield* Network("Remote", { name, serverId }) : undefined;
    const web =
      remote === undefined
        ? undefined
        : yield* Compose("Web", {
            environmentId: project.defaultEnvironmentId,
            serverId,
            // Through the output, so a removal takes the Compose down first.
            composeFile: Output.map(remote.name, file),
            rollout,
          });
    if (declared.stray === true) {
      const hostNetwork = yield* Network("HostOnly", { name: hostOnly });
      yield* Compose("Stray", {
        environmentId: project.defaultEnvironmentId,
        serverId,
        composeFile: Output.map(hostNetwork.name, file),
        rollout,
      });
    }
    return { local, remote, web };
  });

/** The rows named `name` that `network.all` lists for `serverId`, the host's without one. */
const rowsNamed = (name: string, serverId?: string) =>
  Effect.map(NetworkApi.all(serverId), (rows) => rows.filter((row) => row.name === name));

test.provider(
  "one name on the host and the server is two networks, a Compose on the server never joins the host's, and removing one leaves the other",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      const { serverId, nodeId } = remote;
      const run = randomUUID().slice(0, 8);
      const name = `${TEST_PREFIX}net-${run}`;
      const hostOnly = `${TEST_PREFIX}net-host-${run}`;
      const deploy = (declared: Declared) =>
        stack.deploy(program(serverId, name, hostOnly, declared));
      yield* withLedger("remote-network", remote, stack.destroy(), (composeCreates) =>
        Effect.gen(function* () {
          // The same name on both hosts makes two networks.
          const both = yield* deploy({ local: true, remote: true });
          const local = both.local!;
          const onServer = both.remote!;
          expect(local).toMatchObject({ name, generatedName: false });
          expect(local.serverId).toBeUndefined();
          expect(onServer).toMatchObject({ name, generatedName: false, serverId, nodeId });
          expect(onServer.networkId).not.toBe(local.networkId);
          expect(onServer.dockerId).not.toBe(local.dockerId);
          expect(yield* rowsNamed(name)).toEqual([
            expect.objectContaining({ networkId: local.networkId, serverId: null }),
          ]);
          expect(yield* rowsNamed(name, serverId)).toEqual([
            expect.objectContaining({ networkId: onServer.networkId, serverId }),
          ]);
          // The Compose on the server joined the server's network only.
          const remoteDocker = yield* NetworkApi.inspect(onServer.networkId);
          const localDocker = yield* NetworkApi.inspect(local.networkId);
          expect(remoteDocker.Id).toBe(onServer.dockerId);
          expect(localDocker.Id).toBe(local.dockerId);
          const webContainers = both.web!.containers?.web ?? [];
          expect(webContainers).toHaveLength(1);
          expect(Object.keys(remoteDocker.Containers ?? {}).toSorted()).toEqual(
            webContainers.toSorted(),
          );
          expect(Object.keys(localDocker.Containers ?? {})).toHaveLength(0);
          expect(composeCreates()).toBe(1);

          // A Compose on the server that joins a network only the host has
          // is left to Docker there, which has no network by the name.
          const stray = yield* failure(deploy({ local: true, remote: true, stray: true }));
          expect(stray).toMatchObject({ _tag: "Dokploy.ComposeDeploymentFailed" });
          expect(composeCreates()).toBe(2);
          const [hostRow] = yield* rowsNamed(hostOnly);
          expect(hostRow).toBeDefined();
          const hostDocker = yield* NetworkApi.inspect(hostRow!.networkId);
          expect(Object.keys(hostDocker.Containers ?? {})).toHaveLength(0);

          // Removing the server's network leaves the host's of the same name.
          yield* deploy({ local: true });
          expect(yield* failure(NetworkApi.one(onServer.networkId))).toMatchObject({
            _tag: "Dokploy.NetworkNotFound",
          });
          expect(yield* rowsNamed(name, serverId)).toEqual([]);
          expect((yield* NetworkApi.inspect(local.networkId)).Id).toBe(local.dockerId);

          // Removing the host's network leaves the server's of the same name.
          const again = (yield* deploy({ local: true, remote: true })).remote!;
          expect(again).toMatchObject({ name, serverId, nodeId });
          yield* deploy({ remote: true });
          expect(yield* failure(NetworkApi.one(local.networkId))).toMatchObject({
            _tag: "Dokploy.NetworkNotFound",
          });
          expect(yield* rowsNamed(name)).toEqual([]);
          expect((yield* NetworkApi.inspect(again.networkId)).Id).toBe(again.dockerId);
        }),
      );
    }),
  LIVE_TIMEOUT,
);
