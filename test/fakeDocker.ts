import { fixtureReply, fakeDokploy, refusal, type Reply, type Route } from "./fakeDokploy.ts";

// A fake Dokploy that reads Docker per server, as Dokploy v0.31.4 does: a
// read without `serverId` asks the Dokploy host, one with it asks that
// server over SSH. A server that cannot be reached answers every CLI read
// as Dokploy answers any Docker error, empty, and `cluster.getNodes`, which
// goes through Docker's API, with a 500 (`services/docker.ts`,
// `routers/cluster.ts`).

/** The key of the Dokploy host's own Docker. */
export const HOST = "host";

/** A container as `docker ps -a` lists it. */
export interface FakeContainer {
  readonly containerId: string;
  readonly name: string;
  /** `running`, `exited`, `created`, ... as `docker ps` shows `{{.State}}`. */
  readonly state: string;
  /** The Swarm service whose task it runs. */
  readonly service?: string;
  /** The Compose project it belongs to. */
  readonly project?: string;
}

/** One Docker. Tests change it between reads to cut or restore the connection. */
export interface Daemon {
  /** Whether Dokploy reaches this Docker. */
  up: boolean;
  /** `docker inspect` bodies by id or name. */
  readonly objects: Record<string, unknown>;
  /** `docker service ps` lines by service name. */
  readonly tasks: Record<string, ReadonlyArray<Record<string, string>>>;
  /** `docker service ls`, before Dokploy drops the names that start `dokploy-`. */
  readonly services: Array<{ readonly ID: string; readonly Name: string }>;
  readonly containers: Array<FakeContainer>;
  /** The Swarm nodes by id; each is a ready, active manager. */
  readonly nodes: Array<string>;
  /**
   * What the next `cluster.getNodes` reads answer, in order: node ids, or
   * `undefined` for a connection that fails. Once used up, it answers from
   * `up` and `nodes`.
   */
  readonly cluster?: Array<ReadonlyArray<string> | undefined>;
  /** Procedures this Docker's reads never answer, as a read that stalls. */
  readonly stalls?: ReadonlyArray<string>;
  /** Procedures whose next read fails with a 500, each listed once per failure. */
  readonly failOnce?: Array<string>;
}

/** A Docker with nothing in it but what `change` sets, reachable. */
export const daemon = (change: Partial<Daemon> = {}): Daemon => ({
  up: true,
  objects: {},
  tasks: {},
  services: [],
  containers: [],
  nodes: ["node-1"],
  ...change,
});

/** The panel's own Swarm service and task container, which only the Dokploy host runs. */
export const PANEL_SERVICE = { ID: "pnl000000001", Name: "dokploy" };
export const PANEL_CONTAINER: FakeContainer = {
  containerId: "aaaaaaaaaaaa",
  name: "dokploy.1.kq8w2zv5mxt3n7r1c4d6f9h0j",
  state: "running",
  service: "dokploy",
};

/** The Traefik container Dokploy's install starts on a server. */
export const TRAEFIK: FakeContainer = {
  containerId: "bbbbbbbbbbbb",
  name: "dokploy-traefik",
  state: "running",
};

/** The Dokploy host's Docker: the panel's service and container, and its Traefik. */
export const hostDaemon = (change: Partial<Daemon> = {}): Daemon =>
  daemon({
    services: [PANEL_SERVICE],
    containers: [PANEL_CONTAINER, TRAEFIK],
    ...change,
  });

/** A remote server's Docker after Dokploy's install: Traefik and nothing else. */
export const serverDaemon = (change: Partial<Daemon> = {}): Daemon =>
  daemon({ containers: [TRAEFIK], nodes: ["node-remote"], ...change });

/** `docker inspect` of a Swarm service `name` with the full id `id`, owned by `owner`. */
export const serviceBody = (id: string, name: string, owner: string) => {
  const body = structuredClone(fixtureReply("service/docker.getConfig.service-by-id").body) as any;
  body.ID = id;
  body.Spec.Name = name;
  body.Spec.TaskTemplate.ContainerSpec.Image = "traefik/whoami:v1.11";
  body.Spec.TaskTemplate.ContainerSpec.Labels = { "dokploy.application.id": owner };
  return body;
};

const ok = (body: unknown): Reply => ({ status: 200, body });

/** The states `docker ps` lists without `-a`: a container that is not stopped. */
const LISTED_BY_PS = new Set(["running", "paused", "restarting"]);
const EMPTY: Reply = { status: 200, body: "", contentType: "application/json" };

