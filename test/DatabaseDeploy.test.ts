import { describe, expect, it } from "@effect/vitest";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Redacted,
  References,
} from "effect";
import { TestClock } from "effect/testing";
import * as DatabaseApi from "../src/api/database.ts";
import { DatabaseDeployStepFailed } from "../src/api/database.ts";
import * as DockerApi from "../src/api/docker.ts";
import type {
  Service,
  ServiceQuery,
  ServiceResolution,
  Task,
  TaskSpec,
} from "../src/api/docker.ts";
import { RequestFailed } from "../src/api/errors.ts";
import {
  databaseRollout,
  withDatabaseLock,
  type DatabaseReads,
  type DatabaseRolloutInput,
  type ExpectedSpec,
} from "../src/internal/DatabaseDeploy.ts";
import { MARKER_LABEL } from "../src/internal/WorkloadMarker.ts";
import { failAgainst, fakeDokploy, fixtureReply, type Reply } from "./fakeDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// Values follow the database probe's fixtures
// (`probes/fixtures/databases/`): a Postgres service with `ForceUpdate` 0
// on its first deploy and one more on each, stop-first updates that roll
// back on failure, and the data volume `<appName>-data`.

const DB = "XSizAww1RkDii5qZhvS6b";
const APP_NAME = "alchemy-test-db-pg-w1theu";
const SERVICE_ID = "r0ws7s58v1pvyo1wwptsrnniw";
const IMAGE = "postgres:17.5-alpine";
const MARKER = "alchemy-test-witness";
const CANARY = "alchemy-test-deploy-canary-3c8e";

const EXPECTED: ExpectedSpec = {
  image: IMAGE,
  env: Redacted.make([
    `POSTGRES_PASSWORD=${CANARY}`,
    "POSTGRES_DB=alchemy_test",
    "POSTGRES_USER=alchemy_test",
  ]),
  command: null,
  args: Redacted.make([]),
  ports: [],
  mount: { source: `${APP_NAME}-data`, target: "/var/lib/postgresql/data" },
  marker: MARKER,
};

const service = (forceUpdate: number, change: Partial<Service> = {}): Service => ({
  id: SERVICE_ID,
  forceUpdate,
  image: IMAGE,
  replicas: 1,
  updateState: "completed",
  command: null,
  args: Redacted.make([]),
  resources: { memoryLimit: null, memoryReservation: null, cpuLimit: null, cpuReservation: null },
  env: Redacted.make(Redacted.value(EXPECTED.env).toSorted()),
  ports: [],
  networks: [],
  labels: { [DockerApi.OWNER_LABEL]: DB, [MARKER_LABEL]: MARKER },
  mounts: [{ type: "volume", source: `${APP_NAME}-data`, target: "/var/lib/postgresql/data" }],
  settings: {
    healthCheck: undefined,
    restartPolicy: undefined,
    updateConfig: { Parallelism: 1, FailureAction: "rollback", Order: "stop-first" },
    rollbackConfig: undefined,
    placement: undefined,
    stopGracePeriod: 30_000_000_000,
  },
  ...change,
});

const task = (taskId: string, state = "running", change: Partial<Task> = {}): Task => ({
  taskId,
  desired: state === "running" || state === "starting" ? "running" : "shutdown",
  state,
  hasError: false,
  exitCode: undefined,
  ...change,
});

const crashed = (taskId: string): Task => task(taskId, "failed", { hasError: true, exitCode: 1 });

const spec = (taskId: string, forceUpdate: number, image = IMAGE): TaskSpec => ({
  taskId,
  serviceId: SERVICE_ID,
  createdAt: 0,
  forceUpdate,
  image,
});

/** One poll's world. `service` `undefined` is a read that cannot tell. */
interface Frame {
  readonly service?: Service | "absent";
  readonly tasks?: ReadonlyArray<Task>;
  readonly specs?: ReadonlyArray<TaskSpec>;
}

/**
 * Reads that answer from `world`, given the seconds since the send
 * returned, or `undefined` before it. The send waits `answerAfter` seconds
 * on the clock, then ends as `answer` says.
 */
