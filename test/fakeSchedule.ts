import { readFileSync } from "node:fs";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { MARKER_LABEL } from "../src/internal/WorkloadMarker.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { lost, type Intercept } from "./fakePostgres.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps schedules, and the applications and
// Compose services they run in, in memory, and answers as Dokploy v0.31.4
// does (`probes/fixtures/compose/schedules/`, `routers/schedule.ts`,
// `services/schedule.ts`). Like Dokploy's process, it keeps a job for each
// enabled row: a create registers one only for an enabled row, an update
// cancels the row's job and registers it again while enabled, and a
// delete cancels it. Every request is recorded.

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
  description: string | null;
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
      const serviceId = body.applicationId ?? body.composeId;
      if (!applications.has(serviceId) && !composes.has(serviceId)) {
        return missingService("schedule.create");
      }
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
  const fake = recordingDokploy({ ...wired, ...routes });
  /** Every request that changes a schedule, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) => /^schedule\.(create|update|delete)$/.test(call.procedure))
      .map((call) => call.procedure);
  /** Forget every row, workload, job, request and intercept, as a fresh instance. */
  const reset = () => {
    schedules.clear();
    applications.clear();
    composes.clear();
    jobs.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, { ids: 0, peakJobs: 0 });
  };
  return { ...fake, schedules, applications, composes, jobs, intercepts, state, writes, reset };
};

export type FakeSchedule = ReturnType<typeof fakeSchedule>;