const line = (container: FakeContainer) => ({
  containerId: container.containerId,
  name: container.name,
  state: container.state,
});

/** A request the fake received: which Docker it asked, and its query without `serverId`. */
export interface Asked {
  readonly procedure: string;
  /** `serverId` as sent, or `undefined` when the request sent none. */
  readonly serverId: string | undefined;
  readonly params: Record<string, string>;
}

/**
 * The Docker reads of a fake Dokploy, answered from `daemons`: the Dokploy
 * host's under {@link HOST}, each server's under its id. A `serverId` it
 * does not hold is refused as Dokploy refuses an unknown server. Every
 * Docker read is pushed to `asked`.
 */
export const dockerRoutes = (
  daemons: Record<string, Daemon>,
  asked: Array<Asked>,
): Record<string, Route> => {
  const route =
    (procedure: string, answer: (docker: Daemon, params: Record<string, string>) => Reply) =>
    (url: URL): Reply => {
      const params = Object.fromEntries(url.searchParams);
      const { serverId, ...rest } = params;
      asked.push({ procedure, serverId, params: rest });
      const docker = daemons[serverId ?? HOST];
      if (docker === undefined) return refusal(procedure, 404, "Server not found");
      if (docker.stalls?.includes(procedure) === true) return { ...EMPTY, stalls: true };
      const failing = docker.failOnce?.indexOf(procedure) ?? -1;
      if (failing >= 0) {
        docker.failOnce!.splice(failing, 1);
        return { status: 500, body: { message: "Internal error", code: "INTERNAL_SERVER_ERROR" } };
      }
      return answer(docker, rest);
    };
  const cli =
    (empty: Reply, answer: (docker: Daemon, params: Record<string, string>) => Reply) =>
    (docker: Daemon, params: Record<string, string>) =>
      docker.up ? answer(docker, params) : empty;
  return {
    "docker.getConfig": route(
      "docker.getConfig",
      cli(EMPTY, (docker, { containerId = "" }) =>
        docker.objects[containerId] === undefined ? EMPTY : ok(docker.objects[containerId]),
      ),
    ),
    "docker.getServiceContainersByAppName": route(
      "docker.getServiceContainersByAppName",
      cli(ok([]), (docker, { appName = "" }) => ok(docker.tasks[appName] ?? [])),
    ),
    "docker.getContainersByAppNameMatch": route(
      "docker.getContainersByAppNameMatch",
      cli(ok([]), (docker, { appName = "", appType }) =>
        ok(
          docker.containers
            .filter((container) =>
              appType === "docker-compose"
                ? container.project === appName
                : new RegExp(appName).test(container.name),
            )
            .map(line),
        ),
      ),
    ),
    // `docker ps` without `-a`: only containers that are not stopped
    // (`getContainersByAppLabel` in `services/docker.ts`, v0.31.4).
    "docker.getContainersByAppLabel": route(
      "docker.getContainersByAppLabel",
      cli(ok([]), (docker, { appName = "" }) =>
        ok(
          docker.containers
            .filter(
              (container) => container.service === appName && LISTED_BY_PS.has(container.state),
            )
            .map(line),
        ),
      ),
    ),
    "swarm.getNodeApps": route(
      "swarm.getNodeApps",
      cli(ok([]), (docker) =>
        ok(docker.services.filter((service) => !service.Name.startsWith("dokploy-"))),
      ),
    ),
    "swarm.getNodes": route(
      "swarm.getNodes",
      cli(EMPTY, (docker) =>
        ok(docker.nodes.map((ID) => ({ ID, Status: "Ready", Availability: "Active" }))),
      ),
    ),
    "cluster.getNodes": route("cluster.getNodes", (docker) => {
      const nodes =
        docker.cluster !== undefined && docker.cluster.length > 0
          ? docker.cluster.shift()
          : docker.up
            ? docker.nodes
            : undefined;
      return nodes === undefined
        ? { status: 500, body: { message: "connect ECONNREFUSED", code: "INTERNAL_SERVER_ERROR" } }
        : ok(
            nodes.map((ID) => ({
              ID,
              Spec: { Role: "manager", Availability: "active" },
              Status: { State: "ready" },
            })),
          );
    }),
  };
};

/** A fake Dokploy that answers only the Docker reads of {@link dockerRoutes}, kept in `asked`. */
export const fakeDocker = (daemons: Record<string, Daemon>) => {
  const asked: Array<Asked> = [];
  return { ...fakeDokploy(dockerRoutes(daemons, asked)), asked };
};