const scripted = (
  world: (sent: number | undefined) => Frame,
  answer: Effect.Effect<void, unknown> = Effect.void,
  answerAfter = 0,
) => {
  let sentAt: number | undefined;
  let sends = 0;
  const queries: Array<ServiceQuery> = [];
  const seconds = Effect.map(Clock.currentTimeMillis, (ms) => ms / 1000);
  const frame = Effect.map(seconds, (now) =>
    world(sentAt === undefined ? undefined : now - sentAt),
  );
  const reads: DatabaseReads = {
    service: (query) =>
      Effect.map(frame, (f): ServiceResolution => {
        queries.push(query);
        if (f.service === undefined) return { _tag: "Unverifiable", reason: "absence-unproven" };
        return f.service === "absent" ? { _tag: "Absent" } : { _tag: "Found", service: f.service };
      }),
    tasks: () => Effect.map(frame, (f) => f.tasks ?? []),
    taskSpec: (taskId) => Effect.map(frame, (f) => f.specs?.find((item) => item.taskId === taskId)),
  };
  const send = Effect.suspend(() => {
    sends += 1;
    return Effect.sleep(Duration.seconds(answerAfter)).pipe(
      Effect.andThen(answer),
      Effect.ensuring(Effect.flatMap(seconds, (now) => Effect.sync(() => void (sentAt = now)))),
    );
  });
  return {
    reads,
    send: send as Effect.Effect<void, { readonly _tag: string }>,
    queries,
    sends: () => sends,
  };
};

const INPUT = {
  engine: "postgres",
  databaseId: DB,
  appName: APP_NAME,
  expected: EXPECTED,
} as const;

/** Run the waiter with the clock advanced far enough for any verdict. */
const run = <E extends { readonly _tag: string }>(
  reads: DatabaseReads,
  send: Effect.Effect<void, E>,
  input: Partial<DatabaseRolloutInput<E>> = {},
) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      Effect.exit(databaseRollout(reads, { ...INPUT, send, ...input })),
    );
    yield* TestClock.adjust("2 hours");
    return yield* Fiber.join(fiber);
  });

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    : undefined;

/** A warm deploy from `ForceUpdate` 3: the old task t0 stops, then t1 starts and runs. */
const warmWorld =
  (next = 4) =>
  (sent: number | undefined): Frame => {
    if (sent === undefined) {
      return { service: service(3), tasks: [task("t0")], specs: [spec("t0", 3)] };
    }
    if (sent < 2) {
      // Dokploy's convergence wait counts the old task, so its 200 can come first.
      return {
        service: service(next, { updateState: "updating" }),
        tasks: [task("t0")],
        specs: [spec("t0", 3)],
      };
    }
    if (sent < 4) {
      return {
        service: service(next, { updateState: "updating" }),
        tasks: [task("t1", "starting"), task("t0", "shutdown")],
        specs: [spec("t0", 3), spec("t1", next)],
      };
    }
    return {
      service: service(next),
      tasks: [task("t1"), task("t0", "shutdown")],
      specs: [spec("t0", 3), spec("t1", next)],
    };
  };

const pullFailed = new DatabaseDeployStepFailed({
  engine: "postgres",
  databaseId: DB,
  step: "pull",
});

describe("databaseRollout", () => {
  it.effect("succeeds after a warm early 200, once the new task runs and settles", () =>
    Effect.gen(function* () {
      const { reads, send, sends } = scripted(warmWorld());
      const fiber = yield* Effect.forkChild(databaseRollout(reads, { ...INPUT, send }));
      // The new task runs from the fourth second; the default settle is ten.
      yield* TestClock.adjust("13 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("2 seconds");
      const exit = yield* Fiber.await(fiber);
      expect(exit).toMatchObject({
        _tag: "Success",
        value: { serviceId: SERVICE_ID, forceUpdate: 4, taskId: "t1" },
      });
      expect(sends()).toBe(1);
    }),
  );

  it.effect("resolves the service as the database's, by the id it was bound to", () =>
    Effect.gen(function* () {
      const { reads, send, queries } = scripted(warmWorld());
      yield* run(reads, send, { serviceId: "r0ws7s58v1pv", neverDeployed: false });
      expect(queries[0]).toEqual({
        applicationId: DB,
        appName: APP_NAME,
        workload: "postgres",
        serviceId: "r0ws7s58v1pv",
        neverDeployed: false,
      });
      expect(queries.slice(1).every((query) => query.serviceId === SERVICE_ID)).toBe(true);
    }),
  );

  it.effect("rejects a cold deploy whose pull failed once the service is still absent", () =>
    Effect.gen(function* () {
      const { reads, send, sends, queries } = scripted(
        () => ({ service: "absent" }),
        Effect.fail(pullFailed),
      );
      const exit = yield* run(reads, send, { neverDeployed: true });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DatabaseDeployFailed",
        reason: "rejected",
      });
      expect(sends()).toBe(1);
      // Two polls three seconds apart prove it.
      expect(queries.length).toBeGreaterThanOrEqual(5);
      expect(queries.slice(1).every((query) => !query.neverDeployed)).toBe(true);
    }),
  );

  it.effect("times out a cold deploy whose pull failed while absence stays unproven", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(
        (sent) => (sent === undefined ? { service: "absent" } : {}),
        Effect.fail(pullFailed),
      );
      const exit = yield* run(reads, send, { neverDeployed: true, timeout: Duration.minutes(1) });
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDeployTimedOut", phase: "not-applied" });
      expect(Duration.toSeconds((error as { waited: Duration.Duration }).waited)).toBe(60);
    }),
  );

  it.effect("times out a 200 while no read can find the service", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted((sent) => (sent === undefined ? { service: "absent" } : {}));
      const exit = yield* run(reads, send, { neverDeployed: true, timeout: Duration.minutes(1) });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DatabaseDeployTimedOut",
        phase: "not-applied",
      });
    }),
  );

  it.effect("rejects a warm deploy whose pull failed once the service stays as it was", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(
        () => ({ service: service(3), tasks: [task("t0")] }),
        Effect.fail(pullFailed),
      );
      expect(failureOf(yield* run(reads, send))).toMatchObject({ reason: "rejected" });
    }),
  );

  it.effect("takes the next generation after a refused pull for another writer's", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(warmWorld(), Effect.fail(pullFailed));
      expect(failureOf(yield* run(reads, send))).toMatchObject({
        _tag: "Dokploy.DatabaseDeployAmbiguous",
        cause: "competing-deploy",
      });
    }),
  );

  it.effect("never takes a settled generation for its own after an unknown response", () =>
    Effect.gen(function* () {
      const lost = new RequestFailed({ operation: "postgres.deploy", reason: "GatewayTimeout" });
      const { reads, send, sends } = scripted(warmWorld(), Effect.fail(lost));
      const exit = yield* run(reads, send);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DatabaseDeployAmbiguous",
        cause: "outcome-unknown",
      });
      expect(sends()).toBe(1);
    }),
  );

  it.effect("waits out an unknown response that changes nothing until the deadline", () =>
    Effect.gen(function* () {
      const lost = new RequestFailed({ operation: "postgres.deploy", reason: "HttpClientError" });
      const { reads, send } = scripted(
        () => ({ service: service(3), tasks: [task("t0")] }),
        Effect.fail(lost),
      );
      expect(failureOf(yield* run(reads, send, { timeout: Duration.minutes(2) }))).toMatchObject({
        _tag: "Dokploy.DatabaseDeployTimedOut",
        phase: "not-applied",
      });
    }),
  );

  it.effect("reports two generations as a competing deploy", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(warmWorld(5));
      expect(failureOf(yield* run(reads, send))).toMatchObject({ cause: "competing-deploy" });
    }),
  );

  it.effect("reports a service made again as replaced", () =>
    Effect.gen(function* () {
      const warm = warmWorld();
      const { reads, send } = scripted((sent) => {
        const frame = warm(sent);
        return sent === undefined || sent < 2
          ? frame
          : { ...frame, service: service(0, { id: "another-service" }) };
      });
      expect(failureOf(yield* run(reads, send))).toMatchObject({ cause: "service-replaced" });
    }),
  );

  it.effect("fails a 200 whose update Swarm rolled back to the old ForceUpdate", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted((sent) =>
        sent === undefined
          ? { service: service(3), tasks: [task("t0")] }
          : { service: service(3, { updateState: "rollback_completed" }), tasks: [task("t0")] },
      );
      expect(failureOf(yield* run(reads, send))).toMatchObject({
        _tag: "Dokploy.DatabaseDeployFailed",
        reason: "rolled-back",
      });
      const rolling = scripted((sent) =>
        sent === undefined
          ? { service: service(3) }
          : { service: service(4, { updateState: "rollback_started" }) },
      );
      expect(failureOf(yield* run(rolling.reads, rolling.send))).toMatchObject({
        reason: "rolled-back",
      });
    }),
  );

  it.effect(
    "ignores failed tasks listed before the send, which a rollback left at the new ForceUpdate",
    () =>
      Effect.gen(function* () {
        // A rolled-back attempt left the service at 3 and three failed tasks at 4.
        const earlier = ["f0", "f1", "f2"];
        const warm = warmWorld();
        const { reads, send } = scripted((sent) => {
          const frame = warm(sent);
          return {
            ...frame,
            tasks: [...(frame.tasks ?? []), ...earlier.map(crashed)],
            specs: [...(frame.specs ?? []), ...earlier.map((id) => spec(id, 4))],
          };
        });
        expect(Exit.isSuccess(yield* run(reads, send))).toBe(true);
      }),
  );

  it.effect("fails a crash loop of the new generation", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted((sent) => {
        if (sent === undefined) return { service: service(3), tasks: [task("t0")] };
        const ids = Array.from({ length: Math.min(3, Math.floor(sent / 4)) }, (_, i) => `c${i}`);
        return {
          service: service(4, { updateState: "updating" }),
          tasks: [task("t9", "starting"), ...ids.map(crashed)],
          specs: [spec("t9", 4), ...ids.map((id) => spec(id, 4))],
        };
      });
      expect(failureOf(yield* run(reads, send))).toMatchObject({
        reason: "crash-loop",
        failures: 3,
        exitCode: 1,
      });
    }),
  );

  it.effect("still verifies a deploy whose 500 says only the convergence wait ran out", () =>
    Effect.gen(function* () {
      const converge = new DatabaseDeployStepFailed({
        engine: "postgres",
        databaseId: DB,
        step: "convergence",
      });
      const { reads, send } = scripted(warmWorld(), Effect.fail(converge), 45);
      expect(yield* run(reads, send)).toMatchObject({ _tag: "Success", value: { taskId: "t1" } });
    }),
  );

  it.effect("fails any other 500 at once, keeping none of its text", () =>
    Effect.gen(function* () {
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const fake = fakeDokploy({
        "postgres.deploy": {
          status: 500,
          body: {
            message: `Failed query: update "postgres" set "databasePassword" = $1 params: ${CANARY}`,
            code: "INTERNAL_SERVER_ERROR",
            data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "postgres.deploy" },
          },
        },
      });
      const debug = Layer.mergeAll(
        fake.layer,
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const { reads, queries } = scripted(warmWorld());
      const send = DatabaseApi.deploy("postgres", DB).pipe(
        Effect.withTracer(traced.tracer),
        Effect.provide(debug),
      );
      const exit = yield* run(reads, send);
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDeployFailed", reason: "server-error" });
      expect(fake.calls["postgres.deploy"]).toBe(1);
      expect(queries).toHaveLength(1);
      expect(`${(error as Error).message} ${JSON.stringify(exit)}`).not.toContain("canary");
      expect(logged.some((line) => line.includes(CANARY))).toBe(false);
      expect(traced.spans.some((span) => exportedWithValue(span).includes(CANARY))).toBe(false);
    }),
  );

  it.effect("fails a port another container holds at once, with Dokploy's refusal", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "postgres.saveExternalPort": fixtureReply("databases/postgres.saveExternalPort.conflict"),
      });
      const { reads, queries } = scripted(warmWorld());
      const send = DatabaseApi.saveExternalPort("postgres", DB, 30080).pipe(
        Effect.provide(fake.layer),
      );
      expect(failureOf(yield* run(reads, send))).toMatchObject({
        _tag: "Dokploy.DatabaseExternalPortInUse",
        port: 30080,
      });
      expect(queries).toHaveLength(1);
    }),
  );

  it.effect.each([
    ["a stopped service", "stopped", { replicas: 0 }],
    ["a service with no replica count", "replicas", { replicas: undefined }],
    ["a service with multiple replicas", "replicas", { replicas: 2 }],
    [
      "a service with start-first updates",
      "update-order",
      { settings: { ...service(3).settings, updateConfig: { Order: "start-first" } } },
    ],
  ] as const)("refuses %s before sending anything", ([, reason, change]) =>
    Effect.gen(function* () {
      const { reads, send, sends } = scripted(() => ({ service: service(3, change) }));
      expect(failureOf(yield* run(reads, send))).toMatchObject({
        _tag: "Dokploy.DatabaseServiceUnsupported",
        reason,
      });
      expect(sends()).toBe(0);
    }),
  );

  it.effect(
    "deploys over the start-first rollback Dokploy writes by default, which the deploy replaces",
    () =>
      Effect.gen(function* () {
        const warm = warmWorld();
        const dokployDefault = { Parallelism: 1, Order: "start-first" };
        const { reads, send, sends } = scripted((sent) => {
          const frame = warm(sent);
          return sent === undefined && frame.service !== undefined && frame.service !== "absent"
            ? {
                ...frame,
                service: {
                  ...frame.service,
                  settings: { ...frame.service.settings, rollbackConfig: dokployDefault },
                },
              }
            : frame;
        });
        expect(Exit.isSuccess(yield* run(reads, send))).toBe(true);
        expect(sends()).toBe(1);
      }),
  );

  it.effect("sends nothing while the service can be neither found nor shown absent", () =>
    Effect.gen(function* () {
      const { reads, send, sends } = scripted(() => ({}));
      expect(failureOf(yield* run(reads, send))).toMatchObject({
        _tag: "Dokploy.ServiceUnverifiable",
        withheld: "deploy",
        workload: "postgres",
      });
      expect(sends()).toBe(0);
    }),
  );

  it.effect("bounds the client wait by the one deadline, taken before the send", () =>
    Effect.gen(function* () {
      const interrupted = yield* Deferred.make<void>();
      const hanging = scripted(
        () => ({ service: service(3), tasks: [task("t0")] }),
        Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
      );
      const exit = yield* run(hanging.reads, hanging.send, { timeout: Duration.minutes(1) });
      expect(failureOf(exit)).toMatchObject({ phase: "not-applied" });
      expect(Duration.toSeconds((failureOf(exit) as { waited: Duration.Duration }).waited)).toBe(
        60,
      );
      expect(yield* Deferred.isDone(interrupted)).toBe(true);

      // An answer after 55 of 60 seconds leaves five to settle in, not sixty more.
      const slow = scripted(warmWorld(), Effect.void, 55);
      expect(
        failureOf(yield* run(slow.reads, slow.send, { timeout: Duration.minutes(1) })),
      ).toMatchObject({ _tag: "Dokploy.DatabaseDeployTimedOut", phase: "verifying" });
    }),
  );
});

