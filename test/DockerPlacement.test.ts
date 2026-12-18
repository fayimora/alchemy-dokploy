import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import * as DockerApi from "../src/api/docker.ts";
import {
  fakeDocker,
  HOST,
  hostDaemon,
  PANEL_CONTAINER,
  PANEL_SERVICE,
  serverDaemon,
  serviceBody,
  TRAEFIK,
  type Daemon,
} from "./fakeDocker.ts";

// Docker reads by placement: the Dokploy host, or a remote server that
// Dokploy reads over SSH. The same name can be a different object on each,
// and an unreachable server answers every listing empty.

const SERVER = "srv-1";
const NODE = "node-remote";
const remote = DockerApi.onServer(SERVER, NODE);
const APP = "alchemy-test-place-k3v9qa";
const OWNER = "app-1";

const run = <A, E>(
  fake: ReturnType<typeof fakeDocker>,
  effect: Effect.Effect<A, E, DokployOpContext>,
) => Effect.provide(effect, fake.layer);

const resolve = (
  daemons: Record<string, Daemon>,
  placement: DockerApi.Placement,
  query: Partial<DockerApi.ServiceQuery> = {},
) => {
  const fake = fakeDocker(daemons);
  return run(
    fake,
    DockerApi.resolveService(
      { applicationId: OWNER, appName: APP, neverDeployed: false, ...query },
      placement,
    ),
  );
};

/** The Dokploy host and the server, each with a service named {@link APP} of its own. */
const both = () => ({
  [HOST]: hostDaemon({
    objects: { [APP]: serviceBody("hostsvc00000000000000000000", APP, OWNER) },
    services: [PANEL_SERVICE, { ID: "hostsvc00000", Name: APP }],
  }),
  [SERVER]: serverDaemon({
    objects: { [APP]: serviceBody("remotesvc0000000000000000", APP, OWNER) },
    services: [{ ID: "remotesvc000", Name: APP }],
  }),
});

