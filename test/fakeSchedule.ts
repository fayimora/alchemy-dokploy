import { readFileSync } from "node:fs";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { MARKER_LABEL } from "../src/internal/WorkloadMarker.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { lost, type Intercept } from "./fakePostgres.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps schedules, and the applications and
// Compose services they run in, in memory. It enforces v0.31.5 target rules
// with v0.31.4 replies (`probes/fixtures/compose/schedules/`, `routers/schedule.ts`,
// `services/schedule.ts`). Like Dokploy's process, it keeps a job for each
// enabled row: a create registers one only for an enabled row, an update
// cancels the row's job and registers it again while enabled, and a
// delete cancels it. A tick runs every job where Dokploy runs it: on the
// server its workload runs on at that moment, read from the workload
// (`utils/schedules/utils.ts:59-109`). Remote servers answer
// `server.one` and `cluster.getNodes`. `upgrade()` turns the instance into
// v0.32.0, whose schedules and servers have no `description` and whose
// writes ignore one (`db/schema/schedule.ts`, migration 0222). Every request
// is recorded.

export const ENVIRONMENT_ID = "e1";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../probes/fixtures/compose/schedules/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).sample;

/** A schedule row as Dokploy stores it, without its relations. */
export type ScheduleRecord = Record<string, any> & {
  scheduleId: string;
  name: string;
  description?: string | null;
  applicationId: string | null;
  composeId: string | null;
  serviceName: string | null;
  enabled: boolean;
};

/** An application or a Compose a schedule can run in. */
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

const CREATED = fixture("schedule.create.compose") as ScheduleRecord;

/** A row as `schedule.create` makes it from `body`, with Dokploy's defaults. */
export const scheduleRow = (body: Record<string, any>, scheduleId: string): ScheduleRecord => ({
  ...CREATED,
  description: null,
  serviceName: null,
  shellType: "bash",
  scheduleType: "application",
  script: null,
  applicationId: null,
  composeId: null,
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
  const servers = new Map<string, ServerHost>();
  const runs: Array<Run> = [];
  const intercepts: Record<string, Intercept> = {};
  /** The ids of the schedules Dokploy holds a job for. */
  const jobs = new Set<string>();
  const state = { ids: 0, peakJobs: 0, description: true };

  /** Dokploy v0.32.0: the `description` column is dropped, and stays so. */
  const upgrade = () => {
    state.description = false;
    for (const row of schedules.values()) delete row.description;
    all["settings.getDokployVersion"] = { status: 200, body: "v0.32.0" };
  };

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
            ...(key === "applicationId"
              ? {
                  labelsSwarm:
                    workload.marker === undefined ? null : { [MARKER_LABEL]: workload.marker },
                }
              : { description: workload.marker ?? null }),
          });
    };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "schedule.create": (body) => {
      const refused = invalidInput("schedule.create", body);
      if (refused !== undefined) return refused;
      const targets = ["application", "compose", "server"].filter((kind) => body[`${kind}Id`]);
      if (targets.length !== 1 || targets[0] !== body.scheduleType) {
        return refusal("schedule.create", 400, "Invalid schedule target");
      }
      const serviceId = body.applicationId ?? body.composeId;
      if (!applications.has(serviceId) && !composes.has(serviceId)) {
        return missingService("schedule.create");
      }
      const { scheduleId: _, ...fields } = body;
      const row = scheduleRow(fields, `sch${++state.ids}`);
      if (!state.description) delete row.description;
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
      const target = ["scheduleType", "applicationId", "composeId", "serverId"];
      if (target.some((key) => fields[key] !== undefined && (fields[key] || null) !== row[key])) {
        return refusal("schedule.update", 400, "The target of a schedule cannot be changed");
      }
      if (!state.description) delete fields.description;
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
      const type = url.searchParams.get("scheduleType");
      const map = type === "application" ? applications : composes;
      if (!map.has(id)) return missingService("schedule.list");
      const key = type === "application" ? "applicationId" : "composeId";
      return ok(
        [...schedules.values()]
          .filter((row) => row[key] === id)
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
            ...(state.description ? { description: null } : {}),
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
    "settings.getDokployVersion": { status: 200, body: "v0.31.4" },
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
      const workload =
        row.applicationId !== null
          ? applications.get(row.applicationId)
          : composes.get(row.composeId ?? "");
      return { scheduleId, serverId: workload?.serverId ?? null };
    });
    runs.push(...made);
    return made;
  };
  /** Forget every row, workload, server, job, run, request and intercept, as a fresh instance. */
  const reset = () => {
    schedules.clear();
    applications.clear();
    composes.clear();
    servers.clear();
    runs.length = 0;
    jobs.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, { ids: 0, peakJobs: 0, description: true });
    all["settings.getDokployVersion"] = { status: 200, body: "v0.31.4" };
  };
  return {
    ...fake,
    schedules,
    applications,
    composes,
    servers,
    jobs,
    runs,
    intercepts,
    state,
    writes,
    upgrade,
    tick,
    reset,
  };
};

export type FakeSchedule = ReturnType<typeof fakeSchedule>;
