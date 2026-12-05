import { execFileSync } from "node:child_process";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as DockerApi from "../../../src/api/docker.ts";
import { apiClients } from "../../../src/Providers.ts";
import { assertRemoteTarget, TestTargetRefused } from "../../guard.ts";
import { liveTest } from "../helpers.ts";
import { whileSshBlocked } from "./sshBlock.ts";

// The Docker readers against the remote test server, through the test
// instance. The server holds what its setup left: the Traefik container
// `dokploy-traefik`, the overlay network `dokploy-network` and a one-node
// Swarm whose node id the remote record holds. A test that blocks the
// panel's SSH to the server runs only with DOKPLOY_TEST_REMOTE_DISRUPTIVE=1.

const { test } = liveTest({ providers: apiClients() });

const DISRUPTIVE = process.env.DOKPLOY_TEST_REMOTE_DISRUPTIVE === "1";

/** The remote test server as the remote guard checks it, as a placement. */
const remotePlacement = Effect.gen(function* () {
  const config = yield* yield* Credentials;
  const remote = yield* Effect.tryPromise({
    try: () => assertRemoteTarget({ url: config.url, apiKey: Redacted.value(config.apiKey) }),
    catch: (cause) =>
      cause instanceof TestTargetRefused
        ? cause
        : new TestTargetRefused({ message: "The remote target check could not run." }),
  });
  return { remote, placement: DockerApi.onServer(remote.serverId, remote.nodeId) };
});

/** A name no workload has: nothing on either Docker answers to it. */
const UNUSED = "alchemy-test-placement-none";

test.provider("reads the remote server's own Docker, not the Dokploy host's", () =>
  Effect.gen(function* () {
    const { remote, placement } = yield* remotePlacement;
    // Setup started Traefik as a plain container on the server.
    const containers = yield* DockerApi.serverContainers(placement);
    expect(DockerApi.listingWitnessed(placement, containers)).toBe(true);
    expect(containers.some(DockerApi.isDokployContainer)).toBe(false);
    // The host's listing has the panel and not the server's Traefik.
    const local = yield* DockerApi.serverContainers(DockerApi.LOCAL);
    expect(DockerApi.listingWitnessed(DockerApi.LOCAL, local)).toBe(true);
    // The server's one Swarm node is the recorded one, and not the host's.
    const nodes = yield* DockerApi.clusterNodes(placement);
    expect(nodes.map((node) => node.id)).toEqual([remote.nodeId]);
    const localNodes = yield* DockerApi.nodes(DockerApi.LOCAL);
    expect(localNodes?.map((node) => node.id)).not.toContain(remote.nodeId);
    // The overlay network setup made is the server's, with its own id.
    const network = yield* DockerApi.defaultNetworkId(placement);
    const localNetwork = yield* DockerApi.defaultNetworkId(DockerApi.LOCAL);
    // Each must be read, since a failed read answers no id at all.
    expect(network).toMatch(/^\w+$/);
    expect(localNetwork).toMatch(/^\w+$/);
    expect(network).not.toBe(localNetwork);
    // The listing of a server with no workload holds no service, and the
    // bracketed proof finds a name absent.
    expect(yield* DockerApi.listServices(placement)).toEqual([]);
    const resolved = yield* DockerApi.resolveService(
      { applicationId: "none", appName: UNUSED, neverDeployed: false },
      placement,
    );
    expect(resolved._tag).toBe("Absent");
  }),
);

test.provider.skipIf(!DISRUPTIVE)(
  "reads nothing as absent while the panel cannot reach the server over SSH",
  () =>
    Effect.gen(function* () {
      const { placement } = yield* remotePlacement;
      const blockScript = new URL("../../../infra/remote-block.sh", import.meta.url).pathname;
      yield* whileSshBlocked(
        (action) => execFileSync(blockScript, [action], { stdio: "inherit" }),
        Effect.gen(function* () {
          const resolved = yield* DockerApi.resolveService(
            { applicationId: "none", appName: UNUSED, neverDeployed: false },
            placement,
          );
          expect(resolved._tag).toBe("Unverifiable");
          const containers = yield* DockerApi.serverContainers(placement);
          expect(DockerApi.listingWitnessed(placement, containers)).toBe(false);
          const nodes = yield* Effect.exit(DockerApi.clusterNodes(placement));
          expect(nodes._tag).toBe("Failure");
        }),
      );
    }),
  { timeout: 600_000 },
);
