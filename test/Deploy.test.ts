import { credentials } from "@distilled.cloud/dokploy/Credentials";
import { describe, expect, it } from "@effect/vitest";
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import { TestClock } from "effect/testing";
import type { DeploymentRow, QueueJob } from "../src/api/deployment.ts";
import type {
  Service,
  ServiceContainer,
  ServiceQuery,
  ServiceResolution,
  Task,
  TaskSpec,
} from "../src/api/docker.ts";
import {
  dokployReads,
  drain,
  initialMemory,
  judge,
  rollout,
  withApplicationLock,
  type DeployReads,
  type Memory,
  type Observation,
  type Policy,
  type RolloutInput,
  type RuntimeConfig,
  type Verdict,
} from "../src/internal/Deploy.ts";
import { against, failAgainst, fixtureReply } from "./fakeDokploy.ts";

// Values follow the deploy probe's fixtures: whoami images, `ForceUpdate`
// 0 on a new service and one more on each deploy, a crash loop of
// `non-zero exit (1)` tasks, and a rollback that restores the old value.

const APP = "app-1";
const APP_NAME = "alchemy-test-app-abc123";
const SERVICE_ID = "bewpn5lcul0oqu0uas0kfsk7v";
const IMAGE = "traefik/whoami:v1.10";
const OTHER = "alchemy-test-other";
const STARTED = Date.parse("2026-11-30T02:26:37.510Z");
const SECOND = 1_000_000_000n;

const row = (
  deploymentId: string,
  title: string,
  status: DeploymentRow["status"],
  startedAt = STARTED,
): DeploymentRow => ({
  deploymentId,
  title,
  status,
  createdAt: startedAt,
  startedAt,
  finishedAt: status === "running" ? null : startedAt + 1000,
  hasErrorMessage: false,
  commit: undefined,
});

const job = (id: string, title: string, state = "waiting"): QueueJob => ({
  id,
  state,
  data: { applicationId: APP, titleLog: title },
});

const NO_LIMITS = {
  memoryLimit: null,
  memoryReservation: null,
  cpuLimit: null,
  cpuReservation: null,
};

// What a service with no command, limits, Swarm settings or labels runs.
const NO_CONFIG: RuntimeConfig = {
  command: null,
  args: null,
  resources: NO_LIMITS,
  env: undefined,
  ports: undefined,
  removedPorts: [],
  swarm: undefined,
  labels: undefined,
};

const NO_SETTINGS: Service["settings"] = {
  healthCheck: undefined,
  restartPolicy: undefined,
  updateConfig: undefined,
  rollbackConfig: undefined,
  placement: undefined,
  stopGracePeriod: undefined,
};

const service = (forceUpdate: number, change: Partial<Service> = {}): Service => ({
  id: SERVICE_ID,
  forceUpdate,
  image: IMAGE,
  replicas: 1,
  updateState: undefined,
  command: null,
  args: Redacted.make([]),
  resources: NO_LIMITS,
  env: Redacted.make([]),
  ports: [],
  networks: [],
  labels: { "dokploy.application.id": APP },
  mounts: [],
  settings: NO_SETTINGS,
  ...change,
});

const task = (taskId: string, state = "running", change: Partial<Task> = {}): Task => ({
  taskId,
  desired: state === "running" ? "running" : "shutdown",
  state,
  hasError: false,
  exitCode: undefined,
  ...change,
});

const crashed = (taskId: string): Task => task(taskId, "failed", { hasError: true, exitCode: 1 });

const spec = (
  taskId: string,
  forceUpdate: number,
  createdAt = STARTED + 500,
  image = IMAGE,
  serviceId = SERVICE_ID,
): TaskSpec => ({ taskId, serviceId, createdAt, forceUpdate, image });

// ---------------------------------------------------------------------------
// The step function.

const TITLE = "alchemy-0123456789abcdef";

const policy = (change: Partial<Policy> = {}): Policy => ({
  applicationId: APP,
  title: TITLE,
  image: IMAGE,
  replicas: 1,
  config: NO_CONFIG,
  baseline: { rowIds: ["old"], forceUpdate: -1 },
  drainStartedAt: 0n,
  queueTimeout: Duration.minutes(5),
  timeout: Duration.minutes(10),
  settle: Duration.seconds(10),
  ...change,
});

const observe = (
  change: Partial<Omit<Observation, "specs">> & {
    readonly specs?: ReadonlyArray<TaskSpec> | ReadonlyMap<string, TaskSpec>;
  } = {},
): Observation => ({
  rows: change.rows ?? [],
  jobs: change.jobs ?? [],
  service: change.service,
  tasks: change.tasks ?? [],
  ...("containers" in change ? { containers: change.containers } : {}),
  specs:
    change.specs instanceof Map
      ? change.specs
      : new Map(
          ((change.specs ?? []) as ReadonlyArray<TaskSpec>).map((item) => [item.taskId, item]),
        ),
});

/** Judge a run of polls one second apart, from `start` seconds, and return every verdict. */
const judgeAll = (
  polls: ReadonlyArray<Observation>,
  options: { readonly policy?: Policy; readonly memory?: Memory; readonly start?: number } = {},
): ReadonlyArray<Verdict> => {
  const verdicts: Array<Verdict> = [];
  let memory = options.memory ?? initialMemory();
  polls.forEach((poll, index) => {
    const verdict = judge(
      poll,
      memory,
      options.policy ?? policy(),
      BigInt((options.start ?? 1) + index) * SECOND,
    );
    verdicts.push(verdict);
    if (verdict._tag === "Continue") memory = verdict.memory;
  });
  return verdicts;
};

const last = (verdicts: ReadonlyArray<Verdict>) => verdicts[verdicts.length - 1]!;

const errorOf = (verdict: Verdict) => (verdict._tag === "Failed" ? verdict.error : undefined);

const healthy = (forceUpdate = 0, taskId = "t1") =>
  observe({
    rows: [row("d1", TITLE, "done")],
    service: service(forceUpdate),
    tasks: [task(taskId)],
    specs: [spec(taskId, forceUpdate)],
  });

const repeat = <A>(count: number, item: A): ReadonlyArray<A> =>
  Array.from({ length: count }, () => item);