describe("placement", () => {
  it.effect("sends no serverId for the Dokploy host, exactly the query it always sent", () =>
    Effect.gen(function* () {
      const fake = fakeDocker({ [HOST]: hostDaemon(), [SERVER]: serverDaemon() });
      const local = DockerApi.LOCAL;
      yield* run(
        fake,
        Effect.all([
          DockerApi.inspectNamed("dokploy-traefik", local),
          DockerApi.serviceTaskStates("dokploy-traefik", local),
          DockerApi.defaultNetworkId(local),
          DockerApi.taskSpec("t1", local),
          DockerApi.tasks(APP, local),
          DockerApi.projectContainers(APP, local),
          DockerApi.serverContainers(local),
          DockerApi.projectContainer("cccccccccccc", APP, local),
          DockerApi.listRunningSwarmContainers(APP, local),
          DockerApi.inspectServiceContainer("cccccccccccc", local),
          DockerApi.listServices(local),
          DockerApi.nodes(local),
          DockerApi.clusterNodes(local),
        ]),
      );
      expect(
        fake.asked.map(({ procedure, serverId, params }) => [procedure, serverId, params]),
      ).toEqual([
        ["docker.getConfig", undefined, { containerId: "dokploy-traefik" }],
        ["docker.getServiceContainersByAppName", undefined, { appName: "dokploy-traefik" }],
        ["docker.getConfig", undefined, { containerId: "dokploy-network" }],
        ["docker.getConfig", undefined, { containerId: "t1" }],
        ["docker.getServiceContainersByAppName", undefined, { appName: APP }],
        [
          "docker.getContainersByAppNameMatch",
          undefined,
          { appName: APP, appType: "docker-compose" },
        ],
        ["docker.getContainersByAppNameMatch", undefined, { appName: "." }],
        ["docker.getConfig", undefined, { containerId: "cccccccccccc" }],
        ["docker.getContainersByAppLabel", undefined, { appName: APP, type: "swarm" }],
        ["docker.getConfig", undefined, { containerId: "cccccccccccc" }],
        ["swarm.getNodeApps", undefined, {}],
        ["swarm.getNodes", undefined, {}],
        ["cluster.getNodes", undefined, {}],
      ]);
    }),
  );

  it.effect("sends every read for a server with the server's id", () =>
    Effect.gen(function* () {
      const fake = fakeDocker({ [HOST]: hostDaemon(), [SERVER]: serverDaemon() });
      yield* run(
        fake,
        Effect.all([
          DockerApi.inspectNamed("dokploy-traefik", remote),
          DockerApi.serviceTaskStates("dokploy-traefik", remote),
          DockerApi.defaultNetworkId(remote),
          DockerApi.taskSpec("t1", remote),
          DockerApi.tasks(APP, remote),
          DockerApi.projectContainers(APP, remote),
          DockerApi.serverContainers(remote),
          DockerApi.projectContainer("cccccccccccc", APP, remote),
          DockerApi.listRunningSwarmContainers(APP, remote),
          DockerApi.inspectServiceContainer("cccccccccccc", remote),
          DockerApi.listServices(remote),
          DockerApi.nodes(remote),
          DockerApi.clusterNodes(remote),
          DockerApi.resolveService(
            { applicationId: OWNER, appName: APP, serviceId: "svc", neverDeployed: false },
            remote,
          ),
        ]),
      );
      expect(fake.asked.length).toBeGreaterThan(13);
      expect(fake.asked.filter((asked) => asked.serverId !== SERVER)).toEqual([]);
    }),
  );

  it.effect("resolves the same name on each Docker to that Docker's service", () =>
    Effect.gen(function* () {
      expect(yield* resolve(both(), DockerApi.LOCAL)).toMatchObject({
        _tag: "Found",
        service: { id: "hostsvc00000000000000000000" },
      });
      expect(yield* resolve(both(), remote)).toMatchObject({
        _tag: "Found",
        service: { id: "remotesvc0000000000000000" },
      });
      // A service on the Dokploy host is not the server's.
      const hostOnly = { ...both(), [SERVER]: serverDaemon({ services: [] }) };
      expect(yield* resolve(hostOnly, remote)).toEqual({ _tag: "Absent" });
      expect(yield* resolve(hostOnly, DockerApi.LOCAL)).toMatchObject({ _tag: "Found" });
    }),
  );

  it("refuses an empty server or node id, which Dokploy would read as the Dokploy host", () => {
    expect(() => DockerApi.onServer("", NODE)).toThrow();
    expect(() => DockerApi.onServer(SERVER, "")).toThrow();
    expect(DockerApi.onServer(SERVER, NODE)).toEqual({
      _tag: "Server",
      serverId: SERVER,
      nodeId: NODE,
    });
  });
});

