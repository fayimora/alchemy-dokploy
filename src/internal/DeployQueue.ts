import { Clock, Duration, Effect, Semaphore } from "effect";
import type { DeploymentRow, DeploymentStatus } from "../api/deployment.ts";
import type { RequestFailed } from "../api/errors.ts";

// Dokploy queues a deploy as a job with no id: the deploy request answers
// before the job starts, and the job makes its deployment row when it
// starts. This module finds and follows one deploy's job and row for any
// workload whose jobs name it in one `data` field. The job and row carry the
// title we send; a Git build overwrites the row's title right before its
// final status, so a row stays ours by id once it was seen with our title.
// What the deploy left running is the workload's to check once our row is
// `done`.

/** How often the waiter reads Dokploy. */
export const POLL_INTERVAL = Duration.seconds(1);

/** Polls in a row, at least this long apart overall, that see neither our job nor our row. */
const LOST_POLLS = 3;
const LOST_AFTER = Duration.seconds(3);

export const DEFAULT_QUEUE_TIMEOUT = Duration.minutes(5);
export const DEFAULT_TIMEOUT = Duration.minutes(10);
export const DEFAULT_SETTLE = Duration.seconds(10);
export const MAX_TIMEOUT = Duration.hours(1);
export const MAX_SETTLE = Duration.minutes(5);

/** The workload a deploy is for, and the job `data` field that names it. */
export interface DeploySubject {
  readonly field: "applicationId" | "composeId";
  readonly id: string;
}

/** A job in Dokploy's deploy queue, as far as the waiter reads it. */
export interface SubjectJob {
  readonly id: string;
  readonly data: {
    readonly applicationId?: string;
    readonly composeId?: string;
    readonly titleLog?: string;
  };
}

/** Whether a job deploys the subject. An application job never counts for a Compose, or the other way round. */
export const isSubjectJob = (subject: DeploySubject, job: SubjectJob) =>
  job.data[subject.field] === subject.id;

/** What the waiter reads from and sends to Dokploy for one subject. */
export interface QueueReads<E = never, R = never, J extends SubjectJob = SubjectJob> {
  /** The subject's deployment rows. */
  readonly rows: () => Effect.Effect<ReadonlyArray<DeploymentRow>, E, R>;
  /** Every job in the server's queue. */
  readonly queue: () => Effect.Effect<ReadonlyArray<J>, E, R>;
  /**
   * Send the deploy once. `unknown` means the request may have reached
   * Dokploy; the waiter then looks for the job as if it had been sent.
   */
  readonly send: (input: {
    readonly title: string;
    readonly description: string;
  }) => Effect.Effect<"sent" | "unknown", E, R>;
}

// A failure with one of these reasons is Dokploy's answer, so the deploy
// was not queued. Any other reason, such as a dropped connection or a 5xx,
// leaves it open whether the job was queued.
const REFUSED = new Set(["BadRequest", "NotFound", "Unauthorized", "Forbidden"]);

/** Whether a failed deploy request may still have queued the job. */
export const outcomeUnknown = (error: { readonly _tag: string }): error is RequestFailed =>
  error._tag === "Dokploy.RequestFailed" && !REFUSED.has((error as RequestFailed).reason);

const locks = new Map<string, Semaphore.Semaphore>();

/**
 * Run `self` holding the in-process lock of one subject on one Dokploy
 * instance. The lock is not reentrant: do not take it again inside `self`.
 */
export const withDeployLock =
  (origin: string, subject: DeploySubject) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const key = JSON.stringify([origin, subject.field, subject.id]);
      let lock = locks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(key, lock);
      }
      return lock.withPermits(1)(self);
    });

export const elapsed = (since: bigint, now: bigint) => Duration.nanos(now - since);

/** A positive duration no longer than the field allows, `fallback` when unset, or `undefined` when invalid. */
export const checkDuration = (
  field: "queueTimeout" | "timeout" | "settle",
  input: Duration.Input | undefined,
  fallback: Duration.Duration,
): Duration.Duration | undefined => {
  if (input === undefined) return fallback;
  const duration = Duration.fromInput(input);
  const max = field === "settle" ? MAX_SETTLE : MAX_TIMEOUT;
  return duration._tag === "Some" &&
    Duration.isPositive(duration.value) &&
    Duration.isLessThanOrEqualTo(duration.value, max)
    ? duration.value
    : undefined;
};

export type DrainResult =
  | {
      readonly _tag: "Drained";
      /** When the drain began, by the monotonic clock; the queue deadline counts from here. */
      readonly startedAt: bigint;
    }
  | { readonly _tag: "TimedOut"; readonly waited: Duration.Duration };

/**
 * Wait until no deploy job of the subject is queued or running and no row
 * of it is `running`. Run it before the first config write, inside
 * {@link withDeployLock}: a job queued before the writes could otherwise
 * finish after the baseline and pass for a competitor, or for us.
 */
export const drain = <E, R>(
  reads: Pick<QueueReads<E, R>, "rows" | "queue">,
  subject: DeploySubject,
  queueTimeout: Duration.Duration,
): Effect.Effect<DrainResult, E, R> =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.monotonicTimeNanos;
    while (true) {
      const [rows, jobs] = yield* Effect.all([reads.rows(), reads.queue()]);
      const busy =
        rows.some((row) => row.status === "running") ||
        jobs.some((job) => isSubjectJob(subject, job));
      if (!busy) return { _tag: "Drained", startedAt };
      const waited = elapsed(startedAt, yield* Clock.monotonicTimeNanos);
      if (Duration.isGreaterThanOrEqualTo(waited, queueTimeout))
        return { _tag: "TimedOut", waited };
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

/**
 * How a deploy is sent and how its job and row are told apart:
 *
 * - `Nonce`: the deploy carries the title `alchemy-<nonce>`, so our job and
 *   row are the ones with it.
 * - `Fixed`: Dokploy titles the job itself, as an upload's `Manual
 *   deployment`, so the title tells nothing apart. Our job and row are
 *   then the only fresh ones of the subject: a second job or row with the
 *   title, even one seen on another poll than the first, is ambiguous.
 */
export type SendPolicy =
  | { readonly _tag: "Nonce" }
  | { readonly _tag: "Fixed"; readonly title: string };

/** The fixed inputs of {@link attribute} and {@link progress}. */
export interface QueuePolicy {
  readonly subject: DeploySubject;
  readonly title: string;
  /** The title is Dokploy's, not ours: see {@link SendPolicy}. */
  readonly fixedTitle?: boolean;
  /** Rows listed before the deploy was sent, none of them `running`. */
  readonly rowIds: ReadonlyArray<string>;
  /** When the drain began, by the monotonic clock. */
  readonly drainStartedAt: bigint;
  readonly queueTimeout: Duration.Duration;
  /** From our row's first listing until the verdict. */
  readonly timeout: Duration.Duration;
}

/** What the correlation carries from one poll to the next. Times are monotonic nanoseconds. */
export interface QueueMemory {
  /** Our row, once it was seen with our title; Git builds change the title before they end. */
  readonly ownRowId: string | undefined;
  readonly rowSeenAt: bigint | undefined;
  /** Consecutive polls that saw neither our job nor our row, and when the first was. */
  readonly missing: { readonly polls: number; readonly since: bigint } | undefined;
  readonly competitorRows: ReadonlyArray<string>;
  readonly competitorJobs: ReadonlyArray<string>;
  /** Every job with our fixed title seen so far, on any poll. */
  readonly ownJobs?: ReadonlyArray<string>;
}

export const initialQueueMemory = (competitorJobs: ReadonlyArray<string> = []): QueueMemory => ({
  ownRowId: undefined,
  rowSeenAt: undefined,
  missing: undefined,
  competitorRows: [],
  competitorJobs,
});

export type QueuePhase = "queued" | "running" | "verifying";
export type QueueAmbiguity = "competing-deploy" | "duplicate-title" | "unattributed";

/** Why the correlation ended without our row being `done`. Each workload maps these to its own errors. */
export type QueueVerdict =
  | { readonly _tag: "Lost" }
  | {
      readonly _tag: "Ambiguous";
      readonly cause: QueueAmbiguity;
      readonly row: DeploymentRow | undefined;
      readonly competitorRows: ReadonlyArray<string>;
      readonly competitorJobs: ReadonlyArray<string>;
    }
  | {
      readonly _tag: "TimedOut";
      readonly phase: QueuePhase;
      readonly deploymentId: string | undefined;
      readonly waited: Duration.Duration;
    }
  | {
      readonly _tag: "RowFailed";
      readonly status: Extract<DeploymentStatus, "error" | "cancelled">;
      readonly row: DeploymentRow;
    };

/** One poll's queue and rows, told apart into ours and competitors'. */
export interface Attributed {
  readonly _tag: "Attributed";
  /** Our row, when it is listed. */
  readonly own: DeploymentRow | undefined;
  /** Whether our job is queued or running. */
  readonly jobListed: boolean;
  readonly competitorRows: ReadonlyArray<string>;
  readonly competitorJobs: ReadonlyArray<string>;
  /** Every job with our fixed title seen so far, for a {@link SendPolicy} `Fixed` title. */
  readonly ownJobs?: ReadonlyArray<string>;
}

const union = (known: ReadonlyArray<string>, seen: ReadonlyArray<string>) =>
  seen.every((id) => known.includes(id)) ? known : [...new Set([...known, ...seen])];

/**
 * Tell one poll's rows and jobs apart. Pure.
 *
 * Our row is the one not in the baseline whose title is our nonce, and
 * stays ours by id once seen; our job is the subject's queued one with that
 * title. Two of either are ambiguous. Any other job of the subject, or row
 * not in the baseline, is a competitor, and stays one.
 */
export const attribute = (
  observation: {
    readonly rows: ReadonlyArray<DeploymentRow>;
    readonly jobs: ReadonlyArray<SubjectJob>;
  },
  memory: QueueMemory,
  policy: QueuePolicy,
): Attributed | Extract<QueueVerdict, { readonly _tag: "Ambiguous" }> => {
  const { subject, title } = policy;
  const subjectJobs = observation.jobs.filter((job) => isSubjectJob(subject, job));
  const ownJobs = subjectJobs.filter((job) => job.data.titleLog === title);
  const fresh = observation.rows.filter((row) => !policy.rowIds.includes(row.deploymentId));
  const isOwn = (row: DeploymentRow) => row.deploymentId === memory.ownRowId || row.title === title;
  const ownRows = fresh.filter(isOwn);
  const competitorRows = union(
    memory.competitorRows,
    fresh.filter((row) => !isOwn(row)).map((row) => row.deploymentId),
  );
  const competitorJobs = union(
    memory.competitorJobs,
    subjectJobs.filter((job) => job.data.titleLog !== title).map((job) => job.id),
  );
  // Two jobs with a title Dokploy gives every upload may each be seen on
  // one poll only, so the ids are remembered across polls.
  const seenJobs =
    policy.fixedTitle === true
      ? union(
          memory.ownJobs ?? [],
          ownJobs.map((job) => job.id),
        )
      : undefined;
  // The same holds for rows: once one was ours, another fresh row with the
  // title is another upload's, even when the first is no longer listed.
  const replaced =
    policy.fixedTitle === true &&
    memory.ownRowId !== undefined &&
    ownRows.some((row) => row.deploymentId !== memory.ownRowId);
  if (ownRows.length > 1 || ownJobs.length > 1 || (seenJobs?.length ?? 0) > 1 || replaced) {
    return {
      _tag: "Ambiguous",
      cause: "duplicate-title",
      row: undefined,
      competitorRows,
      competitorJobs,
    };
  }
  return {
    _tag: "Attributed",
    own: ownRows[0],
    jobListed: ownJobs.length > 0,
    competitorRows,
    competitorJobs,
    ...(seenJobs === undefined ? {} : { ownJobs: seenJobs }),
  };
};

/** Our row is `done` and no competitor was seen; the workload checks what runs. */
export interface RowDone {
  readonly _tag: "RowDone";
  readonly row: DeploymentRow;
  /** Carries `rowSeenAt`, so the verifying deadline counts from the row's first listing. */
  readonly memory: QueueMemory;
}

/**
 * Follow our job and row one step. Pure: `now` is the monotonic clock in
 * nanoseconds.
 *
 * - Neither our job nor our row on three polls in a row, three seconds or
 *   more apart overall, means Dokploy dropped the job, or, when another
 *   row appeared, that ours cannot be told apart.
 * - Until our row is listed, the queue deadline counts from the drain;
 *   from its first listing, the running deadline counts.
 * - Once our row is final, a competitor makes the result ambiguous, so our
 *   own job is never still in flight when we return.
 */
export const progress = (
  attributed: Attributed,
  memory: QueueMemory,
  policy: QueuePolicy,
  now: bigint,
): QueueVerdict | RowDone | { readonly _tag: "Waiting"; readonly memory: QueueMemory } => {
  const { own, competitorRows, competitorJobs } = attributed;
  let next: QueueMemory = {
    ...memory,
    ownRowId: own?.deploymentId ?? memory.ownRowId,
    competitorRows,
    competitorJobs,
    ...(attributed.ownJobs === undefined ? {} : { ownJobs: attributed.ownJobs }),
  };
  if (own === undefined && !attributed.jobListed) {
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
        ? {
            _tag: "Ambiguous",
            cause: "unattributed",
            row: undefined,
            competitorRows,
            competitorJobs,
          }
        : { _tag: "Lost" };
    }
    next = { ...next, missing };
  } else {
    next = { ...next, missing: undefined };
  }

  if (own === undefined) {
    const waited = elapsed(policy.drainStartedAt, now);
    if (Duration.isGreaterThanOrEqualTo(waited, policy.queueTimeout)) {
      return { _tag: "TimedOut", phase: "queued", deploymentId: undefined, waited };
    }
    return { _tag: "Waiting", memory: next };
  }

  next = { ...next, rowSeenAt: memory.rowSeenAt ?? now };
  if (own.status === "running") {
    return overdue("running", own, next, policy, now) ?? { _tag: "Waiting", memory: next };
  }
  if (competitorRows.length > 0 || competitorJobs.length > 0) {
    return {
      _tag: "Ambiguous",
      cause: "competing-deploy",
      row: own,
      competitorRows,
      competitorJobs,
    };
  }
  if (own.status === "error" || own.status === "cancelled") {
    return { _tag: "RowFailed", status: own.status, row: own };
  }
  return { _tag: "RowDone", row: own, memory: next };
};