describe("judge", () => {
  it("succeeds on a new service once its task stays running for the settle interval", () => {
    const verdicts = judgeAll(repeat(11, healthy()));
    expect(verdicts.slice(0, 10).every((verdict) => verdict._tag === "Continue")).toBe(true);
    expect(last(verdicts)).toMatchObject({
      _tag: "Succeeded",
      result: { deploymentId: "d1", title: TITLE, forceUpdate: 0, taskIds: ["t1"] },
    });
  });

  it("succeeds on an update to the next ForceUpdate once Swarm completes it", () => {
    const updating = observe({
      ...healthy(5),
      service: service(5, { updateState: "updating" }),
    });
    const completed = observe({ ...healthy(5), service: service(5, { updateState: "completed" }) });
    const verdicts = judgeAll([...repeat(12, updating), ...repeat(11, completed)], {
      policy: policy({ baseline: { rowIds: ["old"], forceUpdate: 4 } }),
    });
    expect(verdicts.slice(0, 22).every((verdict) => verdict._tag === "Continue")).toBe(true);
    expect(last(verdicts)._tag).toBe("Succeeded");
  });

  it("accepts the image pinned by digest on a task", () => {
    const pinned = observe({
      ...healthy(),
      specs: [spec("t1", 0, STARTED + 500, `${IMAGE}@sha256:${"a".repeat(64)}`)],
    });
    expect(last(judgeAll(repeat(11, pinned)))._tag).toBe("Succeeded");
  });

  it("restarts the settle interval when a task id or its state changes", () => {
    const replaced = healthy(0, "t2");
    const starting = observe({ ...healthy(), tasks: [task("t1", "starting")] });
    const verdicts = judgeAll([
      ...repeat(5, healthy()),
      ...repeat(10, replaced),
      starting,
      ...repeat(11, healthy()),
    ]);
    expect(verdicts.slice(0, 26).every((verdict) => verdict._tag === "Continue")).toBe(true);
    expect(last(verdicts)._tag).toBe("Succeeded");
  });

  it("never counts a read with no service or no tasks as running", () => {
    const noTasks = observe({ ...healthy(), tasks: [], specs: [] });
    const noService = observe({ ...healthy(), service: undefined });
    const verdicts = judgeAll([...repeat(15, noTasks), ...repeat(15, noService)]);
    expect(verdicts.every((verdict) => verdict._tag === "Continue")).toBe(true);
  });

  it("needs exactly the replicas asked for", () => {
    const two = observe({
      ...healthy(),
      tasks: [task("t1"), task("t2")],
      specs: [spec("t1", 0), spec("t2", 0)],
    });
    expect(judgeAll(repeat(30, two)).every((verdict) => verdict._tag === "Continue")).toBe(true);
    const scaled = observe({ ...two, service: service(0, { replicas: 2 }) });
    expect(last(judgeAll(repeat(11, scaled), { policy: policy({ replicas: 2 }) }))._tag).toBe(
      "Succeeded",
    );
  });

  it("does not count tasks of the old spec", () => {
    const old = observe({ ...healthy(5), tasks: [task("t0")], specs: [spec("t0", 4)] });
    const verdicts = judgeAll(repeat(30, old), {
      policy: policy({ baseline: { rowIds: ["old"], forceUpdate: 4 } }),
    });
    expect(verdicts.every((verdict) => verdict._tag === "Continue")).toBe(true);
  });

  it("fails a row that ends error without claiming what serves", () => {
    const verdict = last(judgeAll([observe({ rows: [row("d1", TITLE, "error")] })]));
    const error = errorOf(verdict);
    expect(error).toMatchObject({
      _tag: "Dokploy.DeploymentFailed",
      reason: "deployment-error",
      status: "error",
      deploymentId: "d1",
    });
    expect(error?.message).not.toMatch(/serv/);
  });

  // v0.31.8+ waits for the Swarm update before setting the final row status.
  it.each([
    ["paused", 6, "update-paused"],
    ["rollback_paused", 5, "update-paused"],
    ["rollback_completed", 5, "rolled-back"],
  ] as const)(
    "recognizes %s on an error row even after the tasks are gone",
    (updateState, force, reason) => {
      const failed = observe({
        rows: [row("d1", TITLE, "error")],
        service: service(force, { updateState, updateStartedAt: STARTED + 500 }),
      });
      const baseline = { rowIds: ["old"], serviceId: SERVICE_ID, forceUpdate: 5 };
      const verdict = last(judgeAll([failed], { policy: policy({ baseline }) }));
      expect(errorOf(verdict)).toMatchObject({ reason, status: "error", deploymentId: "d1" });
    },
  );

  it.each([
    ["an earlier rollback", 5, STARTED - 10, STARTED - 1],
    ["the same baseline update despite clock skew", 5, STARTED + 10, STARTED - 1],
    ["a reused force count", 5, undefined, STARTED - 1],
    ["another generation", 7, STARTED + 500, STARTED + 500],
  ] as const)("does not blame %s for a build error", (_, force, updateStartedAt, createdAt) => {
    const failed = observe({
      rows: [row("d1", TITLE, "error")],
      service: service(force, {
        updateState: "rollback_completed",
        ...(updateStartedAt === undefined ? {} : { updateStartedAt }),
      }),
      tasks: [crashed("previous")],
      specs: [spec("previous", 6, createdAt)],
    });
    const baseline = {
      rowIds: ["old"],
      serviceId: SERVICE_ID,
      forceUpdate: 5,
      updateStartedAt: STARTED + 10,
    };
    const verdict = last(judgeAll([failed], { policy: policy({ baseline }) }));
    expect(errorOf(verdict)).toMatchObject({ reason: "deployment-error" });
  });

  it("fails a cancelled row", () => {
    const verdict = last(judgeAll([observe({ rows: [row("d1", TITLE, "cancelled")] })]));
    expect(errorOf(verdict)).toMatchObject({ reason: "deployment-cancelled" });
  });

  it("fails three failed tasks of the new spec as a crash loop with the exit code", () => {
    const failing = (count: number) =>
      observe({
        rows: [row("d1", TITLE, "done")],
        service: service(0),
        tasks: [
          task("t9", "starting"),
          ...Array.from({ length: count }, (_, index) => crashed(`t${index}`)),
        ],
        specs: [spec("t9", 0), ...Array.from({ length: 3 }, (_, index) => spec(`t${index}`, 0))],
      });
    const verdicts = judgeAll([failing(1), failing(2), failing(3)]);
    expect(verdicts[1]?._tag).toBe("Continue");
    expect(errorOf(last(verdicts))).toMatchObject({
      _tag: "Dokploy.DeploymentFailed",
      reason: "crash-loop",
      failures: 3,
      exitCode: 1,
    });
  });

  it("does not count failed tasks of an earlier deploy with the same ForceUpdate", () => {
    // After a rollback to 5, the next deploy sets 6 again: the rolled-back
    // tasks also ran 6, but were created before this row started.
    const earlier = STARTED - 60_000;
    const observation = observe({
      rows: [row("d1", TITLE, "done")],
      service: service(6),
      tasks: [task("t9"), crashed("o1"), crashed("o2"), crashed("o3")],
      specs: [
        spec("t9", 6),
        spec("o1", 6, earlier),
        spec("o2", 6, earlier),
        spec("o3", 6, earlier),
      ],
    });
    const verdict = last(
      judgeAll(repeat(11, observation), {
        policy: policy({ baseline: { rowIds: ["old"], forceUpdate: 5 } }),
      }),
    );
    expect(verdict._tag).toBe("Succeeded");
  });

  it("fails when Swarm restores the previous spec", () => {
    const baseline = { rowIds: ["old"], forceUpdate: 5 };
    const verdicts = judgeAll(
      [
        observe({
          rows: [row("d1", TITLE, "done")],
          service: service(6, { updateState: "updating" }),
          tasks: [task("t0"), crashed("t1")],
          specs: [spec("t0", 5, STARTED - 60_000), spec("t1", 6)],
        }),
        observe({
          rows: [row("d1", TITLE, "done")],
          service: service(5, { updateState: "completed" }),
          tasks: [task("t0"), crashed("t1"), task("t2")],
          specs: [spec("t0", 5, STARTED - 60_000), spec("t1", 6), spec("t2", 5)],
        }),
      ],
      { policy: policy({ baseline }) },
    );
    expect(verdicts[0]?._tag).toBe("Continue");
    expect(errorOf(last(verdicts))).toMatchObject({ reason: "rolled-back", status: "done" });
  });

  it("fails an update that Swarm reports as rolling back", () => {
    const verdict = last(
      judgeAll([
        observe({ ...healthy(0), service: service(0, { updateState: "rollback_started" }) }),
      ]),
    );
    expect(errorOf(verdict)).toMatchObject({ reason: "rolled-back" });
  });

  it("fails an update that Swarm paused", () => {
    const verdict = last(
      judgeAll([observe({ ...healthy(0), service: service(0, { updateState: "paused" }) })]),
    );
    expect(errorOf(verdict)).toMatchObject({ reason: "update-paused" });
  });

  it.each([
    ["another image on the service", { service: service(0, { image: "traefik/whoami:v1.11" }) }],
    ["another replica count", { service: service(0, { replicas: 2 }) }],
    ["global mode", { service: service(0, { replicas: undefined }) }],
    ["another image on a running task", { specs: [spec("t1", 0, STARTED + 500, "busybox:1.37")] }],
  ] as const)("fails %s as a config change", (_, change) => {
    const verdict = last(judgeAll([observe({ ...healthy(), ...change })]));
    expect(errorOf(verdict)).toMatchObject({
      _tag: "Dokploy.DeploymentFailed",
      reason: "config-changed",
      deploymentId: "d1",
      status: "done",
    });
  });

  const config: RuntimeConfig = {
    command: "/whoami",
    args: ["--port", "80"],
    resources: { ...NO_LIMITS, memoryLimit: "268435456", cpuLimit: "500000000" },
    env: Redacted.make(["MODE=new", "TOKEN=secret-value"]),
    ports: [{ published: 30080, target: 80, protocol: "tcp", publishMode: "ingress" }],
    removedPorts: [],
    swarm: undefined,
    labels: undefined,
  };
  const running = service(0, {
    command: "/whoami",
    args: Redacted.make(["--port", "80"]),
    resources: config.resources,
    env: Redacted.make(["MODE=new", "TOKEN=secret-value"]),
    ports: [
      { published: 30080, target: 80, protocol: "tcp", publishMode: "ingress" },
      { published: 30090, target: 90, protocol: "tcp", publishMode: "ingress" },
    ],
  });

  it("succeeds when the service runs the config, among ports it does not manage", () => {
    const verdicts = judgeAll(repeat(11, observe({ ...healthy(), service: running })), {
      policy: policy({ config }),
    });
    expect(last(verdicts)._tag).toBe("Succeeded");
  });

  it.each([
    ["another command", { command: "/other" }],
    ["no command", { command: null }],
    ["other arguments", { args: Redacted.make(["--port", "8080"]) }],
    ["no arguments", { args: Redacted.make([]) }],
    ["another memory limit", { resources: { ...config.resources, memoryLimit: "1" } }],
    ["another CPU limit", { resources: { ...config.resources, cpuLimit: null } }],
    ["a memory reservation", { resources: { ...config.resources, memoryReservation: "1" } }],
    ["a CPU reservation", { resources: { ...config.resources, cpuReservation: "1" } }],
    ["another env value", { env: Redacted.make(["MODE=old", "TOKEN=secret-value"]) }],
    ["another env key", { env: Redacted.make(["MODE=new", "OTHER=secret-value"]) }],
    [
      "another published port",
      { ports: [{ published: 30081, target: 80, protocol: "tcp", publishMode: "ingress" }] },
    ],
    [
      "another target port",
      { ports: [{ published: 30080, target: 8080, protocol: "tcp", publishMode: "ingress" }] },
    ],
  ] as const)("fails a service with %s as a config change", (_, change) => {
    const verdict = last(
      judgeAll([observe({ ...healthy(), service: { ...running, ...change } })], {
        policy: policy({ config }),
      }),
    );
    const error = errorOf(verdict);
    expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", reason: "config-changed" });
    expect(`${error?.message} ${JSON.stringify(error)}`).not.toContain("secret-value");
  });

  it("fails a service that still publishes a managed port the deploy removed", () => {
    const cleared = { ...config, ports: [], removedPorts: ["30080/tcp"] };
    const verdict = last(
      judgeAll([observe({ ...healthy(), service: running })], {
        policy: policy({ config: cleared }),
      }),
    );
    expect(errorOf(verdict)).toMatchObject({
      _tag: "Dokploy.DeploymentFailed",
      reason: "config-changed",
    });
  });

  it("leaves the env and ports unchecked when the config does not manage them", () => {
    const loose = { ...config, env: undefined, ports: undefined };
    const other = { ...running, env: Redacted.make(["MODE=old"]), ports: [] };
    const verdicts = judgeAll(repeat(11, observe({ ...healthy(), service: other })), {
      policy: policy({ config: loose }),
    });
    expect(last(verdicts)._tag).toBe("Succeeded");
  });

  it("reports a service updated past our deploy as a competing deploy", () => {
    const verdict = last(judgeAll([healthy(1)]));
    expect(errorOf(verdict)).toMatchObject({ cause: "competing-deploy" });
  });

  it("keeps following our row while a competitor stays queued, then reports it", () => {
    const foreign = job("j9", OTHER);
    const verdicts = judgeAll([
      observe({ jobs: [job("j1", TITLE), foreign] }),
      observe({ rows: [row("d1", TITLE, "running")], jobs: [job("j1", TITLE, "active"), foreign] }),
      observe({ ...healthy(), jobs: [foreign] }),
    ]);
    expect(verdicts.slice(0, 2).every((verdict) => verdict._tag === "Continue")).toBe(true);
    expect(errorOf(last(verdicts))).toMatchObject({
      _tag: "Dokploy.DeploymentAmbiguous",
      cause: "competing-deploy",
      deploymentId: "d1",
      ownStatus: "done",
      competitorJobCount: 1,
      competitorDeploymentIds: [],
    });
  });

  it("reports a competitor that finished first, after our row is final", () => {
    const verdicts = judgeAll([
      observe({ rows: [row("d9", OTHER, "running")], jobs: [job("j1", TITLE)] }),
      observe({ rows: [row("d1", TITLE, "running"), row("d9", OTHER, "done")] }),
      observe({ ...healthy(), rows: [row("d1", TITLE, "done"), row("d9", OTHER, "done")] }),
    ]);
    expect(verdicts[1]?._tag).toBe("Continue");
    expect(errorOf(last(verdicts))).toMatchObject({
      cause: "competing-deploy",
      competitorDeploymentIds: ["d9"],
    });
  });

  it("reports a competitor that shows up during the settle interval", () => {
    const verdicts = judgeAll([
      ...repeat(5, healthy()),
      observe({ ...healthy(), rows: [row("d1", TITLE, "done"), row("d9", OTHER, "running")] }),
    ]);
    expect(errorOf(last(verdicts))).toMatchObject({ cause: "competing-deploy" });
  });

  it("treats a job present at the baseline as a competitor", () => {
    const verdict = last(judgeAll([healthy()], { memory: initialMemory(["j9"]) }));
    expect(errorOf(verdict)).toMatchObject({ cause: "competing-deploy", competitorJobCount: 1 });
  });

  it("does not take a row from the baseline for a competitor", () => {
    const withOld = observe({
      ...healthy(),
      rows: [row("d1", TITLE, "done"), row("old", OTHER, "done")],
    });
    expect(last(judgeAll(repeat(11, withOld)))._tag).toBe("Succeeded");
  });

  it("reports two rows or two jobs with our title as ambiguous", () => {
    const rows = judge(
      observe({ rows: [row("d1", TITLE, "running"), row("d2", TITLE, "running")] }),
      initialMemory(),
      policy(),
      SECOND,
    );
    const jobs = judge(
      observe({ jobs: [job("j1", TITLE), job("j2", TITLE)] }),
      initialMemory(),
      policy(),
      SECOND,
    );
    expect(errorOf(rows)).toMatchObject({ cause: "duplicate-title" });
    expect(errorOf(jobs)).toMatchObject({ cause: "duplicate-title" });
  });

  it("calls the job lost after three polls and three seconds that see neither job nor row", () => {
    const nothing = observe();
    const quick = [judge(nothing, initialMemory(), policy(), SECOND)];
    let memory = quick[0]!._tag === "Continue" ? quick[0]!.memory : initialMemory();
    for (const at of [1500n, 2000n].map((ms) => (ms * SECOND) / 1000n)) {
      const verdict = judge(nothing, memory, policy(), at);
      quick.push(verdict);
      if (verdict._tag === "Continue") memory = verdict.memory;
    }
    // Three polls within a second are not enough.
    expect(quick.every((verdict) => verdict._tag === "Continue")).toBe(true);
    const verdicts = judgeAll(repeat(4, nothing));
    expect(verdicts.slice(0, 3).every((verdict) => verdict._tag === "Continue")).toBe(true);
    expect(errorOf(last(verdicts))).toMatchObject({ _tag: "Dokploy.DeploymentLost", title: TITLE });
  });

  it("starts counting a lost job again once it is seen", () => {
    const nothing = observe();
    const queued = observe({ jobs: [job("j1", TITLE)] });
    const verdicts = judgeAll([nothing, nothing, queued, nothing, nothing, queued]);
    expect(verdicts.every((verdict) => verdict._tag === "Continue")).toBe(true);
  });

  it("times out in the queue from the start of the drain", () => {
    const queued = observe({ jobs: [job("j1", TITLE)] });
    const verdict = judge(
      queued,
      initialMemory(),
      policy({ queueTimeout: Duration.seconds(30) }),
      30n * SECOND,
    );
    expect(errorOf(verdict)).toMatchObject({
      _tag: "Dokploy.DeploymentTimedOut",
      phase: "queued",
      deploymentId: undefined,
    });
  });

  it("times out a running row and an unverified service from the row's first listing", () => {
    const short = policy({ timeout: Duration.seconds(20) });
    const running = judgeAll(repeat(21, observe({ rows: [row("d1", TITLE, "running")] })), {
      policy: short,
    });
    expect(running[19]?._tag).toBe("Continue");
    expect(errorOf(last(running))).toMatchObject({ phase: "running", deploymentId: "d1" });
    const unverified = judgeAll(repeat(21, observe({ ...healthy(), tasks: [] })), {
      policy: short,
    });
    expect(errorOf(last(unverified))).toMatchObject({ phase: "verifying", deploymentId: "d1" });
  });
});