describe("absence on a server", () => {
  const other = (change: Partial<Daemon> = {}) =>
    serverDaemon({
      objects: { othersvc0000: serviceBody("othersvc0000000000000000", "other-app", "other") },
      services: [{ ID: "othersvc0000", Name: "other-app" }],
      ...change,
    });

  it.effect("reads every empty answer from an unreachable server as Unverifiable", () =>
    Effect.gen(function* () {
      for (const down of [serverDaemon({ up: false }), other({ up: false })]) {
        expect(yield* resolve({ [HOST]: hostDaemon(), [SERVER]: down }, remote)).toEqual({
          _tag: "Unverifiable",
          reason: "absence-unproven",
        });
      }
      // The provider's record that it never deployed says nothing of what
      // someone else deployed on the server, so it proves nothing there.
      const down = { [HOST]: hostDaemon(), [SERVER]: serverDaemon({ up: false }) };
      expect(yield* resolve(down, remote, { neverDeployed: true })).toEqual({
        _tag: "Unverifiable",
        reason: "absence-unproven",
      });
      // On the Dokploy host it still stands, as it always has.
      const hostDown = { [HOST]: hostDaemon({ up: false }) };
      expect(yield* resolve(hostDown, DockerApi.LOCAL, { neverDeployed: true })).toEqual({
        _tag: "Absent",
      });
    }),
  );

  it.effect(
    "reads a never-deployed name as unproven while the server holds another's service and cannot be reached",
    () =>
      Effect.gen(function* () {
        const foreign = (up: boolean) => ({
          [HOST]: hostDaemon(),
          [SERVER]: serverDaemon({
            up,
            objects: { [APP]: serviceBody("foreignsvc00000000000000", APP, "someone-else") },
            services: [{ ID: "foreignsvc00", Name: APP }],
          }),
        });
        expect(yield* resolve(foreign(false), remote, { neverDeployed: true })).toEqual({
          _tag: "Unverifiable",
          reason: "absence-unproven",
        });
        // Reachable, the service is there and is not the workload's.
        expect(
          yield* Effect.flip(resolve(foreign(true), remote, { neverDeployed: true })),
        ).toMatchObject({ _tag: "Dokploy.ServiceOwnershipUnclear" });
      }),
  );

  it.effect("takes no proof from another machine at the server's address", () =>
    Effect.gen(function* () {
      // A replacement VM answers with its own node and an unrelated service.
      const fake = fakeDocker({
        [HOST]: hostDaemon(),
        [SERVER]: other({ nodes: ["node-other"] }),
      });
      const resolved = yield* run(
        fake,
        DockerApi.resolveService(
          { applicationId: OWNER, appName: APP, neverDeployed: false },
          remote,
        ),
      );
      expect(resolved).toEqual({ _tag: "Unverifiable", reason: "absence-unproven" });
      expect(fake.asked.map((asked) => asked.procedure)).toContain("cluster.getNodes");
      // The recorded node, with the same service, proves it.
      expect(yield* resolve({ [SERVER]: other() }, remote)).toEqual({ _tag: "Absent" });
    }),
  );

  it.effect("takes another service that inspects as itself as proof that the listing worked", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ [SERVER]: other() }, remote)).toEqual({ _tag: "Absent" });
      // Listed but no longer inspecting as itself: nothing is proven.
      expect(yield* resolve({ [SERVER]: other({ objects: {} }) }, remote)).toEqual({
        _tag: "Unverifiable",
        reason: "absence-unproven",
      });
    }),
  );

  it.effect("fails a server's listing that holds the panel's own service or container", () =>
    Effect.gen(function* () {
      const wrong = { [SERVER]: hostDaemon() };
      const listing = yield* Effect.flip(run(fakeDocker(wrong), DockerApi.listServices(remote)));
      expect(listing).toMatchObject({
        _tag: "Dokploy.DockerReadMisplaced",
        operation: "swarm.getNodeApps",
        serverId: SERVER,
      });
      expect(yield* Effect.flip(resolve(wrong, remote))).toMatchObject({
        _tag: "Dokploy.DockerReadMisplaced",
      });
      const containers = yield* Effect.flip(
        run(fakeDocker(wrong), DockerApi.serverContainers(remote)),
      );
      expect(containers).toMatchObject({
        _tag: "Dokploy.DockerReadMisplaced",
        operation: "docker.getContainersByAppNameMatch",
      });
      // On the Dokploy host the same listings are what proves a read worked.
      expect(yield* resolve({ [HOST]: hostDaemon() }, DockerApi.LOCAL)).toEqual({
        _tag: "Absent",
      });
      expect(
        yield* run(
          fakeDocker({ [HOST]: hostDaemon() }),
          DockerApi.serverContainers(DockerApi.LOCAL),
        ),
      ).toContainEqual(expect.objectContaining({ name: PANEL_CONTAINER.name }));
    }),
  );

  it("witnesses a container listing by the panel's container on the host and Traefik on a server", () => {
    const listing = [{ containerId: TRAEFIK.containerId, name: TRAEFIK.name, state: "exited" }];
    expect(DockerApi.listingWitnessed(remote, listing)).toBe(true);
    expect(DockerApi.listingWitnessed(DockerApi.LOCAL, listing)).toBe(false);
    const panel = [{ containerId: "aaaaaaaaaaaa", name: PANEL_CONTAINER.name, state: "running" }];
    expect(DockerApi.listingWitnessed(DockerApi.LOCAL, panel)).toBe(true);
    expect(DockerApi.listingWitnessed(remote, panel)).toBe(false);
    expect(DockerApi.listingWitnessed(remote, [])).toBe(false);
  });
});

