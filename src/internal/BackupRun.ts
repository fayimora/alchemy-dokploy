import { Clock, Duration, Effect } from "effect";
import type { DeploymentRow } from "../api/deployment.ts";
import { RequestFailed } from "../api/errors.ts";
import { runsBetweenInAnyZone } from "./Cron.ts";

// What a manual run of a backup and of a volume backup share: its deadline,
// and how a new run row is tied to it without a run id from Dokploy.

/**
 * How long a manual run may take, all of it: the checks, the request, and
 * after a request that failed, the reads of its run row. Once it is over,
 * a run that was sent is reported unconfirmed.
 */
const RUN_WITHIN = Duration.minutes(10);

/** How often the run rows are read while a run's row is not final. */
const RUN_POLL = Duration.seconds(3);

/**
 * How long before the run rows are first read a tick of the job counts as
 * able to leave a new row. A run inserts its row only after it removed the
 * logs of old runs and made its own log file: on a remote server one SSH
 * command for a backup, and two for a volume backup, each allowed 99999 ms
 * to connect (`createDeploymentBackup` and `createDeploymentVolumeBackup`
 * in `services/deployment.ts:368-426,537-591`,
 * `utils/process/execAsync.ts`, Dokploy v0.31.4). A row inserted later
 * still is not told apart.
 */
const ROW_DELAY = Duration.minutes(5);

/**
 * How far this machine's clock and the Dokploy server's are assumed to be
 * apart at most, either way. A tick is the panel's time, and the window it
 * is looked for in is this machine's, so the window is widened by this
 * much at both ends. Clocks further apart can let a scheduled run's row
 * count as the manual run's.
 */
const CLOCK_SKEW = Duration.minutes(2);

/**
 * `run` within {@link RUN_WITHIN}. It calls `sending` right before it sends
 * the run: a run still going at the deadline fails with `unconfirmed` once
 * that was called, and with `RequestFailed` (reason `Timeout`) before.
 */
export const withinDeadline = <A, E, R, U>(
  operation: string,
  unconfirmed: () => U,
  run: (sending: () => void) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    let sent = false;
    return run(() => {
      sent = true;
    }).pipe(
      Effect.timeoutOrElse({
        duration: RUN_WITHIN,
        orElse: () =>
          Effect.fail<U | RequestFailed>(
            sent
              ? unconfirmed()
              : new RequestFailed({
                  operation,
                  reason: "Timeout",
                  description: "its checks did not finish within ten minutes, so no run was sent",
                }),
          ),
      }),
    );
  });

/**
 * Whether a tick of a job on one of `schedules` could have left a row seen
 * at `seenAt`: one falls, in some time zone, since the Dokploy process's is
 * not shown, between {@link ROW_DELAY} before `from`, when the run rows
 * were first read, and `seenAt`, each end widened by {@link CLOCK_SKEW}.
 */
export const scheduledDuring = (from: number, schedules: ReadonlyArray<string>) => {
  const skew = Duration.toMillis(CLOCK_SKEW);
  const start = from - Duration.toMillis(ROW_DELAY) - skew;
  return (seenAt: number) =>
    schedules.some((schedule) => runsBetweenInAnyZone(schedule, start, seenAt + skew));
};

/**
 * After a run request that failed, the new run row that shows the run,
 * once it is no longer `running`; `undefined` when no row can be tied to
 * it. `fresh` reads the rows the first read did not show, every
 * {@link RUN_POLL} until the action's deadline ends it; a read that fails
 * is read again. The first row seen alone is the only one this follows,
 * and it is never traded for another. It is no one's once another new row
 * shows beside it, once it is gone, or when it shows while a tick of the
 * job could have made it (`scheduled`, given when it was seen), since a
 * scheduled run leaves a row just like it.
 */
export const followRun = Effect.fn(function* <E, R>(
  fresh: Effect.Effect<ReadonlyArray<DeploymentRow>, E, R>,
  scheduled: (seenAt: number) => boolean,
) {
  let pinned: string | undefined;
  for (;;) {
    const rows = yield* fresh.pipe(Effect.orElseSucceed(() => undefined));
    if (rows !== undefined) {
      if (pinned === undefined && rows.length > 0) {
        // Read once the answer arrived, after anything sent again below
        // the SDK: the end of the window a tick is looked for in.
        if (rows.length > 1 || scheduled(yield* Clock.currentTimeMillis)) return undefined;
        pinned = rows[0]!.deploymentId;
      }
      if (pinned !== undefined) {
        const row = rows.find((item) => item.deploymentId === pinned);
        if (row === undefined || rows.length > 1) return undefined;
        if (row.status !== "running") return row;
      }
    }
    yield* Effect.sleep(RUN_POLL);
  }
});
