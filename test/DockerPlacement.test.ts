import type { DokployOpContext } from "@distilled.cloud/dokploy";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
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
          DockerApi.resolveService(
            { applicationId: OWNER, appName: APP, serviceId: "svc", neverDeployed: false },
            remote,
          ),
        ]),
      );
      expect(fake.asked.length).toBeGreaterThan(12);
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