describe("judge with containers", () => {
  // A generated Service's upload: Dokploy titles its job, and each running
  // container must be one current task's, carrying the uploaded bundle.
  const MANUAL = "Manual deployment";
  const BUNDLE = "b".repeat(64);
  const PREVIOUS = "a".repeat(64);
  const IMAGE_ID = `sha256:${"1".repeat(64)}`;
  const served = policy({
    title: MANUAL,
    fixedTitle: true,
    baseline: { rowIds: ["old"], forceUpdate: 4, serviceId: SERVICE_ID },
    containers: { bundle: BUNDLE, appName: APP_NAME },
  });
  const container = (taskId: string, change: Partial<ServiceContainer> = {}): ServiceContainer => ({
    id: `${taskId}`.padEnd(64, "0"),
    image: IMAGE_ID,
    status: "running",
    health: "healthy",
    startedAt: STARTED + 2000,
    restartCount: 0,
    bundle: BUNDLE,
    applicationId: APP,
    serviceId: SERVICE_ID,
    serviceName: APP_NAME,
    taskId,
    ...change,
  });
  const live = (containers: ReadonlyArray<ServiceContainer> | undefined, change = {}) =>
    observe({
      rows: [row("d1", MANUAL, "done")],
      service: service(5, { updateState: "completed" }),
      tasks: [task("t1")],
      specs: [spec("t1", 5)],
      containers,
      ...change,
    });
  const tags = (verdicts: ReadonlyArray<Verdict>) => verdicts.map((verdict) => verdict._tag);

  it("succeeds once the task's one container carries the bundle, healthy, for the settle interval", () => {
    const verdicts = judgeAll(repeat(11, live([container("t1")])), { policy: served });
    expect(tags(verdicts.slice(0, 10)).every((tag) => tag === "Continue")).toBe(true);
    expect(last(verdicts)).toMatchObject({
      _tag: "Succeeded",
      result: { deploymentId: "d1", title: MANUAL, forceUpdate: 5, imageId: IMAGE_ID },
    });
  });

  it.each([
    ["the previous bundle", PREVIOUS],
    ["the same bundle", BUNDLE],
  ])("waits while the old container, with %s, runs after Swarm reads completed", (_, bundle) => {
    const old = container("t0", { bundle, image: `sha256:${"0".repeat(64)}` });
    const verdicts = judgeAll(
      [...repeat(15, live([old, container("t1")])), ...repeat(11, live([container("t1")]))],
      { policy: served },
    );
    expect(tags(verdicts.slice(0, 25)).every((tag) => tag === "Continue")).toBe(true);
    expect(last(verdicts)._tag).toBe("Succeeded");
  });

  it("fails a container of the new task that carries another bundle or owner", () => {
    for (const change of [
      { bundle: PREVIOUS },
      { bundle: undefined },
      { applicationId: "app-2" },
      { serviceId: "another-service" },
      { serviceName: "another-name" },
    ]) {
      expect(
        errorOf(last(judgeAll([live([container("t1", change)])], { policy: served }))),
      ).toMatchObject({
        _tag: "Dokploy.DeploymentFailed",
        reason: "wrong-code",
      });
    }
  });

  it("restarts the settle interval when the container restarts with the same image id", () => {
    const restarted = container("t1", { startedAt: STARTED + 9000, restartCount: 1 });
    const verdicts = judgeAll(
      [...repeat(8, live([container("t1")])), ...repeat(11, live([restarted]))],
      { policy: served },
    );
    expect(tags(verdicts.slice(0, 18)).every((tag) => tag === "Continue")).toBe(true);
    expect(last(verdicts)._tag).toBe("Succeeded");
  });

  it("never counts an empty, partial or unhealthy container read", () => {
    const reads = [
      live(undefined),
      live([]),
      live([container("t1", { health: "starting" })]),
      live([container("t1", { health: "unhealthy" })]),
      live([container("t1", { status: "restarting" })]),
      // The service existed, so Swarm must read its update completed.
      live([container("t1")], { service: service(5, { updateState: undefined }) }),
    ];
    for (const read of reads) {
      expect(
        tags(judgeAll(repeat(30, read), { policy: served })).every((tag) => tag === "Continue"),
      ).toBe(true);
    }
  });

  it("needs one image id across the replicas", () => {
    const two = (second: string) =>
      live([container("t1"), container("t2", { image: second })], {
        service: service(5, { updateState: "completed", replicas: 2 }),
        tasks: [task("t1"), task("t2")],
        specs: [spec("t1", 5), spec("t2", 5)],
      });
    const twoReplicas = { ...served, replicas: 2 };
    const mixed = judgeAll(repeat(30, two(`sha256:${"2".repeat(64)}`)), { policy: twoReplicas });
    expect(tags(mixed).every((tag) => tag === "Continue")).toBe(true);
    expect(last(judgeAll(repeat(11, two(IMAGE_ID)), { policy: twoReplicas }))._tag).toBe(
      "Succeeded",
    );
  });

  it("calls a second upload job seen on a later poll ambiguous", () => {
    const verdicts = judgeAll(
      [observe({ jobs: [job("j1", MANUAL)] }), observe({ jobs: [job("j2", MANUAL)] })],
      { policy: served },
    );
    expect(errorOf(last(verdicts))).toMatchObject({
      _tag: "Dokploy.DeploymentAmbiguous",
      cause: "duplicate-title",
    });
  });
});