describe("the bracketed proof for the only service on a server", () => {
  /** Resolve on a server holding only Traefik, whose `cluster.getNodes` answers `cluster` in order. */
  const resolveBracketed = (
    cluster: Array<ReadonlyArray<string> | undefined>,
    change: Partial<Daemon> = {},
  ) =>
    Effect.gen(function* () {
      const fake = fakeDocker({
        [HOST]: hostDaemon(),
        [SERVER]: serverDaemon({ cluster, ...change }),
      });
      const resolved = yield* run(
        fake,
        DockerApi.resolveService(
          { applicationId: OWNER, appName: APP, neverDeployed: false },
          remote,
        ),
      );
      return { resolved, asked: fake.asked.map((asked) => asked.procedure) };
    });

  it.effect("reads an empty server as absent when its node answers before and after", () =>
    Effect.gen(function* () {
      const { resolved, asked } = yield* resolveBracketed([[NODE], [NODE]]);
      expect(resolved).toEqual({ _tag: "Absent" });
      // The node is read before the reads are made again and after them.
      expect(asked.slice(-6)).toEqual([
        "cluster.getNodes",
        "docker.getConfig",
        "docker.getServiceContainersByAppName",
        "swarm.getNodeApps",
        "docker.getContainersByAppNameMatch",
        "cluster.getNodes",
      ]);
    }),
  );

  it.effect("reads nothing as absent unless every part of the proof holds", () =>
    Effect.gen(function* () {
      const unproven = { _tag: "Unverifiable", reason: "absence-unproven" };
      // The server cannot be reached before, or stops answering after.
      expect((yield* resolveBracketed([undefined, [NODE]])).resolved).toEqual(unproven);
      expect((yield* resolveBracketed([[NODE], undefined])).resolved).toEqual(unproven);
      // Another machine answers at the server's address.
      expect((yield* resolveBracketed([["node-other"]])).resolved).toEqual(unproven);
      // A task container of the service is still listed.
      const task = {
        containerId: "dddddddddddd",
        name: `${APP}.1.x8c2v7b1n5m3k9j4h6g2f0d1s`,
        state: "exited",
      };
      expect((yield* resolveBracketed([[NODE]], { containers: [TRAEFIK, task] })).resolved).toEqual(
        unproven,
      );
      // The listing lacks Traefik, so it does not show Docker was read.
      expect((yield* resolveBracketed([[NODE]], { containers: [] })).resolved).toEqual(unproven);
    }),
  );
});

describe("the bracket's time", () => {
  it.effect("reads a proof that outlasts its budget as unproven", () =>
    Effect.gen(function* () {
      // The full container listing, read only inside the bracket, stalls.
      const fake = fakeDocker({
        [HOST]: hostDaemon(),
        [SERVER]: serverDaemon({ stalls: ["docker.getContainersByAppNameMatch"] }),
      });
      const fiber = yield* Effect.forkChild(
        run(
          fake,
          DockerApi.resolveService(
            { applicationId: OWNER, appName: APP, neverDeployed: false },
            remote,
          ),
        ),
      );
      while (
        !fake.asked.some((asked) => asked.procedure === "docker.getContainersByAppNameMatch")
      ) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      yield* TestClock.adjust(DockerApi.BRACKET_BUDGET);
      expect(yield* Fiber.join(fiber)).toEqual({
        _tag: "Unverifiable",
        reason: "absence-unproven",
      });
    }),
  );

  it.live("retries no read inside the bracket", () =>
    Effect.gen(function* () {
      // A read that fails once inside the bracket is not made again.
      const fake = fakeDocker({
        [HOST]: hostDaemon(),
        [SERVER]: serverDaemon({ failOnce: ["docker.getContainersByAppNameMatch"] }),
      });
      const exit = yield* Effect.exit(
        run(
          fake,
          DockerApi.resolveService(
            { applicationId: OWNER, appName: APP, neverDeployed: false },
            remote,
          ),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(
        fake.asked.filter((asked) => asked.procedure === "docker.getContainersByAppNameMatch"),
      ).toHaveLength(1);
    }),
  );
});

describe("the running containers of a service", () => {
  it.effect("lists a running container and not an exited one, as docker ps does", () =>
    Effect.gen(function* () {
      const container = (containerId: string, state: string) => ({
        containerId,
        name: `${APP}.1.${containerId}x8c2v7b1n5m3k`,
        state,
        service: APP,
      });
      const fake = fakeDocker({
        [HOST]: hostDaemon({
          containers: [container("eeeeeeeeeeee", "running"), container("ffffffffffff", "exited")],
        }),
      });
      const listed = yield* run(fake, DockerApi.listRunningSwarmContainers(APP, DockerApi.LOCAL));
      expect(listed.map((line) => line.containerId)).toEqual(["eeeeeeeeeeee"]);
    }),
  );
});
