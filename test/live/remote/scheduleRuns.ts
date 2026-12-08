import { type Duration, Effect } from "effect";

// Waiting on a schedule's runs and on the file its ticks write, for the
// remote live test of a schedule. Each helper reads through the effect it
// is given, so a unit test drives it with fixed answers.

/** A run of a schedule, as Dokploy lists its deployment rows. */
export interface Run {
  readonly deploymentId: string;
  readonly status: string;
}

/** How many reads to make, and how long to wait between them. */
export interface Polling {
  readonly tries: number;
  readonly every: Duration.Input;
}

/**
 * The id of the first run `before` does not hold, once one is listed: the
 * oldest new row, since Dokploy lists runs newest first
 * (`apps/dokploy/server/api/routers/deployment.ts:217-224`, v0.31.4).
 */
export const awaitNewRun = <E, R>(
  runs: Effect.Effect<ReadonlyArray<Run>, E, R>,
  before: ReadonlySet<string>,
  polling: Polling,
) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < polling.tries; tries++) {
      const fresh = (yield* runs).filter((run) => !before.has(run.deploymentId));
      if (fresh.length > 0) return fresh[fresh.length - 1]!.deploymentId;
      yield* Effect.sleep(polling.every);
    }
    return yield* Effect.die("No new run of the schedule was listed.");
  });

/**
 * The final status, `done` or `error`, of the run `deploymentId`, read
 * only from its own row: no other run, earlier or later, answers for it.
 * While its row is not listed or not final, it keeps waiting.
 */
export const awaitRunFinal = <E, R>(
  runs: Effect.Effect<ReadonlyArray<Run>, E, R>,
  deploymentId: string,
  polling: Polling,
) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < polling.tries; tries++) {
      const run = (yield* runs).find((row) => row.deploymentId === deploymentId);
      if (run?.status === "done" || run?.status === "error") return run.status;
      yield* Effect.sleep(polling.every);
    }
    return yield* Effect.die(`The run ${deploymentId} of the schedule reached no final status.`);
  });

/**
 * The first reading of the ticks file that `accept` takes. `read` gives
 * `undefined` for a file that is missing or a request that failed, which
 * never counts as a reading.
 */
export const awaitReading = <E, R>(
  read: Effect.Effect<number | undefined, E, R>,
  accept: (lines: number) => boolean,
  polling: Polling,
) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < polling.tries; tries++) {
      const lines = yield* read;
      if (lines !== undefined && accept(lines)) return lines;
      yield* Effect.sleep(polling.every);
    }
    return yield* Effect.die(
      "The server's container served no accepted reading of the ticks file.",
    );
  });