describe("databaseRollout of LibSQL, whose deploy sends no ForceUpdate", () => {
  // Dokploy's LibSQL builder leaves `ForceUpdate` out, so Docker sets it
  // to 0 on every deploy, and an unchanged task template starts no task.
  const LIBSQL = { engine: "libsql" } as const;
  const stale = service(0, { env: Redacted.make(["SQLD_HTTP_AUTH=basic:stale"]) });

  /** A deploy from `before` that starts t1 at `ForceUpdate` 0, in `t1State`. */
  const changedWorld =
    (before: Service, t1State = "running") =>
    (sent: number | undefined): Frame =>
      sent === undefined
        ? { service: before, tasks: [task("t0")], specs: [spec("t0", before.forceUpdate)] }
        : {
            service: service(0),
            tasks: [
              task("t1", t1State),
              task("t0", t1State === "running" ? "shutdown" : "running"),
            ],
            specs: [spec("t0", before.forceUpdate), spec("t1", 0)],
          };

  /** The service already runs the expected spec, and nothing changes. */
  const unchangedWorld = (): Frame => ({
    service: service(0, { updateState: undefined }),
    tasks: [task("t0")],
    specs: [spec("t0", 0)],
  });

  it.effect("verifies a changed spec by its new task, at ForceUpdate 0", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(changedWorld(stale));
      expect(yield* run(reads, send, LIBSQL)).toMatchObject({
        _tag: "Success",
        value: { serviceId: SERVICE_ID, forceUpdate: 0, taskId: "t1" },
      });
      // A service an earlier writer forced goes back to 0 as well.
      const forced = scripted(changedWorld(service(3)));
      expect(yield* run(forced.reads, forced.send, LIBSQL)).toMatchObject({
        _tag: "Success",
        value: { taskId: "t1" },
      });
    }),
  );

  it.effect("accepts an answered deploy of an unchanged spec by the task it already ran", () =>
    Effect.gen(function* () {
      const { reads, send, sends } = scripted(unchangedWorld);
      expect(yield* run(reads, send, LIBSQL)).toMatchObject({
        _tag: "Success",
        value: { forceUpdate: 0, taskId: "t0" },
      });
      expect(sends()).toBe(1);
    }),
  );

  it.effect("never takes the running task for its own after an unknown response", () =>
    Effect.gen(function* () {
      const lost = new RequestFailed({ operation: "libsql.deploy", reason: "GatewayTimeout" });
      const { reads, send } = scripted(unchangedWorld, Effect.fail(lost));
      expect(failureOf(yield* run(reads, send, LIBSQL))).toMatchObject({
        _tag: "Dokploy.DatabaseDeployAmbiguous",
        cause: "outcome-unknown",
      });
      // One whose old spec still runs waits for the deadline.
      const waiting = scripted(
        () => ({ service: stale, tasks: [task("t0")], specs: [spec("t0", 0)] }),
        Effect.fail(lost),
      );
      expect(
        failureOf(
          yield* run(waiting.reads, waiting.send, { ...LIBSQL, timeout: Duration.minutes(1) }),
        ),
      ).toMatchObject({ _tag: "Dokploy.DatabaseDeployTimedOut", phase: "not-applied" });
    }),
  );

  it.effect("never takes a stale task for the new generation", () =>
    Effect.gen(function* () {
      // The spec changed, and only the task listed before the send runs.
      const { reads, send } = scripted(changedWorld(stale, "preparing"));
      expect(
        failureOf(yield* run(reads, send, { ...LIBSQL, timeout: Duration.minutes(1) })),
      ).toMatchObject({ _tag: "Dokploy.DatabaseDeployTimedOut", phase: "verifying" });
      // The spec looked unchanged, but Swarm replaces the task after all.
      const replacing = scripted((sent) =>
        sent === undefined
          ? unchangedWorld()
          : { ...changedWorld(service(0), "preparing")(sent), service: service(0) },
      );
      expect(
        failureOf(
          yield* run(replacing.reads, replacing.send, { ...LIBSQL, timeout: Duration.minutes(1) }),
        ),
      ).toMatchObject({ _tag: "Dokploy.DatabaseDeployTimedOut" });
    }),
  );

  it.effect("reports another ForceUpdate after the deploy as a competing deploy", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted((sent) =>
        sent === undefined ? unchangedWorld() : { ...unchangedWorld(), service: service(1) },
      );
      expect(failureOf(yield* run(reads, send, LIBSQL))).toMatchObject({
        cause: "competing-deploy",
      });
    }),
  );

  it.effect("fails a rolled back or changed deploy", () =>
    Effect.gen(function* () {
      const rolled = scripted((sent) =>
        sent === undefined
          ? { service: stale, tasks: [task("t0")] }
          : { service: { ...stale, updateState: "rollback_completed" }, tasks: [task("t0")] },
      );
      expect(failureOf(yield* run(rolled.reads, rolled.send, LIBSQL))).toMatchObject({
        reason: "rolled-back",
      });
      const changed = scripted(() => ({ service: stale, tasks: [task("t0")] }));
      expect(failureOf(yield* run(changed.reads, changed.send, LIBSQL))).toMatchObject({
        reason: "config-changed",
      });
    }),
  );

  it.effect("counts only new tasks towards a crash loop", () =>
    Effect.gen(function* () {
      const earlier = ["f0", "f1", "f2"];
      const { reads, send } = scripted(() => ({
        ...unchangedWorld(),
        tasks: [task("t0"), ...earlier.map(crashed)],
        specs: [spec("t0", 0), ...earlier.map((id) => spec(id, 0))],
      }));
      expect(yield* run(reads, send, LIBSQL)).toMatchObject({ value: { taskId: "t0" } });
      const looping = scripted((sent) =>
        sent === undefined
          ? { service: stale, tasks: [task("t0")] }
          : {
              service: service(0),
              tasks: ["c0", "c1", "c2"].map(crashed),
              specs: ["c0", "c1", "c2"].map((id) => spec(id, 0)),
            },
      );
      expect(failureOf(yield* run(looping.reads, looping.send, LIBSQL))).toMatchObject({
        reason: "crash-loop",
        failures: 3,
      });
    }),
  );

  it.effect("rejects a refused pull once nothing moved, and takes a new task for another's", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(unchangedWorld, Effect.fail(pullFailed));
      expect(failureOf(yield* run(reads, send, LIBSQL))).toMatchObject({ reason: "rejected" });
      const other = scripted(changedWorld(stale), Effect.fail(pullFailed));
      expect(failureOf(yield* run(other.reads, other.send, LIBSQL))).toMatchObject({
        cause: "competing-deploy",
      });
    }),
  );

  describe("whose task listing Dokploy swallows into []", () => {
    const earlier = ["f0", "f1", "f2"];
    /** A changed spec deploys t1 over t0, with three tasks that failed before the deploy. */
    const historyWorld = (sent: number | undefined): Frame => {
      const frame = changedWorld(stale)(sent);
      return {
        ...frame,
        tasks: [...frame.tasks!, ...earlier.map(crashed)],
        specs: [...frame.specs!, ...earlier.map((id) => spec(id, 0))],
      };
    };
    /** `world`, with its first `swallowed` listings before the send answered `[]`. */
    const swallowing = (world: (sent: number | undefined) => Frame, swallowed: number) => {
      const scripts = scripted(world);
      let listings = 0;
      const reads: DatabaseReads = {
        ...scripts.reads,
        tasks: (appName) =>
          Effect.map(scripts.reads.tasks(appName), (tasks) =>
            scripts.sends() === 0 && ++listings <= swallowed ? [] : tasks,
          ),
      };
      return { ...scripts, reads, listings: () => listings };
    };

    it.effect("reads the baseline again, so failures from before the deploy stay old", () =>
      Effect.gen(function* () {
        const { reads, send, sends, listings } = swallowing(historyWorld, 2);
        expect(yield* run(reads, send, LIBSQL)).toMatchObject({
          _tag: "Success",
          value: { forceUpdate: 0, taskId: "t1" },
        });
        expect(listings()).toBe(3);
        expect(sends()).toBe(1);
      }),
    );

    it.effect(
      "sends nothing while every baseline listing is empty, and deploys once one lists",
      () =>
        Effect.gen(function* () {
          const { reads, send, sends, listings } = swallowing(historyWorld, Infinity);
          expect(failureOf(yield* run(reads, send, LIBSQL))).toMatchObject({
            _tag: "Dokploy.DatabaseServiceUnsupported",
            engine: "libsql",
            reason: "tasks-unlisted",
          });
          expect(listings()).toBe(3);
          expect(sends()).toBe(0);
          // The next run, whose listing works, deploys and verifies.
          const next = swallowing(historyWorld, 0);
          expect(yield* run(next.reads, next.send, LIBSQL)).toMatchObject({
            value: { taskId: "t1" },
          });
          expect(next.sends()).toBe(1);
        }),
    );

    it.effect("still deploys a cold start, and every other engine, on an empty listing", () =>
      Effect.gen(function* () {
        const cold = swallowing(
          (sent) =>
            sent === undefined
              ? { service: "absent" }
              : { service: service(0), tasks: [task("t1")], specs: [spec("t1", 0)] },
          Infinity,
        );
        expect(yield* run(cold.reads, cold.send, LIBSQL)).toMatchObject({
          value: { taskId: "t1" },
        });
        expect(cold.listings()).toBe(1);
        const postgres = swallowing(warmWorld(), Infinity);
        expect(yield* run(postgres.reads, postgres.send)).toMatchObject({
          value: { forceUpdate: 4, taskId: "t1" },
        });
        expect(postgres.listings()).toBe(1);
      }),
    );
  });

  it.effect("keeps requiring the next ForceUpdate of every other engine", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(() => ({ service: service(3), tasks: [task("t0")] }));
      expect(failureOf(yield* run(reads, send))).toMatchObject({ reason: "rolled-back" });
      const libsql = scripted(changedWorld(stale));
      expect(failureOf(yield* run(libsql.reads, libsql.send))).toMatchObject({
        reason: "rolled-back",
      });
    }),
  );
});

describe("the expected spec", () => {
  const REDIS: ExpectedSpec = {
    ...EXPECTED,
    image: "redis:7.4.6",
    env: Redacted.make([`REDIS_PASSWORD=${CANARY}`]),
    command: "/bin/sh",
    args: Redacted.make(["-c", `redis-server --requirepass ${CANARY}`]),
    ports: [{ published: 30080, target: 6379, protocol: "tcp", publishMode: "host" }],
    mount: { source: `${APP_NAME}-data`, target: "/data" },
  };
  const redis = (forceUpdate: number, change: Partial<Service> = {}) =>
    service(forceUpdate, {
      image: REDIS.image,
      env: REDIS.env,
      command: REDIS.command,
      args: REDIS.args,
      ports: REDIS.ports,
      mounts: [{ type: "volume", source: `${APP_NAME}-data`, target: "/data" }],
      ...change,
    });
  const world =
    (change: Partial<Service>) =>
    (sent: number | undefined): Frame =>
      sent === undefined
        ? { service: redis(3) }
        : { service: redis(4, change), tasks: [task("t1")], specs: [spec("t1", 4, REDIS.image)] };

  it.effect("accepts Redis running its password in its arguments, and shows it nowhere", () =>
    Effect.gen(function* () {
      const { reads, send } = scripted(world({}));
      const exit = yield* run(reads, send, { engine: "redis", expected: REDIS });
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(JSON.stringify(exit)).not.toContain("canary");
    }),
  );

  it.effect("accepts the other release's arguments exactly, and nothing near them", () =>
    Effect.gen(function* () {
      const exec = ["-c", `exec redis-server --requirepass ${CANARY}`];
      const expected = { ...REDIS, otherArgs: Redacted.make(exec) };
      for (const [args, accepted] of [
        [exec, true],
        [["-c", `redis-server --requirepass ${CANARY}`], true],
        [["-c", "exec redis-server --requirepass old-password"], false],
        [[...exec, "x"], false],
      ] as const) {
        const { reads, send } = scripted(world({ args: Redacted.make([...args]) }));
        const exit = yield* run(reads, send, { engine: "redis", expected });
        expect(Exit.isSuccess(exit)).toBe(accepted);
        expect(JSON.stringify(exit)).not.toContain("canary");
      }
    }),
  );

  it.effect.each([
    ["image", { image: "redis:7.4.5" }],
    ["arguments", { args: Redacted.make(["-c", "redis-server --requirepass old-password"]) }],
    ["env", { env: Redacted.make(["REDIS_PASSWORD=old-password"]) }],
    ["command", { command: null }],
    ["replicas", { replicas: 2 }],
    [
      "an extra port",
      {
        ports: [
          ...REDIS.ports,
          { published: 30081, target: 6379, protocol: "tcp", publishMode: "host" },
        ],
      },
    ],
    ["no port", { ports: [] }],
    ["port", { ports: [{ published: 30081, target: 6379, protocol: "tcp", publishMode: "host" }] }],
    ["the data mount", { mounts: [{ type: "volume", source: "other-data", target: "/data" }] }],
    ["the owner label", { labels: { [DockerApi.OWNER_LABEL]: DB, [MARKER_LABEL]: "someone" } }],
    [
      "update order",
      {
        settings: {
          ...service(4).settings,
          updateConfig: { Parallelism: 1, Order: "start-first" },
        },
      },
    ],
    [
      "rollback order",
      {
        settings: {
          ...service(4).settings,
          rollbackConfig: { Parallelism: 1, Order: "start-first" },
        },
      },
    ],
  ] as const)("fails a service with another %s as config-changed", ([, change]) =>
    Effect.gen(function* () {
      const { reads, send } = scripted(world(change));
      const exit = yield* run(reads, send, { engine: "redis", expected: REDIS });
      const error = failureOf(exit);
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseDeployFailed",
        reason: "config-changed",
      });
      expect(`${(error as Error).message} ${JSON.stringify(exit)}`).not.toContain("canary");
    }),
  );
});

