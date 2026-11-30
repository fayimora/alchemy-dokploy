import type { DokployOpContext } from "@distilled.cloud/dokploy";
import { Clock, Data, Duration, Effect, Redacted, Semaphore } from "effect";
import * as ApplicationApi from "../api/application.ts";
import type { ApplicationNotFound } from "../api/application.ts";
import * as DeploymentApi from "../api/deployment.ts";
import type { DeploymentRow, DeploymentStatus, QueueJob } from "../api/deployment.ts";
import * as DockerApi from "../api/docker.ts";
import {
  ServiceUnverifiable,
  type Limits,
  type PublishedPort,
  type RolloutUnverifiable,
  type Service,
  type ServiceOwnershipUnclear,
  type ServiceQuery,
  type ServiceResolution,
  type Task,
  type TaskSpec,
} from "../api/docker.ts";
import type { ApiError, RequestFailed } from "../api/errors.ts";
import { portKey } from "./Ports.ts";
import { runsLabels, runsSettings, type LabelCheck, type SwarmSettings } from "./Swarm.ts";

// A Dokploy deploy is a queued job with no id: `application.deploy` answers
// before the job starts, the job makes its deployment row when it starts,
// and a row that ends `done` only says Dokploy updated the Swarm service.
// Swarm may still roll the update back, or the new tasks may crash. So the
// waiter finds its job and row by a title nonce, follows both, and then
// checks the service and its tasks until the new spec runs and stays up.
// The service is read by its id: once a build tags `<appName>:latest`,
// the name reads the image.

/** How often the waiter reads Dokploy. */
export const POLL_INTERVAL = Duration.seconds(1);

/** Polls in a row, at least this long apart overall, that see neither our job nor our row. */
const LOST_POLLS = 3;
const LOST_AFTER = Duration.seconds(3);

/** Task failures of the new spec that make a crash loop. */
export const CRASH_LOOP_FAILURES = 3;

export const DEFAULT_QUEUE_TIMEOUT = Duration.minutes(5);
export const DEFAULT_TIMEOUT = Duration.minutes(10);
export const DEFAULT_SETTLE = Duration.seconds(10);
export const MAX_TIMEOUT = Duration.hours(1);
export const MAX_SETTLE = Duration.minutes(5);

export type FailureReason =
  | "deployment-error"
  | "deployment-cancelled"
  | "crash-loop"
  | "rolled-back"
  | "update-paused"
  | "config-changed";

const FAILURE_TAILS: Record<FailureReason, (exits: number) => string> = {
  "deployment-error": () =>
    "Dokploy marked the deployment as failed. A missing image tag fails this way.",
  "deployment-cancelled": () => "The deployment was cancelled.",
  "crash-loop": (exits) => `The new version failed ${exits} times.`,
  "rolled-back": () => "Swarm rolled the update back to the previous version.",
  "update-paused": () => "Swarm paused the update.",
  "config-changed": () =>
    "The service runs another image, command, arguments, replica count, limits, env, published ports, Swarm settings or labels than this deploy wrote, so the config changed after it was written.",
};

/**
 * The deploy ran and the new version does not run. `reason` is chosen by
 * the provider; no Dokploy, log or Swarm text is carried.
 */
export class DeploymentFailed extends Data.TaggedError("Dokploy.DeploymentFailed")<{
  readonly applicationId: string;
  readonly deploymentId: string;
  /** The deployment row's final status. */
  readonly status: DeploymentStatus;
  readonly reason: FailureReason;
  /** Tasks of the new spec that failed, for `crash-loop`. */
  readonly failures?: number;
  /** The exit code of a failed task, when Docker reported one. */
  readonly exitCode?: number;
}> {
  override get message() {
    const exit = this.exitCode === undefined ? "" : ` The last exit code was ${this.exitCode}.`;
    return `Deployment ${this.deploymentId} of Dokploy application ${this.applicationId} failed. ${FAILURE_TAILS[this.reason](this.failures ?? 0)}${exit}`;
  }
}

export type AmbiguousCause =
  | "competing-deploy"
  | "duplicate-title"
  | "unattributed"
  | "service-replaced";

const AMBIGUOUS_TAILS: Record<AmbiguousCause, string> = {
  "competing-deploy":
    "Another deploy of the application ran or was queued while this one ran, so what runs may be another writer's config.",
  "duplicate-title":
    "Two deployments carry this deploy's title, so neither can be told to be ours.",
  unattributed:
    "The deploy left the queue, and no deployment was ever seen with its title, so none can be told to be ours.",
  "service-replaced":
    "The Swarm service was removed and made again while the deploy ran, so what runs may be another writer's.",
};

/** The deploy finished, but what runs cannot be told to be this deploy's result. */
export class DeploymentAmbiguous extends Data.TaggedError("Dokploy.DeploymentAmbiguous")<{
  readonly applicationId: string;
  readonly deploymentId: string | undefined;
  /** Our row's final status, when it has one. */
  readonly ownStatus: DeploymentStatus | undefined;
  readonly cause: AmbiguousCause;
  readonly competitorDeploymentIds: ReadonlyArray<string>;
  readonly competitorJobCount: number;
}> {
  override get message() {
    const row = this.deploymentId === undefined ? "" : ` (deployment ${this.deploymentId})`;
    return `The deploy of Dokploy application ${this.applicationId}${row} has no clear result. ${AMBIGUOUS_TAILS[this.cause]} Check the application and deploy again.`;
  }
}

/** The deploy job left the queue without making a deployment row, for example when Dokploy restarted. */
export class DeploymentLost extends Data.TaggedError("Dokploy.DeploymentLost")<{
  readonly applicationId: string;
  readonly title: string;
}> {
  override get message() {
    return `The deploy ${this.title} of Dokploy application ${this.applicationId} is neither queued nor listed, so Dokploy dropped it. Deploy again.`;
  }
}

export type DeployPhase = "draining" | "queued" | "running" | "verifying";

const PHASE_TAILS: Record<DeployPhase, string> = {
  draining: "Earlier deploys of the application were still queued or running.",
  queued: "The deploy was still queued.",
  running: "The deployment was still running.",
  verifying: "The new version was not yet running and stable.",
};

/** A deadline passed. Nothing was deployed again; the next run deploys once more. */
export class DeploymentTimedOut extends Data.TaggedError("Dokploy.DeploymentTimedOut")<{
  readonly applicationId: string;
  readonly deploymentId: string | undefined;
  readonly phase: DeployPhase;
  readonly waited: Duration.Duration;
}> {
  override get message() {
    return `The deploy of Dokploy application ${this.applicationId} timed out after ${Duration.format(this.waited)}. ${PHASE_TAILS[this.phase]} Nothing was deployed again; the next run deploys once more.`;
  }
}

/** The rollout asks for something this provider cannot verify. */
export class InvalidRollout extends Data.TaggedError("Dokploy.InvalidRollout")<{
  readonly applicationId: string;
  readonly field: "replicas" | "queueTimeout" | "timeout" | "settle";
}> {
  override get message() {
    return this.field === "replicas"
      ? `The rollout of Dokploy application ${this.applicationId} needs a whole number of replicas of at least 1.`
      : `The rollout ${this.field} of Dokploy application ${this.applicationId} must be positive and at most ${Duration.format(this.field === "settle" ? MAX_SETTLE : MAX_TIMEOUT)}.`;
  }
}

/** What the waiter reads from and sends to Dokploy. */
export interface DeployReads<E = never, R = never> {
  readonly rows: (applicationId: string) => Effect.Effect<ReadonlyArray<DeploymentRow>, E, R>;
  readonly queue: () => Effect.Effect<ReadonlyArray<QueueJob>, E, R>;
  readonly service: (query: ServiceQuery) => Effect.Effect<ServiceResolution, E, R>;
  readonly tasks: (appName: string) => Effect.Effect<ReadonlyArray<Task>, E, R>;
  readonly taskSpec: (taskId: string) => Effect.Effect<TaskSpec | undefined, E, R>;
  /**
   * Send the deploy once. `unknown` means the request may have reached
   * Dokploy; the waiter then looks for the job as if it had been sent.
   */
  readonly send: (input: {
    readonly applicationId: string;
    readonly title: string;
    readonly description: string;
  }) => Effect.Effect<"sent" | "unknown", E, R>;
}

// A failure with one of these reasons is Dokploy's answer, so the deploy
// was not queued. Any other reason, such as a dropped connection or a 5xx,
// leaves it open whether the job was queued.
const REFUSED = new Set(["BadRequest", "NotFound", "Unauthorized", "Forbidden"]);

const outcomeUnknown = (error: { readonly _tag: string }): error is RequestFailed =>
  error._tag === "Dokploy.RequestFailed" && !REFUSED.has((error as RequestFailed).reason);

/** The errors {@link dokployReads} fails with. */
export type DokployReadError =
  | ApiError
  | ApplicationNotFound
  | RolloutUnverifiable
  | ServiceOwnershipUnclear;

/** {@link DeployReads} through the API layer. */
export const dokployReads: DeployReads<DokployReadError, DokployOpContext> = {
  rows: DeploymentApi.all,
  queue: DeploymentApi.queue,
  service: DockerApi.resolveService,
  tasks: DockerApi.tasks,
  taskSpec: DockerApi.taskSpec,
  send: (input) =>
    ApplicationApi.deploy(input).pipe(
      Effect.as("sent" as const),
      Effect.catchIf(outcomeUnknown, () => Effect.succeed("unknown" as const)),
    ),
};

const locks = new Map<string, Semaphore.Semaphore>();

/**
 * Run `self` holding the in-process lock of one application on one
 * Dokploy instance. A reconcile holds it from the drain through its config
 * writes, the deploy and verification, so two reconciles in this process
 * never interleave their writes and deploys. Writers in other processes are
 * not locked out; the competing-deploy check reports them. The lock is not
 * reentrant: do not take it again inside `self`.
 */
export const withApplicationLock =
  (origin: string, applicationId: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const key = JSON.stringify([origin, applicationId]);
      let lock = locks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(key, lock);
      }
      return lock.withPermits(1)(self);
    });

/**
 * What {@link drain} returns once no earlier deploy of the application is
 * queued or running; {@link rollout} needs it.
 */
export interface Drained {
  readonly applicationId: string;
  /** When the drain began, by the monotonic clock; the queue deadline counts from here. */
  readonly startedAt: bigint;
  readonly queueTimeout: Duration.Duration;
}

export const elapsed = (since: bigint, now: bigint) => Duration.nanos(now - since);

const checkDuration = (
  applicationId: string,
  field: "queueTimeout" | "timeout" | "settle",
  input: Duration.Input | undefined,
  fallback: Duration.Duration,
) => {
  if (input === undefined) return Effect.succeed(fallback);
  const duration = Duration.fromInput(input);
  const max = field === "settle" ? MAX_SETTLE : MAX_TIMEOUT;
  return duration._tag === "Some" &&
    Duration.isPositive(duration.value) &&
    Duration.isLessThanOrEqualTo(duration.value, max)
    ? Effect.succeed(duration.value)
    : Effect.fail(new InvalidRollout({ applicationId, field }));
};

const busy = (
  applicationId: string,
  rows: ReadonlyArray<DeploymentRow>,
  jobs: ReadonlyArray<QueueJob>,
) =>
  rows.some((row) => row.status === "running") ||
  jobs.some((job) => job.data.applicationId === applicationId);

/**
 * Wait until no deploy job of the application is queued or running and no
 * row of it is `running`. Run it before the first config write, inside
 * {@link withApplicationLock}: a job queued before the writes could
 * otherwise finish after the baseline and pass for a competitor, or for us.
 */
export const drain = <E, R>(
  reads: DeployReads<E, R>,
  input: { readonly applicationId: string; readonly queueTimeout?: Duration.Input },
): Effect.Effect<Drained, E | DeploymentTimedOut | InvalidRollout, R> =>
  Effect.gen(function* () {
    const { applicationId } = input;
    const queueTimeout = yield* checkDuration(
      applicationId,
      "queueTimeout",
      input.queueTimeout,
      DEFAULT_QUEUE_TIMEOUT,
    );
    const startedAt = yield* Clock.monotonicTimeNanos;
    while (true) {
      const [rows, jobs] = yield* Effect.all([reads.rows(applicationId), reads.queue()]);
      if (!busy(applicationId, rows, jobs)) return { applicationId, startedAt, queueTimeout };
      const now = yield* Clock.monotonicTimeNanos;
      const waited = elapsed(startedAt, now);
      if (Duration.isGreaterThanOrEqualTo(waited, queueTimeout)) {
        return yield* new DeploymentTimedOut({
          applicationId,
          deploymentId: undefined,
          phase: "draining",
          waited,
        });
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

/**
 * What the service must run besides the image and replicas, in the form
 * Dokploy stores and Swarm shows it.
 */
export interface RuntimeConfig {
  readonly command: string | null;
  readonly args: ReadonlyArray<string> | null;
  readonly resources: Limits;
  /** The env as Swarm holds it, or `undefined` when it is not checked. */
  readonly env: Redacted.Redacted<ReadonlyArray<string>> | undefined;
  /** Ports the service must publish among others, or `undefined` when none are checked. */
  readonly ports: ReadonlyArray<PublishedPort> | undefined;
  /** Keys, as `published/protocol`, of managed ports the deploy removed, which it must not publish. */
  readonly removedPorts: ReadonlyArray<string>;
  /** Managed Swarm settings, each compared whole, or `undefined` when none are managed. */
  readonly swarm:
    | {
        readonly settings: SwarmSettings;
        /** The application's mounts decide Dokploy's default placement. */
        readonly mountCount: number;
      }
    | undefined;
  /** Managed container labels, or `undefined` when none are managed. */
  readonly labels: LabelCheck | undefined;
}

/** What one rollout must reach. */
export interface RolloutInput<E = never, R = never> {
  readonly applicationId: string;
  readonly appName: string;
  /** Names the deploy in its row's description, as `alchemy-dokploy <logicalId>`. */
  readonly logicalId: string;
  /** The image the service must run, exactly as Dokploy holds it. */
  readonly image: string;
  /** At least 1. The service must be in replicated mode. */
  readonly replicas: number;
  /** The service id recorded after an earlier rollout; checked before it is used. */
  readonly serviceId?: string;
  /**
   * The provider's own record says it created the application and has not
   * yet sent it a deploy, so empty reads may show there is no service yet.
   */
  readonly neverDeployed?: boolean;
  /** The rest of what the service must run. */
  readonly config: RuntimeConfig;
  /** From our row's first listing until the verdict. */
  readonly timeout?: Duration.Input;
  /** How long the new tasks must stay running and unchanged. */
  readonly settle?: Duration.Input;
  /** Runs between the baseline and the deploy; tests use it to send a competing deploy. */
  readonly afterBaseline?: Effect.Effect<void, E, R>;
}

/** The deploy ran and its tasks run the image, stable for the settle interval. */
export interface RolloutSucceeded {
  readonly deploymentId: string;
  readonly title: string;
  /** When the row ended, by Dokploy's clock, in milliseconds since the epoch. */
  readonly finishedAt: number | undefined;
  /** The service's `ForceUpdate` this deploy set. */
  readonly forceUpdate: number;
  /** The full id of the service the tasks belong to. */
  readonly serviceId: string;
  readonly taskIds: ReadonlyArray<string>;
  /** The commit a Git build checked out, when Dokploy recorded it on our row. */
  readonly commit?: string;
}

export type RolloutFailure =
  | DeploymentFailed
  | DeploymentAmbiguous
  | DeploymentLost
  | DeploymentTimedOut;

/** What was true before the deploy was sent. */
export interface Baseline {
  readonly rowIds: ReadonlyArray<string>;
  /** The service's `ForceUpdate`, or -1 when there was no service. */
  readonly forceUpdate: number;
  /** The service's id, or `undefined` when there was no service. */
  readonly serviceId?: string;
}

/** The fixed inputs of {@link judge}. */
export interface Policy {
  readonly applicationId: string;
  readonly title: string;
  readonly image: string;
  readonly replicas: number;
  readonly config: RuntimeConfig;
  readonly baseline: Baseline;
  /** When the drain began, by the monotonic clock. */
  readonly drainStartedAt: bigint;
  readonly queueTimeout: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

/** One poll's reads. `specs` holds the spec of every task listed that Docker still has. */
export interface Observation {
  readonly rows: ReadonlyArray<DeploymentRow>;
  readonly jobs: ReadonlyArray<QueueJob>;
  readonly service: Service | undefined;
  readonly tasks: ReadonlyArray<Task>;
  readonly specs: ReadonlyMap<string, TaskSpec>;
}

/** What {@link judge} carries from one poll to the next. Times are monotonic nanoseconds. */
export interface Memory {
  /** Our row, once it was seen with our title; Git builds change the title when they end. */
  readonly ownRowId: string | undefined;
  /** The id of the service the deploy updates, once it was seen. */
  readonly serviceId: string | undefined;
  readonly rowSeenAt: bigint | undefined;
  /** Consecutive polls that saw neither our job nor our row, and when the first was. */
  readonly missing: { readonly polls: number; readonly since: bigint } | undefined;
  readonly competitorRows: ReadonlyArray<string>;
  readonly competitorJobs: ReadonlyArray<string>;
  /** Since when the new tasks have been running unchanged, and what they were. */
  readonly settle: { readonly since: bigint; readonly fingerprint: string } | undefined;
}

export const initialMemory = (competitorJobs: ReadonlyArray<string> = []): Memory => ({
  ownRowId: undefined,
  serviceId: undefined,
  rowSeenAt: undefined,
  missing: undefined,
  competitorRows: [],
  competitorJobs,
  settle: undefined,
});

export type Verdict =
  | { readonly _tag: "Continue"; readonly memory: Memory }
  | { readonly _tag: "Succeeded"; readonly result: RolloutSucceeded }
  | { readonly _tag: "Failed"; readonly error: RolloutFailure };

const proceed = (memory: Memory): Verdict => ({ _tag: "Continue", memory });
const fail = (error: RolloutFailure): Verdict => ({ _tag: "Failed", error });

const union = (known: ReadonlyArray<string>, seen: ReadonlyArray<string>) =>
  seen.every((id) => known.includes(id)) ? known : [...new Set([...known, ...seen])];

export const isOwnImage = (image: string, wanted: string) =>
  image === wanted || image.startsWith(`${wanted}@sha256:`);

const LIMITS = ["memoryLimit", "memoryReservation", "cpuLimit", "cpuReservation"] as const;

export const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const samePort = (a: PublishedPort, b: PublishedPort) =>
  a.published === b.published &&
  a.target === b.target &&
  a.protocol === b.protocol &&
  a.publishMode === b.publishMode;

/** Whether a task ended badly. Swarm ends a task its health check killed as `complete`, with no error. */
export const isFailedTask = (task: Task) =>
  task.state === "failed" ||
  task.state === "rejected" ||
  task.state === "complete" ||
  task.exitCode !== undefined;

/**
 * Whether the service runs `config`: the ports it must publish, and none
 * of the removed ones. Dokploy leaves an empty command or argument list out
 * of the spec. The arguments and env are compared without being read out
 * anywhere else.
 */
const runsConfig = (service: Service, config: RuntimeConfig) =>
  service.command === (config.command === "" ? null : config.command) &&
  sameJson(Redacted.value(service.args), config.args ?? []) &&
  LIMITS.every((key) => service.resources[key] === config.resources[key]) &&
  (config.env === undefined || sameJson(Redacted.value(service.env), Redacted.value(config.env))) &&
  (config.ports === undefined ||
    config.ports.every((port) => service.ports.some((other) => samePort(port, other)))) &&
  !service.ports.some((port) => config.removedPorts.includes(portKey(port))) &&
  (config.swarm === undefined ||
    runsSettings(config.swarm.settings, service.settings, config.swarm.mountCount)) &&
  (config.labels === undefined || runsLabels(config.labels, service.labels));

/**
 * One step of the waiter: judge a poll's reads against what earlier polls
 * saw. Pure: `now` is the monotonic clock in nanoseconds.
 *
 * - Our row is the one not in the baseline whose title is our nonce, and
 *   stays ours by id once seen; our job is the queued one with that title.
 *   Two of either are ambiguous.
 * - Any other job of the application, or row not in the baseline, is a
 *   competitor. Once our row is final, a competitor makes the result
 *   ambiguous, so our own job is never still in flight when we return.
 * - Neither our job nor our row on three polls in a row, three seconds or
 *   more apart overall, means Dokploy dropped the job, or, when another
 *   row appeared, that ours cannot be told apart.
 * - The service is the one seen at the baseline, or else the first one
 *   seen on any poll, before our row is even listed; another id means it
 *   was made again.
 * - Once our row is `done`, the service must carry the next `ForceUpdate`
 *   after the baseline, our image and replicated mode with our replicas,
 *   and its update must not be in progress, paused or rolled back. A
 *   service that runs another image or config than the policy's means the
 *   config changed after it was written. Exactly `replicas` tasks of that
 *   spec and service, created after our row started, must be running, and
 *   every task of that spec must keep its id and state for the settle
 *   interval. Three of those tasks failed, rejected, exited or complete are
 *   a crash loop. A read with no service or no tasks never counts.
 */
export const judge = (
  observation: Observation,
  memory: Memory,
  policy: Policy,
  now: bigint,
): Verdict => {
  const { applicationId, title, baseline } = policy;
  const ownJobs = observation.jobs.filter(
    (job) => job.data.applicationId === applicationId && job.data.titleLog === title,
  );
  const fresh = observation.rows.filter((row) => !baseline.rowIds.includes(row.deploymentId));
  const isOwn = (row: DeploymentRow) => row.deploymentId === memory.ownRowId || row.title === title;
  const ownRows = fresh.filter(isOwn);
  const competitorRows = union(
    memory.competitorRows,
    fresh.filter((row) => !isOwn(row)).map((row) => row.deploymentId),
  );
  const competitorJobs = union(
    memory.competitorJobs,
    observation.jobs
      .filter((job) => job.data.applicationId === applicationId && job.data.titleLog !== title)
      .map((job) => job.id),
  );
  const ambiguous = (cause: AmbiguousCause, row: DeploymentRow | undefined): Verdict =>
    fail(
      new DeploymentAmbiguous({
        applicationId,
        deploymentId: row?.deploymentId,
        ownStatus: row?.status === "running" ? undefined : row?.status,
        cause,
        competitorDeploymentIds: competitorRows,
        competitorJobCount: competitorJobs.length,
      }),
    );
  if (ownRows.length > 1 || ownJobs.length > 1) return ambiguous("duplicate-title", undefined);

  const own = ownRows[0];
  // The first service seen is bound before anything else is judged, so one
  // seen while the row is missing or running counts too.
  const service = observation.service;
  const bound = memory.serviceId ?? baseline.serviceId;
  if (service !== undefined && bound !== undefined && service.id !== bound) {
    return ambiguous("service-replaced", own);
  }
  let next: Memory = {
    ...memory,
    ownRowId: own?.deploymentId ?? memory.ownRowId,
    serviceId: service?.id ?? bound,
    competitorRows,
    competitorJobs,
  };
  if (own === undefined && ownJobs.length === 0) {
    const missing = {
      polls: (memory.missing?.polls ?? 0) + 1,
      since: memory.missing?.since ?? now,
    };
    if (
      missing.polls >= LOST_POLLS &&
      Duration.isGreaterThanOrEqualTo(elapsed(missing.since, now), LOST_AFTER)
    ) {
      // A build that ends between two polls may have changed our title
      // before it was ever seen.
      return competitorRows.length > 0
        ? ambiguous("unattributed", undefined)
        : fail(new DeploymentLost({ applicationId, title }));
    }
    next = { ...next, missing };
  } else {
    next = { ...next, missing: undefined };
  }

  if (own === undefined) {
    const waited = elapsed(policy.drainStartedAt, now);
    if (Duration.isGreaterThanOrEqualTo(waited, policy.queueTimeout)) {
      return fail(
        new DeploymentTimedOut({ applicationId, deploymentId: undefined, phase: "queued", waited }),
      );
    }
    return proceed(next);
  }

  const rowSeenAt = memory.rowSeenAt ?? now;
  next = { ...next, rowSeenAt };
  const timedOut = (phase: DeployPhase): Verdict | undefined => {
    const waited = elapsed(rowSeenAt, now);
    return Duration.isGreaterThanOrEqualTo(waited, policy.timeout)
      ? fail(
          new DeploymentTimedOut({ applicationId, deploymentId: own.deploymentId, phase, waited }),
        )
      : undefined;
  };

  if (own.status === "running") return timedOut("running") ?? proceed(next);
  if (competitorRows.length > 0 || competitorJobs.length > 0) {
    return ambiguous("competing-deploy", own);
  }
  const failed = (reason: FailureReason, extra: { failures?: number; exitCode?: number } = {}) =>
    fail(
      new DeploymentFailed({
        applicationId,
        deploymentId: own.deploymentId,
        status: own.status,
        reason,
        ...extra,
      }),
    );
  if (own.status === "error") return failed("deployment-error");
  if (own.status === "cancelled") return failed("deployment-cancelled");

  const unsettled = timedOut("verifying") ?? proceed({ ...next, settle: undefined });
  if (service === undefined) return unsettled;
  const expected = baseline.forceUpdate + 1;
  // Swarm's rollback restores the previous spec, `ForceUpdate` included.
  if (service.forceUpdate < expected || service.updateState?.startsWith("rollback") === true) {
    return failed("rolled-back");
  }
  if (service.forceUpdate > expected) return ambiguous("competing-deploy", own);
  if (service.updateState === "paused") return failed("update-paused");
  if (
    service.image !== policy.image ||
    service.replicas !== policy.replicas ||
    !runsConfig(service, policy.config)
  ) {
    return failed("config-changed");
  }

  const startedAt = own.startedAt ?? own.createdAt;
  const generation = observation.tasks.filter((task) => {
    const spec = observation.specs.get(task.taskId);
    return (
      spec !== undefined &&
      spec.serviceId === service.id &&
      spec.forceUpdate === service.forceUpdate &&
      spec.createdAt >= startedAt
    );
  });
  const failures = generation.filter(isFailedTask);
  if (failures.length >= CRASH_LOOP_FAILURES) {
    const exitCode = failures.find((task) => task.exitCode !== undefined)?.exitCode;
    return failed("crash-loop", {
      failures: failures.length,
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }
  const running = generation.filter(
    (task) => task.desired === "running" && task.state === "running",
  );
  if (
    running.some((task) => !isOwnImage(observation.specs.get(task.taskId)!.image, policy.image))
  ) {
    return failed("config-changed");
  }
  const updating = service.updateState !== undefined && service.updateState !== "completed";
  if (running.length !== policy.replicas || updating) return unsettled;

  const fingerprint = generation
    .map((task) => `${task.taskId}:${task.desired}:${task.state}`)
    .toSorted()
    .join(",");
  const settle =
    memory.settle?.fingerprint === fingerprint ? memory.settle : { since: now, fingerprint };
  if (Duration.isGreaterThanOrEqualTo(elapsed(settle.since, now), policy.settle)) {
    return {
      _tag: "Succeeded",
      result: {
        deploymentId: own.deploymentId,
        title,
        finishedAt: own.finishedAt ?? undefined,
        forceUpdate: service.forceUpdate,
        serviceId: service.id,
        taskIds: running.map((task) => task.taskId).toSorted(),
        ...(own.commit === undefined ? {} : { commit: own.commit }),
      },
    };
  }
  return timedOut("verifying") ?? proceed({ ...next, settle });
};

const nonce = Effect.sync(() => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

/**
 * Deploy the application once and wait for the verdict. Call it inside
 * {@link withApplicationLock}, after {@link drain} and the config writes.
 * The deploy is sent once and never again, whatever happens: a deadline
 * fails with {@link DeploymentTimedOut} and leaves the next run to deploy.
 * A service that can be neither found nor shown absent before the send
 * fails with {@link ServiceUnverifiable}, and nothing is sent.
 */
export const rollout = <E, R, E2 = never, R2 = never>(
  reads: DeployReads<E, R>,
  drained: Drained,
  input: RolloutInput<E2, R2>,
): Effect.Effect<
  RolloutSucceeded,
  E | E2 | RolloutFailure | InvalidRollout | ServiceUnverifiable,
  R | R2
> =>
  Effect.gen(function* () {
    const { applicationId, appName } = input;
    if (!Number.isInteger(input.replicas) || input.replicas < 1) {
      return yield* new InvalidRollout({ applicationId, field: "replicas" });
    }
    const timeout = yield* checkDuration(applicationId, "timeout", input.timeout, DEFAULT_TIMEOUT);
    const settle = yield* checkDuration(applicationId, "settle", input.settle, DEFAULT_SETTLE);

    const [rows, jobs, resolved] = yield* Effect.all([
      reads.rows(applicationId),
      reads.queue(),
      reads.service({
        applicationId,
        appName,
        serviceId: input.serviceId,
        neverDeployed: input.neverDeployed === true,
      }),
    ]);
    if (resolved._tag === "Unverifiable") {
      return yield* new ServiceUnverifiable({
        applicationId,
        appName,
        reason: resolved.reason,
        withheld: "deploy",
      });
    }
    const service = resolved._tag === "Found" ? resolved.service : undefined;
    // The drain left nothing queued or running, so a job or a running row
    // seen now came from another writer during our config writes.
    const baseline: Baseline = {
      rowIds: rows.filter((row) => row.status !== "running").map((row) => row.deploymentId),
      forceUpdate: service?.forceUpdate ?? -1,
      ...(service === undefined ? {} : { serviceId: service.id }),
    };
    const preexisting = jobs
      .filter((job) => job.data.applicationId === applicationId)
      .map((job) => job.id);
    if (input.afterBaseline !== undefined) yield* input.afterBaseline;

    const title = `alchemy-${yield* nonce}`;
    yield* reads.send({ applicationId, title, description: `alchemy-dokploy ${input.logicalId}` });

    const policy: Policy = {
      applicationId,
      title,
      image: input.image,
      replicas: input.replicas,
      config: input.config,
      baseline,
      drainStartedAt: drained.startedAt,
      queueTimeout: drained.queueTimeout,
      timeout,
      settle,
    };
    const specs = new Map<string, TaskSpec>();
    let memory = initialMemory(preexisting);
    while (true) {
      const [rows, jobs, resolved, tasks] = yield* Effect.all([
        reads.rows(applicationId),
        reads.queue(),
        reads.service({
          applicationId,
          appName,
          serviceId: memory.serviceId ?? baseline.serviceId,
          neverDeployed: false,
        }),
        reads.tasks(appName),
      ]);
      // A poll that cannot find the service only leaves the verdict open.
      const service = resolved._tag === "Found" ? resolved.service : undefined;
      // A task's spec never changes, so each is read once.
      for (const task of tasks) {
        if (specs.has(task.taskId)) continue;
        const spec = yield* reads.taskSpec(task.taskId);
        if (spec !== undefined) specs.set(task.taskId, spec);
      }
      const now = yield* Clock.monotonicTimeNanos;
      const verdict = judge({ rows, jobs, service, tasks, specs }, memory, policy, now);
      if (verdict._tag === "Succeeded") return verdict.result;
      if (verdict._tag === "Failed") return yield* verdict.error;
      memory = verdict.memory;
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });
