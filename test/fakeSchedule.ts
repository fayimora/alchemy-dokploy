import { readFileSync } from "node:fs";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { MARKER_LABEL } from "../src/internal/WorkloadMarker.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { lost, type Intercept } from "./fakePostgres.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps schedules, and the applications, Compose
// services and databases they run in, in memory, and answers as Dokploy
// v0.32.1 does (`probes/fixtures/compose/schedules/`,
// `routers/schedule.ts`, `services/schedule.ts`). Like Dokploy's process, it keeps a job for each
// enabled row: a create registers one only for an enabled row, an update
// cancels the row's job and registers it again while enabled, and a
// delete cancels it. A tick runs every job where Dokploy runs it: on the
// server its workload runs on at that moment, read from the workload
// (`runCommand` in `utils/schedules/utils.ts`). Remote servers answer
// `server.one` and `cluster.getNodes`. Every request is recorded.

export const ENVIRONMENT_ID = "e1";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../probes/fixtures/compose/schedules/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).sample;

/** The databases a schedule can run in (`databaseScheduleTypes` in `db/schema/schedule.ts`). */
export const DATABASES = ["postgres", "mysql", "mariadb", "mongo", "redis", "libsql"] as const;
type Database = (typeof DATABASES)[number];
/** Everything a schedule can run in; a row names one by its `<kind>Id`. */
const SERVICES = ["application", "compose", ...DATABASES] as const;

/** A schedule row as Dokploy stores it, without its relations. */
export type ScheduleRecord = Record<string, any> & {
  scheduleId: string;
  name: string;
  applicationId: string | null;
  composeId: string | null;
  serviceName: string | null;
  enabled: boolean;
};

/** An application, a Compose or a database a schedule can run in. */
export interface Workload {
  readonly serverId: string | null;
  /** The env `schedule.one` nests in plain text. */
  readonly env: string;
  /** The ownership marker of its Swarm label or, for a Compose, its description. */
  readonly marker?: string;
}

/** A remote server as Dokploy stores it, and the Swarm nodes of the machine at its address. */
export interface ServerHost {
  serverStatus: string;
  serverType: string;
  sshKeyId: string | null;
  /** Node ids, each a ready, active manager; `undefined` while Dokploy cannot reach it. */
  nodes: Array<string> | undefined;
}

/** A deploy server with an SSH key whose Swarm is the one node `nodeId`. */
export const serverHost = (nodeId = "node-1", change: Partial<ServerHost> = {}): ServerHost => ({
  serverStatus: "active",
  serverType: "deploy",
  sshKeyId: "k1",
  nodes: [nodeId],
  ...change,
});

/** One run of a schedule: where Dokploy ran its command, `null` for the Dokploy server. */
export interface Run {
  readonly scheduleId: string;
  readonly serverId: string | null;
}

// The recording is of a release whose rows had a `description`.
const { description: _, ...CREATED } = fixture("schedule.create.compose") as ScheduleRecord;

/** A row as `schedule.create` makes it from `body`, with Dokploy's defaults. */
export const scheduleRow = (body: Record<string, any>, scheduleId: string): ScheduleRecord => ({
  ...CREATED,
  serviceName: null,
  shellType: "bash",
  scheduleType: "application",
  script: null,
  ...Object.fromEntries(SERVICES.map((kind) => [`${kind}Id`, null])),
  serverId: null,
  organizationId: null,
  enabled: true,
  timezone: null,
  createdAt: "2026-11-30T15:12:40.000Z",
  ...body,
  scheduleId,
  appName: `schedule-hack-neural-card-${scheduleId}`,
});

const invalidInput = (procedure: string, body: Record<string, any>) =>
  ["name", "cronExpression", "command"].some((field) => typeof body[field] !== "string")
    ? refusal(procedure, 400, "Input validation failed")
    : undefined;

