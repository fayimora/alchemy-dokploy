import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Clock, Data, Duration, Effect, Option, Redacted, Semaphore } from "effect";
import { DatabaseDeployStepFailed, type DatabaseKind } from "../api/database.ts";
import * as DockerApi from "../api/docker.ts";
import {
  ServiceUnverifiable,
  type PublishedPort,
  type RolloutUnverifiable,
  type Service,
  type ServiceOwnershipUnclear,
  type ServiceQuery,
  type ServiceResolution,
  type Task,
  type TaskSpec,
} from "../api/docker.ts";
import { RequestFailed, type ApiError } from "../api/errors.ts";
import {
  CRASH_LOOP_FAILURES,
  DEFAULT_SETTLE,
  DEFAULT_TIMEOUT,
  elapsed,
  isFailedTask,
  isOwnImage,
  POLL_INTERVAL,
  sameJson,
  samePort,
} from "./Deploy.ts";
import { MARKER_LABEL } from "./WorkloadMarker.ts";

// A database deploy is one long request with no queue job and no
// deployment row: Dokploy pulls the image, updates or creates the Swarm
// service, then waits up to 45 s for any running task. Its 200 does not
// prove the new spec runs (the old task can satisfy that wait before Swarm
// stops it), and its row status says nothing either. So the waiter sends
// once and then reads the service itself. Every deploy raises the service's
// `ForceUpdate` by one, which tells a deploy's generation of tasks apart.
// LibSQL's builder (v0.31.4 `buildLibsql`) is the exception: it sends no
// `ForceUpdate`, which Docker reads as 0, so an update whose task template
// is unchanged starts no task. Its generation is the expected spec at
// `ForceUpdate` 0, run by a task not listed before the send, or, when the
// service already ran that spec, by the task it already ran.
// Nothing about a deploy names who sent it, so a generation is taken as
// this deploy's only after Dokploy answered 200, or after a failure that
// says the service update had passed.

/** Polls in a row, at least this long apart overall, that must see a refused deploy change nothing. */
const UNCHANGED_POLLS = 2;
const UNCHANGED_AFTER = Duration.seconds(3);

/**
 * Task listings, one poll interval apart, that may come back empty before
 * a found LibSQL service is refused. Dokploy answers `[]` when the listing
 * fails, and every LibSQL task runs at `ForceUpdate` 0, so only a listing
 * that names the tasks before the send keeps older failures out of the
 * deploy's generation.
 */
const BASELINE_LISTINGS = 3;

export type DatabaseFailureReason =
  | "rejected"
  | "server-error"
  | "rolled-back"
  | "update-paused"
  | "config-changed"
  | "crash-loop";

const FAILURE_TAILS: Record<DatabaseFailureReason, (failures: number) => string> = {
  rejected: () =>
    "Docker could not pull the image, and the Swarm service was not updated. The database row may now name an image that never ran.",
  "server-error": () =>
    "Dokploy reported a server error, so whether it updated the Swarm service is unknown.",
  "rolled-back": () => "Swarm rolled the update back to the previous version.",
  "update-paused": () => "Swarm paused the update.",
  "config-changed": () =>
    "The service runs another image, replica count, command, arguments, env, published ports, data mount, owner label or update or rollback order than this deploy expected, so the config changed after it was written. A rollback order other than stop-first, which Dokploy writes when the database sets none, could run two copies of the database on one data volume.",
  "crash-loop": (failures) => `The new version failed ${failures} times.`,
};

/**
 * The deploy ran, or was refused by Docker, and the new version does not
 * run. `reason` is chosen by the provider; no Dokploy, Docker or Swarm text
 * is carried.
 */
export class DatabaseDeployFailed extends Data.TaggedError("Dokploy.DatabaseDeployFailed")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly reason: DatabaseFailureReason;
  /** Tasks of the new spec that failed, for `crash-loop`. */
  readonly failures?: number;
  /** The exit code of a failed task, when Docker reported one. */
  readonly exitCode?: number;
}> {
  override get message() {
    const exit = this.exitCode === undefined ? "" : ` The last exit code was ${this.exitCode}.`;
    return `The deploy of ${this.engine} database ${this.databaseId} failed. ${FAILURE_TAILS[this.reason](this.failures ?? 0)}${exit} Nothing was deployed again; the next run deploys once more.`;
  }
}

export type DatabaseAmbiguousCause = "service-replaced" | "competing-deploy" | "outcome-unknown";

const AMBIGUOUS_TAILS: Record<DatabaseAmbiguousCause, string> = {
  "service-replaced":
    "The Swarm service was removed and made again while the deploy ran, so what runs may be another writer's.",
  "competing-deploy":
    "Another deploy of the database updated its service while this one ran, so what runs may be another writer's config.",
  "outcome-unknown":
    "The service runs the expected spec, but the deploy request never answered, so it is not known to be this deploy's result.",
};

/** What runs cannot be told to be this deploy's result. */
export class DatabaseDeployAmbiguous extends Data.TaggedError("Dokploy.DatabaseDeployAmbiguous")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly cause: DatabaseAmbiguousCause;
}> {
  override get message() {
    return `The deploy of ${this.engine} database ${this.databaseId} has no clear result. ${AMBIGUOUS_TAILS[this.cause]} Check the database and deploy again.`;
  }
}

/** `not-applied`: no new generation of the service was seen. `verifying`: one was, and did not settle. */
export type DatabaseDeployPhase = "not-applied" | "verifying";

const PHASE_TAILS: Record<DatabaseDeployPhase, string> = {
  "not-applied": "The Swarm service was not seen to take the deploy.",
  verifying: "The new version was not yet running and stable.",
};

/** The deadline, counted from just before the send, passed. */
export class DatabaseDeployTimedOut extends Data.TaggedError("Dokploy.DatabaseDeployTimedOut")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly phase: DatabaseDeployPhase;
  readonly waited: Duration.Duration;
}> {
  override get message() {
    return `The deploy of ${this.engine} database ${this.databaseId} timed out after ${Duration.format(this.waited)}. ${PHASE_TAILS[this.phase]} Nothing was deployed again; the next run deploys once more.`;
  }
}

export type UnsupportedServiceReason = "stopped" | "replicas" | "update-order" | "tasks-unlisted";

const UNSUPPORTED_TAILS: Record<UnsupportedServiceReason, string> = {
  stopped: "It is stopped, and a deploy would start it. Start it in the dashboard, or leave it.",
  replicas:
    "It does not run exactly one replica in replicated mode, and two copies of a database must never share its data.",
  "update-order":
    "Its update order is not stop-first, so an update would run two copies of the database on one data volume.",
  "tasks-unlisted":
    "Docker listed none of its tasks, so tasks that failed before the deploy could not be told apart from the deploy's own. Run again.",
};

/** The database's Swarm service is in a state this provider does not deploy over. Nothing was sent. */
export class DatabaseServiceUnsupported extends Data.TaggedError(
  "Dokploy.DatabaseServiceUnsupported",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly reason: UnsupportedServiceReason;
}> {
  override get message() {
    return `The Swarm service of ${this.engine} database ${this.databaseId} was not deployed. ${UNSUPPORTED_TAILS[this.reason]}`;
  }
}

/** What the waiter reads from Dokploy. */
export interface DatabaseReads<E = never, R = never> {
  readonly service: (query: ServiceQuery) => Effect.Effect<ServiceResolution, E, R>;
  readonly tasks: (appName: string) => Effect.Effect<ReadonlyArray<Task>, E, R>;
  readonly taskSpec: (taskId: string) => Effect.Effect<TaskSpec | undefined, E, R>;
}

/**
 * {@link DatabaseReads} through the API layer, with the Docker reads sent
 * to `placement`: the Docker of the server the database runs on.
 */
export const placedDatabaseReads = (
  placement: DockerApi.Placement,
): DatabaseReads<
  ApiError | DockerApi.DockerReadMisplaced | RolloutUnverifiable | ServiceOwnershipUnclear,
  DokployOpContext
> => ({
  service: (query) => DockerApi.resolveService(query, placement),
  tasks: (appName) => DockerApi.tasks(appName, placement),
  taskSpec: (taskId) => DockerApi.taskSpec(taskId, placement),
});

/**
 * The workload a database's Docker errors name. LibSQL has no workload
 * kind of its own there, so its errors name none.
 */
export const workloadOf = (engine: DatabaseKind): { readonly workload?: DockerApi.Workload } =>
  engine === "libsql" ? {} : { workload: engine };

/** {@link DatabaseReads} through the API layer, for a database on the Dokploy host. */
export const databaseReads = placedDatabaseReads(DockerApi.LOCAL);

const locks = new Map<string, Semaphore.Semaphore>();

/**
 * Run `self` holding the in-process lock of one database on one Dokploy
 * instance. A reconcile holds it from its first guarded read through its
 * writes, the deploy, verification and password change; destroy holds it
 * too. Writers in other processes are not locked out; the competing-deploy
 * check reports them. The lock is not reentrant.
 */
export const withDatabaseLock =
  (origin: string, engine: DatabaseKind, databaseId: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const key = JSON.stringify([origin, engine, databaseId]);
      let lock = locks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(key, lock);
      }
      return lock.withPermits(1)(self);
    });

/** What the database's service must run once the deploy is done. */
export interface ExpectedSpec {
  /** Exactly as sent. */
  readonly image: string;
  /** The container env Dokploy builds, one `KEY=value` each. */
  readonly env: Redacted.Redacted<ReadonlyArray<string>>;
  /** The entrypoint's words joined by spaces, or `null` for the image's. */
  readonly command: string | null;
  /** The arguments, empty for the image's. Redis holds its password here. */
  readonly args: Redacted.Redacted<ReadonlyArray<string>>;
  /** The arguments another supported release gives the container, accepted as well. */
  readonly otherArgs?: Redacted.Redacted<ReadonlyArray<string>>;
  /** Every port the service publishes; the set is compared whole. */
  readonly ports: ReadonlyArray<PublishedPort>;
  /** The data volume, mounted whole: a subdirectory of it does not count. */
  readonly mount: { readonly source: string; readonly target: string };
  /**
   * For an engine that keeps its data in its working directory, such as
   * Redis, the only one the service may start in besides the image's own.
   * Left out, any.
   */
  readonly workingDir?: string;
  /** The value of the owner label. */
  readonly marker: string;
}

/** One database deploy. */
export interface DatabaseRolloutInput<
  E = never,
  R = never,
  E3 = never,
  R3 = never,
  E4 = never,
  R4 = never,
> {
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  /** The service id recorded after an earlier rollout; checked before it is used. */
  readonly serviceId?: string;
  /**
   * The provider's own record says it created the database and has not yet
   * sent it a deploy, so empty reads may show there is no service yet.
   */
  readonly neverDeployed?: boolean;
  /**
   * Runs as soon as the reads before the send find the service, before
   * the service is checked. A failure sends nothing.
   */
  readonly found?: (service: Service) => Effect.Effect<void, E4, R4>;
  /**
   * Runs after the last reads and right before the send, with the service
   * read last, `undefined` when it is shown absent: the same read the
   * rollout is then judged against. A failure sends nothing.
   */
  readonly admit?: (service: Service | undefined) => Effect.Effect<void, E3, R3>;
  /** The deploy, or `saveExternalPort`, through the API layer. Sent once. */
  readonly send: Effect.Effect<void, E, R>;
  readonly expected: ExpectedSpec;
  /** From just before the send until the verdict, the send included. The caller checks its range. */
  readonly timeout?: Duration.Duration;
  /** How long the new task must stay running and unchanged. */
  readonly settle?: Duration.Duration;
}

/** The new spec runs one task, stable for the settle interval. */
export interface DatabaseRolloutSucceeded {
  readonly serviceId: string;
  /** The service's `ForceUpdate` this deploy set. */
  readonly forceUpdate: number;
  readonly taskId: string;
}

export type DatabaseRolloutFailure =
  | DatabaseDeployFailed
  | DatabaseDeployAmbiguous
  | DatabaseDeployTimedOut;

/**
 * How the send ended. `answered`: 200. `pull-failed`: Docker could not
 * pull, so Dokploy did not touch the service. `converge-failed`: Dokploy
 * updated the service and stopped waiting for it. `unknown`: no answer, a
 * gateway error or the client wait ran out; Dokploy may still be working.
 */
export type SendOutcome = "answered" | "pull-failed" | "converge-failed" | "unknown";

/** What was true before the deploy was sent. */
export interface DatabaseBaseline {
  /** The service's `ForceUpdate`, or -1 when there was no service. */
  readonly forceUpdate: number;
  readonly serviceId?: string;
  /**
   * Tasks listed before the send; none of them is the new generation's,
   * unless `current` is set.
   */
  readonly taskIds: ReadonlyArray<string>;
  /**
   * LibSQL only: the service already ran the expected task template at
   * `ForceUpdate` 0, settled, so the deploy starts no task and the task
   * it already runs is the new generation's.
   */
  readonly current?: boolean;
}

/** The fixed inputs of {@link judgeDatabase}. */
export interface DatabasePolicy {
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly outcome: SendOutcome;
  readonly baseline: DatabaseBaseline;
  readonly expected: ExpectedSpec;
  /** Just before the send, by the monotonic clock. */
  readonly startedAt: bigint;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

/**
 * One poll's reads. `service` is `"absent"` only when its absence is
 * proven, and `undefined` when the read could not tell.
 */
export interface DatabaseObservation {
  readonly service: Service | "absent" | undefined;
  readonly tasks: ReadonlyArray<Task>;
  readonly specs: ReadonlyMap<string, TaskSpec>;
}

/** What {@link judgeDatabase} carries from one poll to the next. Times are monotonic nanoseconds. */
export interface DatabaseMemory {
  readonly serviceId: string | undefined;
  /** Whether the new `ForceUpdate` was ever seen. */
  readonly applied: boolean;
  /** Consecutive polls, after a refused pull, that saw the service as it was. */
  readonly unchanged: { readonly polls: number; readonly since: bigint } | undefined;
  readonly settle: { readonly since: bigint; readonly fingerprint: string } | undefined;
}

export const initialDatabaseMemory: DatabaseMemory = {
  serviceId: undefined,
  applied: false,
  unchanged: undefined,
  settle: undefined,
};

export type DatabaseVerdict =
  | { readonly _tag: "Continue"; readonly memory: DatabaseMemory }
  | { readonly _tag: "Succeeded"; readonly result: DatabaseRolloutSucceeded }
  | { readonly _tag: "Failed"; readonly error: DatabaseRolloutFailure };

const proceed = (memory: DatabaseMemory): DatabaseVerdict => ({ _tag: "Continue", memory });
const fail = (error: DatabaseRolloutFailure): DatabaseVerdict => ({ _tag: "Failed", error });

// Docker's own order, when the spec sets none, is stop-first.
const stopFirst = (config: Readonly<Record<string, unknown>> | undefined) =>
  (config?.Order ?? "stop-first") === "stop-first";

/**
 * Whether the service runs the image, replica count, entrypoint, arguments,
 * env, published ports, data mount and working directory of `expected`; the owner label and
 * the update and rollback orders are not compared. Env and arguments are
 * compared without being read out anywhere else.
 */
export const runsConfig = (service: Service, expected: Omit<ExpectedSpec, "marker">) =>
  service.image === expected.image &&
  service.replicas === 1 &&
  service.command === expected.command &&
  [expected.args, expected.otherArgs].some(
    (args) => args !== undefined && sameJson(Redacted.value(service.args), Redacted.value(args)),
  ) &&
  sameJson(Redacted.value(service.env), Redacted.value(expected.env).toSorted()) &&
  service.ports.length === expected.ports.length &&
  expected.ports.every((port) => service.ports.some((other) => samePort(port, other))) &&
  service.mounts.some(
    (mount) =>
      mount.type === "volume" &&
      mount.source === expected.mount.source &&
      mount.target === expected.mount.target &&
      (mount.subpath === undefined || mount.subpath === ""),
  ) &&
  (expected.workingDir === undefined ||
    service.workingDir === undefined ||
    service.workingDir === "" ||
    service.workingDir === expected.workingDir);

/**
 * Whether the engine's deploy raises `ForceUpdate` by one. Dokploy's
 * LibSQL builder sends none, so Docker sets it to 0 on every deploy.
 */
const raisesForceUpdate = (engine: DatabaseKind) => engine !== "libsql";

/**
 * Whether a LibSQL deploy of `expected` leaves the task template of
 * `service` as it is, so Swarm starts no task: it runs the expected config
 * and owner label at `ForceUpdate` 0, and no update of it is under way.
 * The update and rollback orders are not part of the task template.
 */
const runsTemplate = (service: Service, expected: ExpectedSpec) =>
  service.forceUpdate === 0 &&
  (service.updateState === undefined ||
    service.updateState === "completed" ||
    service.updateState === "rollback_completed") &&
  runsConfig(service, expected) &&
  service.labels[MARKER_LABEL] === expected.marker;

/**
 * Whether the service runs `expected`, and updates and rolls back
 * stop-first. A rollback of this deploy follows the rollback order this
 * deploy wrote.
 */
const runsSpec = (service: Service, expected: ExpectedSpec) =>
  runsConfig(service, expected) &&
  service.labels[MARKER_LABEL] === expected.marker &&
  stopFirst(service.settings.updateConfig) &&
  stopFirst(service.settings.rollbackConfig);

/**
 * One step of the waiter: judge a poll's reads against what earlier polls
 * saw. Pure: `now` is the monotonic clock in nanoseconds.
 *
 * - The service is the one seen at the baseline, or else the first one
 *   seen; another id means it was made again.
 * - A `ForceUpdate` beyond the next one after the baseline means another
 *   deploy ran too. So does the next one after a refused pull, which did
 *   not touch the service.
 * - The service still at the baseline after a 200, or after a failure past
 *   the service update, was rolled back. After a refused pull it must stay
 *   so, or stay proven absent, on two polls three seconds apart, and the
 *   deploy was rejected. After an unknown outcome it stays open.
 * - At the next `ForceUpdate`, the service must run the expected spec, and
 *   its update must not be in progress, paused or rolled back. Exactly one
 *   task of that generation, not listed before the send, must be running,
 *   and every such task must keep its id and state for the settle
 *   interval. Three of them failed are a crash loop. A settled generation
 *   after an unknown outcome is not known to be ours.
 * - LibSQL's deploy sets `ForceUpdate` to 0 instead (see
 *   {@link raisesForceUpdate}). Its service is as it was while it keeps the
 *   baseline's `ForceUpdate` and lists no new task; any other
 *   `ForceUpdate` after the send is another writer's. Its generation is
 *   the tasks not listed before the send, or, when the baseline is
 *   `current` and no new task is listed, the tasks it already ran; only
 *   new tasks count towards a crash loop.
 * - One deadline, from just before the send, bounds every verdict,
 *   including polls that cannot find the service.
 */
export const judgeDatabase = (
  observation: DatabaseObservation,
  memory: DatabaseMemory,
  policy: DatabasePolicy,
  now: bigint,
): DatabaseVerdict => {
  const { engine, databaseId, baseline, outcome } = policy;
  const service = observation.service === "absent" ? undefined : observation.service;
  const bound = memory.serviceId ?? baseline.serviceId;
  const ambiguous = (cause: DatabaseAmbiguousCause) =>
    fail(new DatabaseDeployAmbiguous({ engine, databaseId, cause }));
  const failed = (
    reason: DatabaseFailureReason,
    extra: { failures?: number; exitCode?: number } = {},
  ) => fail(new DatabaseDeployFailed({ engine, databaseId, reason, ...extra }));
  if (service !== undefined && bound !== undefined && service.id !== bound) {
    return ambiguous("service-replaced");
  }
  const respec = !raisesForceUpdate(engine);
  const expected = respec ? 0 : baseline.forceUpdate + 1;
  const fresh = observation.tasks.filter((task) => !baseline.taskIds.includes(task.taskId));
  const applied =
    memory.applied ||
    (service?.forceUpdate === expected && (!respec || runsSpec(service, policy.expected)));
  let next: DatabaseMemory = { ...memory, serviceId: service?.id ?? bound, applied };
  const waited = elapsed(policy.startedAt, now);
  const open = (memory: DatabaseMemory): DatabaseVerdict =>
    Duration.isGreaterThanOrEqualTo(waited, policy.timeout)
      ? fail(
          new DatabaseDeployTimedOut({
            engine,
            databaseId,
            phase: applied ? "verifying" : "not-applied",
            waited,
          }),
        )
      : proceed(memory);

  if (!respec && service !== undefined && service.forceUpdate > expected) {
    return ambiguous("competing-deploy");
  }
  const unchanged =
    service === undefined
      ? observation.service === "absent" && bound === undefined
      : respec
        ? service.forceUpdate === baseline.forceUpdate && fresh.length === 0
        : service.forceUpdate < expected;
  if (outcome === "pull-failed") {
    if (service !== undefined && !unchanged) return ambiguous("competing-deploy");
    if (!unchanged) return open({ ...next, unchanged: undefined });
    const seen = {
      polls: (memory.unchanged?.polls ?? 0) + 1,
      since: memory.unchanged?.since ?? now,
    };
    return seen.polls >= UNCHANGED_POLLS &&
      Duration.isGreaterThanOrEqualTo(elapsed(seen.since, now), UNCHANGED_AFTER)
      ? failed("rejected")
      : open({ ...next, unchanged: seen });
  }

  next = { ...next, settle: undefined };
  if (service === undefined) return open(next);
  // Swarm's rollback restores the previous spec, `ForceUpdate` included.
  if (!respec && unchanged) return outcome === "unknown" ? open(next) : failed("rolled-back");
  if (service.updateState?.startsWith("rollback") === true) return failed("rolled-back");
  if (service.updateState === "paused") return failed("update-paused");
  if (respec && service.forceUpdate !== expected) {
    return outcome === "unknown" && service.forceUpdate === baseline.forceUpdate
      ? open(next)
      : ambiguous("competing-deploy");
  }
  if (!runsSpec(service, policy.expected)) {
    return respec && outcome === "unknown" ? open(next) : failed("config-changed");
  }

  // A LibSQL deploy that left the task template as it was keeps the task
  // it ran; once a new task is listed, only new tasks count.
  const carried = respec && baseline.current === true && fresh.length === 0;
  const generation = (carried ? observation.tasks : fresh).filter((task) => {
    const spec = observation.specs.get(task.taskId);
    return (
      spec !== undefined &&
      spec.serviceId === service.id &&
      spec.forceUpdate === service.forceUpdate
    );
  });
  const failures = carried ? [] : generation.filter(isFailedTask);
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
    running.some(
      (task) => !isOwnImage(observation.specs.get(task.taskId)!.image, policy.expected.image),
    )
  ) {
    return failed("config-changed");
  }
  const updating = service.updateState !== undefined && service.updateState !== "completed";
  if (running.length !== 1 || updating) return open(next);

  const fingerprint = generation
    .map((task) => `${task.taskId}:${task.desired}:${task.state}`)
    .toSorted()
    .join(",");
  const settle =
    memory.settle?.fingerprint === fingerprint ? memory.settle : { since: now, fingerprint };
  if (Duration.isGreaterThanOrEqualTo(elapsed(settle.since, now), policy.settle)) {
    if (outcome === "unknown") return ambiguous("outcome-unknown");
    return {
      _tag: "Succeeded",
      result: {
        serviceId: service.id,
        forceUpdate: service.forceUpdate,
        taskId: running[0]!.taskId,
      },
    };
  }
  return open({ ...next, settle });
};

// A failure that is Dokploy's answer before it deploys: the guards, the
// finder and the port check all run first.
const REFUSED = new Set(["BadRequest", "NotFound", "Unauthorized", "Forbidden", "Conflict"]);

type Classified<E> =
  | { readonly _tag: "Outcome"; readonly outcome: SendOutcome }
  | { readonly _tag: "Fail"; readonly error: E | DatabaseDeployFailed };

/** How a failed send ended. Typed API errors are Dokploy's refusals; an unrecognized 500 fails. */
const classify = <E extends { readonly _tag: string }>(
  engine: DatabaseKind,
  databaseId: string,
  error: E,
): Classified<E> => {
  if (error instanceof DatabaseDeployStepFailed) {
    return { _tag: "Outcome", outcome: error.step === "pull" ? "pull-failed" : "converge-failed" };
  }
  if (!(error instanceof RequestFailed) || REFUSED.has(error.reason)) {
    return { _tag: "Fail", error };
  }
  return error.reason === "InternalServerError"
    ? {
        _tag: "Fail",
        error: new DatabaseDeployFailed({ engine, databaseId, reason: "server-error" }),
      }
    : { _tag: "Outcome", outcome: "unknown" };
};

// The rollback order is not checked here: Dokploy writes start-first
// whenever the database sets none, so the deploy that writes stop-first
// would be refused. The caller checks what the row will write, and the
// verdict checks what the deploy wrote.
export const unsupportedService = (service: Service): UnsupportedServiceReason | undefined => {
  if (service.replicas === 0) return "stopped";
  if (service.replicas !== 1) return "replicas";
  return stopFirst(service.settings.updateConfig) ? undefined : "update-order";
};

/**
 * Deploy the database once and wait for the verdict. Call it inside
 * {@link withDatabaseLock}, after the config writes. The service and its
 * tasks are read once before the send, `found` sees the service they
 * find before any check of it, `admit` checks that service right before
 * the send, and the verdict is judged against it.
 * The deploy is sent once and never again: a deadline fails with
 * {@link DatabaseDeployTimedOut} and leaves the next run to deploy. A
 * service that can be neither found nor shown absent fails with
 * {@link ServiceUnverifiable}, and a stopped one, one whose update is
 * not stop-first, or a LibSQL one whose tasks Docker keeps listing as
 * none, with {@link DatabaseServiceUnsupported}; nothing is sent either
 * way. The caller checks, before the send, that the row's
 * `rollbackConfigSwarm` orders stop-first: Dokploy writes start-first when
 * it is `null`. Dokploy's refusal fails with the send's own
 * error.
 */
export const databaseRollout = <
  E,
  R,
  E2 extends { readonly _tag: string },
  R2,
  E3 = never,
  R3 = never,
  E4 = never,
  R4 = never,
>(
  reads: DatabaseReads<E, R>,
  input: DatabaseRolloutInput<E2, R2, E3, R3, E4, R4>,
): Effect.Effect<
  DatabaseRolloutSucceeded,
  E | E2 | E3 | E4 | DatabaseRolloutFailure | ServiceUnverifiable | DatabaseServiceUnsupported,
  R | R2 | R3 | R4
> =>
  Effect.gen(function* () {
    const { engine, databaseId, appName } = input;
    const timeout = input.timeout ?? DEFAULT_TIMEOUT;
    const query = (serviceId: string | undefined, neverDeployed: boolean): ServiceQuery => ({
      applicationId: databaseId,
      appName,
      ...workloadOf(engine),
      serviceId,
      neverDeployed,
    });
    const resolved = yield* reads.service(query(input.serviceId, input.neverDeployed === true));
    if (resolved._tag === "Unverifiable") {
      return yield* new ServiceUnverifiable({
        applicationId: databaseId,
        appName,
        reason: resolved.reason,
        withheld: "deploy",
        ...workloadOf(engine),
      });
    }
    const service = resolved._tag === "Found" ? resolved.service : undefined;
    if (service !== undefined && input.found !== undefined) yield* input.found(service);
    const refusal = service === undefined ? undefined : unsupportedService(service);
    if (refusal !== undefined) {
      return yield* new DatabaseServiceUnsupported({ engine, databaseId, reason: refusal });
    }
    // A found LibSQL service runs a task, so an empty listing is a failed
    // one; its old tasks would all look new.
    const needsTasks = service !== undefined && !raisesForceUpdate(engine);
    let listed = yield* reads.tasks(appName);
    for (
      let listing = 1;
      needsTasks && listed.length === 0 && listing < BASELINE_LISTINGS;
      listing++
    ) {
      yield* Effect.sleep(POLL_INTERVAL);
      listed = yield* reads.tasks(appName);
    }
    if (needsTasks && listed.length === 0) {
      return yield* new DatabaseServiceUnsupported({
        engine,
        databaseId,
        reason: "tasks-unlisted",
      });
    }
    const baseline: DatabaseBaseline = {
      forceUpdate: service?.forceUpdate ?? -1,
      ...(service === undefined ? {} : { serviceId: service.id }),
      taskIds: listed.map((task) => task.taskId),
      ...(service !== undefined &&
      !raisesForceUpdate(engine) &&
      runsTemplate(service, input.expected)
        ? { current: true }
        : {}),
    };
    if (input.admit !== undefined) yield* input.admit(service);

    const startedAt = yield* Clock.monotonicTimeNanos;
    const classified = yield* input.send.pipe(
      Effect.timeoutOption(timeout),
      Effect.map((answer): Classified<E2> => ({
        _tag: "Outcome",
        outcome: Option.isSome(answer) ? "answered" : "unknown",
      })),
      Effect.catch((error) => Effect.succeed(classify(engine, databaseId, error))),
    );
    if (classified._tag === "Fail") return yield* Effect.fail(classified.error);

    const policy: DatabasePolicy = {
      engine,
      databaseId,
      outcome: classified.outcome,
      baseline,
      expected: input.expected,
      startedAt,
      timeout,
      settle: input.settle ?? DEFAULT_SETTLE,
    };
    const specs = new Map<string, TaskSpec>();
    let memory = initialDatabaseMemory;
    while (true) {
      const [resolved, tasks] = yield* Effect.all([
        reads.service(query(memory.serviceId ?? baseline.serviceId, false)),
        reads.tasks(appName),
      ]);
      // A task's spec never changes, so each is read once; tasks listed
      // before the send are read only when they may be the new generation.
      for (const task of tasks) {
        if (
          specs.has(task.taskId) ||
          (baseline.current !== true && baseline.taskIds.includes(task.taskId))
        ) {
          continue;
        }
        const spec = yield* reads.taskSpec(task.taskId);
        if (spec !== undefined) specs.set(task.taskId, spec);
      }
      const observed =
        resolved._tag === "Found"
          ? resolved.service
          : resolved._tag === "Absent"
            ? ("absent" as const)
            : undefined;
      const now = yield* Clock.monotonicTimeNanos;
      const verdict = judgeDatabase({ service: observed, tasks, specs }, memory, policy, now);
      if (verdict._tag === "Succeeded") return verdict.result;
      if (verdict._tag === "Failed") return yield* verdict.error;
      memory = verdict.memory;
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });
