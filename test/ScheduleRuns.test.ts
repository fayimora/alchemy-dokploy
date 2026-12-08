import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { awaitNewRun, awaitReading, awaitRunFinal, type Run } from "./live/remote/scheduleRuns.ts";

// The waits of the remote live test of a schedule, driven with fixed
// answers in place of Dokploy's list of runs and the served ticks file.

const POLLING = { tries: 5, every: "0 millis" } as const;

/** An effect that answers each read with the next of `answers`, then the last one again. */
const answering = <A>(answers: ReadonlyArray<A>) => {
  let reads = 0;
  const effect = Effect.sync(() => answers[Math.min(reads++, answers.length - 1)]!);
  return { effect, reads: () => reads };
};

const run = (deploymentId: string, status: string): Run => ({ deploymentId, status });

describe("the runs of a schedule", () => {
  it.live("captures the oldest run not seen before", () =>
    Effect.gen(function* () {
      const runs = answering<ReadonlyArray<Run>>([
        [],
        [run("second", "running"), run("first", "running"), run("old", "done")],
      ]);
      expect(yield* awaitNewRun(runs.effect, new Set(["old"]), POLLING)).toBe("first");
      expect(runs.reads()).toBe(2);
    }),
  );

  it.live("waits for its own run while an earlier one already failed", () =>
    Effect.gen(function* () {
      const runs = answering<ReadonlyArray<Run>>([
        [run("tick", "running"), run("earlier", "error")],
        [run("later", "running"), run("tick", "running"), run("earlier", "error")],
        [run("later", "error"), run("tick", "done"), run("earlier", "error")],
      ]);
      expect(yield* awaitRunFinal(runs.effect, "tick", POLLING)).toBe("done");
      expect(runs.reads()).toBe(3);
    }),
  );

  it.live("reads its own failure while a later run is done", () =>
    Effect.gen(function* () {
      const runs = answering<ReadonlyArray<Run>>([
        [run("later", "done"), run("tick", "running")],
        [run("later", "done"), run("tick", "error")],
      ]);
      expect(yield* awaitRunFinal(runs.effect, "tick", POLLING)).toBe("error");
    }),
  );

  it.live("fails when its run never ends, or is never listed", () =>
    Effect.gen(function* () {
      const running = answering<ReadonlyArray<Run>>([
        [run("later", "done"), run("tick", "running")],
      ]);
      expect(
        Exit.isFailure(yield* Effect.exit(awaitRunFinal(running.effect, "tick", POLLING))),
      ).toBe(true);
      const unlisted = answering<ReadonlyArray<Run>>([[run("other", "done")]]);
      expect(
        Exit.isFailure(yield* Effect.exit(awaitRunFinal(unlisted.effect, "tick", POLLING))),
      ).toBe(true);
      const none = answering<ReadonlyArray<Run>>([[run("old", "done")]]);
      expect(
        Exit.isFailure(yield* Effect.exit(awaitNewRun(none.effect, new Set(["old"]), POLLING))),
      ).toBe(true);
    }),
  );
});

describe("the readings of the ticks file", () => {
  it.live("never counts a failed request or a missing file as a reading", () =>
    Effect.gen(function* () {
      // A failed request and a missing file both read as undefined.
      const reads = answering<number | undefined>([undefined, undefined, 0, 2]);
      expect(yield* awaitReading(reads.effect, (lines) => lines > 0, POLLING)).toBe(2);
      expect(reads.reads()).toBe(4);
    }),
  );

  it.live("fails when no reading is served", () =>
    Effect.gen(function* () {
      const reads = answering<number | undefined>([undefined]);
      const exit = yield* Effect.exit(awaitReading(reads.effect, () => true, POLLING));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(reads.reads()).toBe(POLLING.tries);
    }),
  );
});