describe("judge by service id and latched row", () => {
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";

  it("keeps our row by id after a Git build overwrites its title, and returns its commit", () => {
    const built = { ...row("d1", "Fix release and updates", "done"), commit: COMMIT };
    const verdicts = judgeAll([
      observe({ rows: [row("d1", TITLE, "running")] }),
      ...repeat(11, observe({ ...healthy(), rows: [built] })),
    ]);
    expect(last(verdicts)).toMatchObject({
      _tag: "Succeeded",
      result: { deploymentId: "d1", title: TITLE, serviceId: SERVICE_ID, commit: COMMIT },
    });
  });

  it("reports a deploy whose title was never seen as unattributed, not lost", () => {
    const retitled = { ...row("d1", "Fix release and updates", "done"), commit: COMMIT };
    const verdicts = judgeAll([
      observe({ jobs: [job("j1", TITLE)] }),
      ...repeat(4, observe({ ...healthy(), rows: [retitled] })),
    ]);
    expect(errorOf(last(verdicts))).toMatchObject({
      _tag: "Dokploy.DeploymentAmbiguous",
      cause: "unattributed",
      competitorDeploymentIds: ["d1"],
    });
  });

  it("counts only tasks of the bound service", () => {
    const elsewhere = observe({
      ...healthy(),
      specs: [spec("t1", 0, STARTED + 500, IMAGE, "another-service")],
    });
    expect(judgeAll(repeat(30, elsewhere)).every((verdict) => verdict._tag === "Continue")).toBe(
      true,
    );
  });

  it("reports a service made again under another id while the deploy ran", () => {
    const replaced = observe({
      ...healthy(),
      service: service(0, { id: "replacement" }),
      specs: [spec("t1", 0, STARTED + 500, IMAGE, "replacement")],
    });
    const verdicts = judgeAll([...repeat(3, healthy()), replaced]);
    expect(errorOf(last(verdicts))).toMatchObject({
      _tag: "Dokploy.DeploymentAmbiguous",
      cause: "service-replaced",
      deploymentId: "d1",
    });
    const fromBaseline = judgeAll([healthy(5)], {
      policy: policy({ baseline: { rowIds: ["old"], forceUpdate: 4, serviceId: "before" } }),
    });
    expect(errorOf(last(fromBaseline))).toMatchObject({ cause: "service-replaced" });
  });

  it("binds the first service seen while our row runs, with no service at the baseline", () => {
    const replaced = observe({
      ...healthy(),
      service: service(0, { id: "replacement" }),
      specs: [spec("t1", 0, STARTED + 500, IMAGE, "replacement")],
    });
    const verdicts = judgeAll([
      observe({ jobs: [job("j1", TITLE)], service: service(0) }),
      observe({ rows: [row("d1", TITLE, "running")], service: service(0) }),
      replaced,
    ]);
    expect(errorOf(last(verdicts))).toMatchObject({
      _tag: "Dokploy.DeploymentAmbiguous",
      cause: "service-replaced",
      deploymentId: "d1",
    });
  });

  it("fails three complete tasks of the new spec as a crash loop", () => {
    const complete = (taskId: string) => task(taskId, "complete");
    const verdict = last(
      judgeAll([
        observe({
          rows: [row("d1", TITLE, "done")],
          service: service(0),
          tasks: [task("t9", "starting"), complete("c1"), complete("c2"), complete("c3")],
          specs: [spec("t9", 0), spec("c1", 0), spec("c2", 0), spec("c3", 0)],
        }),
      ]),
    );
    expect(errorOf(verdict)).toMatchObject({
      _tag: "Dokploy.DeploymentFailed",
      reason: "crash-loop",
      failures: 3,
    });
  });

  it("fails a managed Swarm setting or label the service does not run as a config change", () => {
    const base = NO_CONFIG;
    const restart = { Condition: "on-failure", Delay: 1_000_000_000, MaxAttempts: 3, Window: 0 };
    const runs = service(0, {
      labels: { "dokploy.application.id": APP, team: "web" },
      settings: { ...service(0).settings, restartPolicy: restart },
    });
    const withConfig = (config: RuntimeConfig) =>
      last(
        judgeAll(repeat(11, observe({ ...healthy(), service: runs })), {
          policy: policy({ config }),
        }),
      );
    const swarm = (restartPolicy: Record<string, unknown> | null) => ({
      settings: { restartPolicy },
      mountCount: 0,
    });
    expect(
      withConfig({
        ...base,
        swarm: swarm(restart),
        labels: { present: { team: "web" }, absent: [] },
      })._tag,
    ).toBe("Succeeded");
    for (const config of [
      { ...base, swarm: swarm(null) },
      { ...base, swarm: swarm({ ...restart, MaxAttempts: 1 }) },
      { ...base, labels: { present: {}, absent: ["team"] } },
    ]) {
      expect(errorOf(withConfig(config))).toMatchObject({ reason: "config-changed" });
    }
  });
});