describe("ForceUpdate", () => {
  /** The recorded Postgres service, read through the resolver, with `ForceUpdate` set or left out. */
  const inspected = (forceUpdate: number | undefined) => {
    const reply = fixtureReply("databases/docker.getConfig.postgres");
    const body = structuredClone(reply.body) as any;
    if (forceUpdate === undefined) delete body.Spec.TaskTemplate.ForceUpdate;
    else body.Spec.TaskTemplate.ForceUpdate = forceUpdate;
    const answer: Reply = { ...reply, body };
    return DockerApi.resolveService(
      {
        applicationId: DB,
        appName: APP_NAME,
        workload: "postgres",
        neverDeployed: false,
      },
      DockerApi.LOCAL,
    ).pipe(
      Effect.provide(
        fakeDokploy({
          "docker.getConfig": answer,
          "docker.getServiceContainersByAppName": { status: 200, body: [] },
        }).layer,
      ),
      Effect.map((resolved) => (resolved._tag === "Found" ? resolved.service : undefined)),
    );
  };

  it.effect("reads one left out as 0, the first deploy's generation, like an explicit 0", () =>
    Effect.gen(function* () {
      const omitted = yield* inspected(undefined);
      const zero = yield* inspected(0);
      expect(omitted?.forceUpdate).toBe(0);
      expect(zero?.forceUpdate).toBe(0);

      // A new service at 0 is the first deploy's generation.
      const cold = scripted((sent) =>
        sent === undefined
          ? { service: "absent" }
          : { service: service(0), tasks: [task("t1")], specs: [spec("t1", 0)] },
      );
      expect(yield* run(cold.reads, cold.send, { neverDeployed: true })).toMatchObject({
        _tag: "Success",
        value: { forceUpdate: 0 },
      });
      // A service already at 0 that stays there after a 200 was rolled back.
      const warm = scripted(() => ({ service: service(0), tasks: [task("t0")] }));
      expect(failureOf(yield* run(warm.reads, warm.send))).toMatchObject({
        reason: "rolled-back",
      });
    }),
  );
});

