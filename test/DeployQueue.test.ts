import { describe, expect, it } from "@effect/vitest";
import { Clock, Deferred, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { DeploymentRow } from "../src/api/deployment.ts";
import {
  attribute,
  drain,
  initialQueueMemory,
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
  type SubjectJob,
} from "../src/internal/DeployQueue.ts";

// A Compose-shaped workload: its jobs name it in `data.composeId`, as
// `compose.deploy` queues them, and a Git build overwrites its row's title
// when it ends. An application job may carry the same id string.

const COMPOSE = "compose-1";
const SUBJECT: DeploySubject = { field: "composeId", id: COMPOSE };
const TITLE = "alchemy-0123456789abcdef";
const OTHER = "alchemy-test-other";
const STARTED = Date.parse("2026-11-30T02:26:37.510Z");
const SECOND = 1_000_000_000n;

const row = (
  deploymentId: string,
  title: string,
  status: DeploymentRow["status"],
): DeploymentRow => ({
  deploymentId,
  title,
  status,
  createdAt: STARTED,
  startedAt: STARTED,
  finishedAt: status === "running" ? null : STARTED + 1000,
  hasErrorMessage: false,
  commit: undefined,
});

const composeJob = (id: string, title: string): SubjectJob => ({
  id,
  data: { composeId: COMPOSE, titleLog: title },
});

const applicationJob = (id: string, title: string): SubjectJob => ({
  id,
  data: { applicationId: COMPOSE, titleLog: title },
});

const policy = (change: Partial<QueuePolicy> = {}): QueuePolicy => ({
  subject: SUBJECT,
  title: TITLE,
  rowIds: ["old"],
  drainStartedAt: 0n,
  queueTimeout: Duration.minutes(5),
  timeout: Duration.minutes(10),
  ...change,
});

interface Poll {
  readonly rows?: ReadonlyArray<DeploymentRow>;
  readonly jobs?: ReadonlyArray<SubjectJob>;
}

type Outcome = ReturnType<typeof progress> | QueueVerdict;

/** Attribute and progress a run of polls one second apart, from `start` seconds; return every outcome. */
const followAll = (
  polls: ReadonlyArray<Poll>,
  options: {
    readonly policy?: QueuePolicy;
    readonly memory?: QueueMemory;
    readonly start?: number;
  } = {},
): ReadonlyArray<Outcome> => {
  const outcomes: Array<Outcome> = [];
  let memory = options.memory ?? initialQueueMemory();
  let stopped = false;
  polls.forEach((poll, index) => {
    if (stopped) return;
    const now = BigInt((options.start ?? 1) + index) * SECOND;
    const thePolicy = options.policy ?? policy();
    const attributed = attribute(
      { rows: poll.rows ?? [], jobs: poll.jobs ?? [] },
      memory,
      thePolicy,
    );
    const outcome =
      attributed._tag === "Attributed" ? progress(attributed, memory, thePolicy, now) : attributed;
    outcomes.push(outcome);
    if (outcome._tag === "Waiting" || outcome._tag === "RowDone") memory = outcome.memory;
    else stopped = true;
  });
  return outcomes;
};

/** Seconds waited, for a timed-out outcome. */
const waitedSeconds = (outcome: unknown) =>
  Duration.toSeconds((outcome as { readonly waited: Duration.Duration }).waited);

const last = (outcomes: ReadonlyArray<Outcome>) => outcomes[outcomes.length - 1]!;

const repeat = <A>(count: number, item: A): ReadonlyArray<A> =>
  Array.from({ length: count }, () => item);

describe("attribute", () => {
  it("finds our job and row by the Compose id and title", () => {
    const attributed = attribute(
      { rows: [row("d1", TITLE, "running")], jobs: [composeJob("j1", TITLE)] },
      initialQueueMemory(),
      policy(),
    );
    expect(attributed).toMatchObject({
      _tag: "Attributed",
      own: { deploymentId: "d1" },
      jobListed: true,
      competitorRows: [],
      competitorJobs: [],
    });
  });

  it("ignores an application job that carries the Compose's id string", () => {
    const attributed = attribute(
      { rows: [], jobs: [applicationJob("j1", TITLE), applicationJob("j2", OTHER)] },
      initialQueueMemory(),
      policy(),
    );
    expect(attributed).toMatchObject({ jobListed: false, competitorJobs: [] });
  });

  it("counts another Compose job and any fresh row with another title as competitors", () => {
    const attributed = attribute(
      {
        rows: [row("old", OTHER, "done"), row("d2", OTHER, "running")],
        jobs: [composeJob("j2", OTHER)],
      },
      initialQueueMemory(),
      policy(),
    );
    expect(attributed).toMatchObject({ competitorRows: ["d2"], competitorJobs: ["j2"] });
  });

  it.each([
    ["rows", { rows: [row("d1", TITLE, "running"), row("d2", TITLE, "running")] }],
    ["jobs", { jobs: [composeJob("j1", TITLE), composeJob("j2", TITLE)] }],
  ])("calls two %s with our title ambiguous", (_name, poll: Poll) => {
    expect(last(followAll([poll]))).toMatchObject({
      _tag: "Ambiguous",
      cause: "duplicate-title",
      row: undefined,
    });
  });
});

describe("attribute with a fixed title", () => {
  // An upload's job and row are titled `Manual deployment` by Dokploy.
  const MANUAL = "Manual deployment";
  const fixed = policy({ title: MANUAL, fixedTitle: true });

  it("follows the one job into its row and on to done", () => {
    const outcomes = followAll(
      [
        { jobs: [composeJob("j1", MANUAL)] },
        { rows: [row("d1", MANUAL, "running")], jobs: [composeJob("j1", MANUAL)] },
        { rows: [row("d1", MANUAL, "done")] },
      ],
      { policy: fixed },
    );
    expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Waiting", "Waiting", "RowDone"]);
  });

  it("calls two jobs ambiguous when each is seen on one poll only", () => {
    const polls = [{ jobs: [composeJob("j1", MANUAL)] }, { jobs: [composeJob("j2", MANUAL)] }];
    expect(last(followAll(polls, { policy: fixed }))).toMatchObject({
      _tag: "Ambiguous",
      cause: "duplicate-title",
    });
    // A nonce title is unique, so it keeps its per-poll rule.
    expect(last(followAll(polls, { policy: policy({ title: MANUAL }) }))._tag).toBe("Waiting");
  });

  it("calls a second row with the title ambiguous once the first is no longer listed", () => {
    const polls = [{ rows: [row("d1", MANUAL, "running")] }, { rows: [row("d2", MANUAL, "done")] }];
    expect(last(followAll(polls, { policy: fixed }))).toMatchObject({
      _tag: "Ambiguous",
      cause: "duplicate-title",
    });
    // A nonce row stays ours by id, and the rule per poll is unchanged.
    expect(last(followAll(polls, { policy: policy({ title: MANUAL }) }))._tag).toBe("RowDone");
  });

  it("calls two fresh rows with the title ambiguous, though both built", () => {
    const outcome = last(
      followAll(
        [
          { rows: [row("d1", MANUAL, "done")] },
          { rows: [row("d1", MANUAL, "done"), row("d2", MANUAL, "done")] },
        ],
        { policy: fixed },
      ),
    );
    expect(outcome).toMatchObject({ _tag: "Ambiguous", cause: "duplicate-title" });
  });
});

describe("progress", () => {
  it("follows our job into a running row and on to done", () => {
    const outcomes = followAll([
      { jobs: [composeJob("j1", TITLE)] },
      { rows: [row("d1", TITLE, "running")], jobs: [composeJob("j1", TITLE)] },
      { rows: [row("d1", TITLE, "done")] },
    ]);
    expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Waiting", "Waiting", "RowDone"]);
    expect(last(outcomes)).toMatchObject({
      row: { deploymentId: "d1" },
      memory: { ownRowId: "d1", rowSeenAt: 2n * SECOND, missing: undefined },
    });
  });

  it("keeps a row ours by id after a Git build overwrites its title", () => {
    const outcome = last(
      followAll([
        { rows: [row("d1", TITLE, "running")], jobs: [composeJob("j1", TITLE)] },
        { rows: [row("d1", "Deploy commit abc", "done")] },
      ]),
    );
    expect(outcome).toMatchObject({ _tag: "RowDone", row: { deploymentId: "d1" } });
  });

  it("calls a job lost when neither it nor a row is seen three times over three seconds", () => {
    const outcomes = followAll(repeat(4, {}));
    expect(outcomes.map((outcome) => outcome._tag)).toEqual([
      "Waiting",
      "Waiting",
      "Waiting",
      "Lost",
    ]);
  });

  it("does not call a job lost on three polls closer together than three seconds", () => {
    let memory = initialQueueMemory();
    for (const now of [SECOND, SECOND + 1n, SECOND + 2n]) {
      const attributed = attribute({ rows: [], jobs: [] }, memory, policy());
      if (attributed._tag !== "Attributed") throw new Error("not attributed");
      const outcome = progress(attributed, memory, policy(), now);
      expect(outcome._tag).toBe("Waiting");
      if (outcome._tag === "Waiting") memory = outcome.memory;
    }
  });

  it("calls a row first seen with its title already overwritten unattributed", () => {
    const outcome = last(followAll(repeat(4, { rows: [row("d1", "Deploy commit abc", "done")] })));
    expect(outcome).toMatchObject({
      _tag: "Ambiguous",
      cause: "unattributed",
      competitorRows: ["d1"],
    });
  });

  it("reports a competing Compose job once our row is done, even after it left the queue", () => {
    const outcome = last(
      followAll([
        { rows: [row("d1", TITLE, "running")], jobs: [composeJob("j9", OTHER)] },
        { rows: [row("d1", TITLE, "done")] },
      ]),
    );
    expect(outcome).toMatchObject({
      _tag: "Ambiguous",
      cause: "competing-deploy",
      row: { deploymentId: "d1", status: "done" },
      competitorJobs: ["j9"],
    });
  });

  it("reports a job queued before the send as a competitor", () => {
    const outcome = last(
      followAll([{ rows: [row("d1", TITLE, "done")] }], { memory: initialQueueMemory(["j0"]) }),
    );
    expect(outcome).toMatchObject({ _tag: "Ambiguous", competitorJobs: ["j0"] });
  });

  it("does not let an application job with the same id string compete", () => {
    const outcome = last(
      followAll([
        { rows: [row("d1", TITLE, "running")], jobs: [applicationJob("a1", OTHER)] },
        { rows: [row("d1", TITLE, "done")], jobs: [applicationJob("a1", OTHER)] },
      ]),
    );
    expect(outcome._tag).toBe("RowDone");
  });

  it.each(["error", "cancelled"] as const)("fails a row that ends %s", (status) => {
    expect(last(followAll([{ rows: [row("d1", TITLE, status)] }]))).toMatchObject({
      _tag: "RowFailed",
      status,
      row: { deploymentId: "d1" },
    });
  });

  it("times out while queued, counting from the drain", () => {
    const outcome = last(
      followAll([{ jobs: [composeJob("j1", TITLE)] }], {
        policy: policy({ queueTimeout: Duration.seconds(30) }),
        start: 30,
      }),
    );
    expect(outcome).toMatchObject({
      _tag: "TimedOut",
      phase: "queued",
      deploymentId: undefined,
    });
    expect(waitedSeconds(outcome)).toBe(30);
  });

  it("times out while running, counting from the row's first listing", () => {
    const running = { rows: [row("d1", TITLE, "running")] };
    const outcomes = followAll(repeat(11, running), {
      policy: policy({ timeout: Duration.seconds(10) }),
      start: 100,
    });
    expect(outcomes).toHaveLength(11);
    expect(last(outcomes)).toMatchObject({
      _tag: "TimedOut",
      phase: "running",
      deploymentId: "d1",
    });
    expect(waitedSeconds(last(outcomes))).toBe(10);
  });

  it("gives the verifying deadline from the row's first listing", () => {
    const thePolicy = policy({ timeout: Duration.seconds(10) });
    const done = last(followAll([{ rows: [row("d1", TITLE, "done")] }], { policy: thePolicy }));
    if (done._tag !== "RowDone") throw new Error("not done");
    expect(overdue("verifying", done.row, done.memory, thePolicy, 10n * SECOND)).toBeUndefined();
    const late = overdue("verifying", done.row, done.memory, thePolicy, 11n * SECOND);
    expect(late).toMatchObject({ _tag: "TimedOut", phase: "verifying", deploymentId: "d1" });
    expect(waitedSeconds(late)).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// The loop, under the test clock, against a scripted Compose.

interface Frame {
  readonly rows?: ReadonlyArray<DeploymentRow>;
  readonly jobs?: ReadonlyArray<SubjectJob>;
  /** Whether the workload's own check passes. */
  readonly ready?: boolean;
}

/**
 * Reads that answer from `world`, given the title sent so far, the seconds
 * since it was sent and how many reads came before.
 */
const scripted = (
  world: (title: string | undefined, sentAt: number | undefined, before: number) => Frame,
) => {
  let start: number | undefined;
  let title: string | undefined;
  let sentAt: number | undefined;
  const sends: Array<{ readonly title: string; readonly description: string }> = [];
  const calls: Array<string> = [];
  const now = Effect.map(Clock.currentTimeMillis, (ms) => {
    start ??= ms;
    return (ms - start) / 1000;
  });
  const frame = (call: string) =>
    Effect.map(now, (at) => {
      const before = calls.length;
      calls.push(call);
      return world(title, sentAt === undefined ? undefined : at - sentAt, before);
    });
  const reads: QueueReads = {
    rows: () => Effect.map(frame("rows"), (f) => f.rows ?? []),
    queue: () => Effect.map(frame("queue"), (f) => f.jobs ?? []),
    send: (input) =>
      Effect.map(now, (at) => {
        calls.push("send");
        title = input.title;
        sentAt = at;
        sends.push(input);
        return "sent" as const;
      }),
  };
  const ready = Effect.map(frame("workload"), (f) => f.ready === true);
  const baseline = Effect.as(frame("workload"), "workload baseline");
  return { reads, sends, calls, ready, baseline };
};

/** A Compose deploy queued for a second, running for a second, whose row a Git build then renames. */
const composeWorld = (title: string | undefined, sent: number | undefined): Frame => {
  if (title === undefined || sent === undefined) return {};
  if (sent < 1) return { jobs: [composeJob("j1", title)] };
  if (sent < 2) return { rows: [row("d1", title, "running")], jobs: [composeJob("j1", title)] };
  return { rows: [row("d1", "Deploy commit abc", "done")], ready: true };
};

/** Drain, then roll out with a workload that succeeds once its check passes after our row is done. */
const run = (
  script: ReturnType<typeof scripted>,
  options: {
    readonly afterBaseline?: Effect.Effect<void>;
    readonly send?: SendPolicy;
    readonly checkBaseline?: () => Effect.Effect<void, QueueVerdict>;
  } = {},
) =>
  Effect.gen(function* () {
    const { reads, ready, baseline } = script;
    const rollout = Effect.gen(function* () {
      const drained = yield* drain(reads, SUBJECT, Duration.minutes(5));
      if (drained._tag === "TimedOut") return yield* Effect.fail(drained);
      return yield* runRollout<
        SubjectJob,
        string,
        boolean,
        QueueMemory,
        string,
        QueueVerdict | { readonly _tag: "TimedOut"; readonly waited: Duration.Duration },
        QueueVerdict,
        never
      >(reads, {
        subject: SUBJECT,
        logicalId: "Stack",
        baseline,
        ...options,
        start: (sent) => {
          const thePolicy = policy({
            title: sent.title,
            fixedTitle: options.send?._tag === "Fixed",
            rowIds: sent.rowIds,
            drainStartedAt: drained.startedAt,
          });
          return {
            memory: initialQueueMemory(sent.competitorJobs),
            poll: () => ready,
            judge: (queue, isReady, memory, now) => {
              const attributed = attribute(queue, memory, thePolicy);
              if (attributed._tag !== "Attributed") return { _tag: "Failed", error: attributed };
              const step = progress(attributed, memory, thePolicy, now);
              if (step._tag === "Waiting") return { _tag: "Continue", memory: step.memory };
              if (step._tag !== "RowDone") return { _tag: "Failed", error: step };
              return isReady
                ? { _tag: "Succeeded", result: `${step.row.deploymentId} ${sent.baseline}` }
                : { _tag: "Continue", memory: step.memory };
            },
          };
        },
      });
    });
    const fiber = yield* Effect.forkChild(Effect.exit(rollout));
    yield* TestClock.adjust("2 hours");
    return yield* Fiber.join(fiber);
  });

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    : undefined;

describe("runRollout", () => {
  it.effect("sends once with a nonce title and follows the Compose row past its rename", () =>
    Effect.gen(function* () {
      const script = scripted(composeWorld);
      const exit = yield* run(script);
      expect(exit).toEqual(Exit.succeed("d1 workload baseline"));
      expect(script.sends).toHaveLength(1);
      expect(script.sends[0]?.title).toMatch(/^alchemy-[0-9a-f]{16}$/);
      expect(script.sends[0]?.description).toBe("alchemy-dokploy Stack");
      // The drain, then the baseline: rows, queue, the workload's reads; then the send.
      expect(script.calls.slice(0, 6)).toEqual([
        "rows",
        "queue",
        "rows",
        "queue",
        "workload",
        "send",
      ]);
      expect(script.calls.slice(6, 9)).toEqual(["rows", "queue", "workload"]);
    }),
  );

  it.effect("drains a Compose job first and ignores an application job with the same id", () =>
    Effect.gen(function* () {
      let drained = false;
      const script = scripted((title, sent) => {
        if (title !== undefined) return composeWorld(title, sent);
        if (!drained) {
          drained = true;
          return { jobs: [composeJob("j0", OTHER)] };
        }
        return { jobs: [applicationJob("a1", OTHER)] };
      });
      const exit = yield* run(script);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(script.calls.slice(0, 4)).toEqual(["rows", "queue", "rows", "queue"]);
    }),
  );

  it.effect("times the drain out while a Compose job stays queued", () =>
    Effect.gen(function* () {
      const script = scripted((title) =>
        title === undefined ? { rows: [row("d0", OTHER, "running")] } : {},
      );
      const exit = yield* run(script);
      expect(failureOf(exit)).toMatchObject({ _tag: "TimedOut" });
      expect(waitedSeconds(failureOf(exit))).toBe(300);
      expect(script.sends).toHaveLength(0);
    }),
  );

  it.effect("reports a job or a running row seen at the baseline as a competitor", () =>
    Effect.gen(function* () {
      // The drain's two reads see nothing; the baseline's see another deploy.
      const script = scripted((title, sent, before) => {
        if (title === undefined) {
          return before < 2
            ? {}
            : { rows: [row("d0", OTHER, "running")], jobs: [composeJob("j0", OTHER)] };
        }
        const frame = composeWorld(title, sent);
        return { ...frame, rows: [...(frame.rows ?? []), row("d0", OTHER, "done")] };
      });
      const exit = yield* run(script);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Ambiguous",
        cause: "competing-deploy",
        competitorRows: ["d0"],
        competitorJobs: ["j0"],
      });
      expect(script.sends).toHaveLength(1);
    }),
  );

  it.effect("runs afterBaseline between the baseline and the send", () =>
    Effect.gen(function* () {
      const script = scripted(composeWorld);
      yield* run(script, { afterBaseline: Effect.sync(() => script.calls.push("after")) });
      expect(script.calls.slice(2, 7)).toEqual(["rows", "queue", "workload", "after", "send"]);
    }),
  );

  it.effect("sends once with the fixed title Dokploy gives the job", () =>
    Effect.gen(function* () {
      const script = scripted(composeWorld);
      const exit = yield* run(script, { send: { _tag: "Fixed", title: "Manual deployment" } });
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(script.sends).toEqual([
        { title: "Manual deployment", description: "alchemy-dokploy Stack" },
      ]);
    }),
  );

  it.effect("checks the baseline before the send and sends nothing when it fails", () =>
    Effect.gen(function* () {
      const script = scripted(composeWorld);
      const exit = yield* run(script, {
        checkBaseline: () =>
          Effect.suspend(() => {
            script.calls.push("check");
            return Effect.fail({ _tag: "Lost" } as const);
          }),
      });
      expect(failureOf(exit)).toEqual({ _tag: "Lost" });
      expect(script.calls.slice(2)).toEqual(["rows", "queue", "workload", "check"]);
      expect(script.sends).toHaveLength(0);
    }),
  );

  it.effect("ends with the workload's failure, after one send", () =>
    Effect.gen(function* () {
      const script = scripted((title, sent) =>
        title === undefined || sent === undefined ? {} : { rows: [row("d1", title, "error")] },
      );
      const exit = yield* run(script);
      expect(failureOf(exit)).toMatchObject({ _tag: "RowFailed", status: "error" });
      expect(script.sends).toHaveLength(1);
    }),
  );
});

describe("withDeployLock", () => {
  it.effect("runs one holder per subject at a time, keyed by the id field too", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const order: Array<string> = [];
      const hold = (name: string, subject: DeploySubject) =>
        Effect.gen(function* () {
          order.push(`${name} in`);
          if (name === "first") yield* Deferred.await(release);
          order.push(`${name} out`);
        }).pipe(withDeployLock("https://a", subject));
      const first = yield* Effect.forkChild(hold("first", SUBJECT));
      yield* Effect.yieldNow;
      const second = yield* Effect.forkChild(hold("second", SUBJECT));
      const application = yield* Effect.forkChild(
        hold("application", { field: "applicationId", id: COMPOSE }),
      );
      yield* Fiber.join(application);
      yield* Effect.yieldNow;
      expect(order).toEqual(["first in", "application in", "application out"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(order.slice(3)).toEqual(["first out", "second in", "second out"]);
    }),
  );
});
