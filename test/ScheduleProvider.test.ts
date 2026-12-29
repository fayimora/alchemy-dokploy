import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Layer, Logger, References } from "effect";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import {
  checkProps,
  checkWorkload,
  Schedule,
  ScheduleProvider,
  type ScheduleAttributes,
  type ScheduleProps,
} from "../src/Schedule.ts";
import { refusal } from "./fakeDokploy.ts";
import {
  DATABASES,
  fakeSchedule,
  lost,
  scheduleRow,
  serverHost,
  type Intercept,
} from "./fakeSchedule.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { exportedWithValue, recordingLogger, recordingTracer } from "./telemetry.ts";

// The Schedule provider driven by the Alchemy engine, against a fake
// Dokploy that keeps schedules, the workloads they run in, and the jobs
// Dokploy's process would hold, in memory.

const fake = fakeSchedule();

const { test } = Test.make({
  providers: Layer.effect(Providers, Provider.collection([Schedule])).pipe(
    Layer.provide(ScheduleProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  ) as never,
});

const ENV_CANARY = "envcanary-5d1f";

/** The marker another stack's resource left on the workload `id`. */
const managed = (id: string) =>
  workloadMarker({ stack: "other-stack", stage: "prod", logicalId: "Web" }, "created", id);

/**
 * A fresh instance with Compose `cmp1` and `cmp2` and application `app1`,
 * all local, all managed by another stack.
 */
const reset = () => {
  fake.reset();
  for (const id of ["cmp1", "cmp2"]) {
    fake.composes.set(id, { serverId: null, env: `SECRET=${ENV_CANARY}`, marker: managed(id) });
  }
  fake.applications.set("app1", {
    serverId: null,
    env: `SECRET=${ENV_CANARY}`,
    marker: managed("app1"),
  });
};

const props = (change: Partial<ScheduleProps> = {}): ScheduleProps => ({
  workload: { composeId: "cmp1", service: "box" },
  cron: "* * * * *",
  command: "echo alchemy-test",
  ...change,
});

const declare = (change: Partial<ScheduleProps> = {}) => Schedule("Job", props(change));

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Job`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Job" })) as unknown as
      | Row
      | undefined;
  });

const markerOf = (stack: ScratchStack, scheduleId = "sch1") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: "Job" },
    "created",
    scheduleId,
  );

/** Record `markerValue` as the marker of `Job`. */
const recordMarker = (stack: ScratchStack, markerValue: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const at = { stack: stack.name, stage: stack.stage, fqn: "Job" };
    const row = (yield* state.get(at)) as any;
    yield* state.set({ ...at, value: { ...row, attr: { ...row.attr, markerValue } } });
  });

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

/** Run `change` just before the `nth` request to `procedure` from now is answered. */
const atCall = (procedure: string, nth: number, change: () => void) => {
  let count = 0;
  fake.intercepts[procedure] = (_body, _url, real) => {
    count += 1;
    if (count === nth) {
      delete fake.intercepts[procedure];
      change();
    }
    return real();
  };
};

/** The error the delete of `Job` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

describe("Schedule create, update and destroy", () => {
  test.provider("creates disabled with a token, then writes the whole schedule", (stack) =>
    Effect.gen(function* () {
      reset();
      const job = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      const [create] = fake.bodies("schedule.create");
      expect(create).toMatchObject({ enabled: false, scheduleType: "compose", serviceName: "box" });
      // A lost create is found by its name.
      expect(create.name).toMatch(TOKEN);
      expect(fake.bodies("schedule.update")).toEqual([
        {
          scheduleId: "sch1",
          name: job.name,
          cronExpression: "* * * * *",
          command: "echo alchemy-test",
          shellType: "sh",
          scheduleType: "compose",
          composeId: "cmp1",
          serviceName: "box",
          timezone: null,
          enabled: true,
        },
      ]);
      expect(job).toMatchObject({
        scheduleId: "sch1",
        appName: "schedule-hack-neural-card-sch1",
        workload: { composeId: "cmp1", service: "box" },
        shell: "sh",
        enabled: true,
        markerValue: markerOf(stack),
        target: stamp,
      });
      expect(job.attempt).toBeUndefined();
      expect([...fake.jobs]).toEqual(["sch1"]);

      // Unchanged props write nothing.
      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(2);

      yield* stack.destroy();
      expect(fake.writes().slice(2)).toEqual(["schedule.delete"]);
      expect(fake.schedules.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("sends every field when only enabled changes, and clears the time zone", (stack) =>
    Effect.gen(function* () {
      reset();
      const workload = { applicationId: "app1" };
      yield* stack.deploy(declare({ workload, timezone: "Europe/Berlin", shell: "bash" }));
      yield* stack.deploy(declare({ workload, shell: "bash", enabled: false }));
      const update = fake.bodies("schedule.update").at(-1);
      expect(update).toEqual({
        scheduleId: "sch1",
        name: expect.any(String),
        cronExpression: "* * * * *",
        command: "echo alchemy-test",
        shellType: "bash",
        scheduleType: "application",
        applicationId: "app1",
        timezone: null,
        enabled: false,
      });
      expect(fake.schedules.get("sch1")).toMatchObject({ timezone: null, enabled: false });
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("writes back a schedule changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.schedules.get("sch1")!.command = "echo changed";
      yield* stack.deploy(declare());
      expect(fake.schedules.get("sch1")!.command).toBe("echo alchemy-test");
    }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("schedule.update", (body, url, real) => {
        const reply = real();
        fake.schedules.get("sch1")!.cronExpression = "*/5 * * * *";
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ cron: "0 * * * *" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleWriteNotApplied",
        scheduleId: "sch1",
        fields: ["cron"],
      });
    }),
  );

  test.provider("makes a schedule gone outside the stack again", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.schedules.delete("sch1");
      fake.jobs.clear();
      const again = yield* stack.deploy(declare());
      expect(again.scheduleId).toBe("sch2");
    }),
  );
});

describe("Schedule interruptions", () => {
  test.provider("keeps the token in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      reset();
      once("schedule.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const attr = (yield* recorded(stack))!.attr;
      expect(attr.scheduleId).toBeUndefined();
      expect(attemptOf(attr.attempt)).toMatch(TOKEN);
      expect(fake.schedules.size).toBe(0);
      const job = yield* stack.deploy(declare());
      expect(fake.bodies("schedule.create").map((body) => body.name)).toEqual([
        attemptOf(attr.attempt),
        attemptOf(attr.attempt),
      ]);
      expect(job.scheduleId).toBe("sch1");
    }),
  );

  test.provider("claims the schedule a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("schedule.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.schedules.get("sch1")).toMatchObject({ enabled: false });
      expect(fake.jobs.size).toBe(0);
      const job = yield* stack.deploy(declare());
      expect(job.scheduleId).toBe("sch1");
      expect(fake.writes().filter((write) => write === "schedule.create")).toHaveLength(1);
      expect(fake.schedules.get("sch1")!.name).toBe(job.name);
      expect(job.markerValue).toBe(markerOf(stack));
    }),
  );

  test.provider("never claims an unmarked schedule with the same name", (stack) =>
    Effect.gen(function* () {
      reset();
      const name = "alchemy-test-nightly";
      const foreign = scheduleRow(
        {
          name,
          cronExpression: "* * * * *",
          command: "echo theirs",
          scheduleType: "compose",
          composeId: "cmp1",
          serviceName: "box",
          shellType: "sh",
          enabled: false,
        },
        "theirs",
      );
      fake.schedules.set("theirs", foreign);
      once("schedule.create", () => lost);
      yield* Effect.flip(stack.deploy(declare({ name })));
      const job = yield* stack.deploy(declare({ name }));
      expect(job.scheduleId).toBe("sch1");
      expect(fake.schedules.get("theirs")).toEqual(foreign);
      // A row with no attributes recorded no token: nothing was sent, and
      // nothing is claimed by its name.
      yield* stack.destroy();
      const state = yield* yield* State.State;
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Job",
        value: {
          status: "creating",
          fqn: "Job",
          logicalId: "Job",
          instanceId: "instance-1",
          resourceType: "Dokploy.Schedule",
          props: props({ name }),
          providerVersion: 0,
          bindings: [],
          downstream: [],
        } as never,
      });
      const again = yield* stack.deploy(declare({ name }));
      expect(again.scheduleId).toBe("sch2");
      expect(fake.schedules.get("theirs")).toEqual(foreign);
    }),
  );

  test.provider("destroys the schedule a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("schedule.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.schedules.size).toBe(0);
    }),
  );

  test.provider("finishes a schedule whose first full write's answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("schedule.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const job = yield* stack.deploy(declare());
      expect(job.markerValue).toBe(markerOf(stack));
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );
});

/** Drift repair of `stack`, with the providers the deploys use. */
/** Run a drift check of the stack, by default its repair, against the fake. */
const repair = (stack: ScratchStack, check = Drift.repair) =>
  check({ name: stack.name, stage: stack.stage }).pipe(
    Effect.provide(stack.state),
    Effect.provide(
      Layer.effect(Providers, Provider.collection([Schedule])).pipe(
        Layer.provide(ScheduleProvider()),
        Layer.provideMerge(Target.layer),
        Layer.provideMerge(fake.layer),
      ),
    ),
    Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
    Effect.provideService(Stage, stack.stage),
    inPlan,
  );

describe("Schedule drift repair", () => {
  test.provider("recreates nothing it cannot record, so a deploy makes one schedule", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.schedules.delete("sch1");
      fake.jobs.clear();
      // Were the schedule recreated, the answer to its enable would be lost.
      once("schedule.update", appliedThenLost);
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.ScheduleRepairNeedsDeploy" });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      delete fake.intercepts["schedule.update"];
      const job = yield* stack.deploy(declare());
      expect(job.scheduleId).toBe("sch2");
      expect([...fake.jobs]).toEqual(["sch2"]);
    }),
  );
});

describe("Schedule workload changes", () => {
  test.provider("deletes the old schedule before it creates the new one", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const moved = yield* stack.deploy(
        declare({ workload: { composeId: "cmp2", service: "box" } }),
      );
      expect(fake.writes()).toEqual([
        "schedule.create",
        "schedule.update",
        "schedule.delete",
        "schedule.create",
        "schedule.update",
      ]);
      expect(fake.state.peakJobs).toBe(1);
      expect(moved).toMatchObject({ scheduleId: "sch2", workload: { composeId: "cmp2" } });
      expect([...fake.schedules.keys()]).toEqual(["sch2"]);
      // A service is part of the workload too.
      yield* stack.deploy(declare({ workload: { composeId: "cmp2", service: "web" } }));
      expect([...fake.schedules.keys()]).toEqual(["sch3"]);
      expect(fake.state.peakJobs).toBe(1);
    }),
  );

  test.provider(
    "finds the new schedule whose enable answer was lost, by its recorded id",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const moved = { composeId: "cmp2", service: "box" };
        yield* stack.deploy(declare());
        once("schedule.update", appliedThenLost);
        yield* Effect.flip(stack.deploy(declare({ workload: moved })));
        expect([...fake.jobs]).toEqual(["sch2"]);
        const job = yield* stack.deploy(declare({ workload: moved }));
        expect(job.scheduleId).toBe("sch2");
        expect(fake.writes().filter((write) => write === "schedule.create")).toHaveLength(2);
        expect([...fake.jobs]).toEqual(["sch2"]);
      }),
  );

  test.provider("asks to finish a refused destroy, not to deploy again, for a move", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      // The delete gets no answer, so the destroy fails and the next
      // deploy resumes the generation it left.
      once("schedule.delete", () => lost);
      yield* destroyFailure(stack);
      const error = yield* Effect.flip(
        stack.deploy(declare({ workload: { composeId: "cmp2", service: "box" } })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleUnsupported",
        reason: "move",
        destroyUnfinished: true,
      });
      expect(error.message).toContain("destroy did not finish");
      expect(error.message).not.toContain("Deploy again");
    }),
  );

  test.provider("creates nothing while a retained old schedule is still enabled", (stack) =>
    Effect.gen(function* () {
      reset();
      const moved = { composeId: "cmp2", service: "box" };
      yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const error = yield* Effect.flip(
        stack.deploy(declare({ workload: moved }).pipe(RemovalPolicy.retain())),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleUnsupported",
        reason: "retained",
        id: "sch1",
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      expect([...fake.jobs]).toEqual(["sch1"]);
      // Without retain(), the old schedule is deleted first.
      const job = yield* stack.deploy(declare({ workload: moved }));
      expect(job.scheduleId).toBe("sch2");
      expect([...fake.schedules.keys()]).toEqual(["sch2"]);
      expect(fake.state.peakJobs).toBe(1);
    }),
  );

  test.provider(
    "refuses at plan a move that adds retain(), so dropping it deletes the job",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        const error = yield* Effect.flip(
          stack.deploy(
            declare({ workload: { composeId: "cmp2", service: "box" } }).pipe(
              RemovalPolicy.retain(),
            ),
          ),
        );
        expect(error).toMatchObject({ reason: "retained", id: "sch1" });
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
        expect(yield* recorded(stack)).toMatchObject({ status: "created" });
        yield* stack.deploy(Effect.void);
        expect(fake.schedules.size).toBe(0);
        expect(fake.jobs.size).toBe(0);
      }),
  );

  test.provider("updates a retained schedule that stays in its workload", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const job = yield* stack.deploy(
        declare({ command: "echo changed" }).pipe(RemovalPolicy.retain()),
      );
      expect(job).toMatchObject({ scheduleId: "sch1", command: "echo changed" });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update", "schedule.update"]);
    }),
  );

  test.provider("refuses at plan a retained move whose workload is known only at apply", (stack) =>
    Effect.gen(function* () {
      reset();
      const declared = (command: string, moved: boolean) =>
        Effect.gen(function* () {
          const upstream = yield* Schedule(
            "Upstream",
            props({ workload: { applicationId: "app1" }, command }),
          );
          const composeId = moved ? Output.map(upstream.command, () => "cmp2") : "cmp1";
          return yield* Schedule(
            "Job",
            props({ workload: { composeId, service: "box" } as never }),
          ).pipe(RemovalPolicy.retain());
        });
      const job = yield* stack.deploy(declared("echo one", false));
      const before = fake.writes();
      const error = yield* Effect.flip(stack.deploy(declared("echo two", true)));
      expect(error).toMatchObject({ reason: "retained", id: job.scheduleId });
      expect(fake.writes()).toEqual(before);
      expect(fake.jobs.size).toBe(2);
    }),
  );

  test.provider("refuses to move a retained schedule even when it is disabled", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ enabled: false }).pipe(RemovalPolicy.retain()));
      const error = yield* Effect.flip(
        stack.deploy(
          declare({ enabled: false, workload: { composeId: "cmp2", service: "box" } }).pipe(
            RemovalPolicy.retain(),
          ),
        ),
      );
      expect(error).toMatchObject({ reason: "retained", id: "sch1" });
      expect([...fake.schedules.keys()]).toEqual(["sch1"]);
    }),
  );

  test.provider("creates nothing while the old schedule cannot be shown its own", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* recordMarker(stack, "someone else's");
      const error = yield* Effect.flip(
        stack.deploy(declare({ workload: { composeId: "cmp2", service: "box" } })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleOwnershipChanged",
        reason: "marker",
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      expect([...fake.jobs]).toEqual(["sch1"]);
    }),
  );

  test.provider(
    "refuses a move to a server whose Swarm is not one node before the old schedule goes",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.servers.set("srv1", serverHost("node-1", { nodes: ["node-1", "node-2"] }));
        fake.composes.set("cmp2", { serverId: "srv1", env: "", marker: managed("cmp2") });
        const error = yield* Effect.flip(
          stack.deploy(declare({ workload: { composeId: "cmp2", service: "box" } })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          serverId: "srv1",
          reason: "nodes",
        });
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      }),
  );

  for (const [title, cmp2, expected] of [
    [
      "a server whose Swarm is not one node",
      { serverId: "srv1", env: "", marker: managed("cmp2") },
      { _tag: "Dokploy.WorkloadServerUnusable", serverId: "srv1", reason: "nodes" },
    ],
    [
      "a workload no Alchemy stack manages",
      { serverId: null, env: "" },
      { _tag: "Dokploy.ScheduleUnsupported", reason: "unmanaged", id: "cmp2" },
    ],
  ] as const) {
    test.provider(
      `refuses a move to ${title} known only at apply, before the old schedule goes`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          // The new workload comes from an upstream whose update makes it
          // unknown when the plan is made.
          const declared = (command: string, moved: boolean) =>
            Effect.gen(function* () {
              const upstream = yield* Schedule(
                "Upstream",
                props({ workload: { applicationId: "app1" }, command }),
              );
              const composeId = moved ? Output.map(upstream.command, () => "cmp2") : "cmp1";
              return yield* Schedule(
                "Job",
                props({ workload: { composeId, service: "box" } as never }),
              );
            });
          const job = yield* stack.deploy(declared("echo one", false));
          fake.servers.set("srv1", serverHost("node-1", { nodes: ["node-1", "node-2"] }));
          fake.composes.set("cmp2", cmp2);
          const error = yield* Effect.flip(stack.deploy(declared("echo two", true)));
          expect(error).toMatchObject(expected);
          expect(fake.writes()).not.toContain("schedule.delete");
          expect(fake.jobs).toContain(job.scheduleId);
        }),
    );
  }

  test.provider(
    "writes nothing to a schedule whose state holds another resource's marker",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        yield* recordMarker(stack, "someone else's");
        const error = yield* Effect.flip(stack.deploy(declare({ command: "echo next" })));
        expect(error).toMatchObject({
          _tag: "Dokploy.ScheduleOwnershipChanged",
          reason: "marker",
        });
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      }),
  );

  test.provider("writes nothing to a schedule moved to another workload", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.schedules.get("sch1")!.serviceName = "web";
      const error = yield* Effect.flip(stack.deploy(declare({ command: "echo next" })));
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleOwnershipChanged", reason: "workload" });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );
  test.provider("fails a write after which the row runs in another workload", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("schedule.update", (_body, _url, real) => {
        const reply = real();
        fake.schedules.get("sch1")!.serviceName = "web";
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ command: "echo next" })));
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleOwnershipChanged", reason: "workload" });
    }),
  );
});

describe.each(DATABASES)("Schedule in a %s database", (kind) => {
  const idField = `${kind}Id`;
  const workloadOf = (id: string) => ({ [idField]: id }) as unknown as ScheduleProps["workload"];
  const inDatabase = (change: Partial<ScheduleProps> = {}) =>
    declare({ workload: workloadOf("db1"), ...change });
  /** A fresh instance with databases `db1` and `db2` of the kind, managed by another stack. */
  const withDatabases = () => {
    reset();
    for (const id of ["db1", "db2"]) {
      fake.databases[kind].set(id, { serverId: null, env: "", marker: managed(id) });
    }
  };

  test.provider("creates, updates, replaces, writes back and deletes it", (stack) =>
    Effect.gen(function* () {
      withDatabases();
      const job = yield* stack.deploy(inDatabase());
      expect(job).toMatchObject({ scheduleId: "sch1", workload: { [idField]: "db1" } });
      expect(fake.bodies("schedule.create")).toMatchObject([{ enabled: false }]);
      expect(fake.bodies("schedule.update")).toEqual([
        {
          scheduleId: "sch1",
          name: job.name,
          cronExpression: "* * * * *",
          command: "echo alchemy-test",
          shellType: "sh",
          scheduleType: kind,
          [idField]: "db1",
          timezone: null,
          enabled: true,
        },
      ]);
      expect(fake.tick()).toEqual([{ scheduleId: "sch1", serverId: null }]);
      yield* stack.deploy(inDatabase());
      expect(fake.writes()).toHaveLength(2);

      yield* stack.deploy(inDatabase({ command: "echo next" }));
      expect(fake.schedules.get("sch1")).toMatchObject({ command: "echo next" });
      expect((yield* repair(stack, Drift.detect)).resources.Job?.action).toBe("unchanged");
      fake.schedules.get("sch1")!.command = "echo changed";
      yield* stack.deploy(inDatabase({ command: "echo next" }));
      expect(fake.schedules.get("sch1")).toMatchObject({ command: "echo next" });

      // Another database, then another kind of workload, replaces it.
      yield* stack.deploy(inDatabase({ workload: workloadOf("db2") }));
      expect([...fake.schedules.keys()]).toEqual(["sch2"]);
      yield* stack.deploy(declare({ workload: { applicationId: "app1" } }));
      expect([...fake.schedules.keys()]).toEqual(["sch3"]);
      yield* stack.deploy(inDatabase());
      expect([...fake.schedules.keys()]).toEqual(["sch4"]);
      expect(fake.state.peakJobs).toBe(1);

      yield* stack.destroy();
      expect(fake.schedules.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("counts it as gone with its database, and claims one by its token", (stack) =>
    Effect.gen(function* () {
      withDatabases();
      once("schedule.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(inDatabase()));
      expect((yield* stack.deploy(inDatabase())).scheduleId).toBe("sch1");
      expect(fake.count("schedule.create")).toBe(1);
      fake.databases[kind].delete("db1");
      fake.schedules.clear();
      yield* stack.destroy();
      expect(fake.count("schedule.delete")).toBe(0);
    }),
  );

  test.provider("refuses a database no Alchemy stack manages", (stack) =>
    Effect.gen(function* () {
      withDatabases();
      for (const marker of [{}, { marker: managed("db2") }]) {
        fake.databases[kind].set("db1", { serverId: null, env: "", ...marker });
        expect(yield* Effect.flip(stack.deploy(inDatabase()))).toMatchObject({
          _tag: "Dokploy.ScheduleUnsupported",
          reason: "unmanaged",
          id: "db1",
        });
      }
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("writes and deletes nothing once the row names another workload", (stack) =>
    Effect.gen(function* () {
      withDatabases();
      yield* stack.deploy(inDatabase());
      const row = fake.schedules.get("sch1")!;
      const changed = { _tag: "Dokploy.ScheduleOwnershipChanged", reason: "workload" };
      for (const [field, moved, kept] of [
        [idField, "db2", "db1"],
        // A second id beside its own, which Dokploy refuses to run too.
        ["applicationId", "app1", null],
      ] as const) {
        row[field] = moved;
        expect(
          yield* Effect.flip(stack.deploy(inDatabase({ command: "echo next" }))),
        ).toMatchObject(changed);
        expect(yield* destroyFailure(stack)).toMatchObject(changed);
        row[field] = kept;
      }
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("follows no database moved to another server, and checks its node", (stack) =>
    Effect.gen(function* () {
      withDatabases();
      fake.servers.set("srv1", serverHost("node-1"));
      fake.servers.set("srv2", serverHost("node-2"));
      const place = (serverId: string) =>
        fake.databases[kind].set("db1", { serverId, env: "", marker: managed("db1") });
      place("srv1");
      expect(yield* stack.deploy(inDatabase())).toMatchObject({
        serverId: "srv1",
        nodeId: "node-1",
      });
      expect(fake.tick()).toEqual([{ scheduleId: "sch1", serverId: "srv1" }]);

      place("srv2");
      const moved = {
        _tag: "Dokploy.ScheduleWorkloadMoved",
        workloadId: "db1",
        serverId: "srv1",
        live: "srv2",
      };
      expect(yield* Effect.flip(stack.deploy(inDatabase()))).toMatchObject(moved);
      expect(yield* destroyFailure(stack)).toMatchObject(moved);

      place("srv1");
      fake.servers.get("srv1")!.nodes = ["node-9"];
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );
});

describe("Schedule refusals before any write", () => {
  it.effect("takes exactly one workload, each id a non-empty string", () =>
    Effect.gen(function* () {
      for (const kind of DATABASES) {
        const workload = { [`${kind}Id`]: "db1" };
        expect(yield* checkWorkload(workload)).toEqual(workload);
        for (const refused of [
          { [`${kind}Id`]: "" },
          { [`${kind}Id`]: 1 },
          { ...workload, applicationId: "app1" },
          { ...workload, composeId: "cmp1", service: "box" },
          { ...workload, service: "box" },
        ]) {
          expect(yield* Effect.flip(checkWorkload(refused))).toMatchObject({
            _tag: "Dokploy.ScheduleInvalidProps",
            field: "workload",
          });
        }
      }
      expect(yield* Effect.flip(checkWorkload({ composeId: "cmp1" }))).toMatchObject({
        field: "workload",
      });
    }),
  );

  for (const [title, change, expected] of [
    ["a cron field out of range", { cron: "61 * * * *" }, { field: "cron" }],
    ["a cron that never runs", { cron: "0 0 30 2 *" }, { field: "cron" }],
    ["a cron that names a value twice", { cron: "*,5 * * * *" }, { field: "cron" }],
    ["a cron of two fields", { cron: "* *" }, { field: "cron" }],
    ["a date in place of a cron", { cron: "2027-01-01T00:00:00Z" }, { field: "cron" }],
    ["an unknown time zone", { timezone: "Mars/Olympus" }, { field: "timezone" }],
    ["an unknown shell", { shell: "zsh" as never }, { field: "shell" }],
    ["an empty command", { command: " " }, { field: "command" }],
    [
      "a Compose workload without a service",
      { workload: { composeId: "cmp1" } as never },
      { field: "workload" },
    ],
    [
      "two workloads",
      { workload: { applicationId: "app1", composeId: "cmp1", service: "box" } as never },
      { field: "workload" },
    ],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const error = yield* Effect.flip(stack.deploy(declare(change)));
        expect(error).toMatchObject({ _tag: "Dokploy.ScheduleInvalidProps", ...expected });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("sends the cron without blanks around it, as Dokploy stores it", (stack) =>
    Effect.gen(function* () {
      reset();
      expect((yield* stack.deploy(declare({ cron: " 0 3 * * * " }))).cron).toBe("0 3 * * *");
      expect(fake.schedules.get("sch1")!.cronExpression).toBe("0 3 * * *");
      yield* stack.deploy(declare({ cron: "0 3 * * *" }));
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("plans no change for a cron an earlier version stored with blanks", (stack) =>
    Effect.gen(function* () {
      reset();
      const cron = " 0 3 * * * ";
      yield* stack.deploy(declare({ cron }));
      fake.schedules.get("sch1")!.cronExpression = cron;
      expect((yield* stack.plan(declare({ cron }))).resources.Job?.action).toBe("noop");
      fake.schedules.get("sch1")!.cronExpression = "0 4 * * *";
      expect((yield* stack.plan(declare({ cron }))).resources.Job?.action).toBe("update");
    }),
  );

  test.provider("destroys a schedule whose cron an earlier version accepted", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.schedules.get("sch1")!.cronExpression = "*,5 * * * *";
      const state = yield* yield* State.State;
      const at = { stack: stack.name, stage: stack.stage, fqn: "Job" };
      const row = (yield* state.get(at)) as any;
      const cron = "*,5 * * * *";
      yield* state.set({
        ...at,
        value: { ...row, props: { ...row.props, cron }, attr: { ...row.attr, cron } },
      });
      const error = yield* Effect.flip(stack.deploy(declare({ cron })));
      expect(error.message).toContain("Name each value once");
      yield* stack.destroy();
      expect(fake.schedules.size).toBe(0);
    }),
  );

  test.provider("refuses a bad cron before the old schedule of a move goes", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.deploy(
          declare({ workload: { composeId: "cmp2", service: "box" }, cron: "61 * * * *" }),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleInvalidProps", field: "cron" });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("refuses a workload on a server Dokploy cannot reach", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.servers.set("srv1", serverHost("node-1", { nodes: undefined }));
      fake.applications.set("app1", { serverId: "srv1", env: "", marker: managed("app1") });
      // Without the SDK's retries of a failed read, which take seconds.
      const error = yield* Effect.flip(
        stack.deploy(declare({ workload: { applicationId: "app1" } })).pipe(Retry.none),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        message: expect.stringContaining("cluster.getNodes"),
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  for (const [title, change, reason] of [
    ["an inactive server", { serverStatus: "inactive" }, "inactive"],
    ["a build server", { serverType: "build" }, "build"],
    ["a server without an SSH key", { sshKeyId: null }, "keyless"],
  ] as const) {
    test.provider(`refuses a workload on ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.servers.set("srv1", serverHost("node-1", change));
        fake.applications.set("app1", { serverId: "srv1", env: "", marker: managed("app1") });
        const error = yield* Effect.flip(
          stack.deploy(declare({ workload: { applicationId: "app1" } })),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.WorkloadServerUnusable", reason });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  for (const [title, workload, marker] of [
    ["an unmarked application", { applicationId: "app1" }, undefined],
    ["an unmarked Compose", { composeId: "cmp1", service: "box" }, undefined],
    ["an application whose marker names another id", { applicationId: "app1" }, managed("app0")],
    ["a Compose whose marker names another id", { composeId: "cmp1", service: "box" }, "x"],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const id = "applicationId" in workload ? workload.applicationId : workload.composeId;
        const workloads = "applicationId" in workload ? fake.applications : fake.composes;
        workloads.set(id, { serverId: null, env: "", ...(marker === undefined ? {} : { marker }) });
        const error = yield* Effect.flip(stack.deploy(declare({ workload })));
        expect(error).toMatchObject({
          _tag: "Dokploy.ScheduleUnsupported",
          reason: "unmanaged",
          id,
        });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("refuses a move to a workload no Alchemy stack manages", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.composes.set("cmp2", { serverId: null, env: "" });
      const error = yield* Effect.flip(
        stack.deploy(declare({ workload: { composeId: "cmp2", service: "box" } })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleUnsupported", reason: "unmanaged" });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("refuses to adopt a schedule", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(
        stack.deploy(Schedule("Job", { ...props(), scheduleId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a scheduleId added to a schedule it created", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.deploy(Schedule("Job", { ...props(), scheduleId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  it.effect("says which fields a short cron lacks", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps(props({ cron: "* *" })));
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleInvalidProps", field: "cron" });
      expect(error.message).toContain("Write * for each leading field left out");
    }),
  );

  it.effect("reads the cron in the declared time zone", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(props({ cron: "@daily", timezone: "Asia/Tokyo" }));
      expect(desired).toMatchObject({ shell: "sh", enabled: true, timezone: "Asia/Tokyo" });
    }),
  );
});

describe("Schedule destroy", () => {
  test.provider("deletes nothing whose state holds another resource's marker", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* recordMarker(stack, "someone else's");
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleOwnershipChanged",
        reason: "marker",
      });
      expect(fake.schedules.size).toBe(1);
      yield* recordMarker(stack, markerOf(stack));
      yield* stack.destroy();
    }),
  );

  test.provider("deletes nothing moved to another workload", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.schedules.get("sch1")!.composeId = "cmp2";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleOwnershipChanged", reason: "workload" });
      expect(fake.schedules.size).toBe(1);
      fake.schedules.get("sch1")!.composeId = "cmp1";
      yield* stack.destroy();
    }),
  );

  test.provider("fails when the schedule is still there after the delete", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("schedule.delete", () => ({ status: 200, body: true }));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleDeleteUnconfirmed",
        scheduleId: "sch1",
      });
      yield* stack.destroy();
      expect(fake.schedules.size).toBe(0);
    }),
  );

  test.provider("drops a lost create whose workload is gone", (stack) =>
    Effect.gen(function* () {
      reset();
      once("schedule.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      fake.composes.delete("cmp1");
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("counts a schedule its workload took with it as deleted", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.composes.delete("cmp1");
      fake.schedules.clear();
      yield* stack.destroy();
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );
});

describe("Schedule on a remote server", () => {
  /** Move the workload `id` to `serverId`, as a transfer in the dashboard does. */
  const moveTo = (id: string, serverId: string | null) => {
    const workloads = id.startsWith("app") ? fake.applications : fake.composes;
    workloads.set(id, { ...workloads.get(id)!, serverId });
  };

  /** A fresh instance with `app1` and `cmp1` on server `srv1` (node `node-1`), and server `srv2` (node `node-2`). */
  const onServer = () => {
    reset();
    fake.servers.set("srv1", serverHost("node-1"));
    fake.servers.set("srv2", serverHost("node-2"));
    moveTo("app1", "srv1");
    moveTo("cmp1", "srv1");
  };

  const APPLICATION = { applicationId: "app1" } as const;

  for (const [kind, workload] of [
    ["an application", APPLICATION],
    ["a Compose service", { composeId: "cmp1", service: "box" }],
  ] as const) {
    test.provider(`takes the server of ${kind} from the workload, and runs there`, (stack) =>
      Effect.gen(function* () {
        onServer();
        const job = yield* stack.deploy(declare({ workload }));
        expect(job).toMatchObject({ serverId: "srv1", nodeId: "node-1" });
        expect((yield* recorded(stack))!.attr).toMatchObject({
          serverId: "srv1",
          nodeId: "node-1",
        });
        // The row names only the workload; Dokploy finds the server through it.
        for (const body of [...fake.bodies("schedule.create"), ...fake.bodies("schedule.update")]) {
          expect(body).not.toHaveProperty("serverId");
        }
        expect(fake.tick()).toEqual([{ scheduleId: job.scheduleId, serverId: "srv1" }]);
        yield* stack.deploy(declare({ workload }));
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
        yield* stack.destroy();
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update", "schedule.delete"]);
        expect(fake.schedules.size).toBe(0);
      }),
    );
  }

  test.provider("records the server and its node before the create is sent", (stack) =>
    Effect.gen(function* () {
      onServer();
      once("schedule.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ workload: APPLICATION })));
      expect((yield* recorded(stack))!.attr).toMatchObject({
        attempt: expect.any(String),
        serverId: "srv1",
        nodeId: "node-1",
      });
      // A server whose address now reaches another machine: the lost
      // create is neither claimed nor made again.
      fake.servers.get("srv1")!.nodes = ["node-9"];
      const error = yield* Effect.flip(stack.deploy(declare({ workload: APPLICATION })));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        serverId: "srv1",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual(["schedule.create"]);
      fake.servers.get("srv1")!.nodes = ["node-1"];
      const job = yield* stack.deploy(declare({ workload: APPLICATION }));
      expect(job).toMatchObject({ scheduleId: "sch1", serverId: "srv1", nodeId: "node-1" });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("stops the runs on the server once disabled", (stack) =>
    Effect.gen(function* () {
      onServer();
      const job = yield* stack.deploy(declare({ workload: APPLICATION }));
      expect(fake.tick()).toEqual([{ scheduleId: job.scheduleId, serverId: "srv1" }]);
      yield* stack.deploy(declare({ workload: APPLICATION, enabled: false }));
      expect(fake.schedules.get(job.scheduleId)).toMatchObject({ enabled: false });
      expect(fake.jobs.size).toBe(0);
      expect(fake.tick()).toEqual([]);
      expect(fake.runs).toHaveLength(1);
    }),
  );

  for (const [title, to] of [
    ["another server", "srv2"],
    ["the Dokploy server", null],
  ] as const) {
    test.provider(`writes and deletes nothing once its workload moved to ${title}`, (stack) =>
      Effect.gen(function* () {
        onServer();
        yield* stack.deploy(declare({ workload: APPLICATION }));
        moveTo("app1", to);
        const moved = {
          _tag: "Dokploy.ScheduleWorkloadMoved",
          workloadId: "app1",
          scheduleId: "sch1",
          serverId: "srv1",
          live: to,
        };
        // A plan with nothing to change fails too.
        expect(yield* Effect.flip(stack.deploy(declare({ workload: APPLICATION })))).toMatchObject(
          moved,
        );
        const error = yield* Effect.flip(
          stack.deploy(declare({ workload: APPLICATION, command: "echo next" })),
        );
        expect(error).toMatchObject(moved);
        // The job follows its workload at its next tick; the provider does not.
        expect(error.message).toContain("may already run on");
        expect(error.message).toContain("delete schedule sch1 in the dashboard");
        expect(error.message).toContain("enabled: false");
        expect(yield* destroyFailure(stack)).toMatchObject(moved);
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
        expect(fake.jobs).toContain("sch1");
      }),
    );
  }

  test.provider(
    "writes and deletes nothing once a workload on the Dokploy server moved to a server",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.servers.set("srv1", serverHost("node-1"));
        const job = yield* stack.deploy(declare());
        expect(job).not.toHaveProperty("serverId");
        moveTo("cmp1", "srv1");
        const moved = {
          _tag: "Dokploy.ScheduleWorkloadMoved",
          workloadId: "cmp1",
          serverId: null,
          live: "srv1",
        };
        expect(yield* Effect.flip(stack.deploy(declare({ command: "echo next" })))).toMatchObject(
          moved,
        );
        expect(yield* destroyFailure(stack)).toMatchObject(moved);
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      }),
  );

  test.provider("checks the workload's server again right before the create", (stack) =>
    Effect.gen(function* () {
      onServer();
      // The second read of the workload is the one right before the create.
      atCall("application.one", 2, () => moveTo("app1", "srv2"));
      const error = yield* Effect.flip(stack.deploy(declare({ workload: APPLICATION })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        serverId: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("checks the workload's server again right before a write", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      // The plan reads the server's Swarm once, the deploy twice: the
      // second time right before the write. A transfer while that read runs
      // shows in the read of the row that follows it.
      atCall("cluster.getNodes", 3, () => moveTo("app1", "srv2"));
      const error = yield* Effect.flip(
        stack.deploy(declare({ workload: APPLICATION, command: "echo next" })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        scheduleId: "sch1",
        serverId: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      expect(fake.schedules.get("sch1")).toMatchObject({ command: "echo alchemy-test" });
    }),
  );

  test.provider("sends no create when the workload moves during the node check", (stack) =>
    Effect.gen(function* () {
      onServer();
      // The second Swarm read is the one right before the create.
      atCall("cluster.getNodes", 2, () => moveTo("app1", "srv2"));
      const error = yield* Effect.flip(stack.deploy(declare({ workload: APPLICATION })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        scheduleId: undefined,
        serverId: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("sends no delete when the workload moves during the node check", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      // Destroy reads the server row once, at the node check right before
      // the delete.
      atCall("server.one", 1, () => moveTo("app1", "srv2"));
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        scheduleId: "sch1",
        serverId: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      expect(fake.schedules.has("sch1")).toBe(true);
    }),
  );

  test.provider("writes and deletes nothing once the row names a server of its own", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      // An edit through Dokploy's API that keeps the workload: Dokploy's delete would act on srv2.
      fake.schedules.get("sch1")!.serverId = "srv2";
      const overridden = {
        _tag: "Dokploy.ScheduleServerOverridden",
        scheduleId: "sch1",
        serverId: "srv2",
      };
      const error = yield* Effect.flip(
        stack.deploy(declare({ workload: APPLICATION, command: "echo next" })),
      );
      expect(error).toMatchObject(overridden);
      expect(error.message).toContain("Delete the schedule in the dashboard");
      expect(yield* destroyFailure(stack)).toMatchObject(overridden);
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      // Set right before the delete is sent, it is caught there too.
      fake.schedules.get("sch1")!.serverId = null;
      atCall("cluster.getNodes", 1, () => {
        fake.schedules.get("sch1")!.serverId = "srv2";
      });
      expect(yield* destroyFailure(stack)).toMatchObject(overridden);
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      fake.schedules.get("sch1")!.serverId = null;
      yield* stack.destroy();
      expect(fake.schedules.size).toBe(0);
    }),
  );

  test.provider("refuses a row on the Dokploy server that names a server of its own", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.servers.set("srv1", serverHost("node-1"));
      yield* stack.deploy(declare());
      fake.schedules.get("sch1")!.serverId = "srv1";
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ScheduleServerOverridden",
        serverId: "srv1",
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("fails drift, never reads unchanged, once the workload moved", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      moveTo("app1", "srv2");
      // The enabled job already runs where the workload runs now.
      expect(fake.tick()).toEqual([{ scheduleId: "sch1", serverId: "srv2" }]);
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        serverId: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("fails drift once the server reports another node", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      fake.servers.get("srv1")!.nodes = ["node-9"];
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
    }),
  );

  test.provider("fails drift while the server cannot be reached", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      // Dokploy's answer when its SSH connection fails, as one the SDK
      // does not retry, which would take seconds.
      fake.intercepts["cluster.getNodes"] = () => ({
        status: 400,
        body: { message: "connect ECONNREFUSED", code: "BAD_REQUEST" },
      });
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(JSON.stringify(error)).toContain("cluster.getNodes");
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("reads a schedule gone during the node check as missing, not unchanged", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      // The first read of the row finds it; it goes while the node is read.
      atCall("cluster.getNodes", 1, () => {
        fake.schedules.delete("sch1");
        fake.jobs.delete("sch1");
      });
      expect((yield* repair(stack, Drift.detect)).resources.Job?.action).toBe("missing");
    }),
  );

  test.provider("fails drift when the last read finds no row its workload still lists", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      atCall("cluster.getNodes", 1, () =>
        once("schedule.one", () => refusal("schedule.one", 404, "Schedule not found")),
      );
      const error: any = yield* Effect.flip(repair(stack, Drift.detect));
      expect(error.cause).toMatchObject({ _tag: "Dokploy.AbsenceNotConfirmed", id: "sch1" });
      expect(fake.schedules.has("sch1")).toBe(true);
    }),
  );

  test.provider("reads a schedule on the Dokploy server without a Swarm read", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.sent.length = 0;
      expect((yield* repair(stack)).resources.Job?.action).toBe("unchanged");
      expect(fake.sent.map((call) => call.procedure)).not.toContain("cluster.getNodes");
      // A transfer of its workload to a server does not read as unchanged.
      fake.servers.set("srv1", serverHost("node-1"));
      moveTo("cmp1", "srv1");
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        serverId: null,
        live: "srv1",
      });
    }),
  );

  test.provider(
    "advises removing the declaration when a move stops a create before it is sent",
    (stack) =>
      Effect.gen(function* () {
        onServer();
        // The second read of the workload is the one right before the create.
        atCall("compose.one", 2, () => moveTo("cmp1", "srv2"));
        for (let attempt = 0; attempt < 2; attempt++) {
          const error = yield* Effect.flip(stack.deploy(declare()));
          expect(error).toMatchObject({
            _tag: "Dokploy.ScheduleWorkloadMoved",
            scheduleId: undefined,
            attempt: expect.any(String),
          });
          expect(error.message).toContain("remove only this Schedule declaration");
          expect(error.message).not.toContain("dashboard");
        }
        expect(fake.writes()).toEqual([]);
        // Removing the declaration sends nothing; restoring it makes the
        // schedule where the workload runs now.
        yield* stack.destroy();
        expect(fake.writes()).toEqual([]);
        expect(yield* stack.deploy(declare())).toMatchObject({ serverId: "srv2" });
      }),
  );

  test.provider("names a row a lost create left by its token once the workload moved", (stack) =>
    Effect.gen(function* () {
      onServer();
      once("schedule.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const token = (yield* recorded(stack))!.attr.attempt as string;
      moveTo("cmp1", "srv2");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        scheduleId: "sch1",
        attempt: token,
      });
      expect(error.message).toContain(`alchemy-create-attempt/v1/${token}`);
      expect(error.message).toContain("remove only this Schedule declaration");
      expect(yield* destroyFailure(stack)).toMatchObject({ scheduleId: "sch1", attempt: token });
      expect(fake.writes()).toEqual(["schedule.create"]);
      // Once that row is deleted in the dashboard, the removal goes through.
      fake.schedules.delete("sch1");
      yield* stack.destroy();
      expect(yield* stack.deploy(declare())).toMatchObject({ serverId: "srv2" });
    }),
  );

  test.provider("names a row by its token while it holds it, also once its id is known", (stack) =>
    Effect.gen(function* () {
      onServer();
      // The create was answered and checkpointed; its first write was not.
      once("schedule.update", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const attr = (yield* recorded(stack))!.attr;
      expect(attr).toMatchObject({ scheduleId: "sch1", attempt: expect.any(String) });
      expect(fake.schedules.get("sch1")).toMatchObject({
        name: attemptOf(attr.attempt),
        enabled: false,
      });
      moveTo("cmp1", "srv2");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleWorkloadMoved",
        scheduleId: "sch1",
        attempt: attr.attempt,
      });
      expect(error.message).toContain(attemptOf(attr.attempt));
      expect(error.message).toContain("That create made schedule sch1, disabled");
      expect(yield* destroyFailure(stack)).toMatchObject({
        scheduleId: "sch1",
        attempt: attr.attempt,
      });
      // Only the create and the update that never landed were sent.
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      // As the advice says: delete that row in the dashboard, remove the
      // declaration, then restore it.
      fake.schedules.delete("sch1");
      yield* stack.destroy();
      expect(yield* stack.deploy(declare())).toMatchObject({ serverId: "srv2" });
    }),
  );

  test.provider("never names a row by its token once its first full write landed", (stack) =>
    Effect.gen(function* () {
      onServer();
      once("schedule.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const attr = (yield* recorded(stack))!.attr;
      expect(attr).toMatchObject({ scheduleId: "sch1", attempt: expect.any(String) });
      expect(fake.schedules.get("sch1")!.name).toBe(attr.name);
      moveTo("cmp1", "srv2");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ScheduleWorkloadMoved", scheduleId: "sch1" });
      expect(error).not.toHaveProperty("attempt");
      expect(error.message).not.toContain(attr.attempt);
      expect(error.message).toContain("delete schedule sch1 in the dashboard");
      expect(yield* destroyFailure(stack)).not.toHaveProperty("attempt");
    }),
  );

  test.provider("writes and deletes nothing once the server reports another node", (stack) =>
    Effect.gen(function* () {
      onServer();
      yield* stack.deploy(declare({ workload: APPLICATION }));
      fake.servers.get("srv1")!.nodes = ["node-9"];
      const changed = {
        _tag: "Dokploy.WorkloadServerUnusable",
        serverId: "srv1",
        reason: "node-changed",
      };
      expect(yield* Effect.flip(stack.deploy(declare({ workload: APPLICATION })))).toMatchObject(
        changed,
      );
      expect(yield* destroyFailure(stack)).toMatchObject(changed);
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider(
    "deletes nothing while the server cannot be reached, then deletes once it can",
    (stack) =>
      Effect.gen(function* () {
        onServer();
        yield* stack.deploy(declare({ workload: APPLICATION }));
        fake.servers.get("srv1")!.nodes = undefined;
        // Without the SDK's retries of a failed read, which take seconds.
        const error = yield* Effect.flip(stack.destroy().pipe(Retry.none));
        expect(JSON.stringify(error)).toContain("cluster.getNodes");
        expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
        expect(fake.schedules.has("sch1")).toBe(true);
        fake.servers.get("srv1")!.nodes = ["node-1"];
        yield* stack.destroy();
        expect(fake.schedules.size).toBe(0);
      }),
  );
});

describe("Schedule creates, found by the token in the name", () => {
  const ATTEMPT = "3f0c9a6e-4b1d-4b57-9a53-0d2c1f6d7e88";

  /** Rewrite the state row of `Job` as an interrupted create of an older provider version. */
  const olderAttempt = (stack: ScratchStack, attr: object = {}) =>
    Effect.gen(function* () {
      const state = yield* yield* State.State;
      const at = { stack: stack.name, stage: stack.stage, fqn: "Job" };
      const row = (yield* state.get(at)) as any;
      yield* state.set({
        ...at,
        value: {
          ...row,
          status: "creating",
          attr: { attempt: ATTEMPT, target: stamp, workload: props().workload, ...attr },
        },
      });
    });

  test.provider("keeps a deployed schedule, with no change or drift", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(declare());
      expect(yield* stack.deploy(declare())).toEqual(before);
      expect((yield* repair(stack, Drift.detect)).resources.Job?.action).toBe("unchanged");
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      const changed = yield* stack.deploy(declare({ command: "echo next" }));
      expect(changed).toEqual({ ...before, command: "echo next" });
      yield* stack.destroy();
      expect(fake.schedules.size).toBe(0);
    }),
  );

  test.provider("never records the token as the name when the second write fails", (stack) =>
    Effect.gen(function* () {
      reset();
      once("schedule.update", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const { name } = (yield* recorded(stack))!.attr;
      expect(name).not.toMatch(TOKEN);
      expect(fake.schedules.get("sch1")!.name).toMatch(TOKEN);
      expect((yield* stack.deploy(declare())).name).toBe(name);
      expect(fake.schedules.get("sch1")!.name).toBe(name);
    }),
  );

  test.provider("keeps one job when a create's and then the next write's answer is lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("schedule.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      once("schedule.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* stack.deploy(declare())).scheduleId).toBe("sch1");
      expect([...fake.schedules.keys()]).toEqual(["sch1"]);
      expect([...fake.jobs]).toEqual(["sch1"]);
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
    }),
  );

  test.provider("matches a token by name only when its create sent it there", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* olderAttempt(stack);
      fake.schedules.get("sch1")!.name = attemptOf(ATTEMPT);
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.ScheduleAttemptUnidentifiable",
      });
    }),
  );

  test.provider("sends nothing for a create an older version recorded without its id", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* olderAttempt(stack);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ScheduleAttemptUnidentifiable",
        workloadId: "cmp1",
        scheduleIds: ["sch1"],
      });
      expect(fake.writes()).toEqual(["schedule.create", "schedule.update"]);
      // What the error asks: delete the leftover, forget the attempt, declare again.
      yield* stack.destroy();
      expect([...fake.schedules.keys()]).toEqual(["sch1"]);
      fake.schedules.delete("sch1");
      expect((yield* stack.deploy(declare())).scheduleId).toBe("sch2");
    }),
  );

  test.provider(
    "claims the row of its own create retried from an older version's attempt",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        yield* olderAttempt(stack);
        fake.schedules.clear();
        once("schedule.create", appliedThenLost);
        yield* Effect.flip(stack.deploy(declare()));
        expect((yield* recorded(stack))!.attr).toMatchObject({
          attempt: ATTEMPT,
          tokenInName: true,
        });
        const job = yield* stack.deploy(declare());
        expect([...fake.schedules.keys()]).toEqual([job.scheduleId]);
        expect(fake.count("schedule.create")).toBe(2);
      }),
  );

  test.provider("finishes a create an older version recorded with its id", (stack) =>
    Effect.gen(function* () {
      reset();
      const { name, appName } = yield* stack.deploy(declare());
      yield* olderAttempt(stack, { scheduleId: "sch1", name, appName });
      expect(yield* stack.deploy(declare())).toMatchObject({
        scheduleId: "sch1",
        name,
        markerValue: markerOf(stack),
      });
      expect(fake.count("schedule.create")).toBe(1);
    }),
  );
});

