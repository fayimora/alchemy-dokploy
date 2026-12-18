import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Data, Duration, Effect, Redacted } from "effect";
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
  type ServiceContainer,
  type ServiceOwnershipUnclear,
  type ServiceQuery,
  type ServiceResolution,
  type Task,
  type TaskSpec,
} from "../api/docker.ts";
import type { ApiError } from "../api/errors.ts";
import {
  attribute,
  checkDuration as validDuration,
  DEFAULT_QUEUE_TIMEOUT,
  DEFAULT_SETTLE,
  DEFAULT_TIMEOUT,
  drain as drainQueue,
  elapsed,
  initialQueueMemory,
  MAX_SETTLE,
  MAX_TIMEOUT,
  outcomeUnknown,
  overdue,
  progress,
  runRollout,
  withDeployLock,
  type DeploySubject,
  type QueueMemory,
  type QueuePolicy,
  type QueueReads,
  type QueueVerdict,
  type SendPolicy,
  type Step,
} from "./DeployQueue.ts";
import { runsMounts, type MountCheck } from "./Mounts.ts";
import { portKey } from "./Ports.ts";
import { runsLabels, runsSettings, type LabelCheck, type SwarmSettings } from "./Swarm.ts";

// A Dokploy deploy is a queued job with no id: `application.deploy` answers
// before the job starts, the job makes its deployment row when it starts,
// and a row that ends `done` only says Dokploy updated the Swarm service.
// Swarm may still roll the update back, or the new tasks may crash. So the
// waiter finds its job and row by a title nonce (`DeployQueue.ts`), follows
// both, and then checks the service and its tasks until the new spec runs
// and stays up. The service is read by its id: once a build tags
// `<appName>:latest`, the name reads the image.

export {
  DEFAULT_QUEUE_TIMEOUT,
  DEFAULT_SETTLE,
  DEFAULT_TIMEOUT,
  elapsed,
  MAX_SETTLE,
  MAX_TIMEOUT,
  POLL_INTERVAL,
} from "./DeployQueue.ts";

/** Task failures of the new spec that make a crash loop. */
export const CRASH_LOOP_FAILURES = 3;

export type FailureReason =
  | "deployment-error"
  | "deployment-cancelled"
  | "crash-loop"
  | "rolled-back"
  | "update-paused"
  | "config-changed"
  | "wrong-code";

const FAILURE_TAILS: Record<FailureReason, (exits: number) => string> = {
  "deployment-error": () =>
    "Dokploy marked the deployment as failed. A missing image tag fails this way.",
  "deployment-cancelled": () => "The deployment was cancelled.",
  "crash-loop": (exits) => `The new version failed ${exits} times.`,
  "rolled-back": () => "Swarm rolled the update back to the previous version.",
  "update-paused": () => "Swarm paused the update.",
  "config-changed": () =>
    "The service runs another image, command, arguments, replica count, limits, env, published ports, Swarm settings or labels than this deploy wrote, so the config changed after it was written.",
  "wrong-code": () =>
    "A container of the new tasks runs another bundle, or belongs to another application or service, than this deploy uploaded.",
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
  /**
   * Set when the log of a failed Git build shows a kill that is often the
   * kernel's for lack of memory, in the build step that failed. A hint, not
   * a diagnosis: nothing of the log is carried.
   */
  readonly likelyOutOfMemory?: true;
}> {
  override get message() {
    const exit = this.exitCode === undefined ? "" : ` The last exit code was ${this.exitCode}.`;
    const memory =
      this.likelyOutOfMemory === true
        ? " The build log suggests it ran out of memory where it was built; the deployment's log in the dashboard shows the step."
        : "";
    return `Deployment ${this.deploymentId} of Dokploy application ${this.applicationId} failed. ${FAILURE_TAILS[this.reason](this.failures ?? 0)}${exit}${memory}`;
  }
}

export type AmbiguousCause =
  | "competing-deploy"
  | "duplicate-title"
  | "unattributed"
  | "service-replaced"
  | "row-changed";

