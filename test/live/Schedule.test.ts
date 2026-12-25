import * as DokployDeployment from "@distilled.cloud/dokploy/deployment";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as ScheduleApi from "../../src/api/schedule.ts";
import { Compose } from "../../src/Compose.ts";
import { keepsDescription } from "../../src/internal/RowOwnership.ts";
import { Project } from "../../src/Project.ts";
import { Schedule, type ScheduleProps } from "../../src/Schedule.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

/** Sleeps, and stops at once on SIGTERM. */
const IDLE = `["sh", "-c", "trap 'exit 0' TERM; sleep 86400 & wait"]`;

const FILE = [
  "services:",
  ...["box", "other"].flatMap((service) => [
    `  ${service}:`,
    "    image: busybox:1.37",
    `    command: ${IDLE}`,
  ]),
  "",
].join("\n");

/** The schedule `Job` in a Compose with two busybox services. */
const job = (change: Partial<Omit<ScheduleProps, "workload">> & { service?: string } = {}) =>
  Effect.gen(function* () {
    const project = yield* Project("ScheduleProject", { name: `${TEST_PREFIX}schedule-project` });
    const compose = yield* Compose("Box", {
      name: `${TEST_PREFIX}schedule-box`,
      environmentId: project.defaultEnvironmentId,
      composeFile: FILE,
      rollout: { timeout: "3 minutes", settle: "3 seconds" },
    });
    const { service = "box", ...rest } = change;
    return yield* Schedule("Job", {
      workload: { composeId: compose.composeId, service },
      cron: "* * * * *",
      command: "echo alchemy-test",
      name: `${TEST_PREFIX}schedule`,
      ...rest,
    });
  });

/** The deployment rows Dokploy made for the schedule's runs. */
const runsOf = (scheduleId: string) =>
  Effect.map(
    DokployDeployment.listDeploymentsByType({ id: scheduleId, type: "schedule" }),
    (rows) => (rows as ReadonlyArray<{ readonly status: string }>).length,
  );

/** Wait up to 70 seconds for a run the schedule's cron started. */
const awaitRun = (scheduleId: string, after: number) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < 70; waited += 2) {
      if ((yield* runsOf(scheduleId)) > after) return true;
      yield* Effect.sleep("2 seconds");
    }
    return false;
  });

const gone = (scheduleId: string) =>
  Effect.map(failure(ScheduleApi.one(scheduleId)), (error) =>
    typeof error === "object" && error !== null && "_tag" in error ? error._tag : "found",
  );

test.provider(
  "runs on its cron, stops when disabled, moves to another service and is gone after destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const created = yield* stack.deploy(job());
      const live = yield* ScheduleApi.one(created.scheduleId);
      // The marker, on the releases that keep a description.
      if (keepsDescription(live)) expect(live.description).toBe(created.markerValue);
      expect(live).toMatchObject({
        name: `${TEST_PREFIX}schedule`,
        enabled: true,
        scheduleType: "compose",
        serviceName: "box",
        shellType: "sh",
      });
      // A second deploy changes nothing, whatever shows the ownership.
      expect(yield* stack.deploy(job())).toEqual(created);
      expect(yield* awaitRun(created.scheduleId, 0)).toBe(true);

      // Disabled, it leaves no row in the next minute.
      yield* stack.deploy(job({ enabled: false }));
      const before = yield* runsOf(created.scheduleId);
      yield* Effect.sleep("65 seconds");
      expect(yield* runsOf(created.scheduleId)).toBe(before);

      // Another service replaces it, the old one deleted first.
      const moved = yield* stack.deploy(job({ service: "other" }));
      expect(moved.scheduleId).not.toBe(created.scheduleId);
      expect(yield* gone(created.scheduleId)).toBe("Dokploy.ScheduleNotFound");
      expect(yield* ScheduleApi.one(moved.scheduleId)).toMatchObject({
        serviceName: "other",
        enabled: true,
      });

      yield* stack.destroy();
      expect(yield* gone(moved.scheduleId)).toBe("Dokploy.ScheduleNotFound");
    }),
  { timeout: 600_000 },
);