describe("Schedule secrets", () => {
  test.provider("keeps the workload's env out of state, errors, logs and spans", (stack) =>
    Effect.gen(function* () {
      reset();
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
      const job = yield* telemetry(stack.deploy(declare()));
      once("schedule.update", (body, url, real) => {
        const reply = real();
        fake.schedules.get("sch1")!.command = "echo other";
        return reply;
      });
      const error = yield* telemetry(Effect.flip(stack.deploy(declare({ command: "echo next" }))));
      expect(error._tag).toBe("Dokploy.ScheduleWriteNotApplied");
      const attr = (yield* recorded(stack))!.attr;
      for (const text of [
        JSON.stringify(State.encodeState(job)),
        JSON.stringify(attr),
        JSON.stringify(error),
        String(error.message),
        ...logged,
        ...traced.spans.map(exportedWithValue),
      ]) {
        expect(text).not.toContain(ENV_CANARY);
      }
      expect(traced.spans.length).toBeGreaterThan(0);
    }),
  );
});

describe("Schedule hooks", () => {
  it.effect("lists nothing for nuke, and sends nothing", () =>
    Effect.gen(function* () {
      reset();
      const listed = yield* Effect.flatMap(providerOf<Schedule>("Dokploy.Schedule"), (provider) =>
        provider.list!(),
      ).pipe(
        inPlan,
        Effect.provide(
          Layer.effect(Providers, Provider.collection([Schedule])).pipe(
            Layer.provide(ScheduleProvider()),
            Layer.provideMerge(Target.layer),
            Layer.provideMerge(fake.layer),
          ),
        ),
        Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
        Effect.provideService(Stage, "test"),
      );
      expect(listed).toEqual([]);
      expect(fake.sent).toEqual([]);
    }),
  );
});

const attemptOf = (token: string) => `alchemy-create-attempt/v1/${token}`;