export const fakeSchedule = (routes: Record<string, Route> = {}) => {
  const schedules = new Map<string, ScheduleRecord>();
  const applications = new Map<string, Workload>();
  const composes = new Map<string, Workload>();
  const databases = Object.fromEntries(
    DATABASES.map((kind) => [kind, new Map<string, Workload>()]),
  ) as Record<Database, Map<string, Workload>>;
  const workloads = { application: applications, compose: composes, ...databases };
  const servers = new Map<string, ServerHost>();
  const runs: Array<Run> = [];
  const intercepts: Record<string, Intercept> = {};
  /** The ids of the schedules Dokploy holds a job for. */
  const jobs = new Set<string>();
  const state = { ids: 0, peakJobs: 0 };

  const register = (row: ScheduleRecord) => {
    jobs.delete(row.scheduleId);
    if (row.enabled) jobs.add(row.scheduleId);
    state.peakJobs = Math.max(state.peakJobs, jobs.size);
  };

  // `schedule.one` nests the workload with its environment and project, env
  // and all, as `findScheduleById` reads them.
  const detail = (row: ScheduleRecord) => {
    const nested = (workload: Workload | undefined, id: string, extra: Record<string, unknown>) =>
      workload === undefined
        ? null
        : {
            ...extra,
            serverId: workload.serverId,
            env: workload.env,
            environment: {
              environmentId: ENVIRONMENT_ID,
              env: workload.env,
              project: { projectId: "p1", organizationId: "org-1", env: workload.env },
            },
            appName: `${id}-x1y2z3`,
          };
    return {
      ...row,
      application:
        row.applicationId === null
          ? null
          : nested(applications.get(row.applicationId), row.applicationId, {
              applicationId: row.applicationId,
            }),
      compose:
        row.composeId === null
          ? null
          : nested(composes.get(row.composeId), row.composeId, {
              composeId: row.composeId,
              composeFile: `services: {}\n# ${composes.get(row.composeId)?.env}`,
            }),
      // Only a database's names, server, environment and organization.
      ...Object.fromEntries(
        DATABASES.map((kind) => {
          const id = row[`${kind}Id`];
          const database = databases[kind].get(id);
          return [
            kind,
            database === undefined
              ? null
              : {
                  name: id,
                  appName: `${id}-x1y2z3`,
                  serverId: database.serverId,
                  environment: {
                    environmentId: ENVIRONMENT_ID,
                    project: { organizationId: "org-1" },
                  },
                },
          ];
        }),
      ),
      server: null,
    };
  };

  const missingSchedule = (procedure: string) => refusal(procedure, 404, "Schedule not found");
  const missingService = (procedure: string) => refusal(procedure, 404, "Service not found");

  const workloadOne =
    (map: Map<string, Workload>, key: string, procedure: string) => (_body: unknown, url: URL) => {
      const workload = map.get(url.searchParams.get(key) ?? "");
      return workload === undefined
        ? missingService(procedure)
        : ok({
            [key]: url.searchParams.get(key),
            serverId: workload.serverId,
            env: workload.env,
            ...(key === "composeId"
              ? { description: workload.marker ?? null }
              : {
                  labelsSwarm:
                    workload.marker === undefined ? null : { [MARKER_LABEL]: workload.marker },
                }),
          });
    };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "schedule.create": (body) => {
      const refused = invalidInput("schedule.create", body);
      if (refused !== undefined) return refused;
      const targets = [...SERVICES, "server"].filter((kind) => body[`${kind}Id`]);
      if (targets.length !== 1 || targets[0] !== body.scheduleType) {
        return refusal("schedule.create", 400, "Invalid schedule target");
      }
      const type = body.scheduleType as (typeof SERVICES)[number];
      if (!workloads[type].has(body[`${type}Id`])) return missingService("schedule.create");
      const { scheduleId: _, ...fields } = body;
      const row = scheduleRow(fields, `sch${++state.ids}`);
      schedules.set(row.scheduleId, row);
      if (row.enabled) register(row);
      return ok(row);
    },
    "schedule.one": (_body, url) => {
      const row = schedules.get(url.searchParams.get("scheduleId") ?? "");
      return row === undefined ? missingSchedule("schedule.one") : ok(detail(row));
    },
    "schedule.update": (body) => {
      const refused = invalidInput("schedule.update", body);
      if (refused !== undefined) return refused;
      const { scheduleId, ...fields } = body;
      const row = schedules.get(scheduleId);
      if (row === undefined) return missingSchedule("schedule.update");
      const target = ["scheduleType", "serverId", ...SERVICES.map((kind) => `${kind}Id`)];
      if (target.some((key) => fields[key] !== undefined && (fields[key] || null) !== row[key])) {
        return refusal("schedule.update", 400, "The target of a schedule cannot be changed");
      }
      Object.assign(row, fields);
      register(row);
      return ok(row);
    },
    "schedule.delete": (body) => {
      const row = schedules.get(body.scheduleId);
      if (row === undefined) return missingSchedule("schedule.delete");
      schedules.delete(body.scheduleId);
      jobs.delete(body.scheduleId);
      return ok(true);
    },
    "schedule.list": (_body, url) => {
      const id = url.searchParams.get("id") ?? "";
      const type = url.searchParams.get("scheduleType") as (typeof SERVICES)[number];
      if (!workloads[type].has(id)) return missingService("schedule.list");
      return ok(
        [...schedules.values()]
          .filter((row) => row[`${type}Id`] === id)
          .map((row) => ({ ...row, deployments: [] })),
      );
    },
    "server.one": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      const server = servers.get(serverId);
      return server === undefined
        ? refusal("server.one", 404, "Server not found")
        : ok({
            serverId,
            name: `server-${serverId}`,
            ipAddress: "192.0.2.10",
            port: 22,
            username: "root",
            sshKeyId: server.sshKeyId,
            serverType: server.serverType,
            serverStatus: server.serverStatus,
            enableDockerCleanup: false,
            command: "",
          });
    },
    "cluster.getNodes": (_body, url) => {
      const server = servers.get(url.searchParams.get("serverId") ?? "");
      return server?.nodes === undefined
        ? { status: 500, body: { message: "connect ECONNREFUSED", code: "INTERNAL_SERVER_ERROR" } }
        : ok(
            server.nodes.map((ID) => ({
              ID,
              Spec: { Role: "manager", Availability: "active" },
              Status: { State: "ready" },
            })),
          );
    },
    "application.one": workloadOne(applications, "applicationId", "application.one"),
    "compose.one": workloadOne(composes, "composeId", "compose.one"),
    ...Object.fromEntries(
      DATABASES.map((kind) => [
        `${kind}.one`,
        workloadOne(databases[kind], `${kind}Id`, `${kind}.one`),
      ]),
    ),
    "environment.one": () =>
      ok({
        environmentId: ENVIRONMENT_ID,
        name: "production",
        description: null,
        projectId: "p1",
        isDefault: true,
        env: "",
      }),
    "project.one": () =>
      ok({
        environments: [
          {
            environmentId: ENVIRONMENT_ID,
            applications: [...applications.keys()].map((applicationId) => ({
              applicationId,
              appName: `${applicationId}-x1y2z3`,
              name: applicationId,
            })),
            compose: [...composes.keys()].map((composeId) => ({
              composeId,
              appName: `${composeId}-x1y2z3`,
              name: composeId,
              description: null,
            })),
          },
        ],
      }),
    "project.all": () =>
      ok([
        {
          projectId: "p1",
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
  const all: Record<string, Route> = {
    "settings.getDokployVersion": { status: 200, body: "v0.32.1" },
    ...wired,
    ...routes,
  };
  const fake = recordingDokploy(
    Object.fromEntries(
      Object.keys(all).map((procedure) => [
        procedure,
        (body: any, url: URL) => {
          const route = all[procedure]!;
          return typeof route === "function" ? route(body, url) : route;
        },
      ]),
    ),
  );
  /** Every request that changes a schedule, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) => /^schedule\.(create|update|delete)$/.test(call.procedure))
      .map((call) => call.procedure);
  /**
   * Run every job once, as its cron firing would: each on the server its
   * workload runs on now. The runs this tick made.
   */
  const tick = () => {
    const made = [...jobs].map((scheduleId) => {
      const row = schedules.get(scheduleId)!;
      const type = row.scheduleType as (typeof SERVICES)[number];
      const workload = workloads[type].get(row[`${type}Id`]);
      return { scheduleId, serverId: workload?.serverId ?? null };
    });
    runs.push(...made);
    return made;
  };
  /** Forget every row, workload, server, job, run, request and intercept, as a fresh instance. */
  const reset = () => {
    schedules.clear();
    for (const map of Object.values(workloads)) map.clear();
    servers.clear();
    runs.length = 0;
    jobs.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, { ids: 0, peakJobs: 0 });
  };
  return {
    ...fake,
    schedules,
    applications,
    composes,
    databases,
    servers,
    jobs,
    runs,
    intercepts,
    state,
    writes,
    tick,
    reset,
  };
};

export type FakeSchedule = ReturnType<typeof fakeSchedule>;