describe("withDatabaseLock", () => {
  it.effect("runs one reconcile of a database at a time", () =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const step = (name: string) =>
        Effect.gen(function* () {
          order.push(`${name} start`);
          yield* Effect.sleep("1 second");
          order.push(`${name} end`);
        });
      const lock = withDatabaseLock("https://dokploy.invalid", "postgres", DB);
      const first = yield* Effect.forkChild(lock(step("a")));
      const second = yield* Effect.forkChild(lock(step("b")));
      const other = yield* Effect.forkChild(
        withDatabaseLock("https://dokploy.invalid", "redis", DB)(step("c")),
      );
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.joinAll([first, second, other]);
      expect(order.indexOf("a end")).toBeLessThan(order.indexOf("b start"));
      expect(order.indexOf("c start")).toBeLessThan(order.indexOf("a end"));
    }),
  );
});

describe("refusal errors", () => {
  it.effect("pass through the API layer unchanged", () =>
    Effect.gen(function* () {
      const reply = fixtureReply("databases/postgres.one.not-found");
      const body = structuredClone(reply.body) as any;
      body.data.path = "postgres.deploy";
      const error = yield* failAgainst(
        "postgres.deploy",
        { ...reply, body },
        DatabaseApi.deploy("postgres", DB),
      );
      expect(error._tag).toBe("Dokploy.DatabaseNotFound");
      const { reads } = scripted(warmWorld());
      expect(failureOf(yield* run(reads, Effect.fail(error)))).toBe(error);
    }),
  );

  it.effect.each(["BadRequest", "Unauthorized", "Forbidden", "NotFound", "Conflict"])(
    "end the deploy at once on %s, with nothing polled",
    (reason) =>
      Effect.gen(function* () {
        const refused = new RequestFailed({ operation: "postgres.deploy", reason });
        const { reads, queries } = scripted(warmWorld());
        expect(failureOf(yield* run(reads, Effect.fail(refused)))).toBe(refused);
        expect(queries).toHaveLength(1);
      }),
  );
});