const AMBIGUOUS_TAILS: Record<AmbiguousCause, string> = {
  "competing-deploy":
    "Another deploy of the application ran or was queued while this one ran, so what runs may be another writer's config.",
  "duplicate-title":
    "Two deployments carry this deploy's title, so neither can be told to be ours.",
  unattributed:
    "The deploy left the queue, and no deployment was ever seen with its title, so none can be told to be ours.",
  "service-replaced":
    "The Swarm service was removed and made again while the deploy ran, so what runs may be another writer's.",
  "row-changed":
    "The deployment this deploy followed is no longer listed as done, so what runs cannot be told to be its result.",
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

/** The errors {@link dokployReads} fails with. */
export type DokployReadError =
  | ApiError
  | ApplicationNotFound
  | DockerApi.DockerReadMisplaced
  | RolloutUnverifiable
  | ServiceOwnershipUnclear;

/**
 * {@link DeployReads} through the API layer, with the Docker reads sent to
 * `placement`: the Docker of the server the application runs on.
 */
export const placedReads = (
  placement: DockerApi.Placement,
): DeployReads<DokployReadError, DokployOpContext> => ({
  rows: DeploymentApi.all,
  queue: DeploymentApi.queue,
  service: (query) => DockerApi.resolveService(query, placement),
  tasks: (appName) => DockerApi.tasks(appName, placement),
  taskSpec: (taskId) => DockerApi.taskSpec(taskId, placement),
  send: (input) =>
    ApplicationApi.deploy(input).pipe(
      Effect.as("sent" as const),
      Effect.catchIf(outcomeUnknown, () => Effect.succeed("unknown" as const)),
    ),
});

/** {@link DeployReads} through the API layer, for an application on the Dokploy host. */
export const dokployReads = placedReads(DockerApi.LOCAL);

const subject = (applicationId: string): DeploySubject => ({
  field: "applicationId",
  id: applicationId,
});

/** The queue reads of one application. */
const queueReads = <E, R>(
  reads: DeployReads<E, R>,
  applicationId: string,
): QueueReads<E, R, QueueJob> => ({
  rows: () => reads.rows(applicationId),
  queue: () => reads.queue(),
  send: ({ title, description }) => reads.send({ applicationId, title, description }),
});

/**
 * Run `self` holding the in-process lock of one application on one
 * Dokploy instance. A reconcile holds it from the drain through its config
 * writes, the deploy and verification, so two reconciles in this process
 * never interleave their writes and deploys. Writers in other processes are
 * not locked out; the competing-deploy check reports them. The lock is not
 * reentrant: do not take it again inside `self`.
 */
export const withApplicationLock = (origin: string, applicationId: string) =>
  withDeployLock(origin, subject(applicationId));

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

const checkDuration = (
  applicationId: string,
  field: "queueTimeout" | "timeout" | "settle",
  input: Duration.Input | undefined,
  fallback: Duration.Duration,
) => {
  const duration = validDuration(field, input, fallback);
  return duration === undefined
    ? Effect.fail(new InvalidRollout({ applicationId, field }))
    : Effect.succeed(duration);
};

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
    const drained = yield* drainQueue(
      queueReads(reads, applicationId),
      subject(applicationId),
      queueTimeout,
    );
    if (drained._tag === "TimedOut") {
      return yield* new DeploymentTimedOut({
        applicationId,
        deploymentId: undefined,
        phase: "draining",
        waited: drained.waited,
      });
    }
    return { applicationId, startedAt: drained.startedAt, queueTimeout };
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
  /** Managed mounts, or `undefined` when none are checked. */
  readonly mounts?: MountCheck;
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
  /** How the deploy is titled; a nonce unless Dokploy titles the job itself. */
  readonly send?: SendPolicy;
  /** Runs on the reads right before the deploy is sent; a failure sends nothing. */
  readonly checkBaseline?: (seen: {
    readonly rows: ReadonlyArray<DeploymentRow>;
    readonly jobs: ReadonlyArray<QueueJob>;
    readonly service: Service | undefined;
  }) => Effect.Effect<void, E, R>;
  /** The running containers to check besides the tasks, for a generated Service. */
  readonly containers?: ContainerCheck<E, R>;
}

/**
 * What a generated Service's containers must show: each running container
 * is the container of one current task, carries `bundle`, is healthy, and
 * all share one image id.
 */
export interface ContainerCheck<E = never, R = never> {
  /** The bundle hash the image label must hold. */
  readonly bundle: string;
  /**
   * Every running container of the service, inspected, or `undefined` when
   * one listed went away before its inspection, so the set is read again.
   */
  readonly read: Effect.Effect<ReadonlyArray<ServiceContainer> | undefined, E, R>;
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
  /** The image id every container runs, when the containers were checked. */
  readonly imageId?: string;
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
  /** The update status already on the service before the send. */
  readonly updateStartedAt?: number;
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
  /** The title is Dokploy's, given to every such job, not a nonce. */
  readonly fixedTitle?: boolean;
  /** The containers to check, for a generated Service. */
  readonly containers?: { readonly bundle: string; readonly appName: string };
}

/** One poll's reads. `specs` holds the spec of every task listed that Docker still has. */
export interface Observation {
  readonly rows: ReadonlyArray<DeploymentRow>;
  readonly jobs: ReadonlyArray<QueueJob>;
  readonly service: Service | undefined;
  readonly tasks: ReadonlyArray<Task>;
  readonly specs: ReadonlyMap<string, TaskSpec>;
  /** The running containers under {@link Policy} `containers`, or `undefined` when they are read again. */
  readonly containers?: ReadonlyArray<ServiceContainer> | undefined;
}

/** What {@link judge} carries from one poll to the next. Times are monotonic nanoseconds. */
export interface Memory extends QueueMemory {
  /** The id of the service the deploy updates, once it was seen. */
  readonly serviceId: string | undefined;
  /** Since when the new tasks have been running unchanged, and what they were. */
  readonly settle: { readonly since: bigint; readonly fingerprint: string } | undefined;
}

export const initialMemory = (competitorJobs: ReadonlyArray<string> = []): Memory => ({
  ...initialQueueMemory(competitorJobs),
  serviceId: undefined,
  settle: undefined,
});

export type Verdict = Step<Memory, RolloutSucceeded, RolloutFailure>;

const proceed = (memory: Memory): Verdict => ({ _tag: "Continue", memory });
const fail = (error: RolloutFailure): Verdict => ({ _tag: "Failed", error });

const ambiguousError = (
  applicationId: string,
  cause: AmbiguousCause,
  row: DeploymentRow | undefined,
  competitors: {
    readonly competitorRows: ReadonlyArray<string>;
    readonly competitorJobs: ReadonlyArray<string>;
  },
) =>
  new DeploymentAmbiguous({
    applicationId,
    deploymentId: row?.deploymentId,
    ownStatus: row?.status === "running" ? undefined : row?.status,
    cause,
    competitorDeploymentIds: competitors.competitorRows,
    competitorJobCount: competitors.competitorJobs.length,
  });

/** A rollback can reuse a force count, so check when the task was created too. */
const inGeneration = (
  spec: TaskSpec | undefined,
  serviceId: string,
  forceUpdate: number,
  startedAt: number,
) =>
  spec !== undefined &&
  spec.serviceId === serviceId &&
  spec.forceUpdate === forceUpdate &&
  spec.createdAt >= startedAt;

/**
 * Since v0.31.8 Dokploy can end the row in error after a successful build
 * when Swarm pauses or rolls back the update. A failed build can also
 * leave the previous update's status in place. Only blame this rollout
 * when the update or one of its tasks started during this deployment.
 */
const deploymentError = (
  baseline: Baseline,
  row: DeploymentRow,
  { service, specs }: Observation,
): FailureReason => {
  if (service === undefined || service.id !== baseline.serviceId) return "deployment-error";
  const expected = baseline.forceUpdate + 1;
  const started = row.startedAt ?? row.createdAt;
  const current =
    service.updateStartedAt === undefined
      ? specs.values().some((spec) => inGeneration(spec, service.id, expected, started))
      : service.updateStartedAt >= started && service.updateStartedAt !== baseline.updateStartedAt;
  if (!current) return "deployment-error";
  if (service.updateState === "paused" && service.forceUpdate === expected) return "update-paused";
  if (service.forceUpdate === baseline.forceUpdate || service.forceUpdate === expected) {
    if (service.updateState === "rollback_paused") return "update-paused";
    if (service.updateState === "rollback_completed") return "rolled-back";
  }
  return "deployment-error";
};

/** The application's error for a queue verdict. */
const queueFailure = (
  { applicationId, title, baseline }: Policy,
  observation: Observation,
  verdict: QueueVerdict,
): RolloutFailure => {
  switch (verdict._tag) {
    case "Lost":
      return new DeploymentLost({ applicationId, title });
    case "Ambiguous":
      return ambiguousError(applicationId, verdict.cause, verdict.row, verdict);
    case "TimedOut":
      return new DeploymentTimedOut({
        applicationId,
        deploymentId: verdict.deploymentId,
        phase: verdict.phase,
        waited: verdict.waited,
      });
    case "RowFailed":
      return new DeploymentFailed({
        applicationId,
        deploymentId: verdict.row.deploymentId,
        status: verdict.status,
        reason:
          verdict.status === "error"
            ? deploymentError(baseline, verdict.row, observation)
            : "deployment-cancelled",
      });
  }
};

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
 * of the removed ones, and the mounts it must have, and none on a removed
 * path. Dokploy leaves an empty command or argument list out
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
  (config.labels === undefined || runsLabels(config.labels, service.labels)) &&
  (config.mounts === undefined || runsMounts(config.mounts, service.mounts));

/**
 * One step of the waiter: judge a poll's reads against what earlier polls
 * saw. Pure: `now` is the monotonic clock in nanoseconds.
 *
 * - Our job and row are told apart from competitors', and followed until
 *   our row is `done`, by {@link attribute} and {@link progress}.
 * - The service is the one seen at the baseline, or else the first one
 *   seen on any poll, before our row is even listed; another id means it
 *   was made again. This is judged after a duplicate title and before
 *   anything else.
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
  const queuePolicy: QueuePolicy = {
    subject: subject(applicationId),
    title,
    ...(policy.fixedTitle === true ? { fixedTitle: true } : {}),
    rowIds: baseline.rowIds,
    drainStartedAt: policy.drainStartedAt,
    queueTimeout: policy.queueTimeout,
    timeout: policy.timeout,
  };
  const attributed = attribute(observation, memory, queuePolicy);
  if (attributed._tag === "Ambiguous") return fail(queueFailure(policy, observation, attributed));

  // The first service seen is bound before anything else is judged, so one
  // seen while the row is missing or running counts too.
  const service = observation.service;
  const bound = memory.serviceId ?? baseline.serviceId;
  if (service !== undefined && bound !== undefined && service.id !== bound) {
    return fail(ambiguousError(applicationId, "service-replaced", attributed.own, attributed));
  }
  const serviceId = service?.id ?? bound;
  const step = progress(attributed, memory, queuePolicy, now);
  if (step._tag === "Waiting") return proceed({ ...memory, ...step.memory, serviceId });
  if (step._tag !== "RowDone") return fail(queueFailure(policy, observation, step));

  const own = step.row;
  const next: Memory = { ...memory, ...step.memory, serviceId };
  const late = overdue("verifying", own, next, queuePolicy, now);
  const timedOut = late === undefined ? undefined : fail(queueFailure(policy, observation, late));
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

  const unsettled = timedOut ?? proceed({ ...next, settle: undefined });
  if (service === undefined) return unsettled;
  const expected = baseline.forceUpdate + 1;
  if (service.updateState === "rollback_paused") return failed("update-paused");
  // Swarm's rollback restores the previous spec, `ForceUpdate` included.
  if (service.forceUpdate < expected || service.updateState?.startsWith("rollback") === true) {
    return failed("rolled-back");
  }
  if (service.forceUpdate > expected) {
    return fail(ambiguousError(applicationId, "competing-deploy", own, attributed));
  }
  if (service.updateState === "paused") return failed("update-paused");
  if (
    service.image !== policy.image ||
    service.replicas !== policy.replicas ||
    !runsConfig(service, policy.config)
  ) {
    return failed("config-changed");
  }

  const startedAt = own.startedAt ?? own.createdAt;
  const generation = observation.tasks.filter((task) =>
    inGeneration(observation.specs.get(task.taskId), service.id, service.forceUpdate, startedAt),
  );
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

  let imageId: string | undefined;
  let containerPrint = "";
  if (policy.containers !== undefined) {
    const containers = observation.containers;
    if (containers === undefined) return unsettled;
    const runningIds = new Set(running.map((task) => task.taskId));
    const current = containers.filter(
      (container) => container.taskId !== undefined && runningIds.has(container.taskId),
    );
    if (
      current.some(
        (container) =>
          container.bundle !== policy.containers!.bundle ||
          container.applicationId !== applicationId ||
          container.serviceId !== service.id ||
          container.serviceName !== policy.containers!.appName,
      )
    ) {
      return failed("wrong-code");
    }
    // Swarm reads `completed` before the old container exits, and the old
    // one, even with the same bundle, may still serve: every running
    // container must be one current task's, one each.
    const images = new Set(current.map((container) => container.image));
    if (
      current.length !== containers.length ||
      new Set(current.map((container) => container.taskId)).size !== running.length ||
      current.length !== running.length ||
      images.size !== 1 ||
      current.some((container) => container.status !== "running" || container.health !== "healthy")
    ) {
      return unsettled;
    }
    // A first deploy creates the service, which then has no update status.
    if (baseline.serviceId !== undefined && service.updateState !== "completed") return unsettled;
    imageId = [...images][0];
    containerPrint = current
      .map(
        (container) =>
          `${container.id}:${container.image}:${container.startedAt}:${container.restartCount}`,
      )
      .toSorted()
      .join(",");
  }

  const fingerprint = generation
    .map((task) => `${task.taskId}:${task.desired}:${task.state}`)
    .toSorted()
    .concat(containerPrint === "" ? [] : [containerPrint])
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
        ...(imageId === undefined ? {} : { imageId }),
      },
    };
  }
  return timedOut ?? proceed({ ...next, settle });
};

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

    const specs = new Map<string, TaskSpec>();
    const containers = input.containers;
    const checkBaseline = input.checkBaseline;
    return yield* runRollout<
      QueueJob,
      Service | undefined,
      {
        readonly service: Service | undefined;
        readonly tasks: ReadonlyArray<Task>;
        readonly containers: ReadonlyArray<ServiceContainer> | undefined;
      },
      Memory,
      RolloutSucceeded,
      RolloutFailure,
      E | E2 | ServiceUnverifiable,
      R | R2
    >(queueReads(reads, applicationId), {
      subject: subject(applicationId),
      logicalId: input.logicalId,
      baseline: reads
        .service({
          applicationId,
          appName,
          serviceId: input.serviceId,
          neverDeployed: input.neverDeployed === true,
        })
        .pipe(
          Effect.flatMap((resolved) =>
            resolved._tag === "Unverifiable"
              ? Effect.fail(
                  new ServiceUnverifiable({
                    applicationId,
                    appName,
                    reason: resolved.reason,
                    withheld: "deploy",
                  }),
                )
              : Effect.succeed(resolved._tag === "Found" ? resolved.service : undefined),
          ),
        ),
      ...(input.afterBaseline === undefined ? {} : { afterBaseline: input.afterBaseline }),
      ...(input.send === undefined ? {} : { send: input.send }),
      ...(checkBaseline === undefined
        ? {}
        : {
            checkBaseline: ({ rows, jobs, baseline }) =>
              checkBaseline({ rows, jobs, service: baseline }),
          }),
      start: (sent) => {
        const service = sent.baseline;
        const baseline: Baseline = {
          rowIds: sent.rowIds,
          forceUpdate: service?.forceUpdate ?? -1,
          ...(service === undefined ? {} : { serviceId: service.id }),
          ...(service?.updateStartedAt === undefined
            ? {}
            : { updateStartedAt: service.updateStartedAt }),
        };
        const policy: Policy = {
          applicationId,
          title: sent.title,
          image: input.image,
          replicas: input.replicas,
          config: input.config,
          baseline,
          drainStartedAt: drained.startedAt,
          queueTimeout: drained.queueTimeout,
          timeout,
          settle,
          ...(input.send?._tag === "Fixed" ? { fixedTitle: true } : {}),
          ...(containers === undefined
            ? {}
            : { containers: { bundle: containers.bundle, appName } }),
        };
        return {
          memory: initialMemory(sent.competitorJobs),
          poll: (memory) =>
            Effect.gen(function* () {
              const [resolved, tasks] = yield* Effect.all([
                reads.service({
                  applicationId,
                  appName,
                  serviceId: memory.serviceId ?? baseline.serviceId,
                  neverDeployed: false,
                }),
                reads.tasks(appName),
              ]);
              // A task's spec never changes, so each is read once.
              for (const task of tasks) {
                if (specs.has(task.taskId)) continue;
                const spec = yield* reads.taskSpec(task.taskId);
                if (spec !== undefined) specs.set(task.taskId, spec);
              }
              // Read after the tasks, so every container of a task listed is listed too.
              const running = containers === undefined ? undefined : yield* containers.read;
              // A poll that cannot find the service only leaves the verdict open.
              const service = resolved._tag === "Found" ? resolved.service : undefined;
              return { service, tasks, containers: running };
            }),
          judge: ({ rows, jobs }, { service, tasks, containers: running }, memory, now) =>
            judge(
              {
                rows,
                jobs,
                service,
                tasks,
                specs,
                ...(containers === undefined ? {} : { containers: running }),
              },
              memory,
              policy,
              now,
            ),
        };
      },
    });
  });
