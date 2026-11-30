import { Redacted } from "effect";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { swarmEnv } from "../src/internal/Env.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

// A Dokploy instance that keeps Postgres rows and their Swarm services in
// memory and answers as Dokploy v0.31.4 does (`probes/fixtures/databases/`):
// create adds the data mount row, deploy builds the service from the row
// the way `buildPostgres` does, and every request is recorded.

/** A Postgres row as `postgres.one` answers it. */
export type PgRow = Record<string, any> & {
  postgresId: string;
  appName: string;
  databasePassword: string;
};

/**
 * A task's state: `running`; `preparing`, a new task Swarm has not started
 * yet; `stopping`, an old task told to shut down that still runs; or
 * `shutdown`.
 */
export type PgTaskState = "running" | "preparing" | "stopping" | "shutdown";

/** A Swarm service as `docker.getConfig` answers it, with its tasks. */
export interface PgService {
  inspect: Record<string, any>;
  tasks: Array<{ taskId: string; forceUpdate: number; image: string; state: PgTaskState }>;
}

/** How `docker service ps` lists a task in each state, as Dokploy parses it. */
const TASK_LINES: Record<PgTaskState, { state: string; currentState: string }> = {
  running: { state: "Running", currentState: "Running 2 seconds ago" },
  preparing: { state: "Ready", currentState: "Preparing 1 second ago" },
  stopping: { state: "Shutdown", currentState: "Running 3 seconds ago" },
  shutdown: { state: "Shutdown", currentState: "Shutdown 1 second ago" },
};

/** Answers a request instead of the fake; `real` applies it as the fake would and answers. */
export type Intercept = (body: any, url: URL, real: () => Reply) => Reply;

/** A 502 from the gateway: the request may or may not have been applied. */
export const lost: Reply = { status: 502, body: "<html>502 Bad Gateway</html>" };

export const ENVIRONMENT_ID = "e1";
export const PROJECT_ID = "p1";

/** Dokploy's data path for an image (`getMountPath`, `services/postgres.ts`). */
const mountPath = (image: string) => {
  const major = Number(/postgres:(\d+)/.exec(image)?.[1] ?? 0);
  return major >= 18 ? `/var/lib/postgresql/${major}/docker` : "/var/lib/postgresql/data";
};

/** A row as Dokploy creates it; `change` overrides any column. */
export const pgRow = (change: Partial<PgRow> & { postgresId: string; appName: string }): PgRow => ({
  name: change.appName,
  description: null,
  databaseName: "app",
  databaseUser: "app",
  databasePassword: "",
  dockerImage: "postgres:17.5-alpine",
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
  mounts: [
    {
      mountId: `m-${change.postgresId}`,
      type: "volume",
      volumeName: `${change.appName}-data`,
      mountPath: mountPath(change.dockerImage ?? "postgres:17.5-alpine"),
    },
  ],
  ...change,
});

export const fakePostgres = (routes: Record<string, Route> = {}) => {
  const rows = new Map<string, PgRow>();
  const services = new Map<string, PgService>();
  const intercepts: Record<string, Intercept> = {};
  /** Ports another container publishes, which `saveExternalPort` refuses. */
  const usedPorts = new Set<number>();
  const state = { nodes: 1 as number | undefined, ids: 0, tasks: 0, suffix: "x1y2z3" };

  const missing = (procedure: string) => refusal(procedure, 404, "Postgres not found");

  const serviceOf = (id: string) =>
    [...services.values()].find(
      (service) => service.inspect.ID === id || service.inspect.Spec.Name === id,
    );

  const deploy = (row: PgRow) => {
    const existing = services.get(row.appName);
    const forceUpdate =
      existing === undefined ? 0 : existing.inspect.Spec.TaskTemplate.ForceUpdate + 1;
    const env = swarmEnv(
      Redacted.make(
        `POSTGRES_DB="${row.databaseName}"\nPOSTGRES_USER="${row.databaseUser}"\nPOSTGRES_PASSWORD="${row.databasePassword}"${row.env ? `\n${row.env}` : ""}`,
      ),
    );
    const inspect = {
      ID: existing?.inspect.ID ?? `svc${row.postgresId}0000000000000`,
      Spec: {
        Name: row.appName,
        Mode: { Replicated: { Replicas: row.replicas } },
        TaskTemplate: {
          ForceUpdate: forceUpdate,
          ContainerSpec: {
            Image: row.dockerImage,
            Env: Redacted.value(env),
            Labels: { ...row.labelsSwarm, "dokploy.application.id": row.postgresId },
            Mounts: row.mounts.map((mount: any) => ({
              Type: mount.type,
              Source: mount.volumeName,
              Target: mount.mountPath,
            })),
            StopGracePeriod: 30_000_000_000,
          },
          Placement: row.placementSwarm ?? { Constraints: ["node.role==manager"] },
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
                    TargetPort: 5432,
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
      taskId: `task${++state.tasks}`,
      forceUpdate,
      image: row.dockerImage,
      state: "running" as PgTaskState,
    };
    services.set(row.appName, { inspect, tasks: [...(existing?.tasks ?? []), task] });
    return ok({ ...row });
  };

  const entries = () =>
    [...rows.values()]
      .filter((row) => row.environmentId === ENVIRONMENT_ID)
      .map((row) => ({ postgresId: row.postgresId, appName: row.appName, name: row.name }));

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "postgres.create": (body) => {
      const postgresId = `pg${++state.ids}`;
      const row = pgRow({
        postgresId,
        appName: `${body.appName}-${state.suffix}`,
        name: body.name,
        description: body.description ?? null,
        databaseName: body.databaseName,
        databaseUser: body.databaseUser,
        databasePassword: body.databasePassword,
        dockerImage: body.dockerImage,
        environmentId: body.environmentId,
      });
      rows.set(postgresId, row);
      return ok({ ...row });
    },
    "postgres.one": (_body, url) => {
      const row = rows.get(url.searchParams.get("postgresId") ?? "");
      return row === undefined ? missing("postgres.one") : ok(structuredClone(row));
    },
    "postgres.update": (body) => {
      const { postgresId, ...fields } = body;
      const row = rows.get(postgresId);
      if (row === undefined) return missing("postgres.update");
      Object.assign(row, fields);
      return ok(true);
    },
    "postgres.deploy": (body) => {
      const row = rows.get(body.postgresId);
      return row === undefined ? missing("postgres.deploy") : deploy(row);
    },
    "postgres.saveExternalPort": (body) => {
      const row = rows.get(body.postgresId);
      if (row === undefined) return missing("postgres.saveExternalPort");
      if (body.externalPort !== null && usedPorts.has(body.externalPort)) {
        return {
          status: 409,
          body: {
            message: `Port ${body.externalPort} is already in use by other-app`,
            code: "CONFLICT",
            data: { code: "CONFLICT", httpStatus: 409, path: "postgres.saveExternalPort" },
          },
        };
      }
      row.externalPort = body.externalPort;
      return deploy(row);
    },
    "postgres.changePassword": (body) => {
      const row = rows.get(body.postgresId);
      if (row === undefined) return missing("postgres.changePassword");
      const running = services.get(row.appName)?.tasks.some((task) => task.state === "running");
      if (running !== true) {
        return refusal(
          "postgres.changePassword",
          400,
          `No running container found for ${row.appName}`,
        );
      }
      row.databasePassword = body.password;
      return ok(true);
    },
    "postgres.remove": (body) => {
      const row = rows.get(body.postgresId);
      if (row === undefined) return missing("postgres.remove");
      rows.delete(body.postgresId);
      services.delete(row.appName);
      return ok({ ...row });
    },
    "docker.getConfig": (_body, url) => {
      const asked = url.searchParams.get("containerId") ?? "";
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
    "docker.getServiceContainersByAppName": (_body, url) =>
      ok(
        (services.get(url.searchParams.get("appName") ?? "")?.tasks ?? []).map((task) => ({
          containerId: task.taskId,
          ...TASK_LINES[task.state],
          error: "Error:",
        })),
      ),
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
      ok({ environments: [{ environmentId: ENVIRONMENT_ID, postgres: entries() }] }),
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
              postgres: entries(),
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
  /** Every request that changes something in Dokploy, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) =>
        /^postgres\.(create|update|deploy|saveExternalPort|changePassword|remove)$/.test(
          call.procedure,
        ),
      )
      .map((call) => call.procedure);
  /** Forget every row, service, request and intercept, as a fresh instance. */
  const reset = () => {
    rows.clear();
    services.clear();
    usedPorts.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, { nodes: 1, ids: 0, tasks: 0, suffix: "x1y2z3" });
  };
  return { ...fake, rows, services, intercepts, usedPorts, state, writes, deploy, reset };
};

export type FakePostgres = ReturnType<typeof fakePostgres>;