/** The running or verifying deadline, counted from our row's first listing, when it has passed. */
export const overdue = (
  phase: "running" | "verifying",
  row: DeploymentRow,
  memory: QueueMemory,
  policy: QueuePolicy,
  now: bigint,
): Extract<QueueVerdict, { readonly _tag: "TimedOut" }> | undefined => {
  const waited = elapsed(memory.rowSeenAt ?? now, now);
  return Duration.isGreaterThanOrEqualTo(waited, policy.timeout)
    ? { _tag: "TimedOut", phase, deploymentId: row.deploymentId, waited }
    : undefined;
};

/** One step of a workload's waiter. */
export type Step<M, A, F> =
  | { readonly _tag: "Continue"; readonly memory: M }
  | { readonly _tag: "Succeeded"; readonly result: A }
  | { readonly _tag: "Failed"; readonly error: F };

/** What {@link runRollout} knows once the deploy is sent. */
export interface Sent<B> {
  readonly title: string;
  /** Rows listed before the send, none of them `running`. */
  readonly rowIds: ReadonlyArray<string>;
  /** Jobs of the subject queued before the send, all competitors. */
  readonly competitorJobs: ReadonlyArray<string>;
  /** The workload's own baseline. */
  readonly baseline: B;
}

/** How a workload follows its deploy once it is sent. */
export interface Watch<J, O, M, A, F, E, R> {
  readonly memory: M;
  /** The workload's reads for one poll, after the rows and the queue. */
  readonly poll: (memory: M) => Effect.Effect<O, E, R>;
  readonly judge: (
    queue: {
      readonly rows: ReadonlyArray<DeploymentRow>;
      readonly jobs: ReadonlyArray<J>;
    },
    workload: O,
    memory: M,
    now: bigint,
  ) => Step<M, A, F>;
}

