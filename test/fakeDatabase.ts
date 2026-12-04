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
  /** The data path Dokploy's create gives the mount row. */
  readonly mountPath: (image: string) => string;
  /** The env Dokploy builds before it appends the row's. */
  readonly env: (row: DbRow) => string;
  /** The entrypoint and arguments Dokploy gives the container, when it gives any. */
  readonly command?: (row: DbRow) => { Command?: Array<string>; Args?: Array<string> };
  readonly stopGracePeriod: number;
}

const SHAPES: Record<Engine, EngineShape> = {
  postgres: {
    image: "postgres:17.5-alpine",
    port: 5432,
    notFound: "Postgres not found",
    columns: { databaseName: "app", databaseUser: "app" },
    // `getMountPath`, `services/postgres.ts`.
    mountPath: (image) => {
      const major = Number(/postgres:(\d+)/.exec(image)?.[1] ?? 0);
      return major >= 18 ? `/var/lib/postgresql/${major}/docker` : "/var/lib/postgresql/data";
    },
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
    command: (row) =>
      row.command || row.args
        ? {
            ...(row.command ? { Command: row.command.split(" ") } : {}),
            ...(row.args?.length > 0 ? { Args: row.args } : {}),
          }
        : {
            Command: ["/bin/sh"],
            Args: ["-c", `redis-server --requirepass ${row.databasePassword}`],
          },
    stopGracePeriod: 10_000_000_000,
  },
};

/** A row of `engine` as Dokploy creates it; `change` overrides any column. */
export const databaseRow = (
  engine: Engine,
  change: Partial<DbRow> & { appName: string },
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
        mountPath: shape.mountPath(change.dockerImage ?? shape.image),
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

export const fakeDatabase = (engine: Engine, routes: Record<string, Route> = {}) => {
  const shape = SHAPES[engine];
  const idField = ID_FIELDS[engine];
  const rows = new Map<string, DbRow>();
  const services = new Map<string, DbService>();
  const intercepts: Record<string, Intercept> = {};
  /** Ports another container publishes, which `saveExternalPort` refuses. */
  const usedPorts = new Set<number>();
  const state = { nodes: 1 as number | undefined, ids: 0, tasks: 0, suffix: "x1y2z3" };
  /** Services whose newest task starts after this many more task listings. */
  const starting = new Map<string, number>();
  /** Volume backup rows, which name their service by `<engine>Id`. */
  const volumeBackups: Array<{ volumeBackupId: string } & Record<string, unknown>> = [];

  const missing = (procedure: string) => refusal(procedure, 404, shape.notFound);

  const serviceOf = (id: string) =>
    [...services.values()].find(
      (service) => service.inspect.ID === id || service.inspect.Spec.Name === id,
    );

  const deploy = (row: DbRow) => {
    const existing = services.get(row.appName);
    const forceUpdate =
      existing === undefined ? 0 : existing.inspect.Spec.TaskTemplate.ForceUpdate + 1;
    const env = swarmEnv(Redacted.make(`${shape.env(row)}${row.env ? `\n${row.env}` : ""}`));
    const inspect = {
      ID: existing?.inspect.ID ?? `svc${row[idField]}0000000000000`,
      Spec: {
        Name: row.appName,
        Mode: { Replicated: { Replicas: row.replicas } },
        TaskTemplate: {
          ForceUpdate: forceUpdate,
          ContainerSpec: {
            Image: row.dockerImage,
            Env: Redacted.value(env),
            ...(shape.command?.(row) ?? {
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
    for (const task of existing?.tasks ?? []) task.state = "shutdown";
    const task = {
      // Unique across engines, for a test that runs several fakes at once.
      taskId: `${ID_PREFIXES[engine]}task${++state.tasks}`,
      forceUpdate,
      image: row.dockerImage,
      state: "running" as TaskState,
    };
    services.set(row.appName, { inspect, tasks: [...(existing?.tasks ?? []), task] });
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
    [`${engine}.create`]: (body) => {
      const id = `${ID_PREFIXES[engine]}${++state.ids}`;
      const columns = Object.fromEntries(
        Object.keys(shape.columns)
          .filter((column) => body[column] !== undefined)
          .map((column) => [column, body[column]]),
      );
      const row = databaseRow(engine, {
        [idField]: id,
        appName: `${body.appName}-${state.suffix}`,
        name: body.name,
        description: body.description ?? null,
        ...columns,
        databasePassword: body.databasePassword,
        dockerImage: body.dockerImage,
        environmentId: body.environmentId,
      });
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
    [`${engine}.deploy`]: (body) => {
      const row = rows.get(body[idField]);
      return row === undefined ? missing(`${engine}.deploy`) : deploy(row);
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
      deploy(row);
      startLater(row.appName);
      return ok(before);
    },
    [`${engine}.changePassword`]: (body) => {
      const row = rows.get(body[idField]);
      if (row === undefined) return missing(`${engine}.changePassword`);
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
      services.delete(row.appName);
      return ok({ ...row });
    },
    "volumeBackups.list": (_body, url) => {
      const kind = url.searchParams.get("volumeBackupType");
      const id = url.searchParams.get("id");
      return ok(volumeBackups.filter((row) => row[`${kind}Id`] === id));
    },
    "docker.getConfig": (_body, url) => {
      const asked = url.searchParams.get("containerId") ?? "";
      if (asked === "dokploy-network") {
        return ok({ Name: asked, Id: DEFAULT_NETWORK_ID, Driver: "overlay", Scope: "swarm" });
      }
      const service = serviceOf(asked);
      if (service !== undefined) return ok(structuredClone(service.inspect));
      for (const owner of services.values()) {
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
    },
    "docker.getServiceContainersByAppName": (_body, url) => {
      const appName = url.searchParams.get("appName") ?? "";
      listTasks(appName);
      return ok(
        (services.get(appName)?.tasks ?? []).map((task) => ({
          containerId: task.taskId,
          ...TASK_LINES[task.state],
          error: "Error:",
        })),
      );
    },
    // Dokploy runs as a Swarm service itself, so the listing is never empty.
    "swarm.getNodeApps": () =>
      ok([
        { ID: "dokploy00000", Name: "dokploy" },
        ...[...services.values()].map((service) => ({
          ID: service.inspect.ID.slice(0, 12),
          Name: service.inspect.Spec.Name,
        })),
      ]),
    "swarm.getNodes": () =>
      ok(
        state.nodes === undefined
          ? {}
          : Array.from({ length: state.nodes }, (_, index) => ({
              ID: `node${index}`,
              Status: "Ready",
              Availability: "Active",
            })),
      ),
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
    usedPorts.clear();
    starting.clear();
    volumeBackups.length = 0;
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, { nodes: 1, ids: 0, tasks: 0, suffix: "x1y2z3" });
  };
  return {
    ...fake,
    rows,
    services,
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
