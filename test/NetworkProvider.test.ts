import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import * as State from "alchemy/State";
import { Cause, Effect, Layer } from "effect";
import { Target } from "../src/internal/Target.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import {
  Network,
  NetworkOwnershipAmbiguous,
  NetworkOwnershipChanged,
  NetworkProvider,
  type NetworkAttributes,
  type NetworkProps,
} from "../src/Network.ts";
import { Providers } from "../src/Providers.ts";
import { timed } from "./databaseProvider.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { lost, type Intercept } from "./fakePostgres.ts";
import { ok, recordingDokploy } from "./recordingDokploy.ts";

// The Network provider driven by the Alchemy engine, against a fake
// Dokploy that keeps network rows and Docker networks in memory and
// answers as Dokploy v0.31.4 does (`probes/fixtures/compose/docker/network.*`):
// the create leaves the row's `dockerId` null, inspect and remove go by the
// row's name, and Docker refuses a name it has and a network in use. Each
// remote server has its own Docker, which Dokploy reaches over SSH by the
// row's `serverId` (`services/network.ts`, `utils/servers/remote-docker.ts`),
// and `network.all` lists the rows of one server at a time
// (`routers/network.ts`).

interface Row {
  networkId: string;
  name: string;
  dockerId: null;
  driver: string;
  internal: boolean;
  attachable: boolean;
  enableIPv6: boolean;
  serverId: string | null;
}

interface Docker {
  Id: string;
  Name: string;
  Driver: string;
  Internal: boolean;
  Attachable: boolean;
  EnableIPv6: boolean;
}

/**
 * The entries Docker lists for its own load balancer on the overlay network
 * `name`, as the probe's overlay network had them
 * (`docker/network.inspect.overlay-compose.json`).
 */
const loadBalancer = (name: string) => {
  const probed = fixtureReply("compose/docker/network.inspect.overlay-compose").body as {
    readonly Name: string;
    readonly Containers: Record<string, { readonly Name: string }>;
  };
  return Object.entries(probed.Containers)
    .filter(([, entry]) => entry.Name.startsWith(probed.Name))
    .map(([key, entry]) => [
      key.replace(probed.Name, name),
      { Name: entry.Name.replace(probed.Name, name) },
    ]);
};

/** A remote server, as its row and its Docker answer. */
interface FakeServer {
  /** Whether Dokploy reaches it over SSH. */
  up: boolean;
  /** Its Swarm nodes by id, each a ready and active manager. */
  nodes: Array<string>;
  /** Columns of its row that differ from a usable deploy server's. */
  row: Record<string, unknown>;
}

/** What dockerode answers when SSH to the server cannot connect. */
const SSH_FAILED = "Timed out while waiting for handshake";

const fakeNetworks = () => {
  const rows = new Map<string, Row>();
  /** The Dokploy host's Docker networks by name. */
  const docker = new Map<string, Docker>();
  /** Each remote server's Docker networks by name. */
  const remote = new Map<string, Map<string, Docker>>();
  const servers = new Map<string, FakeServer>();
  const inUse = new Set<string>();
  /**
   * The labels of the containers attached to each network, by network key
   * and container id: the name on the Dokploy host, `<serverId>/<name>`
   * on a server.
   */
  const attached = new Map<string, Map<string, Record<string, string>>>();
  const intercepts: Record<string, Intercept> = {};
  let next = 0;
  const notFound = (procedure: string) => refusal(procedure, 404, "Network not found");
  /** The Docker of `serverId`, the Dokploy host's for `null`. */
  const dockerOf = (serverId: string | null) => {
    if (serverId === null) return docker;
    const networks = remote.get(serverId) ?? new Map<string, Docker>();
    remote.set(serverId, networks);
    return networks;
  };
  const keyOf = (serverId: string | null, name: string) =>
    serverId === null ? name : `${serverId}/${name}`;
  /** Whether Dokploy cannot reach the Docker of `serverId`. */
  const unreachable = (serverId: string | null) =>
    serverId !== null && servers.get(serverId)?.up === false;
  const sshFailed = (procedure: string) => refusal(procedure, 400, SSH_FAILED);
  const answer = (procedure: string, body: any, url: URL, real: () => Reply) => {
    const intercept = intercepts[procedure];
    return intercept === undefined ? real() : intercept(body, url, real);
  };
  const idOf = (body: any, url: URL): string =>
    body?.networkId ?? url.searchParams.get("networkId");
  const fake = recordingDokploy({
    "network.create": (body, url) =>
      answer("network.create", body, url, () => {
        const serverId: string | null = body.serverId ?? null;
        if (unreachable(serverId)) return sshFailed("network.create");
        const networks = dockerOf(serverId);
        if (networks.has(body.name)) {
          return refusal(
            "network.create",
            400,
            `(HTTP code 409) unexpected - network with name ${body.name} already exists `,
          );
        }
        next += 1;
        const row: Row = {
          networkId: `net${next}`,
          name: body.name,
          dockerId: null,
          driver: body.driver ?? "bridge",
          internal: body.internal ?? false,
          attachable: body.attachable ?? false,
          enableIPv6: body.enableIPv6 ?? false,
          serverId,
        };
        rows.set(row.networkId, row);
        networks.set(row.name, {
          Id: `docker${next}`,
          Name: row.name,
          Driver: row.driver,
          Internal: row.internal,
          Attachable: row.attachable,
          EnableIPv6: row.enableIPv6,
        });
        return ok(row);
      }),
    "network.one": (body, url) =>
      answer("network.one", body, url, () => {
        const row = rows.get(idOf(body, url));
        return row === undefined ? notFound("network.one") : ok(row);
      }),
    "network.all": (body, url) =>
      answer("network.all", body, url, () => {
        const serverId = url.searchParams.get("serverId") || null;
        return ok([...rows.values()].filter((row) => row.serverId === serverId));
      }),
    "network.inspect": (body, url) =>
      answer("network.inspect", body, url, () => {
        const row = rows.get(idOf(body, url));
        if (row === undefined) return notFound("network.inspect");
        if (unreachable(row.serverId)) return sshFailed("network.inspect");
        const network = dockerOf(row.serverId).get(row.name);
        if (network === undefined) {
          return refusal(
            "network.inspect",
            400,
            `(HTTP code 404) no such network - network ${row.name} not found `,
          );
        }
        const containers = [...(attached.get(keyOf(row.serverId, row.name))?.keys() ?? [])].map(
          (id) => [id, { Name: `box-${id.slice(0, 4)}` }],
        );
        // Docker answers `null` for an overlay network no container uses
        // (`docker/network.inspect.overlay.json`), and lists its own load
        // balancer once one does.
        if (network.Driver === "overlay") {
          if (containers.length === 0) return ok({ ...network, Containers: null });
          containers.push(...loadBalancer(row.name));
        }
        return ok({ ...network, Containers: Object.fromEntries(containers) });
      }),
    // Dokploy lists the server's Docker networks over SSH and sets them
    // against its rows there (`services/network.ts` `findNetworksToSync`).
    "network.networksToSync": (body, url) =>
      answer("network.networksToSync", body, url, () => {
        const serverId = url.searchParams.get("serverId") || null;
        if (serverId !== null && !servers.has(serverId)) {
          return refusal("network.networksToSync", 404, "Server not found");
        }
        if (unreachable(serverId)) return sshFailed("network.networksToSync");
        const networks = dockerOf(serverId);
        const own = [...rows.values()].filter((row) => row.serverId === serverId);
        const named = new Set(own.map((row) => row.name));
        return ok({
          importable: [...networks.values()]
            .filter((network) => !named.has(network.Name))
            .map((network) => ({
              name: network.Name,
              driver: network.Driver,
              internal: network.Internal,
              attachable: network.Attachable,
              subnets: [],
            })),
          missing: own
            .filter((row) => !networks.has(row.name))
            .map((row) => ({ networkId: row.networkId, name: row.name })),
          changed: [],
        });
      }),
    "docker.getConfig": (body, url) =>
      answer("docker.getConfig", body, url, () => {
        const asked = url.searchParams.get("containerId") ?? "";
        const serverId = url.searchParams.get("serverId") || null;
        // Dokploy answers any Docker error, an unreachable server's included, with nothing.
        if (unreachable(serverId)) return ok({});
        for (const [key, containers] of attached) {
          const onServer = serverId === null ? !key.includes("/") : key.startsWith(`${serverId}/`);
          if (!onServer) continue;
          const labels = containers.get(asked);
          if (labels === undefined) continue;
          return ok({
            Id: asked,
            Created: "2026-11-30T09:00:00.000Z",
            State: { Status: "running", ExitCode: 0 },
            RestartCount: 0,
            Mounts: [],
            Config: { Labels: labels },
          });
        }
        return ok({});
      }),
    "network.remove": (body, url) =>
      answer("network.remove", body, url, () => {
        const row = rows.get(idOf(body, url));
        if (row === undefined) return notFound("network.remove");
        if (unreachable(row.serverId)) return sshFailed("network.remove");
        if (inUse.has(keyOf(row.serverId, row.name))) {
          return refusal(
            "network.remove",
            400,
            `(HTTP code 403) unexpected - error while removing network: network ${row.name} has active endpoints (name:"box-1" id:"6fd26dafb19f") `,
          );
        }
        dockerOf(row.serverId).delete(row.name);
        rows.delete(row.networkId);
        return ok(row);
      }),
    "server.one": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      const server = servers.get(serverId);
      if (server === undefined) return refusal("server.one", 404, "Server not found");
      return ok({
        serverId,
        name: `alchemy-test-${serverId}`,
        description: null,
        ipAddress: "192.0.2.10",
        port: 22,
        username: "root",
        sshKeyId: "k1",
        serverType: "deploy",
        serverStatus: "active",
        enableDockerCleanup: false,
        command: "",
        ...server.row,
      });
    },
    "cluster.getNodes": (_body, url) => {
      const server = servers.get(url.searchParams.get("serverId") ?? "");
      if (server === undefined || !server.up) {
        return fixtureReply("remote/main/cluster.getNodes.cut-one");
      }
      return ok(
        server.nodes.map((ID) => ({
          ID,
          Spec: { Role: "manager", Availability: "active" },
          Status: { State: "ready" },
        })),
      );
    },
  });
  const writes = () =>
    fake.sent
      .filter((call) => call.procedure === "network.create" || call.procedure === "network.remove")
      .map((call) => `${call.procedure} ${call.body.name ?? call.body.networkId}`);
  const reset = () => {
    rows.clear();
    docker.clear();
    remote.clear();
    servers.clear();
    inUse.clear();
    attached.clear();
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    fake.sent.length = 0;
    next = 0;
  };
  /** A network someone else made, row and Docker network, on `serverId`. */
  const foreign = (name: string, serverId: string | null = null) => {
    next += 1;
    rows.set(`net${next}`, {
      networkId: `net${next}`,
      name,
      dockerId: null,
      driver: "bridge",
      internal: false,
      attachable: true,
      enableIPv6: false,
      serverId,
    });
    dockerOf(serverId).set(name, {
      Id: `docker${next}`,
      Name: name,
      Driver: "bridge",
      Internal: false,
      Attachable: true,
      EnableIPv6: false,
    });
  };
  /** Attach a container with `labels` to the network `name` on `serverId`. */
  const attach = (
    name: string,
    containerId: string,
    labels: Record<string, string> = {},
    serverId: string | null = null,
  ) => {
    const key = keyOf(serverId, name);
    const containers = attached.get(key) ?? new Map<string, Record<string, string>>();
    containers.set(containerId, labels);
    attached.set(key, containers);
  };
  /** A usable deploy server `serverId` with one Swarm node, `node-1` unless given. */
  const addServer = (serverId: string, change: Partial<FakeServer> = {}) => {
    const server: FakeServer = { up: true, nodes: ["node-1"], row: {}, ...change };
    servers.set(serverId, server);
    return server;
  };
  return {
    ...fake,
    rows,
    docker,
    dockerOf,
    servers,
    addServer,
    inUse,
    intercepts,
    writes,
    reset,
    foreign,
    attach,
  };
};

const fake = fakeNetworks();

/**
 * A resource with no diff, whose attributes are therefore not known while
 * a deploy that changes its description is planned.
 */
type Upstream = Resource<
  "Test.Upstream",
  { readonly description: string },
  { readonly description: string },
  never,
  Providers
>;
const Upstream = Resource<Upstream>("Test.Upstream");

const UpstreamProvider = () =>
  Provider.succeed(Upstream, {
    reconcile: ({ news }) => Effect.succeed({ description: news.description }),
    delete: () => Effect.void,
  });

const { test } = Test.make({
  providers: Layer.effect(Providers, Provider.collection([Network, Upstream])).pipe(
    Layer.provide(Layer.mergeAll(NetworkProvider(), UpstreamProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  ) as never,
});

const declare = (props: NetworkProps = {}) => Network("Shared", props);

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

type StateRow = { readonly status: string; readonly attr: any };

const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Shared",
    })) as unknown as StateRow | undefined;
  });

/** The error the delete of `Shared` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

/** The deploy's own error, out of the engine's wrapping when it has one. */
const deployFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error: any) =>
    error?.failures === undefined ? error : (Cause.squash(error.failures[0].cause) as any),
  );

/** The labels of a service of the Compose `composeId` that `owner` deployed. */
const composeLabels = (
  owner: { readonly stack: string; readonly stage: string },
  composeId: string,
) => ({
  "com.docker.compose.project": `api-${composeId}`,
  "dokploy.application.id": composeId,
  [MARKER_LABEL]: workloadMarker({ ...owner, logicalId: "Api" }, "created", composeId),
});

const ownerOf = (stack: ScratchStack) => ({ stack: stack.name, stage: stack.stage });