const nonce = Effect.sync(() => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

/**
 * Deploy once and poll until the workload's verdict. Call it inside
 * {@link withDeployLock}, after {@link drain} and the config writes. It
 * reads the rows, the queue and then the workload's `baseline`, runs
 * `checkBaseline` on them and then `afterBaseline`, sends once with the
 * title the {@link SendPolicy} gives, `alchemy-<nonce>` by default, and
 * the description `alchemy-dokploy <logicalId>`, then reads the rows, the
 * queue and the workload's poll once a second until `judge` ends it. A
 * failing check sends nothing. The deploy is never sent twice.
 */
export const runRollout = <J extends SubjectJob, B, O, M, A, F, E, R>(
  reads: QueueReads<E, R, J>,
  input: {
    readonly subject: DeploySubject;
    readonly logicalId: string;
    readonly baseline: Effect.Effect<B, E, R>;
    readonly send?: SendPolicy;
    readonly checkBaseline?: (seen: {
      readonly rows: ReadonlyArray<DeploymentRow>;
      readonly jobs: ReadonlyArray<J>;
      readonly baseline: B;
    }) => Effect.Effect<void, E, R>;
    readonly afterBaseline?: Effect.Effect<void, E, R>;
    readonly start: (sent: Sent<B>) => Watch<J, O, M, A, F, E, R>;
  },
): Effect.Effect<A, E | F, R> =>
  Effect.gen(function* () {
    const [rows, jobs, baseline] = yield* Effect.all([reads.rows(), reads.queue(), input.baseline]);
    if (input.checkBaseline !== undefined) yield* input.checkBaseline({ rows, jobs, baseline });
    // The drain left nothing queued or running, so a job or a running row
    // seen now came from another writer during our config writes.
    const rowIds = rows.filter((row) => row.status !== "running").map((row) => row.deploymentId);
    const competitorJobs = jobs
      .filter((job) => isSubjectJob(input.subject, job))
      .map((job) => job.id);
    if (input.afterBaseline !== undefined) yield* input.afterBaseline;

    const title = input.send?._tag === "Fixed" ? input.send.title : `alchemy-${yield* nonce}`;
    yield* reads.send({ title, description: `alchemy-dokploy ${input.logicalId}` });

    const watch = input.start({ title, rowIds, competitorJobs, baseline });
    let memory = watch.memory;
    while (true) {
      const [rows, jobs] = yield* Effect.all([reads.rows(), reads.queue()]);
      const workload = yield* watch.poll(memory);
      const now = yield* Clock.monotonicTimeNanos;
      const step = watch.judge({ rows, jobs }, workload, memory, now);
      if (step._tag === "Succeeded") return step.result;
      if (step._tag === "Failed") return yield* Effect.fail(step.error);
      memory = step.memory;
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });
