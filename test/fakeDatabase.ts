import { readFileSync } from "node:fs";
import { Redacted } from "effect";
import { ID_FIELDS, type Engine } from "../src/api/database.ts";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { swarmEnv } from "../src/internal/Env.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

// A Dokploy instance that keeps the database rows of one engine and their
// Swarm services in memory and answers as Dokploy v0.31.4 does
// (`probes/fixtures/databases/`): create adds the data mount row, deploy
// builds the service from the row the way the engine's builder in
// `utils/databases/` does, and every request is recorded. As probed for
// every engine, `saveExternalPort` answers with the row read before its
// write, while the new task has not started yet.

/** A database row as `<engine>.one` answers it, keyed by the engine's id field. */
export type DbRow = Record<string, any> & { appName: string; databasePassword: string };

/**
 * A task's state: `running`; `preparing`, a new task Swarm has not started
 * yet; `stopping`, an old task told to shut down that still runs; or
 * `shutdown`.
 */
export type TaskState = "running" | "preparing" | "stopping" | "shutdown";

/** A Swarm service as `docker.getConfig` answers it, with its tasks. */
export interface DbService {
  inspect: Record<string, any>;
  tasks: Array<{ taskId: string; forceUpdate: number; image: string; state: TaskState }>;
  /** The remote server whose Docker runs it, or `null` for the Dokploy host's. */
  serverId?: string | null;
}

/**
 * A remote server, as `server.one` answers it, and its Docker as Dokploy
 * reaches it over SSH. Tests change it between reads to cut or restore the
 * connection or to put another machine at its address.
 */
export interface DbServer {
  /** Whether Dokploy reaches the server. */
  up: boolean;
  /** Its Swarm node ids; each is a ready, active manager. */
  nodes: Array<string>;
  /** Columns of its `server.one` row that differ from a usable deploy server's. */
  row: Record<string, unknown>;
}

/** How `docker service ps` lists a task in each state, as Dokploy parses it. */
const TASK_LINES: Record<TaskState, { state: string; currentState: string }> = {
  running: { state: "Running", currentState: "Running 2 seconds ago" },
  preparing: { state: "Ready", currentState: "Preparing 1 second ago" },
  stopping: { state: "Shutdown", currentState: "Running 3 seconds ago" },
  shutdown: { state: "Shutdown", currentState: "Shutdown 1 second ago" },
};

/** Answers a request instead of the fake; `real` applies it as the fake would and answers. */
export type Intercept = (body: any, url: URL, real: () => Reply) => Reply;

/** A 502 from the gateway: the request may or may not have been applied. */
export const lost: Reply = { status: 502, body: "<html>502 Bad Gateway</html>" };

/** The id Docker gives `dokploy-network`, as a service's task template names it. */
export const DEFAULT_NETWORK_ID = "l90df3wk1vt2jsiz2pdvcx1ii";

export const ENVIRONMENT_ID = "e1";
export const PROJECT_ID = "p1";

/** What differs between the engines' rows and builders. */
interface EngineShape {
  readonly image: string;
  readonly port: number;
  /** The finder's 404 message. */
  readonly notFound: string;
  /** The columns `create` stores besides the common ones. */
  readonly columns: Record<string, unknown>;
  /** The data path Dokploy's create gives the mount row on `version`. */
  readonly mountPath: (image: string, version: string) => string;
  /** The env Dokploy builds before it appends the row's. */
  readonly env: (row: DbRow) => string;
  /** The entrypoint and arguments Dokploy gives the container, when it gives any. */
  readonly command?: (
    row: DbRow,
    exec: boolean,
  ) => { Command?: Array<string>; Args?: Array<string> };
  readonly stopGracePeriod: number;
}

/** The Postgres major version Dokploy v0.31.13 and later read from an extension image's tag. */
const familyMajor = (image: string) => {
  if (
    !/(?:^|\/)(?:postgis\/postgis|pgvector\/pgvector|timescale\/timescaledb)(?::|@|$)/.test(image)
  ) {
    return undefined;
  }
  const tag = /:([^:/]+)$/.exec(image.split("@")[0]!)?.[1] ?? "";
  return [/^pg(\d+)(?:$|[-.])/i, /-pg(\d+)(?:$|[-.])/i, /^(\d+)(?:$|[-.])/]
    .map((form) => form.exec(tag)?.[1])
    .find((major) => major !== undefined);
};

/**
 * Where Dokploy `version` mounts the data volume of a Postgres created
 * with `image`: `getMountPath` in `services/postgres.ts`, and from
 * v0.31.13 on in `utils/databases/mount-path.ts`, which also knows the
 * extension images.
 */
export const postgresMountPath = (image: string, version: string) => {
  const patch = /^v0\.31\.(\d+)$/.exec(version)?.[1];
  const major = Number(
    /postgres:(\d+)/.exec(image)?.[1] ??
      (patch === undefined || Number(patch) >= 13 ? familyMajor(image) : undefined) ??
      0,
  );
  return major >= 18 ? `/var/lib/postgresql/${major}/docker` : "/var/lib/postgresql/data";
};

const SHAPES: Record<Engine, EngineShape> = {
  postgres: {
    image: "postgres:17.5-alpine",
    port: 5432,
    notFound: "Postgres not found",
    columns: { databaseName: "app", databaseUser: "app" },
    mountPath: postgresMountPath,
    env: (row) =>
      `POSTGRES_DB="${row.databaseName}"\nPOSTGRES_USER="${row.databaseUser}"\nPOSTGRES_PASSWORD="${row.databasePassword}"`,
    stopGracePeriod: 30_000_000_000,
  },
  mysql: {
    image: "mysql:8.4.3",
    port: 3306,
    notFound: "MySql not found",
    columns: { databaseName: "app", databaseUser: "app", databaseRootPassword: "" },
    mountPath: () => "/var/lib/mysql",
    env: (row) =>
      `MYSQL_USER="${row.databaseUser}"\nMYSQL_DATABASE="${row.databaseName}"\nMYSQL_PASSWORD="${row.databasePassword}"\nMYSQL_ROOT_PASSWORD="${row.databaseRootPassword}"`,
    stopGracePeriod: 30_000_000_000,
  },
  mariadb: {
    image: "mariadb:11.4.5",
    port: 3306,
    notFound: "Mariadb not found",
    columns: { databaseName: "app", databaseUser: "app", databaseRootPassword: "" },
    mountPath: () => "/var/lib/mysql",
    env: (row) =>
      `MARIADB_DATABASE="${row.databaseName}"\nMARIADB_USER="${row.databaseUser}"\nMARIADB_PASSWORD="${row.databasePassword}"\nMARIADB_ROOT_PASSWORD="${row.databaseRootPassword}"`,
    stopGracePeriod: 30_000_000_000,
  },
  mongo: {
    image: "mongo:8.0.12",
    port: 27017,
    notFound: "Mongo not found",
    columns: { databaseUser: "app", replicaSets: false },
    mountPath: () => "/data/db",
    env: (row) =>
      `MONGO_INITDB_ROOT_USERNAME="${row.databaseUser}"\nMONGO_INITDB_ROOT_PASSWORD="${row.databasePassword}"`,
    stopGracePeriod: 30_000_000_000,
  },
  redis: {
    image: "redis:7.4.2-alpine",
    port: 6379,
    notFound: "Redis not found",
    columns: {},
    mountPath: () => "/data",
    env: (row) => `REDIS_PASSWORD="${row.databasePassword}"`,
    // `command || args` replaces the default entrypoint, even with no arguments.
    command: (row, exec) =>
      row.command || row.args
        ? {
            ...(row.command ? { Command: row.command.split(" ") } : {}),
            ...(row.args?.length > 0 ? { Args: row.args } : {}),
          }
        : {
            Command: ["/bin/sh"],
            Args: [
              "-c",
              `${exec ? "exec " : ""}redis-server --requirepass ${row.databasePassword}`,
            ],
          },
    stopGracePeriod: 10_000_000_000,
  },
};

/** A row of `engine` as Dokploy `version` creates it; `change` overrides any column. */
export const databaseRow = (
  engine: Engine,
  change: Partial<DbRow> & { appName: string },
  version = "v0.31.4",
): DbRow => {
  const shape = SHAPES[engine];
  const id = change[ID_FIELDS[engine]] as string;
  return {
    name: change.appName,
    description: null,
    ...shape.columns,
    databasePassword: "",
    dockerImage: shape.image,
    command: null,
    args: null,
    env: null,
    externalPort: null,
    replicas: 1,
    labelsSwarm: null,
    environmentId: ENVIRONMENT_ID,
    serverId: null,
    applicationStatus: "idle",
    healthCheckSwarm: null,
    restartPolicySwarm: null,
    placementSwarm: null,
    stopGracePeriodSwarm: null,
    updateConfigSwarm: null,
    rollbackConfigSwarm: null,
    modeSwarm: null,
    networkSwarm: null,
    endpointSpecSwarm: null,
    networkIds: [],
    detachDokployNetwork: false,
    environment: {
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      project: { projectId: PROJECT_ID, organizationId: "org-1" },
    },
    // Dokploy has no backups of Redis, so its row has no list of them.
    ...(engine === "redis" ? {} : { backups: [] }),
    mounts: [
      {
        mountId: `m-${id}`,
        type: "volume",
        volumeName: `${change.appName}-data`,
        mountPath: shape.mountPath(change.dockerImage ?? shape.image, version),
      },
    ],
    ...change,
  };
};

/** The id prefix the fake gives new rows of each engine. */
const ID_PREFIXES: Record<Engine, string> = {
  postgres: "pg",
  mysql: "my",
  mariadb: "ma",
  mongo: "mo",
  redis: "rd",
};

const EMPTY: Reply = { status: 200, body: "", contentType: "application/json" };

/** A usable deploy server's row, as Dokploy answers `server.one`. */
const SERVER_ROW = JSON.parse(
  readFileSync(
    new URL("../probes/fixtures/deps-a/server/server.create.json", import.meta.url),
    "utf8",
  ),
).sample;

/** The 500 Dokploy answers when its SSH connection to a server fails. */
const unreachable: Reply = {
  status: 500,
  body: { message: "Timed out while waiting for handshake", code: "INTERNAL_SERVER_ERROR" },
};

export const fakeDatabase = (engine: Engine, routes: Record<string, Route> = {}) => {
  const shape = SHAPES[engine];
  const idField = ID_FIELDS[engine];
  const rows = new Map<string, DbRow>();
  const services = new Map<string, DbService>();
  /**
   * Remote servers by id. A Docker read with a `serverId` asks that
   * server's Docker, one without asks the Dokploy host's, as Dokploy
   * v0.31.4 does (`services/docker.ts`, `routers/cluster.ts`). A server
   * that cannot be reached answers every CLI read empty and
   * `cluster.getNodes` with a 500 (`remote/main/*.cut-one.json`).
   */
  const servers = new Map<string, DbServer>();
  /** Every Docker read, in order, with the server it asked, `null` for the Dokploy host. */
  const asked: Array<{ readonly procedure: string; readonly serverId: string | null }> = [];
  const intercepts: Record<string, Intercept> = {};
  /** Ports another container publishes, which `saveExternalPort` refuses. */
  const usedPorts = new Set<number>();
  const state = {
    nodes: 1 as number | undefined,
    ids: 0,
    tasks: 0,
    suffix: "x1y2z3",
    /** The release Dokploy runs; from v0.32.0 on it starts Redis with `exec`. */
    version: "v0.31.4",
  };
  /** Services whose newest task starts after this many more task listings. */
  const starting = new Map<string, number>();
  /**
   * The Docker volumes of the Dokploy host (`null`) and of each server. A
   * deploy creates the named volumes its service mounts, as Docker does.
   */
  const volumes = new Map<string | null, Set<string>>();
  const volumesAt = (serverId: string | null) => {
    const here = volumes.get(serverId) ?? new Set<string>();
    volumes.set(serverId, here);
    return here;
  };
  /** How many times a service of each name was made, so one made again gets a new id. */
  const made = new Map<string, number>();
  /** Volume backup rows, which name their service by `<engine>Id`. */
  const volumeBackups: Array<{ volumeBackupId: string } & Record<string, unknown>> = [];

  const missing = (procedure: string) => refusal(procedure, 404, shape.notFound);

  /** Where a Docker read goes: the Dokploy host (`null`), a known server, or one Dokploy refuses. */
  const dockerOf = (url: URL) => {
    const serverId = url.searchParams.get("serverId");
    if (serverId === null || serverId === "") return { serverId: null, server: undefined };
    const server = servers.get(serverId);
    return server === undefined ? undefined : { serverId, server };
  };

  /** The services the Docker at `serverId` runs, the Dokploy host's for `null`. */
  const servicesAt = (serverId: string | null) =>
    [...services.values()].filter((service) => (service.serverId ?? null) === serverId);

  // Docker inspects a service by its name, its id, or a prefix of the id
  // that only it has, as `docker service ls` lists it.
  const serviceOf = (id: string, serverId: string | null = null) => {
    const here = servicesAt(serverId);
    const exact = here.find(
      (service) => service.inspect.ID === id || service.inspect.Spec.Name === id,
    );
    if (exact !== undefined || id.length < 12) return exact;
    const prefixed = here.filter((service) => service.inspect.ID.startsWith(id));
    return prefixed.length === 1 ? prefixed[0] : undefined;
  };

  /**
   * Answer a Docker read through `answer` for the Docker it asks, empty
   * when that is a server Dokploy cannot reach, and as Dokploy refuses an
   * unknown server otherwise.
   */
  const docker =
    (procedure: string, empty: Reply, answer: (serverId: string | null, url: URL) => Reply) =>
    (_body: any, url: URL): Reply => {
      asked.push({ procedure, serverId: url.searchParams.get("serverId") || null });
      const place = dockerOf(url);
      if (place === undefined) return refusal(procedure, 404, "Server not found");
      if (place.server !== undefined && !place.server.up) return empty;
      return answer(place.serverId, url);
    };

  /** The row of `serverId`, or why Dokploy answers otherwise. */
  const serverDown = (row: DbRow) => {
    const serverId = row.serverId as string | null;
    return serverId !== null && servers.get(serverId)?.up === false;
  };

  /**
   * Build the service of `row` as the engine's builder does. `build.env`
   * replaces the env it builds. A builder that omits `ForceUpdate`, as
   * LibSQL's does, leaves it 0, and an update whose task template is
   * unchanged starts no task: the running one stays, and Docker clears the
   * update status.
   */
  const deploy = (
    row: DbRow,
    build: { readonly env?: ReadonlyArray<string>; readonly forceUpdate?: "omitted" } = {},
  ) => {
    const existing = services.get(row.appName);
    const forceUpdate =
      existing === undefined || build.forceUpdate === "omitted"
        ? 0
        : existing.inspect.Spec.TaskTemplate.ForceUpdate + 1;
    const env =
      build.env === undefined
        ? swarmEnv(Redacted.make(`${shape.env(row)}${row.env ? `\n${row.env}` : ""}`))
        : Redacted.make(build.env);
    // Docker gives a service made again a new id.
    const times = existing === undefined ? (made.get(row.appName) ?? 0) : undefined;
    if (times !== undefined) made.set(row.appName, times + 1);
    const inspect = {
      ID: existing?.inspect.ID ?? `svc${row[idField]}${String(times).padStart(13, "0")}`,
      Spec: {
        Name: row.appName,
        Mode: { Replicated: { Replicas: row.replicas } },
        TaskTemplate: {
          ForceUpdate: forceUpdate,
          ContainerSpec: {
            Image: row.dockerImage,
            Env: Redacted.value(env),
            ...(shape.command?.(row, state.version === "v0.32.0") ?? {
              ...(row.command ? { Command: row.command.split(" ") } : {}),
              ...(row.args?.length > 0 ? { Args: row.args } : {}),
            }),
            Labels: { ...row.labelsSwarm, "dokploy.application.id": row[idField] },
            Mounts: row.mounts.map((mount: any) => ({
              Type: mount.type,
              Source: mount.volumeName,
              Target: mount.mountPath,
            })),
            StopGracePeriod: row.stopGracePeriodSwarm ?? shape.stopGracePeriod,
          },
          Placement: row.placementSwarm ?? { Constraints: ["node.role==manager"] },
          Networks: [
            ...(row.detachDokployNetwork ? [] : [{ Target: DEFAULT_NETWORK_ID }]),
            ...row.networkIds.map((id: string) => ({ Target: id })),
          ],
        },
        UpdateConfig: row.updateConfigSwarm ?? {
          Parallelism: 1,
          Order: "stop-first",
          FailureAction: "rollback",
        },
        RollbackConfig: row.rollbackConfigSwarm ?? { Parallelism: 1, Order: "start-first" },
        EndpointSpec: {
          Mode: "dnsrr",
          Ports:
            row.externalPort === null
              ? []
              : [
                  {
                    Protocol: "tcp",
                    TargetPort: shape.port,
                    PublishedPort: row.externalPort,
                    PublishMode: "host",
                  },
                ],
        },
      },
      ...(existing === undefined ? {} : { UpdateStatus: { State: "completed" } }),
    };
    if (
      existing !== undefined &&
      JSON.stringify(existing.inspect.Spec.TaskTemplate) ===
        JSON.stringify(inspect.Spec.TaskTemplate)
    ) {
      const { UpdateStatus: _cleared, ...unchanged } = inspect;
      existing.inspect = unchanged;
      return ok({ ...row });
    }
    for (const task of existing?.tasks ?? []) task.state = "shutdown";
    const task = {
      // Unique across engines, for a test that runs several fakes at once.
      taskId: `${ID_PREFIXES[engine]}task${++state.tasks}`,
      forceUpdate,
      image: row.dockerImage,
      state: "running" as TaskState,
    };
    for (const mount of row.mounts) {
      if (mount.type === "volume") volumesAt(row.serverId ?? null).add(mount.volumeName);
    }
    services.set(row.appName, {
      inspect,
      tasks: [...(existing?.tasks ?? []), task],
      serverId: row.serverId ?? null,
    });
    return ok({ ...row });
  };

  /**
   * Leave the service of `appName` updating, its old task stopping and its
   * newest one not started, until the second listing of its tasks.
   */
  const startLater = (appName: string) => {
    const service = services.get(appName)!;
    service.inspect.UpdateStatus = { State: "updating" };
    service.tasks.at(-1)!.state = "preparing";
    const previous = service.tasks.at(-2);
    if (previous !== undefined) previous.state = "stopping";
    starting.set(appName, 2);
  };

  /** Count one listing of the tasks of `appName`, starting its newest task on the last. */
  const listTasks = (appName: string) => {
    const left = starting.get(appName);
    if (left === undefined) return;
    if (left > 1) {
      starting.set(appName, left - 1);
      return;
    }
    starting.delete(appName);
    const service = services.get(appName)!;
    for (const task of service.tasks) task.state = "shutdown";
    service.tasks.at(-1)!.state = "running";
    service.inspect.UpdateStatus = { State: "completed" };
  };

  const entries = () =>
    [...rows.values()]
      .filter((row) => row.environmentId === ENVIRONMENT_ID)
      .map((row) => ({ [idField]: row[idField], appName: row.appName, name: row.name }));

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "settings.getDokployVersion": () => ok(state.version),
    [`${engine}.create`]: (body) => {
      const id = `${ID_PREFIXES[engine]}${++state.ids}`;
      const columns = Object.fromEntries(
        Object.keys(shape.columns)
          .filter((column) => body[column] !== undefined)
          .map((column) => [column, body[column]]),
      );
      const row = databaseRow(
        engine,
        {
          [idField]: id,
          appName: `${body.appName}-${state.suffix}`,
          name: body.name,
          description: body.description ?? null,
          ...columns,
          databasePassword: body.databasePassword,
          dockerImage: body.dockerImage,
          environmentId: body.environmentId,
          serverId: body.serverId ?? null,
        },
        state.version,
      );
      rows.set(id, row);
      return ok({ ...row });
    },
    [`${engine}.one`]: (_body, url) => {
      const row = rows.get(url.searchParams.get(idField) ?? "");
      return row === undefined ? missing(`${engine}.one`) : ok(structuredClone(row));
    },
    [`${engine}.update`]: (body) => {
      const { [idField]: id, ...fields } = body;
      const row = rows.get(id);
      if (row === undefined) return missing(`${engine}.update`);
      Object.assign(row, fields);
      return ok(true);
    },
    // On a server Dokploy pulls the image over SSH first, so a server it
    // cannot reach fails the deploy before the service is touched.
    [`${engine}.deploy`]: (body) => {
      const row = rows.get(body[idField]);
      if (row === undefined) return missing(`${engine}.deploy`);
      return serverDown(row) ? unreachable : deploy(row);
    },
    [`${engine}.saveExternalPort`]: (body) => {
      const row = rows.get(body[idField]);
      if (row === undefined) return missing(`${engine}.saveExternalPort`);
      if (body.externalPort !== null && usedPorts.has(body.externalPort)) {
        return {
          status: 409,
          body: {
            message: `Port ${body.externalPort} is already in use by other-app`,
            code: "CONFLICT",
            data: { code: "CONFLICT", httpStatus: 409, path: `${engine}.saveExternalPort` },
          },
        };
      }
      const before = structuredClone(row);
      row.externalPort = body.externalPort;
      if (serverDown(row)) return unreachable;
      deploy(row);
      startLater(row.appName);
      return ok(before);
    },
    [`${engine}.changePassword`]: (body) => {
      const row = rows.get(body[idField]);
      if (row === undefined) return missing(`${engine}.changePassword`);
      if (serverDown(row)) return unreachable;
      const running = services.get(row.appName)?.tasks.some((task) => task.state === "running");
      if (running !== true) {
        return refusal(
          `${engine}.changePassword`,
          400,
          `No running container found for ${row.appName}`,
        );
      }
      if (body.type === "root") row.databaseRootPassword = body.password;
      else row.databasePassword = body.password;
      return ok(true);
    },
    [`${engine}.remove`]: (body) => {
      const row = rows.get(body[idField]);
      if (row === undefined) return missing(`${engine}.remove`);
      rows.delete(body[idField]);
      // Dokploy swallows the failure to remove the service over SSH and
      // deletes the row anyway (`remote/main/postgres.remove.ssh-cut.json`).
      if (!serverDown(row)) services.delete(row.appName);
      return ok({ ...row });
    },
    "volumeBackups.list": (_body, url) => {
      const kind = url.searchParams.get("volumeBackupType");
      const id = url.searchParams.get("id");
      return ok(volumeBackups.filter((row) => row[`${kind}Id`] === id));
    },
    "docker.getConfig": docker("docker.getConfig", EMPTY, (serverId, url) => {
      const asked = url.searchParams.get("containerId") ?? "";
      if (asked === "dokploy-network") {
        return ok({ Name: asked, Id: DEFAULT_NETWORK_ID, Driver: "overlay", Scope: "swarm" });
      }
      const service = serviceOf(asked, serverId);
      if (service !== undefined) return ok(structuredClone(service.inspect));
      for (const owner of servicesAt(serverId)) {
        const task = owner.tasks.find((item) => item.taskId === asked);
        if (task !== undefined) {
          return ok({
            ServiceID: owner.inspect.ID,
            CreatedAt: "2026-11-30T09:00:00.000Z",
            Spec: { ForceUpdate: task.forceUpdate, ContainerSpec: { Image: task.image } },
          });
        }
      }
      return ok({});
    }),
    "docker.getServiceContainersByAppName": docker(
      "docker.getServiceContainersByAppName",
      ok([]),
      (serverId, url) => {
        const appName = url.searchParams.get("appName") ?? "";
        const service = serviceOf(appName, serverId);
        if (service === undefined) return ok([]);
        listTasks(appName);
        return ok(
          service.tasks.map((task) => ({
            containerId: task.taskId,
            ...TASK_LINES[task.state],
            error: "Error:",
          })),
        );
      },
    ),
    // `docker volume ls`, answered `[]` on any failure.
    "dockerVolume.getVolumes": docker("dockerVolume.getVolumes", ok([]), (serverId) =>
      ok([...volumesAt(serverId)].map((Name) => ({ Name, Driver: "local", Labels: "" }))),
    ),
    // Every container, as `docker ps -a` lists it: the panel's own task
    // container on the Dokploy host, Traefik on a server, and a task
    // container of each task that has not shut down.
    "docker.getContainersByAppNameMatch": docker(
      "docker.getContainersByAppNameMatch",
      ok([]),
      (serverId, url) => {
        const containers = [
          serverId === null
            ? { containerId: "aaaaaaaaaaaa", name: `dokploy.1.${"k".repeat(25)}`, state: "running" }
            : { containerId: "bbbbbbbbbbbb", name: "dokploy-traefik", state: "running" },
          ...servicesAt(serverId).flatMap((service) =>
            service.tasks
              .filter((task) => task.state !== "shutdown")
              .map((task) => ({
                containerId: task.taskId.padEnd(12, "0").slice(0, 12),
                name: `${service.inspect.Spec.Name}.1.${task.taskId}`,
                state: "running",
              })),
          ),
        ];
        const pattern = new RegExp(url.searchParams.get("appName") ?? "");
        return ok(containers.filter((container) => pattern.test(container.name)));
      },
    ),
    // Dokploy runs as a Swarm service on its own host, so that listing is
    // never empty. A server runs no panel.
    "swarm.getNodeApps": docker("swarm.getNodeApps", ok([]), (serverId) =>
      ok([
        ...(serverId === null ? [{ ID: "dokploy00000", Name: "dokploy" }] : []),
        ...servicesAt(serverId).map((service) => ({
          ID: service.inspect.ID.slice(0, 12),
          Name: service.inspect.Spec.Name,
        })),
      ]),
    ),
    "swarm.getNodes": docker("swarm.getNodes", EMPTY, (serverId) => {
      const nodes =
        serverId === null
          ? state.nodes === undefined
            ? undefined
            : Array.from({ length: state.nodes }, (_, index) => `node${index}`)
          : servers.get(serverId)!.nodes;
      return ok(
        nodes === undefined
          ? {}
          : nodes.map((ID) => ({ ID, Status: "Ready", Availability: "Active" })),
      );
    }),
    // Through Docker's API over SSH: a server Dokploy cannot reach fails it.
    "cluster.getNodes": (_body, url) => {
      asked.push({ procedure: "cluster.getNodes", serverId: url.searchParams.get("serverId") });
      const place = dockerOf(url);
      if (place?.server === undefined) return refusal("cluster.getNodes", 404, "Server not found");
      if (!place.server.up) return unreachable;
      return ok(
        place.server.nodes.map((ID) => ({
          ID,
          Spec: { Role: "manager", Availability: "active" },
          Status: { State: "ready" },
        })),
      );
    },
    "server.one": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      const server = servers.get(serverId);
      if (server === undefined) return refusal("server.one", 404, "Server not found");
      return ok({ ...SERVER_ROW, serverId, serverStatus: "active", ...server.row });
    },
    "environment.one": (_body, url) =>
      url.searchParams.get("environmentId") === ENVIRONMENT_ID
        ? ok({
            environmentId: ENVIRONMENT_ID,
            name: "production",
            description: null,
            projectId: PROJECT_ID,
            isDefault: true,
            env: "",
          })
        : refusal("environment.one", 404, "Environment not found"),
    "project.one": () =>
      ok({
        environments: [
          {
            environmentId: ENVIRONMENT_ID,
            ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
            [engine]: entries(),
          },
        ],
      }),
    "project.all": () =>
      ok([
        {
          projectId: PROJECT_ID,
          name: "app",
          description: null,
          organizationId: "org-1",
          env: "",
          projectTags: [],
          environments: [
            {
              environmentId: ENVIRONMENT_ID,
              name: "production",
              isDefault: true,
              ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
              [engine]: entries(),
            },
          ],
        },
      ]),
  };

  const wired = Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        const intercept = intercepts[procedure];
        return intercept === undefined
          ? answer(body, url)
          : intercept(body, url, () => answer(body, url));
      },
    ]),
  );
  const fake = recordingDokploy({ ...wired, ...routes });
  const changes = new RegExp(
    `^${engine}\\.(create|update|deploy|saveExternalPort|changePassword|remove)$`,
  );
  /** Every request that changes something in Dokploy, by procedure. */
  const writes = () =>
    fake.sent.filter((call) => changes.test(call.procedure)).map((call) => call.procedure);
  /** Forget every row, service, request and intercept, as a fresh instance. */
  const reset = () => {
    rows.clear();
    services.clear();
    servers.clear();
    asked.length = 0;
    usedPorts.clear();
    starting.clear();
    made.clear();
    volumes.clear();
    volumeBackups.length = 0;
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, {
      nodes: 1,
      ids: 0,
      tasks: 0,
      suffix: "x1y2z3",
      version: "v0.31.4",
    });
  };
  /** Register the remote server `serverId`, reachable, with one node `node-remote`. */
  const addServer = (serverId: string, change: Partial<DbServer> = {}) => {
    const server: DbServer = { up: true, nodes: ["node-remote"], row: {}, ...change };
    servers.set(serverId, server);
    return server;
  };
  return {
    ...fake,
    rows,
    services,
    servers,
    volumes,
    volumesAt,
    addServer,
    asked,
    intercepts,
    usedPorts,
    volumeBackups,
    state,
    writes,
    deploy,
    startLater,
    reset,
  };
};

export type FakeDatabase = ReturnType<typeof fakeDatabase>;