describe("Network create and replacement", () => {
  test.provider("creates a generated name, inspects it and records Docker's id", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const network = yield* stack.deploy(declare());
      expect(network.name).toMatch(/^[a-z0-9-]+-[0-9a-f]{8}$/);
      expect(fake.bodies("network.create")).toEqual([
        {
          name: network.name,
          driver: "bridge",
          internal: false,
          attachable: true,
          enableIPv6: false,
        },
      ]);
      expect(network).toMatchObject({
        networkId: "net1",
        dockerId: "docker1",
        driver: "bridge",
        internal: false,
        attachable: true,
        ipv6: false,
        generatedName: true,
      } satisfies Partial<NetworkAttributes>);
      expect(fake.rows.get("net1")!.dockerId).toBeNull();

      const before = fake.writes().length;
      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(before);

      yield* stack.destroy();
      expect(fake.writes().at(-1)).toBe("network.remove net1");
      expect(fake.rows.size).toBe(0);
      expect(fake.docker.size).toBe(0);
    }),
  );

  test.provider("replaces on any change, the new network before the old one goes", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      const second = yield* stack.deploy(declare({ internal: true }));
      expect(second.networkId).toBe("net2");
      expect(second.name).not.toBe(first.name);
      expect(second.internal).toBe(true);
      expect(fake.writes()).toEqual([
        `network.create ${first.name}`,
        `network.create ${second.name}`,
        "network.remove net1",
      ]);
    }),
  );

  test.provider("replaces a network whose row is gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      fake.rows.delete(first.networkId);
      fake.docker.delete(first.name);
      const second = yield* stack.deploy(declare());
      expect(second.networkId).toBe("net2");
    }),
  );

  test.provider("replaces a network whose Docker network was pruned under its row", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      fake.docker.delete(first.name);
      const second = yield* stack.deploy(declare());
      expect(second.networkId).toBe("net2");
      expect(fake.writes()).toEqual([
        `network.create ${first.name}`,
        `network.create ${second.name}`,
        "network.remove net1",
      ]);
      expect([...fake.rows.keys()]).toEqual(["net2"]);
    }),
  );

  test.provider("refuses to make a gone network again under the name the props set", (stack) =>
    Effect.gen(function* () {
      const name = "alchemy-test-shared";
      const gone: ReadonlyArray<(network: NetworkAttributes) => void> = [
        (network) => fake.docker.delete(network.name),
        (network) => {
          fake.docker.delete(network.name);
          fake.rows.delete(network.networkId);
        },
      ];
      for (const remove of gone) {
        fake.reset();
        remove(yield* stack.deploy(declare({ name })));
        const error = yield* deployFailure(stack.deploy(declare({ name })));
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkReplacementRefused",
          networkName: name,
          reason: "gone",
        });
        expect(fake.writes()).toEqual([`network.create ${name}`]);
        yield* stack.destroy();
      }
    }),
  );

  test.provider("fails the plan when Docker's network has another id", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const network = yield* stack.deploy(declare());
      fake.docker.get(network.name)!.Id = "docker-other";
      const error = yield* deployFailure(stack.deploy(declare({ internal: true })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkOwnershipChanged",
        networkId: network.networkId,
        reason: "docker-id",
      });
      expect(fake.writes()).toEqual([`network.create ${network.name}`]);
      fake.rows.delete(network.networkId);
      yield* stack.destroy();
    }),
  );

  test.provider("replaces a network that only this stack's Compose services use", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      fake.attach(first.name, "a".repeat(64), composeLabels(ownerOf(stack), "cmp1"));
      const second = yield* stack.deploy(declare({ internal: true }));
      expect(second.networkId).toBe("net2");
      expect(fake.writes().at(-1)).toBe("network.remove net1");
    }),
  );

  test.provider("creates and replaces an overlay network that no container uses", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare({ driver: "overlay" }));
      expect(first.driver).toBe("overlay");
      const second = yield* stack.deploy(declare({ driver: "overlay", internal: true }));
      expect(second.networkId).toBe("net2");
      expect(fake.writes().at(-1)).toBe("network.remove net1");
    }),
  );

  test.provider(
    "replaces an overlay network that only this stack's Compose services use",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare({ driver: "overlay" }));
        fake.attach(first.name, "a".repeat(64), composeLabels(ownerOf(stack), "cmp1"));
        const second = yield* stack.deploy(declare({ driver: "overlay", internal: true }));
        expect(second.networkId).toBe("net2");
        expect(fake.writes().at(-1)).toBe("network.remove net1");
      }),
  );

  test.provider("counts entries that only look like Docker's load balancer", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare({ driver: "overlay" }));
      fake.attach(first.name, "a".repeat(64), composeLabels(ownerOf(stack), "cmp1"));
      fake.attach(first.name, "lb-alchemy-test-other");
      fake.intercepts["network.inspect"] = (_body, _url, real) => {
        const reply = real();
        const containers = (reply.body as any).Containers;
        // The load balancer's name for this network, under another key.
        containers["lb-alchemy-test-other"].Name = `${first.name}-endpoint`;
        // The load balancer's key for this network, under another name.
        containers[`lb-${first.name}`].Name = "alchemy-test-other-endpoint";
        return reply;
      };
      const error = yield* deployFailure(
        stack.deploy(declare({ driver: "overlay", internal: true })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        reason: "attached-elsewhere",
        containerIds: ["lb-alchemy-t", `lb-${first.name}`.slice(0, 12)],
      });
      expect(fake.writes()).toEqual([`network.create ${first.name}`]);
    }),
  );

  test.provider("refuses to replace a network that containers outside the stack use", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      const otherStage = { stack: stack.name, stage: "other" };
      fake.attach(first.name, "a".repeat(64), composeLabels(ownerOf(stack), "cmp1"));
      fake.attach(first.name, "b".repeat(64), composeLabels(otherStage, "cmp2"));
      fake.attach(first.name, "c".repeat(64));
      // A marker that names another Compose than Dokploy's label does.
      fake.attach(first.name, "d".repeat(64), {
        ...composeLabels(ownerOf(stack), "cmp3"),
        "dokploy.application.id": "cmp4",
      });
      // A marker on a container that is no Compose service.
      const { "com.docker.compose.project": _, ...swarm } = composeLabels(ownerOf(stack), "cmp5");
      fake.attach(first.name, "e".repeat(64), swarm);
      const error = yield* deployFailure(stack.deploy(declare({ internal: true })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        networkName: first.name,
        reason: "attached-elsewhere",
        containerIds: ["b", "c", "d", "e"].map((digit) => digit.repeat(12)),
      });
      expect(error.message).not.toContain("box-");
      expect(fake.writes()).toEqual([`network.create ${first.name}`]);
    }),
  );

  test.provider("refuses to replace a network whose name the props set", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const name = "alchemy-test-shared";
      const first = yield* stack.deploy(declare({ name }));
      expect(first).toMatchObject({ name, generatedName: false });
      const error = yield* deployFailure(stack.deploy(declare({ name, attachable: false })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        networkName: name,
        reason: "fixed-name",
      });
      expect(fake.writes()).toEqual([`network.create ${name}`]);
      // Moving to a generated name replaces it.
      const second = yield* stack.deploy(declare());
      expect(second.generatedName).toBe(true);
      expect(fake.writes().at(-1)).toBe("network.remove net1");
    }),
  );

  test.provider("records what Docker reports and replaces a mismatch on the next deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", (body, _url, real) => {
        const reply = real();
        fake.docker.get(body.name)!.Attachable = false;
        return reply;
      });
      const error = yield* deployFailure(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkConfigMismatch",
        networkId: "net1",
        setting: "attachable",
      });
      expect((yield* recorded(stack))!.attr).toMatchObject({
        networkId: "net1",
        attachable: false,
      });
      const second = yield* stack.deploy(declare());
      expect(second).toMatchObject({ networkId: "net2", attachable: true });
      expect(fake.writes().at(-1)).toBe("network.remove net1");
    }),
  );
});

describe("Network props not known when planned", () => {
  /**
   * `Shared`, whose `internal` prop is `internal`, once `Upstream`'s
   * network id resolves. Replacing `Upstream` leaves that id unknown while
   * the deploy is planned.
   */
  const downstream = (input: {
    readonly upstream?: NetworkProps;
    readonly internal: boolean;
    readonly name?: string;
  }) =>
    Effect.gen(function* () {
      const upstream = yield* Network("Upstream", input.upstream ?? {});
      const internal = Output.map(upstream.networkId, () => input.internal);
      return yield* Network("Shared", {
        ...(input.name === undefined ? {} : { name: input.name }),
        internal: internal as unknown as boolean,
      });
    });

  test.provider("keeps a network whose props resolve to what state records", (stack) =>
    Effect.gen(function* () {
      // A name set in the props is no reason to refuse while nothing changes.
      for (const name of [undefined, "alchemy-test-shared"]) {
        fake.reset();
        const first = yield* stack.deploy(downstream({ internal: false, name }));
        const second = yield* stack.deploy(
          downstream({ upstream: { internal: true }, internal: false, name }),
        );
        expect(second).toEqual(first);
        expect(fake.writes()).not.toContain(`network.remove ${first.networkId}`);
        yield* stack.destroy();
      }
    }),
  );

  test.provider("fails when they resolve to a change, which the next deploy replaces", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(downstream({ internal: false }));
      const changed = downstream({ upstream: { internal: true }, internal: true });
      const error = yield* deployFailure(stack.deploy(changed));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementUnplanned",
        networkId: first.networkId,
        field: "internal",
      });
      expect(fake.rows.get(first.networkId)).toMatchObject({ internal: false });
      const second = yield* stack.deploy(changed);
      expect(second.internal).toBe(true);
      expect(second.networkId).not.toBe(first.networkId);
      expect(fake.rows.has(first.networkId)).toBe(false);
    }),
  );
});

describe("Network name not known when planned", () => {
  /**
   * `Shared`, whose name resolves to `name` once `Upstream`'s description
   * does. Changing that description leaves it unknown while the deploy is
   * planned.
   */
  const named = (input: {
    readonly description: string;
    readonly name: string | undefined;
    readonly internal?: boolean;
  }) =>
    Effect.gen(function* () {
      const upstream = yield* Upstream("Upstream", { description: input.description });
      const name = Output.map(upstream.description, () => input.name);
      return yield* Network("Shared", {
        name: name as unknown as string,
        ...(input.internal === undefined ? {} : { internal: input.internal }),
      });
    });

  test.provider("keeps a network whose name resolves to what state records", (stack) =>
    Effect.gen(function* () {
      for (const name of [undefined, "alchemy-test-shared"]) {
        fake.reset();
        const first = yield* stack.deploy(named({ description: "first", name }));
        expect(first.generatedName).toBe(name === undefined);
        const second = yield* stack.deploy(named({ description: "second", name }));
        expect(second).toEqual(first);
        expect(fake.writes()).toEqual([`network.create ${first.name}`]);
        yield* stack.destroy();
      }
    }),
  );

  test.provider("fails when it resolves to a change, which the next deploy decides", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(named({ description: "first", name: undefined }));
      const changes = [
        [{ name: "alchemy-test-shared" }, "name"],
        [{ name: undefined, internal: true }, "internal"],
      ] as const;
      for (const [change, field] of changes) {
        const error = yield* deployFailure(
          stack.deploy(named({ description: `to ${field}`, ...change })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkReplacementUnplanned",
          networkId: first.networkId,
          field,
        });
        expect(fake.writes()).toEqual([`network.create ${first.name}`]);
      }
      // Now that the name is known, the plan replaces the network.
      const second = yield* stack.deploy(
        named({ description: "to internal", name: undefined, internal: true }),
      );
      expect(second).toMatchObject({ networkId: "net2", internal: true });
      expect(fake.writes().at(-1)).toBe("network.remove net1");
    }),
  );

  test.provider("fails on a gone network until its name is known, then replaces it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(named({ description: "first", name: undefined }));
      fake.docker.delete(first.name);
      const error = yield* deployFailure(
        stack.deploy(named({ description: "second", name: undefined })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ObjectGone",
        id: first.networkId,
        replaceable: true,
      });
      expect(fake.writes()).toEqual([`network.create ${first.name}`]);
      const second = yield* stack.deploy(named({ description: "second", name: undefined }));
      expect(second.networkId).toBe("net2");
    }),
  );

  test.provider("fails when an interrupted create's name resolves to one set", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(named({ description: "first", name: undefined })));
      const pending = (yield* recorded(stack))!.attr;
      const error = yield* deployFailure(
        stack.deploy(named({ description: "second", name: "alchemy-test-shared" })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkReplacementUnplanned", field: "name" });
      expect(fake.writes()).toEqual([`network.create ${pending.name}`]);
      expect((yield* recorded(stack))!.attr).toEqual(pending);
    }),
  );
});

describe("Network props", () => {
  const refused: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["name", { name: "dokploy-network" }],
    ["name", { name: "bridge" }],
    ["name", { name: "docker_gwbridge" }],
    ["name", { name: "-leading-dash" }],
    ["name", { name: "with space" }],
    ["name", { name: "" }],
    ["driver", { driver: "macvlan" }],
    ["networkId", { networkId: "net9" }],
    ["serverId", { serverId: "" }],
    ["serverId", { serverId: "  " }],
  ];
  for (const [field, props] of refused) {
    test.provider(`refuses ${JSON.stringify(props)} before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* deployFailure(stack.deploy(declare(props as NetworkProps)));
        expect(error).toMatchObject({ _tag: "Dokploy.InvalidNetworkProps", field });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }
});

describe("Network ownership", () => {
  test.provider("never claims a network that already has the name the props set", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.foreign("alchemy-test-taken");
      const error = yield* deployFailure(stack.deploy(declare({ name: "alchemy-test-taken" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkNameTaken",
        networkName: "alchemy-test-taken",
      });
      // Only that the create made nothing is recorded.
      expect((yield* recorded(stack))?.attr).toMatchObject({
        name: "alchemy-test-taken",
        refused: true,
      });
      expect((yield* recorded(stack))?.attr.networkId).toBeUndefined();
      yield* stack.destroy();
      expect(fake.rows.has("net1")).toBe(true);
      expect(fake.writes()).toEqual(["network.create alchemy-test-taken"]);
    }),
  );

  test.provider("never recovers an interrupted create of a name the props set", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-fixed" })));
      // Only the name and where the create went are recorded.
      const pending = (yield* recorded(stack))?.attr;
      expect(pending).toMatchObject({ name: "alchemy-test-fixed", generatedName: false });
      expect(pending.networkId).toBeUndefined();
      expect(pending.refused).toBeUndefined();
      const error = yield* deployFailure(stack.deploy(declare({ name: "alchemy-test-fixed" })));
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkNameTaken" });
      yield* stack.destroy();
      expect(fake.rows.has("net1")).toBe(true);
    }),
  );

  test.provider("checkpoints the generated name and recovers a lost create by it alone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const pending = (yield* recorded(stack))!.attr;
      expect(pending).toMatchObject({ generatedName: true });
      expect(pending.networkId).toBeUndefined();
      expect(fake.rows.get("net1")!.name).toBe(pending.name);
      // Another network with the same base name but another suffix is not it.
      fake.foreign(pending.name.replace(/-[0-9a-f]{8}$/, "-00000000"));
      const network = yield* stack.deploy(declare());
      expect(network).toMatchObject({ networkId: "net1", name: pending.name, dockerId: "docker1" });
      expect(fake.writes()).toEqual([`network.create ${pending.name}`]);
    }),
  );

  test.provider("creates the checkpointed name when the lost create never arrived", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const pending = (yield* recorded(stack))!.attr;
      const network = yield* stack.deploy(declare());
      expect(network.name).toBe(pending.name);
      expect(fake.bodies("network.create").map((body) => body.name)).toEqual([
        pending.name,
        pending.name,
      ]);
    }),
  );

  test.provider("replaces the network a lost create made when the props change", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const pending = (yield* recorded(stack))!.attr;
      const network = yield* stack.deploy(declare({ internal: true }));
      expect(network).toMatchObject({ networkId: "net2", internal: true });
      expect(network.name).not.toBe(pending.name);
      expect(fake.writes()).toEqual([
        `network.create ${pending.name}`,
        `network.create ${network.name}`,
        "network.remove net1",
      ]);
    }),
  );

  test.provider("clears the stale row of a lost create pruned before the retry", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const pending = (yield* recorded(stack))!.attr;
      fake.docker.delete(pending.name);
      const network = yield* stack.deploy(declare());
      expect(network).toMatchObject({ networkId: "net2", name: pending.name });
      expect(fake.writes()).toEqual([
        `network.create ${pending.name}`,
        "network.remove net1",
        `network.create ${pending.name}`,
      ]);
      expect([...fake.rows.keys()]).toEqual(["net2"]);
    }),
  );

  test.provider("clears that stale row when the props change or the network goes", (stack) =>
    Effect.gen(function* () {
      const pruned = (props: NetworkProps) =>
        Effect.gen(function* () {
          fake.reset();
          once("network.create", appliedThenLost);
          yield* Effect.flip(stack.deploy(declare(props)));
          const pending = (yield* recorded(stack))!.attr;
          fake.docker.delete(pending.name);
          return pending.name as string;
        });
      // A replacement creates the new network, then clears the old row.
      const replaced = yield* pruned({});
      const network = yield* stack.deploy(declare({ internal: true }));
      expect(network).toMatchObject({ networkId: "net2", internal: true });
      expect(fake.writes()).toEqual([
        `network.create ${replaced}`,
        `network.create ${network.name}`,
        "network.remove net1",
      ]);
      expect([...fake.rows.keys()]).toEqual(["net2"]);
      yield* stack.destroy();

      const destroyed = yield* pruned({});
      yield* stack.destroy();
      expect(fake.writes()).toEqual([`network.create ${destroyed}`, "network.remove net1"]);
      expect(fake.rows.size).toBe(0);
      expect((yield* recorded(stack))?.attr).toBeUndefined();
    }),
  );

  test.provider("creates nothing while the stale row is still there", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const pending = (yield* recorded(stack))!.attr;
      fake.docker.delete(pending.name);
      once("network.remove", () => ok({ networkId: "net1" }));
      const error = yield* deployFailure(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkDeleteUnconfirmed", networkId: "net1" });
      expect(fake.writes()).toEqual([`network.create ${pending.name}`, "network.remove net1"]);
      expect((yield* recorded(stack))!.attr).toEqual(pending);
    }),
  );

  test.provider("reads nothing of a network whose state names another target", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const state = yield* yield* State.State;
      const key = { stack: stack.name, stage: stack.stage, fqn: "Shared" };
      const row = (yield* state.get(key)) as any;
      const target = { ...row.attr.target, organizationId: "org-2" };
      yield* state.set({ ...key, value: { ...row, attr: { ...row.attr, target } } });
      const before = fake.sent.length;
      expect(yield* deployFailure(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.TargetMismatch",
      });
      expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.TargetMismatch" });
      const network = fake.sent
        .slice(before)
        .filter((call) => call.procedure.startsWith("network."));
      expect(network).toEqual([]);
      yield* state.set({ ...key, value: row });
    }),
  );

  test.provider("destroys the network a lost create made, found by its generated name", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
      expect(fake.writes().at(-1)).toBe("network.remove net1");
    }),
  );
});

describe("Network drift", () => {
  /** What `read` makes of the recorded network, as drift repair calls it. */
  const read = (stack: ScratchStack, output: NetworkAttributes, props: NetworkProps) =>
    Effect.flatMap(Providers, (collection) =>
      (collection.get<Network>("Dokploy.Network") as ProviderService<Network>).read!({
        id: "Shared",
        fqn: "Shared",
        instanceId: "instance",
        olds: props,
        output,
      } as never),
    ).pipe(Effect.provideService(Stack, { name: stack.name, resources: {} } as never));

  test.provider("reads a gone network as gone only when its name is generated", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const generated = yield* stack.deploy(declare());
      fake.docker.delete(generated.name);
      expect(yield* read(stack, generated, {})).toBeUndefined();
      yield* stack.destroy();

      fake.reset();
      const name = "alchemy-test-shared";
      const fixed = yield* stack.deploy(declare({ name }));
      expect(yield* read(stack, fixed, { name })).toEqual(fixed);
      const gone: ReadonlyArray<() => void> = [
        () => fake.docker.delete(name),
        () => fake.rows.delete(fixed.networkId),
      ];
      for (const remove of gone) {
        remove();
        expect(yield* Effect.flip(read(stack, fixed, { name }))).toMatchObject({
          _tag: "Dokploy.NetworkReplacementRefused",
          networkName: name,
          reason: "gone",
        });
      }
      expect(fake.writes()).toEqual([`network.create ${name}`]);
      yield* stack.destroy();
    }),
  );
});

describe("Network delete", () => {
  const witnesses: ReadonlyArray<readonly [string, (network: NetworkAttributes) => void, string]> =
    [
      [
        "a Docker network of the same name with another id",
        (network) => {
          fake.docker.get(network.name)!.Id = "docker-other";
        },
        "docker-id",
      ],
      [
        "a row renamed",
        (network) => {
          fake.rows.get(network.networkId)!.name = "alchemy-test-renamed";
        },
        "name",
      ],
      [
        "a row on a remote server",
        (network) => {
          fake.rows.get(network.networkId)!.serverId = "server-1";
        },
        "server",
      ],
    ];
  for (const [what, change, reason] of witnesses) {
    test.provider(`removes nothing for ${what}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const network = yield* stack.deploy(declare());
        change(network);
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkOwnershipChanged",
          networkId: network.networkId,
          reason,
        });
        expect(fake.writes().filter((write) => write.startsWith("network.remove"))).toEqual([]);
        // Once the row is gone, destroy forgets it.
        fake.rows.delete(network.networkId);
        yield* stack.destroy();
      }),
    );
  }

  test.provider("deletes the row once Docker has no network by its name", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const network = yield* stack.deploy(declare());
      fake.docker.delete(network.name);
      yield* stack.destroy();
      expect(fake.writes().at(-1)).toBe("network.remove net1");
      expect(fake.rows.size).toBe(0);
    }),
  );

  it("tells the user to forget a network that is not shown to be theirs, never to delete it", () => {
    const refusals = [
      new NetworkOwnershipChanged({ networkId: "net1", reason: "docker-id" }),
      new NetworkOwnershipAmbiguous({
        networkName: "shared-1a2b3c4d",
        networkIds: ["net1", "net2"],
      }),
    ];
    for (const refusal of refusals) {
      expect(refusal.message).toContain("Do not delete");
      expect(refusal.message).toContain("alchemy state delete <stack>/<stage>/<logical id>");
      expect(refusal.message).not.toMatch(/once you have deleted|Delete the extra rows/);
    }
  });

  test.provider("refuses while containers use it and keeps the row", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const network = yield* stack.deploy(declare());
      fake.inUse.add(network.name);
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkInUse", networkId: network.networkId });
      expect(error.message).not.toContain("box-1");
      expect(fake.rows.has(network.networkId)).toBe(true);
      fake.inUse.clear();
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider("asks to finish a refused destroy, not to deploy again, for a change", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const network = yield* stack.deploy(declare());
      fake.inUse.add(network.name);
      yield* destroyFailure(stack);
      fake.inUse.clear();
      // The next deploy resumes the generation the destroy left.
      const error = yield* deployFailure(stack.deploy(declare({ internal: true })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementUnplanned",
        field: "internal",
        destroyUnfinished: true,
      });
      expect(error.message).toContain("destroy did not finish");
      expect(error.message).not.toContain("Deploy again");
      expect(fake.rows.get(network.networkId)).toMatchObject({ internal: false });
      // Finishing the destroy lets the change through.
      yield* stack.destroy();
      const second = yield* stack.deploy(declare({ internal: true }));
      expect(second.internal).toBe(true);
    }),
  );

  test.provider("fails when the row is still there after the removal", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const network = yield* stack.deploy(declare());
      once("network.remove", () => ok({ networkId: network.networkId }));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkDeleteUnconfirmed",
        networkId: network.networkId,
      });
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );
});

describe("Network on a remote server", () => {
  const SERVER = "srv-1";

  test.provider("creates the network on the server it names, checked first", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      expect(network).toMatchObject({
        networkId: "net1",
        serverId: SERVER,
        nodeId: "node-1",
        dockerId: "docker1",
        generatedName: true,
      } satisfies Partial<NetworkAttributes>);
      expect(fake.bodies("network.create")).toEqual([
        {
          name: network.name,
          driver: "bridge",
          internal: false,
          attachable: true,
          enableIPv6: false,
          serverId: SERVER,
        },
      ]);
      expect(fake.rows.get("net1")!.serverId).toBe(SERVER);
      expect(fake.dockerOf(SERVER).has(network.name)).toBe(true);
      expect(fake.docker.size).toBe(0);
      // The server and its node are read before the create is sent.
      const sent = fake.sent.map((call) => call.procedure);
      expect(sent.slice(0, sent.indexOf("network.create"))).toEqual(
        expect.arrayContaining(["server.one", "cluster.getNodes"]),
      );

      const before = fake.writes().length;
      yield* stack.deploy(declare({ serverId: SERVER }));
      expect(fake.writes()).toHaveLength(before);

      yield* stack.destroy();
      expect(fake.writes().at(-1)).toBe("network.remove net1");
      expect(fake.rows.size).toBe(0);
      expect(fake.dockerOf(SERVER).size).toBe(0);
    }),
  );

  test.provider("fails the plan when serverId changes, and sends nothing", (stack) =>
    Effect.gen(function* () {
      const moves: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
        [undefined, SERVER],
        [SERVER, undefined],
        [SERVER, "srv-2"],
      ];
      const props = (serverId: string | undefined) => (serverId === undefined ? {} : { serverId });
      for (const [from, to] of moves) {
        fake.reset();
        fake.addServer(SERVER);
        fake.addServer("srv-2");
        const network = yield* stack.deploy(declare(props(from)));
        const writes = fake.writes();
        const refused = {
          _tag: "Dokploy.NetworkReplacementRefused",
          networkName: network.name,
          reason: "server",
        };
        expect(yield* deployFailure(stack.plan(declare(props(to))))).toMatchObject(refused);
        expect(yield* deployFailure(stack.deploy(declare(props(to))))).toMatchObject(refused);
        expect(fake.writes()).toEqual(writes);
        yield* stack.destroy();
      }
    }),
  );

  test.provider("fails the plan while serverId is not known yet", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const program = (description: string) =>
        Effect.gen(function* () {
          const upstream = yield* Upstream("Upstream", { description });
          const serverId = Output.map(upstream.description, () => SERVER);
          return yield* Network("Shared", { serverId: serverId as unknown as string });
        });
      const network = yield* stack.deploy(program("first"));
      expect(network.serverId).toBe(SERVER);
      const error = yield* deployFailure(stack.plan(program("second")));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        networkName: network.name,
        reason: "server",
      });
      expect(fake.writes()).toEqual([`network.create ${network.name}`]);
      yield* stack.destroy();
    }),
  );

  const unusable: ReadonlyArray<readonly [string, Partial<FakeServer>, string]> = [
    ["an inactive server", { row: { serverStatus: "inactive" } }, "inactive"],
    ["a build server", { row: { serverType: "build" } }, "build"],
    ["a server with no SSH key", { row: { sshKeyId: null } }, "keyless"],
    ["a Swarm of two nodes", { nodes: ["node-1", "node-2"] }, "nodes"],
  ];
  for (const [what, server, reason] of unusable) {
    test.provider(`refuses ${what} before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER, server);
        const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
        expect(error).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          serverId: SERVER,
          reason,
        });
        expect(fake.writes()).toEqual([]);
        expect((yield* recorded(stack))?.attr).toBeUndefined();
      }),
    );
  }

  test.provider("refuses a server it cannot reach before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER, { up: false });
      yield* deployFailure(timed(stack.deploy(declare({ serverId: SERVER }))));
      expect(fake.writes()).toEqual([]);
      expect((yield* recorded(stack))?.attr).toBeUndefined();
    }),
  );

  test.provider("the same name on two servers is two networks", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const name = "alchemy-test-shared";
      const both = (input: { readonly local: boolean; readonly remote: boolean }) =>
        Effect.gen(function* () {
          const local = input.local ? yield* Network("Local", { name }) : undefined;
          const remote = input.remote
            ? yield* Network("Remote", { name, serverId: SERVER })
            : undefined;
          return { local, remote };
        });
      const { local, remote } = yield* stack.deploy(both({ local: true, remote: true }));
      expect(local).toMatchObject({ name, generatedName: false });
      expect(local!.serverId).toBeUndefined();
      expect(remote).toMatchObject({ name, serverId: SERVER, nodeId: "node-1" });
      expect(remote!.networkId).not.toBe(local!.networkId);
      expect(remote!.dockerId).not.toBe(local!.dockerId);
      expect(fake.docker.has(name)).toBe(true);
      expect(fake.dockerOf(SERVER).has(name)).toBe(true);

      // Destroying the remote network leaves the Dokploy host's.
      yield* stack.deploy(both({ local: true, remote: false }));
      expect(fake.writes().at(-1)).toBe(`network.remove ${remote!.networkId}`);
      expect(fake.rows.has(local!.networkId)).toBe(true);
      expect(fake.docker.get(name)!.Id).toBe(local!.dockerId);
      expect(fake.dockerOf(SERVER).has(name)).toBe(false);

      // And the other way round.
      const again = yield* stack.deploy(both({ local: true, remote: true }));
      yield* stack.deploy(both({ local: false, remote: true }));
      expect(fake.writes().at(-1)).toBe(`network.remove ${local!.networkId}`);
      expect(fake.docker.has(name)).toBe(false);
      expect(fake.rows.get(again.remote!.networkId)).toMatchObject({ serverId: SERVER });
      expect(fake.dockerOf(SERVER).get(name)!.Id).toBe(again.remote!.dockerId);
      yield* stack.destroy();
    }),
  );

  test.provider(
    "recovers a lost create on its server, never a row of its name elsewhere",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        once("network.create", appliedThenLost);
        yield* Effect.flip(stack.deploy(declare({ serverId: SERVER })));
        const pending = (yield* recorded(stack))!.attr;
        expect(pending).toMatchObject({ generatedName: true, serverId: SERVER, nodeId: "node-1" });
        expect(pending.networkId).toBeUndefined();
        // A row of the same name on the Dokploy host is another network.
        fake.foreign(pending.name);
        const network = yield* stack.deploy(declare({ serverId: SERVER }));
        expect(network).toMatchObject({ networkId: "net1", serverId: SERVER, dockerId: "docker1" });
        expect(fake.writes()).toEqual([`network.create ${pending.name}`]);
        yield* stack.destroy();
        expect(fake.rows.has("net2")).toBe(true);
        expect(fake.docker.has(pending.name)).toBe(true);
      }),
  );

  test.provider("sends no create again once the server reports another node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      once("network.create", () => lost);
      yield* Effect.flip(stack.deploy(declare({ serverId: SERVER })));
      server.nodes = ["node-2"];
      // With no row, only the recorded node could show that nothing was made.
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        serverId: SERVER,
        reason: "unproven",
      });
      expect(fake.bodies("network.create")).toHaveLength(1);
    }),
  );

  test.provider("recovers no lost create once the server reports another node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ serverId: SERVER })));
      const pending = (yield* recorded(stack))!.attr;
      server.nodes = ["node-2"];
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect((yield* recorded(stack))!.attr).toEqual(pending);
      expect(fake.writes()).toEqual([`network.create ${pending.name}`]);
    }),
  );

  test.provider("removes nothing once the server reports another node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      server.nodes = ["node-2"];
      const changed = { _tag: "Dokploy.WorkloadServerUnusable", reason: "node-changed" };
      expect(
        yield* deployFailure(stack.deploy(declare({ serverId: SERVER, internal: true }))),
      ).toMatchObject(changed);
      expect(yield* destroyFailure(stack)).toMatchObject(changed);
      expect(fake.writes()).toEqual([`network.create ${network.name}`]);
      expect(fake.rows.has(network.networkId)).toBe(true);
      server.nodes = ["node-1"];
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider("never reads an unreachable server as a gone network", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      // Its Swarm cannot be read, or only the network's inspect fails.
      const cuts: ReadonlyArray<() => () => void> = [
        () => {
          server.up = false;
          return () => {
            server.up = true;
          };
        },
        () => {
          fake.intercepts["network.inspect"] = () => refusal("network.inspect", 400, SSH_FAILED);
          return () => {
            delete fake.intercepts["network.inspect"];
          };
        },
      ];
      for (const cut of cuts) {
        const restore = cut();
        yield* deployFailure(timed(stack.deploy(declare({ serverId: SERVER }))));
        expect(yield* Effect.flip(timed(stack.destroy()))).toBeDefined();
        expect(fake.writes()).toEqual([`network.create ${network.name}`]);
        expect(fake.rows.has(network.networkId)).toBe(true);
        expect((yield* recorded(stack))!.attr).toMatchObject({ networkId: network.networkId });
        restore();
      }
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider("reads the containers on a remote network from its server", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const first = yield* stack.deploy(declare({ serverId: SERVER }));
      fake.attach(first.name, "a".repeat(64), composeLabels(ownerOf(stack), "cmp1"), SERVER);
      // A container of the same id on the Dokploy host carries no marker.
      fake.attach(first.name, "a".repeat(64));
      const second = yield* stack.deploy(declare({ serverId: SERVER, internal: true }));
      expect(second).toMatchObject({ networkId: "net2", serverId: SERVER, internal: true });
      expect(fake.writes().at(-1)).toBe("network.remove net1");

      // A container on the server that is not this stack's keeps it.
      fake.attach(second.name, "b".repeat(64), {}, SERVER);
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        reason: "attached-elsewhere",
        containerIds: ["b".repeat(12)],
      });
    }),
  );
});

describe("Network on a remote server, its checks", () => {
  const SERVER = "srv-1";

  test.provider("refuses a resumed destroy's generation on another server", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      fake.inUse.add(`${SERVER}/${network.name}`);
      yield* destroyFailure(stack);
      fake.inUse.clear();
      // The next deploy resumes the generation the destroy left, with no diff.
      const error = yield* deployFailure(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        networkName: network.name,
        reason: "server",
      });
      expect(fake.bodies("network.create")).toHaveLength(1);
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );

  /**
   * Deploy a network on the server, then a change that replaces it and
   * fails before the new network's name is recorded: the server turns
   * inactive once the plan has read the old network.
   */
  const interruptedReplacement = (stack: ScratchStack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const old = yield* stack.deploy(declare({ serverId: SERVER }));
      once("network.inspect", (_body, _url, real) => {
        const answer = real();
        server.row.serverStatus = "inactive";
        return answer;
      });
      yield* deployFailure(stack.deploy(declare({ serverId: SERVER, internal: true })));
      expect((yield* recorded(stack))?.status).toBe("replacing");
      server.row.serverStatus = "active";
      return { old, server };
    });

  test.provider("refuses to resume a replacement on another server than the old network", (stack) =>
    Effect.gen(function* () {
      const { old } = yield* interruptedReplacement(stack);
      const error = yield* deployFailure(stack.deploy(declare({ internal: true })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        networkName: old.name,
        reason: "server",
      });
      expect(fake.bodies("network.create")).toHaveLength(1);
      expect(fake.docker.size).toBe(0);
      expect(fake.rows.has(old.networkId)).toBe(true);
      // Back on the old network's server, the replacement goes ahead.
      const next = yield* stack.deploy(declare({ serverId: SERVER, internal: true }));
      expect(next).toMatchObject({ serverId: SERVER, nodeId: "node-1", internal: true });
      expect(fake.rows.has(old.networkId)).toBe(false);
      yield* stack.destroy();
    }),
  );

  test.provider("refuses to resume a replacement once the server reports another node", (stack) =>
    Effect.gen(function* () {
      const { old, server } = yield* interruptedReplacement(stack);
      server.nodes = ["node-2"];
      const error = yield* deployFailure(
        stack.deploy(declare({ serverId: SERVER, internal: true })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        serverId: SERVER,
        reason: "node-changed",
      });
      expect(fake.bodies("network.create")).toHaveLength(1);
      expect(fake.rows.has(old.networkId)).toBe(true);
      server.nodes = ["node-1"];
      yield* stack.deploy(declare({ serverId: SERVER, internal: true }));
      expect(fake.rows.has(old.networkId)).toBe(false);
      yield* stack.destroy();
    }),
  );

  test.provider("sends the retry of a lost create of a set name only where it went", (stack) =>
    Effect.gen(function* () {
      const name = "alchemy-test-fixed";
      const props = (serverId: string | undefined) =>
        serverId === undefined ? { name } : { name, serverId };
      const moves: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
        [SERVER, "srv-2"],
        [undefined, SERVER],
        [SERVER, undefined],
      ];
      for (const [from, to] of moves) {
        fake.reset();
        fake.addServer(SERVER);
        fake.addServer("srv-2");
        once("network.create", appliedThenLost);
        yield* deployFailure(stack.deploy(declare(props(from))));
        const error = yield* deployFailure(stack.deploy(declare(props(to))));
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkReplacementRefused",
          networkName: name,
          reason: "server",
        });
        expect(fake.bodies("network.create")).toHaveLength(1);
        expect(fake.dockerOf(from ?? null).has(name)).toBe(true);
        expect(fake.dockerOf(to ?? null).has(name)).toBe(false);
        // A name set in the props is never taken over by name: destroy
        // leaves the network the create made. On a server it keeps the
        // create's record while that network is there.
        if (from !== undefined) {
          expect(yield* destroyFailure(stack)).toMatchObject({
            _tag: "Dokploy.NetworkRemovalUnconfirmed",
            reason: "present",
            lostCreate: true,
          });
          expect(fake.dockerOf(from).has(name)).toBe(true);
          fake.rows.clear();
          fake.dockerOf(from).delete(name);
        }
        yield* stack.destroy();
        expect(fake.dockerOf(from ?? null).has(name)).toBe(from === undefined);
        expect(yield* recorded(stack)).toBeUndefined();
      }
    }),
  );

  test.provider("sends the retry of a lost create of a set name only to its node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const name = "alchemy-test-fixed";
      once("network.create", appliedThenLost);
      yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      server.nodes = ["node-2"];
      const error = yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        serverId: SERVER,
        reason: "node-changed",
      });
      expect(fake.bodies("network.create")).toHaveLength(1);
    }),
  );

  test.provider("keeps a lost create of a set name until its server shows the name gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const name = "alchemy-test-fixed-lost";
      once("network.create", appliedThenLost);
      yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      expect((yield* recorded(stack))!.attr).toMatchObject({
        name,
        serverId: SERVER,
        nodeId: "node-1",
      });
      const present = yield* destroyFailure(stack);
      expect(present).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        networkName: name,
        serverId: SERVER,
        reason: "present",
        lostCreate: true,
      });
      expect(present.message).toContain("alchemy state rm <stack>/<stage>/<resource>");
      // Unregistering the server drops its rows and leaves its Docker networks.
      fake.servers.delete(SERVER);
      fake.rows.delete("net1");
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        reason: "server-gone",
        lostCreate: true,
      });
      expect((yield* recorded(stack))!.attr).toMatchObject({ name, serverId: SERVER });
      expect(fake.dockerOf(SERVER).get(name)?.Id).toBe("docker1");
      expect(fake.writes()).toEqual([`network.create ${name}`]);
      // Back, and the network removed by hand, it is shown gone.
      fake.addServer(SERVER);
      fake.dockerOf(SERVER).delete(name);
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("forgets a lost create of a set name that made nothing on its server", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const name = "alchemy-test-fixed-lost";
      once("network.create", () => lost);
      yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
      expect(fake.writes()).toEqual([`network.create ${name}`]);
      // A first create Docker refused made nothing, and reads nothing.
      fake.foreign(name, SERVER);
      const refused = yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      expect(refused).toMatchObject({ _tag: "Dokploy.NetworkNameTaken" });
      const sent = fake.sent.length;
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
      expect(fake.sent.slice(sent).map((call) => call.procedure)).toEqual([]);
      expect(fake.dockerOf(SERVER).has(name)).toBe(true);
    }),
  );

  test.provider(
    "forgets a lost create of a set name beside a network of a driver the listing leaves out",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        const name = "alchemy-test-foreign-lan";
        const networks = fake.dockerOf(SERVER);
        networks.set(name, {
          Id: "foreign",
          Name: name,
          Driver: "macvlan",
          Attachable: false,
          Internal: false,
          EnableIPv6: false,
        } as any);
        // Docker refuses the duplicate, and that answer never comes back.
        once("network.create", appliedThenLost);
        yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
        expect((yield* recorded(stack))!.attr).toMatchObject({ name, serverId: SERVER });
        // Dokploy lists only bridge and overlay networks.
        once("network.networksToSync", () => ok({ importable: [], missing: [], changed: [] }));
        yield* stack.destroy();
        // The create could have made no network of that driver, so the
        // record goes, and the macvlan network is neither taken nor removed.
        expect(yield* recorded(stack)).toBeUndefined();
        expect(networks.get(name)?.Id).toBe("foreign");
        expect(fake.writes()).toEqual([`network.create ${name}`]);
      }),
  );

  test.provider(
    "keeps a lost create of a set name while a row there names a network of any driver",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        const name = "alchemy-test-row-backed-lan";
        // A row Dokploy made for a bridge network, which was then replaced
        // outside Dokploy with a macvlan network of the same name.
        fake.rows.set("foreign", {
          networkId: "foreign",
          name,
          dockerId: null,
          driver: "bridge",
          internal: false,
          attachable: false,
          enableIPv6: false,
          serverId: SERVER,
        });
        fake.dockerOf(SERVER).set(name, {
          Id: "foreign-docker",
          Name: name,
          Driver: "macvlan",
          Attachable: false,
          Internal: false,
          EnableIPv6: false,
        } as any);
        once("network.create", appliedThenLost);
        yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
        // The listing does not list the row missing, which shows a network
        // of the name is there, not which driver it has.
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkRemovalUnconfirmed",
          reason: "present",
          lostCreate: true,
        });
        expect(error.message).toContain("which may be of any driver");
        expect(fake.dockerOf(SERVER).get(name)?.Driver).toBe("macvlan");
        expect((yield* recorded(stack))!.attr).toMatchObject({ name, serverId: SERVER });
        expect(fake.writes()).toEqual([`network.create ${name}`]);
      }),
  );

  test.provider("sends a create Docker refused for its name to another server", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      fake.addServer("srv-2");
      const name = "alchemy-test-fixed";
      fake.foreign(name, SERVER);
      const error = yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkNameTaken", serverId: SERVER });
      const network = yield* stack.deploy(declare({ name, serverId: "srv-2" }));
      expect(network).toMatchObject({ name, serverId: "srv-2" });
      yield* stack.destroy();
      expect(fake.dockerOf(SERVER).has(name)).toBe(true);
    }),
  );

  test.provider("refuses a reconcile for another server than state records", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      const provider = (yield* Providers).get<Network>(
        "Dokploy.Network",
      ) as ProviderService<Network>;
      const error = yield* Effect.flip(
        provider.reconcile({
          id: "Shared",
          fqn: "Shared",
          instanceId: "instance",
          news: {},
          olds: { serverId: SERVER },
          output: network,
        } as never),
      ).pipe(Effect.provideService(Stack, { name: stack.name, resources: {} } as never));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReplacementRefused",
        networkName: network.name,
        reason: "server",
      });
      expect(fake.writes()).toEqual([`network.create ${network.name}`]);
      yield* stack.destroy();
    }),
  );

  test.provider("confirms a gone row in the listing of its own server", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      fake.intercepts["network.one"] = () => refusal("network.one", 404, "Network not found");
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.AbsenceNotConfirmed",
        id: network.networkId,
      });
      expect(fake.writes()).toEqual([`network.create ${network.name}`]);
      delete fake.intercepts["network.one"];
      yield* stack.destroy();
    }),
  );

  test.provider("clears a stale row on the server only from a read its node frames", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      once("network.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ serverId: SERVER })));
      const pending = (yield* recorded(stack))!.attr;
      fake.dockerOf(SERVER).delete(pending.name);
      // The server's address reaches another machine once the inspect answered.
      once("network.inspect", (body, url, real) => {
        server.nodes = ["node-2"];
        return real();
      });
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReadUnframed",
        networkName: pending.name,
        serverId: SERVER,
        nodeId: "node-1",
      });
      expect(fake.writes()).toEqual([`network.create ${pending.name}`]);
      expect(fake.rows.has("net1")).toBe(true);
    }),
  );

  test.provider("keeps a network whose server Dokploy no longer has", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      // Removing the server drops its network rows and leaves Docker's networks.
      fake.servers.delete(SERVER);
      fake.rows.delete(network.networkId);
      const gone = yield* destroyFailure(stack);
      expect(gone).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        networkName: network.name,
        serverId: SERVER,
        nodeId: "node-1",
        reason: "server-gone",
      });
      expect(gone.message).toContain("alchemy state rm <stack>/<stage>/<resource>");
      expect((yield* recorded(stack))?.attr).toMatchObject({ networkId: network.networkId });
      // The machine is back under the same id, its network still there.
      fake.addServer(SERVER);
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        reason: "present",
      });
      expect(fake.dockerOf(SERVER).get(network.name)?.Id).toBe(network.dockerId);
      expect((yield* recorded(stack))?.attr).toMatchObject({ networkId: network.networkId });
      // Removed by hand, it is shown gone.
      fake.dockerOf(SERVER).delete(network.name);
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("keeps a network whose row is gone while its server cannot be read", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      fake.rows.delete(network.networkId);
      server.row.serverStatus = "inactive";
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        networkName: network.name,
        serverId: SERVER,
        reason: "unproven",
      });
      server.row = {};
      server.nodes = ["node-2"];
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        reason: "unproven",
      });
      expect((yield* recorded(stack))!.attr).toMatchObject({ dockerId: network.dockerId });
      // Dokploy cannot reach the server, so its Swarm cannot be read at all.
      server.nodes = ["node-1"];
      server.up = false;
      expect(yield* timed(destroyFailure(stack))).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        reason: "unproven",
      });
      server.up = true;
      expect((yield* recorded(stack))!.attr).toMatchObject({ dockerId: network.dockerId });
      fake.dockerOf(SERVER).delete(network.name);
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("keeps a network whose row a sent removal no longer finds", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      const row = { ...fake.rows.get(network.networkId)! };
      // The row goes after the last read, before Dokploy looks it up.
      once("network.remove", (_body, _url, real) => {
        fake.rows.delete(network.networkId);
        return real();
      });
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        networkName: network.name,
        reason: "present",
      });
      expect(fake.dockerOf(SERVER).get(network.name)?.Id).toBe(network.dockerId);
      fake.rows.set(network.networkId, row);
      // Unregistering the server drops the row once the removal was sent.
      once("network.remove", (_body, _url, real) => {
        fake.servers.delete(SERVER);
        fake.rows.delete(network.networkId);
        return real();
      });
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        reason: "server-gone",
      });
      expect((yield* recorded(stack))!.attr).toMatchObject({ dockerId: network.dockerId });
      expect(fake.dockerOf(SERVER).get(network.name)?.Id).toBe(network.dockerId);
    }),
  );

  test.provider("replaces a network whose row is gone only once Docker shows it gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const network = yield* stack.deploy(declare({ serverId: SERVER }));
      fake.rows.delete(network.networkId);
      const present = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(present).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        networkName: network.name,
        reason: "present",
      });
      // A listing Dokploy cannot make proves nothing.
      once("network.networksToSync", () => refusal("network.networksToSync", 400, SSH_FAILED));
      const unproven = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(unproven).toMatchObject({
        _tag: "Dokploy.NetworkRemovalUnconfirmed",
        reason: "unproven",
      });
      expect(fake.bodies("network.create")).toHaveLength(1);
      fake.dockerOf(SERVER).delete(network.name);
      const next = yield* stack.deploy(declare({ serverId: SERVER }));
      expect(next.networkId).not.toBe(network.networkId);
      yield* stack.destroy();
    }),
  );

  test.provider(
    "creates nothing again for a lost create whose row went and network stayed",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        once("network.create", appliedThenLost);
        yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
        const pending = (yield* recorded(stack))!.attr;
        fake.rows.delete("net1");
        const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkRemovalUnconfirmed",
          networkName: pending.name,
          reason: "present",
        });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.NetworkRemovalUnconfirmed",
        });
        expect(fake.bodies("network.create")).toHaveLength(1);
        expect((yield* recorded(stack))?.attr).toMatchObject({ name: pending.name });
      }),
  );

  test.provider("records no Docker id read off the recorded node after a create", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const name = "alchemy-test-shared";
      // Once the create is done, the server's address reaches another
      // machine, where a network of the same name has another id.
      once("network.create", (_body, _url, real) => {
        const answer = real();
        server.nodes = ["node-2"];
        fake.dockerOf(SERVER).get(name)!.Id = "other-daemon-id";
        return answer;
      });
      const error = yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      const pending = (yield* recorded(stack))!.attr;
      expect(pending).toMatchObject({ name, rowId: "net1", nodeId: "node-1" });
      expect(pending.dockerId).toBeUndefined();
      // Back on its node, the create is recovered by the row it answered.
      server.nodes = ["node-1"];
      fake.dockerOf(SERVER).get(name)!.Id = "docker1";
      const network = yield* stack.deploy(declare({ name, serverId: SERVER }));
      expect(network).toMatchObject({ networkId: "net1", dockerId: "docker1", nodeId: "node-1" });
      expect(fake.bodies("network.create")).toHaveLength(1);
      yield* stack.destroy();
      expect(fake.dockerOf(SERVER).has(name)).toBe(false);
    }),
  );

  test.provider("records no Docker id from a read its node does not frame", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const name = "alchemy-test-shared";
      once("network.inspect", (_body, _url, real) => {
        const answer = real();
        server.nodes = ["node-2"];
        return answer;
      });
      const error = yield* deployFailure(stack.deploy(declare({ name, serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkReadUnframed",
        networkName: name,
        serverId: SERVER,
        nodeId: "node-1",
      });
      expect((yield* recorded(stack))!.attr).toMatchObject({ name, rowId: "net1" });
      server.nodes = ["node-1"];
      const network = yield* stack.deploy(declare({ name, serverId: SERVER }));
      expect(network).toMatchObject({ networkId: "net1", dockerId: "docker1" });
      // Destroy removes only from a read the node frames, too.
      once("network.inspect", (_body, _url, real) => {
        const answer = real();
        server.nodes = ["node-2"];
        return answer;
      });
      expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.NetworkReadUnframed" });
      expect(fake.rows.has("net1")).toBe(true);
      server.nodes = ["node-1"];
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider("replaces only from container reads its node frames", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const first = yield* stack.deploy(declare({ serverId: SERVER }));
      fake.attach(first.name, "a".repeat(64), composeLabels(ownerOf(stack), "cmp1"), SERVER);
      // The labels are read once the server's address reaches another machine.
      once("docker.getConfig", (_body, _url, real) => {
        server.nodes = ["node-2"];
        return real();
      });
      const error = yield* deployFailure(
        stack.deploy(declare({ serverId: SERVER, internal: true })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkReadUnframed", nodeId: "node-1" });
      expect(fake.bodies("network.create")).toHaveLength(1);
      server.nodes = ["node-1"];
      const second = yield* stack.deploy(declare({ serverId: SERVER, internal: true }));
      expect(second.networkId).not.toBe(first.networkId);
    }),
  );

  test.provider("records no network Dokploy made on another server than asked", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      once("network.create", (body, url, real) => {
        delete body.serverId;
        return real();
      });
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkOwnershipChanged",
        networkId: "net1",
        reason: "server",
      });
    }),
  );
});