// ---------------------------------------------------------------------------
// The loop, under the test clock, against scripted reads.

interface Frame {
  readonly rows?: ReadonlyArray<DeploymentRow>;
  readonly jobs?: ReadonlyArray<QueueJob>;
  readonly service?: Service;
  /** What the resolver answers when there is no `service`; `Absent` by default. */
  readonly missing?: ServiceResolution;
  readonly tasks?: ReadonlyArray<Task>;
  readonly specs?: ReadonlyArray<TaskSpec>;
}

/**
 * Reads that answer from `world`, given the seconds since the first read
 * and the title sent so far, if any. `send` records each call.
 */
const scripted = (
  world: (at: number, title: string | undefined, sentAt: number | undefined) => Frame,
  sendResult: "sent" | "unknown" = "sent",
) => {
  let start: number | undefined;
  let title: string | undefined;
  let sentAt: number | undefined;
  const sends: Array<{ readonly title: string; readonly description: string }> = [];
  const now = Effect.map(Clock.currentTimeMillis, (ms) => {
    start ??= ms;
    return (ms - start) / 1000;
  });
  const frame = Effect.map(now, (at) =>
    world(at, title, sentAt === undefined ? undefined : at - sentAt),
  );
  const queries: Array<ServiceQuery> = [];
  const reads: DeployReads = {
    rows: () => Effect.map(frame, (f) => f.rows ?? []),
    queue: () => Effect.map(frame, (f) => f.jobs ?? []),
    service: (query) =>
      Effect.map(frame, (f): ServiceResolution => {
        queries.push(query);
        return f.service === undefined
          ? (f.missing ?? { _tag: "Absent" })
          : { _tag: "Found", service: f.service };
      }),
    tasks: () => Effect.map(frame, (f) => f.tasks ?? []),
    taskSpec: (taskId) => Effect.map(frame, (f) => f.specs?.find((item) => item.taskId === taskId)),
    send: (input) =>
      Effect.map(now, (at) => {
        title = input.title;
        sentAt = at;
        sends.push(input);
        return sendResult;
      }),
  };
  return { reads, sends, queries };
};

const INPUT: RolloutInput = {
  applicationId: APP,
  appName: APP_NAME,
  logicalId: "Web",
  image: IMAGE,
  replicas: 1,
  config: NO_CONFIG,
};

/** Drain, then roll out, with the clock advanced far enough for any verdict. */
const run = <E>(
  reads: DeployReads<E>,
  input: Partial<RolloutInput> & { readonly queueTimeout?: Duration.Input } = {},
) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      Effect.exit(
        Effect.flatMap(
          drain(reads, { applicationId: APP, queueTimeout: input.queueTimeout }),
          (drained) => rollout(reads, drained, { ...INPUT, ...input }),
        ),
      ),
    );
    yield* TestClock.adjust("2 hours");
    return yield* Fiber.join(fiber);
  });

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    : undefined;

/** A deploy that is queued for a second, runs for a second and then serves. */
const healthyWorld =
  (forceUpdate = 0) =>
  (_at: number, title: string | undefined, sent: number | undefined): Frame => {
    if (title === undefined || sent === undefined) return {};
    if (sent < 1) return { jobs: [job("j1", title)] };
    if (sent < 2)
      return { rows: [row("d1", title, "running")], jobs: [job("j1", title, "active")] };
    return {
      rows: [row("d1", title, "done")],
      service: service(forceUpdate),
      tasks: [task("t1")],
      specs: [spec("t1", forceUpdate)],
    };
  };

describe("rollout", () => {
  it.effect("deploys once with a nonce title and returns our row", () =>
    Effect.gen(function* () {
      const { reads, sends } = scripted(healthyWorld());
      const exit = yield* run(reads);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(sends).toHaveLength(1);
      expect(sends[0]?.title).toMatch(/^alchemy-[0-9a-f]{16}$/);
      expect(sends[0]?.description).toBe("alchemy-dokploy Web");
      if (Exit.isSuccess(exit)) {
        expect(exit.value).toMatchObject({ deploymentId: "d1", title: sends[0]?.title });
      }
    }),
  );

  it.effect("waits out the settle interval on the clock", () =>
    Effect.gen(function* () {
      const { reads } = scripted(healthyWorld());
      const fiber = yield* Effect.forkChild(
        Effect.flatMap(drain(reads, { applicationId: APP }), (drained) =>
          rollout(reads, drained, INPUT),
        ),
      );
      yield* TestClock.adjust("8 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("10 seconds");
      expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
    }),
  );

  it.effect("drains an earlier job first and does not take it for a competitor", () =>
    Effect.gen(function* () {
      const healthy = healthyWorld();
      const { reads, sends } = scripted((at, title, sent) =>
        title === undefined && at < 3
          ? { jobs: [job("j0", OTHER, "active")], rows: [row("d0", OTHER, "running")] }
          : title === undefined
            ? { rows: [row("d0", OTHER, "done")] }
            : {
                ...healthy(at, title, sent),
                rows: [...(healthy(at, title, sent).rows ?? []), row("d0", OTHER, "done")],
              },
      );
      const exit = yield* run(reads);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(sends).toHaveLength(1);
    }),
  );

  it.effect.each([
    ["a queued job", { jobs: [job("j0", OTHER)] }],
    ["a running row", { rows: [row("d0", OTHER, "running")] }],
  ] as const)("times out the drain behind %s without deploying", ([, frame]) =>
    Effect.gen(function* () {
      const { reads, sends } = scripted(() => frame);
      const exit = yield* run(reads, { queueTimeout: "1 minute" });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentTimedOut",
        phase: "draining",
      });
      expect(sends).toHaveLength(0);
    }),
  );

  it.effect("reports a competitor that stays queued behind ours", () =>
    Effect.gen(function* () {
      const healthy = healthyWorld();
      const { reads, sends } = scripted((at, title, sent) => {
        const frame = healthy(at, title, sent);
        return sent === undefined || sent < 0.5
          ? frame
          : { ...frame, jobs: [...(frame.jobs ?? []), job("j9", OTHER)] };
      });
      const exit = yield* run(reads);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentAmbiguous",
        cause: "competing-deploy",
        ownStatus: "done",
        competitorJobCount: 1,
      });
      expect(sends).toHaveLength(1);
    }),
  );

  it.effect("reports a competing deploy sent between the baseline and ours", () =>
    Effect.gen(function* () {
      let foreign = false;
      const healthy = healthyWorld();
      const { reads } = scripted((at, title, sent) => {
        const frame = healthy(at, title, sent);
        return foreign
          ? { ...frame, rows: [...(frame.rows ?? []), row("d9", OTHER, "done")] }
          : frame;
      });
      const exit = yield* run(reads, {
        afterBaseline: Effect.sync(() => {
          foreign = true;
        }),
      });
      expect(failureOf(exit)).toMatchObject({
        cause: "competing-deploy",
        competitorDeploymentIds: ["d9"],
      });
    }),
  );

  it.effect("reports a job or a running row seen at the baseline as a competitor", () =>
    Effect.gen(function* () {
      // Something sent between the drain and the baseline: the drain saw
      // nothing, so it came from another writer during our config writes.
      const healthy = healthyWorld();
      const cases = [
        (title: string | undefined) => (title === undefined ? { jobs: [job("j9", OTHER)] } : {}),
        (title: string | undefined) =>
          title === undefined
            ? { rows: [row("d9", OTHER, "running")] }
            : { rows: [row("d9", OTHER, "done")] },
      ];
      for (const foreign of cases) {
        const { reads } = scripted((at, title, sent) => {
          const frame = healthy(at, title, sent);
          const extra: Frame = foreign(title);
          return {
            ...frame,
            jobs: [...(frame.jobs ?? []), ...(extra.jobs ?? [])],
            rows: [...(frame.rows ?? []), ...(extra.rows ?? [])],
          };
        });
        const drained = {
          applicationId: APP,
          startedAt: yield* Clock.monotonicTimeNanos,
          queueTimeout: Duration.minutes(5),
        };
        const fiber = yield* Effect.forkChild(Effect.exit(rollout(reads, drained, INPUT)));
        yield* TestClock.adjust("1 hour");
        expect(failureOf(yield* Fiber.join(fiber))).toMatchObject({
          _tag: "Dokploy.DeploymentAmbiguous",
          cause: "competing-deploy",
        });
      }
    }),
  );

  it.effect("fails a missing image with the row's status", () =>
    Effect.gen(function* () {
      const { reads } = scripted((_at, title, sent) =>
        title === undefined || sent === undefined
          ? {}
          : { rows: [row("d1", title, sent < 2 ? "running" : "error")] },
      );
      expect(failureOf(yield* run(reads))).toMatchObject({
        _tag: "Dokploy.DeploymentFailed",
        reason: "deployment-error",
        status: "error",
      });
    }),
  );

  it.effect("fails a crash loop on a new service", () =>
    Effect.gen(function* () {
      const { reads } = scripted((_at, title, sent) => {
        if (title === undefined || sent === undefined) return {};
        if (sent < 1) return { rows: [row("d1", title, "running")] };
        const failed = Math.min(3, Math.floor(sent / 4));
        const ids = Array.from({ length: failed }, (_, index) => `f${index}`);
        return {
          rows: [row("d1", title, "done")],
          service: service(0),
          tasks: [task("t9", "starting"), ...ids.map(crashed)],
          specs: [spec("t9", 0), ...ids.map((id) => spec(id, 0))],
        };
      });
      expect(failureOf(yield* run(reads))).toMatchObject({
        reason: "crash-loop",
        exitCode: 1,
      });
    }),
  );

  it.effect("fails a rollback of a running service", () =>
    Effect.gen(function* () {
      const { reads } = scripted((_at, title, sent) => {
        const before = {
          service: service(5, { updateState: "completed" }),
          tasks: [task("t0")],
          specs: [spec("t0", 5, STARTED - 60_000)],
        };
        if (title === undefined || sent === undefined) return before;
        if (sent < 1) return { ...before, rows: [row("d1", title, "running")] };
        if (sent < 4) {
          return {
            rows: [row("d1", title, "done")],
            service: service(6, { updateState: "updating" }),
            tasks: [task("t0"), crashed("t1")],
            specs: [spec("t0", 5, STARTED - 60_000), spec("t1", 6)],
          };
        }
        return {
          rows: [row("d1", title, "done")],
          service: service(5, { updateState: "rollback_completed" }),
          tasks: [task("t2"), crashed("t1")],
          specs: [spec("t2", 5), spec("t1", 6)],
        };
      });
      expect(failureOf(yield* run(reads))).toMatchObject({ reason: "rolled-back" });
    }),
  );

  it.effect("times out when the task list stays empty, and never deploys again", () =>
    Effect.gen(function* () {
      const healthy = healthyWorld();
      const { reads, sends } = scripted((at, title, sent) => ({
        ...healthy(at, title, sent),
        tasks: [],
      }));
      const exit = yield* run(reads, { timeout: "1 minute" });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentTimedOut",
        phase: "verifying",
        deploymentId: "d1",
      });
      expect(sends).toHaveLength(1);
    }),
  );

  it.effect("sends nothing when the service can be neither found nor shown absent", () =>
    Effect.gen(function* () {
      const { reads, sends } = scripted(() => ({
        missing: { _tag: "Unverifiable", reason: "absence-unproven" },
      }));
      expect(failureOf(yield* run(reads))).toMatchObject({
        _tag: "Dokploy.ServiceUnverifiable",
        applicationId: APP,
        appName: APP_NAME,
        reason: "absence-unproven",
        withheld: "deploy",
      });
      expect(sends).toHaveLength(0);
    }),
  );

  it.effect("resolves the baseline from the stored id, then polls by the service it bound", () =>
    Effect.gen(function* () {
      const healthy = healthyWorld();
      const { reads, queries } = scripted((at, title, sent) =>
        title === undefined ? {} : healthy(at, title, sent),
      );
      const exit = yield* run(reads, { serviceId: "stored", neverDeployed: true });
      expect(Exit.isSuccess(exit) && exit.value.serviceId).toBe(SERVICE_ID);
      expect(queries[0]).toEqual({
        applicationId: APP,
        appName: APP_NAME,
        serviceId: "stored",
        neverDeployed: true,
      });
      expect(queries.slice(1).every((query) => !query.neverDeployed)).toBe(true);
      expect(queries.at(-1)).toMatchObject({ serviceId: SERVICE_ID });
    }),
  );

  it.effect("calls a job lost when it is neither queued nor listed", () =>
    Effect.gen(function* () {
      const { reads, sends } = scripted(() => ({}));
      expect(failureOf(yield* run(reads))).toMatchObject({ _tag: "Dokploy.DeploymentLost" });
      expect(sends).toHaveLength(1);
    }),
  );

  it.effect("looks for the job when the deploy's outcome is unknown", () =>
    Effect.gen(function* () {
      const { reads, sends } = scripted(healthyWorld(), "unknown");
      expect(Exit.isSuccess(yield* run(reads))).toBe(true);
      expect(sends).toHaveLength(1);
    }),
  );

  it.effect.each([
    [{ replicas: 0 }, "replicas"],
    [{ replicas: 1.5 }, "replicas"],
    [{ timeout: "0 seconds" }, "timeout"],
    [{ timeout: "2 hours" }, "timeout"],
    [{ settle: "6 minutes" }, "settle"],
  ] as const)("refuses %o before deploying", ([change, field]) =>
    Effect.gen(function* () {
      const { reads, sends } = scripted(healthyWorld());
      expect(failureOf(yield* run(reads, change))).toMatchObject({
        _tag: "Dokploy.InvalidRollout",
        field,
      });
      expect(sends).toHaveLength(0);
    }),
  );

  it.effect("refuses a queue timeout over an hour before reading", () =>
    Effect.gen(function* () {
      const { reads, sends } = scripted(healthyWorld());
      expect(failureOf(yield* run(reads, { queueTimeout: "61 minutes" }))).toMatchObject({
        _tag: "Dokploy.InvalidRollout",
        field: "queueTimeout",
      });
      expect(sends).toHaveLength(0);
    }),
  );
});

describe("withApplicationLock", () => {
  it.effect("runs one holder per application and instance at a time", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const order: Array<string> = [];
      const hold = (name: string, origin: string, applicationId: string) =>
        Effect.gen(function* () {
          order.push(`${name} in`);
          if (name === "first") yield* Deferred.await(release);
          order.push(`${name} out`);
        }).pipe(withApplicationLock(origin, applicationId));
      const first = yield* Effect.forkChild(hold("first", "https://a", "app"));
      yield* Effect.yieldNow;
      const second = yield* Effect.forkChild(hold("second", "https://a", "app"));
      const other = yield* Effect.forkChild(hold("other", "https://b", "app"));
      yield* Fiber.join(other);
      yield* Effect.yieldNow;
      expect(order).toEqual(["first in", "other in", "other out"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(order).toEqual([
        "first in",
        "other in",
        "other out",
        "first out",
        "second in",
        "second out",
      ]);
    }),
  );
});

describe("deploy reads", () => {
  const input = { applicationId: "a", title: "t", description: "d" };

  it.effect(
    "send reports a sent deploy, and an unknown outcome when the request may have arrived",
    () =>
      Effect.gen(function* () {
        expect(
          yield* against(
            "application.deploy",
            fixtureReply("deploy/application.deploy"),
            dokployReads.send(input),
          ),
        ).toBe("sent");
        expect(
          yield* against(
            "application.deploy",
            { status: 502, body: "<html>bad gateway</html>" },
            dokployReads.send(input),
          ),
        ).toBe("unknown");
      }),
  );

  it.effect("send reports an unknown outcome when the connection fails", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "reset" }),
          }),
        ),
      );
      const layer = Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        credentials({ url: "https://dokploy.test", apiKey: Redacted.make("fake-key") }),
      );
      expect(yield* dokployReads.send(input).pipe(Effect.provide(layer))).toBe("unknown");
    }),
  );

  it.effect("send fails when Dokploy refused the deploy", () =>
    Effect.gen(function* () {
      const missing = yield* failAgainst(
        "application.deploy",
        fixtureReply("deploy/application.deploy.not-found"),
        dokployReads.send(input),
      );
      const forbidden = yield* failAgainst(
        "application.deploy",
        { status: 403, body: { message: "no", code: "FORBIDDEN" } },
        dokployReads.send(input),
      );
      expect(missing._tag).toBe("Dokploy.ApplicationNotFound");
      expect(forbidden).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Forbidden" });
    }),
  );
});
