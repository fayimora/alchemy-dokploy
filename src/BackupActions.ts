import { Clock, Data, Duration, Effect, Result } from "effect";
import * as BackupApi from "./api/backup.ts";
import { BackupRunFailed } from "./api/backup.ts";
import * as DeploymentApi from "./api/deployment.ts";
import * as DestinationApi from "./api/destination.ts";
import { RequestFailed, type ApiError } from "./api/errors.ts";
import {
  BackupFolderAtRisk,
  BackupOwnershipChanged,
  BackupUnsupported,
  checkNode,
  checkPlacement,
  databaseOf,
  type BackupAttributes,
} from "./Backup.ts";
import { checkDestination, checkFolder } from "./internal/BackupChecks.ts";
import { storageOf } from "./internal/BackupFolder.ts";
import { runsBetweenInAnyZone } from "./internal/Cron.ts";
import { Target } from "./internal/Target.ts";
import { isCompactMarkerOf } from "./internal/WorkloadMarker.ts";

// Actions on a backup a stack deployed, for a script or a test to run.
// Deploy never runs them. Each binds the backup's target and checks the
// live row against its attributes before it asks Dokploy for anything.
//
// Both run where the database runs (Dokploy v0.31.4): a manual run dumps
// and uploads there (`routers/backup.ts:326-464`,
// `utils/backups/postgres.ts:49-51`), and `backup.listBackupFilesByBackupId`
// runs `rclone lsjson` on the server the backup row's database names, over
// SSH (`utils/backups/files.ts:34-41,79-102,112-138`). So both reach the
// destination from that server, and a destination it cannot reach fails
// them: the dump pipes into `rclone rcat` under `set -eo pipefail`
// (`utils/backups/utils.ts:267-327`), `execAsyncRemote` rejects a non-zero
// exit and a failed SSH connection (`utils/process/execAsync.ts:173-290`),
// the run row ends in `error`, and the listing answers 400 "Error listing
// backup files", but it reads rclone's "directory not found", which a
// missing bucket gives too, as an empty folder (`files.ts:124-137`). So an
// empty listing on a server is reported only once
// `backup.listBackupFiles` lists the bucket's root from that server
// (`routers/backup.ts:506-548,552-558,587-596`). Dokploy's restore also runs there
// (`utils/restore/postgres.ts:42-46`); this package runs no restore.

/**
 * A manual run was sent, but whether it uploaded a dump is not shown: its
 * answer was lost and no new run row that can be tied to it ended in
 * `error`, the run rows do not show exactly one new run that ended as the
 * answer says, a scheduled run of the job could have left that row, or
 * the run outlasted the action's ten minutes. It is not retried: a retry
 * dumps again.
 */
export class BackupRunUnconfirmed extends Data.TaggedError("Dokploy.BackupRunUnconfirmed")<{
  readonly backupId: string;
}> {
  override get message() {
    return `The manual run of Dokploy backup ${this.backupId} was sent, but whether it uploaded a dump is not shown. It was not retried. Check its runs and its files in the dashboard.`;
  }
}

/**
 * Dokploy listed no dumps in the folder of a backup on a remote server,
 * but the destination's bucket could not be listed from that server, so
 * an empty folder is not told from a bucket the server does not reach.
 * Dokploy answers both alike: its listing reads rclone's "directory not
 * found", which a missing bucket also gives, as an empty folder.
 */
export class BackupListingUnconfirmed extends Data.TaggedError("Dokploy.BackupListingUnconfirmed")<{
  readonly backupId: string;
  readonly serverId: string;
  /**
   * Why the bucket listing failed: the operation, the kind of failure and,
   * for a message the provider recognizes, its own description. It holds
   * no Dokploy text, so no key or command.
   */
  readonly cause: ApiError;
}> {
  override get message() {
    return `Dokploy listed no dumps for backup ${this.backupId}, but the destination's bucket could not be listed from server ${this.serverId}, so whether the folder is empty or that server cannot reach the bucket is not shown. ${this.cause.message} Check that the bucket exists and that the server reaches the destination's endpoint, then list again.`;
  }
}

/** A run that Dokploy reported finished, and the run row that shows it. */
export interface BackupRun {
  readonly deploymentId: string;
  /** When the run row says it finished, in milliseconds since the epoch. */
  readonly finishedAt: number | null;
}

/**
 * Fail unless the live row is the one `backup` describes: it holds the
 * exact marker, dumps the same database, by id and by name, where the
 * attributes record it, the Dokploy server or a server, to the same
 * destination and folder, and keeps every file. Its destination must
 * pass `checkDestination`, and no other backup may write to a folder that
 * overlaps its own.
 */
const checkBackup = Effect.fn(function* (backup: BackupAttributes) {
  yield* (yield* Target).bind(backup.target);
  const live = yield* BackupApi.one(backup.backupId);
  const engine = yield* checkRow(live, backup);
  const destination = yield* DestinationApi.one(live.destinationId);
  yield* checkDestination(destination, BackupUnsupported);
  const appName = live[engine]?.appName ?? backup.databaseAppName;
  yield* checkFolder(
    storageOf(destination),
    appName,
    live.prefix,
    backup.backupId,
    BackupFolderAtRisk,
  );
  return { engine, live };
});

/**
 * Fail unless `live` holds the exact marker, dumps the same database, by
 * id and by name, where the attributes record it, to the same destination
 * and folder, and keeps every file.
 */
const checkRow = Effect.fn(function* (live: BackupApi.BackupRow, backup: BackupAttributes) {
  const { backupId, markerValue } = backup;
  if (!isCompactMarkerOf(markerValue, backupId) || live.customName !== markerValue) {
    return yield* new BackupOwnershipChanged({ backupId, reason: "marker" });
  }
  const { engine, id } = databaseOf(backup.database);
  if (
    live.databaseType !== engine ||
    live[`${engine}Id`] !== id ||
    live.database !== backup.databaseName
  ) {
    return yield* new BackupOwnershipChanged({ backupId, reason: "database" });
  }
  yield* checkPlacement(live, backup);
  if (live.destinationId !== backup.destinationId) {
    return yield* new BackupOwnershipChanged({ backupId, reason: "destination" });
  }
  if (live.prefix !== backup.prefix) {
    return yield* new BackupOwnershipChanged({ backupId, reason: "prefix" });
  }
  if (live.keepLatestCount !== null) {
    return yield* new BackupUnsupported({ reason: "retention", id: backupId });
  }
  return engine;
});

/**
 * Right before a request that sends the destination's keys to where the
 * database runs, once every other read is done: the server's node, then
 * the backup row read again and held to {@link checkRow}. The folder
 * check reads the database again but not where it runs, so a transfer
 * during it shows only here. Answers the backup row it read.
 */
const authorize = Effect.fn(function* (backup: BackupAttributes) {
  yield* checkNode(backup);
  const live = yield* BackupApi.one(backup.backupId);
  yield* checkRow(live, backup);
  return live;
});

/**
 * How long a manual run may take, all of it: the checks, the request, and
 * after a request that failed, the reads of its run row. Once it is over,
 * a run that was sent is reported unconfirmed.
 */
const RUN_WITHIN = Duration.minutes(10);

/** The reasons of Dokploy's denials, which come before any route runs. */
const DENIALS = new Set(["Unauthorized", "Forbidden"]);

/** How often the run rows are read while a run's row is not final. */
const RUN_POLL = Duration.seconds(3);

/**
 * How long before the run rows are first read a tick of the job counts as
 * able to leave a new row. A run inserts its row only after it pruned the
 * old rows and made its log file, on a remote server one SSH command
 * (`createDeploymentBackup` in `services/deployment.ts:368-426`, Dokploy
 * v0.31.4), and this machine's clock and Dokploy's may differ. A row
 * inserted later still is not told apart. The window runs on to when the
 * row is seen, and {@link runsBetweenInAnyZone} widens it to every offset from UTC.
 */
const ROW_DELAY = Duration.minutes(5);

/**
 * How far this machine's clock and Dokploy's are taken to differ, either
 * way. A tick window is widened by it at both ends, so a panel running
 * ahead or behind cannot place a scheduled run's row outside it. A larger
 * difference is not told apart.
 */
const CLOCK_SKEW = Duration.minutes(2);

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
const followRun = Effect.fn(function* <E, R>(
  fresh: Effect.Effect<ReadonlyArray<DeploymentApi.DeploymentRow>, E, R>,
  scheduled: (seenAt: number) => boolean,
) {
  let pinned: string | undefined;
  for (;;) {
    const rows = yield* fresh.pipe(Effect.orElseSucceed(() => undefined));
    if (rows !== undefined) {
      if (pinned === undefined && rows.length > 0) {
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

/**
 * Dump the backup's database and upload it now, once. Every run, manual or
 * scheduled, inserts one run row, `running`, through the same routine and
 * with the same title, and sets it `done` or `error` when it ends; a run
 * that cannot start on the server inserts one in `error`
 * (`createDeploymentBackup` and `updateDeploymentStatus` in
 * `services/deployment.ts:368-446`, `utils/backups/postgres.ts:19-83`,
 * `utils/backups/utils.ts:16-54`, Dokploy v0.31.4).
 *
 * Dokploy returns no run id. After `true` the one new row is the run's:
 * the route inserts it before it answers, and the pruning of each new run
 * removes only the oldest rows beyond ten (`removeLastTenDeployments`,
 * `services/deployment.ts:697-760`), so a scheduled run in the meantime
 * shows as a second new row. Any other answer can come before the run
 * inserts a row, so there a row is the run's only when it is the one new
 * row and no tick of the job could have made it: the job is off, or its
 * schedule, as the read right before the send shows it and as an earlier
 * read showed it, has no run from five minutes before the rows were first
 * read to when the row was seen, under any offset from UTC, since the
 * panel's time zone is not shown ({@link runsBetweenInAnyZone}). A job
 * that runs daily or more often has one in any window of a quarter hour or
 * more. So a manual run of an enabled job
 * is confirmed when Dokploy answers `true`; a 400 or a lost request while
 * a tick could fall is unconfirmed.
 *
 * Dokploy answers once the run is over, in one of these forms:
 * - `true`, once the dump, the upload, the retention and the audit are
 *   done (`routers/backup.ts:326-464`).
 * - A 400 for any failure inside the route, which wraps every step in one
 *   `catch`: the backup, access check or database lookup failing before
 *   any row; a run that cannot start on its server, with its row in
 *   `error`; a dump or upload that fails, with its row set `error`; or a
 *   retention or audit step that fails after its row is `done`.
 * - A 401 from the procedure's session check, before the route
 *   (`apps/dokploy/server/api/trpc.ts:164-176`), or a 403, taken as
 *   Dokploy's only as its JSON error of the procedure.
 *
 * After `true` or a 400 the rows are read once, in one request with no
 * retry; nothing waits for a later run to stand in for a missing row.
 * `true` with one new row succeeds when the row is `done`, and fails with
 * `BackupRunFailed` and its `deploymentId` when it is `error`. A 400 with
 * no new row is a refusal before the run left one: `BackupRunFailed`
 * with no `deploymentId`. A 400 with the one new row, `error` and the
 * run's, as when the server cannot reach the destination, is
 * `BackupRunFailed` with that row's `deploymentId`. Dokploy's denial is
 * returned as it is: nothing ran. The request can also fail while the run
 * goes on, as when it outlasts the client's timeout; then the rows are
 * read until one new row is final ({@link followRun}), and only an
 * `error` row that is the run's fails, with `BackupRunFailed` and its
 * `deploymentId`: a failed request never succeeds. Anything else fails
 * with {@link BackupRunUnconfirmed}. The whole action, checks and request
 * included, ends within ten minutes: one still going then fails with
 * {@link BackupRunUnconfirmed} once the run was sent, and with
 * `RequestFailed` (reason `Timeout`) before. Never retried.
 *
 * Without a run id, two cases stay open. A manual run's own row deleted
 * from the dashboard while a scheduled run lands in the same window can be
 * mistaken for it, whatever Dokploy answered. Another manual run of the same backup started at the
 * same time is a concurrent operator action whose row this cannot tell
 * from its own. For a certain result, run it on a disabled job, or check
 * the backup's run history.
 *
 * @example
 * ```typescript
 * const run = yield* Dokploy.runBackup(nightly);
 * ```
 */
export const runBackup = Effect.fn("Dokploy.runBackup")(function* (backup: BackupAttributes) {
  const { backupId } = backup;
  let sent = false;
  return yield* runOnce(backup, () => {
    sent = true;
  }).pipe(
    Effect.timeoutOrElse({
      duration: RUN_WITHIN,
      orElse: () =>
        Effect.fail<BackupRunUnconfirmed | RequestFailed>(
          sent
            ? new BackupRunUnconfirmed({ backupId })
            : new RequestFailed({
                operation: "runBackup",
                reason: "Timeout",
                description: "its checks did not finish within ten minutes, so no run was sent",
              }),
        ),
    }),
  );
});

/** {@link runBackup} without its deadline; `sending` is called right before the run is sent. */
const runOnce = Effect.fn(function* (backup: BackupAttributes, sending: () => void) {
  const { engine, live: first } = yield* checkBackup(backup);
  yield* (yield* Target).assertWritable;
  const { backupId } = backup;
  const runs = (once?: boolean) => DeploymentApi.allByType("backup", backupId, once);
  const from = yield* Clock.currentTimeMillis;
  const before = new Set((yield* runs()).map((row) => row.deploymentId));
  const newOf = (rows: ReadonlyArray<DeploymentApi.DeploymentRow>) =>
    rows.filter((row) => !before.has(row.deploymentId));
  const last = yield* authorize(backup);
  // The schedules of the job while it was on: the one the read right
  // before the send shows, and one an earlier read showed, which the job
  // may have kept until then.
  const ticks = [last, first].filter((row) => row.enabled === true).map((row) => row.schedule);
  // Whether a row seen at `seenAt` may be a scheduled run's: a tick of the
  // job falls, in some time zone, between five minutes before the rows
  // were first read and then, each end widened by the clock difference.
  const skew = Duration.toMillis(CLOCK_SKEW);
  const scheduled = (seenAt: number) =>
    ticks.some((schedule) =>
      runsBetweenInAnyZone(schedule, from - Duration.toMillis(ROW_DELAY) - skew, seenAt + skew),
    );
  const unconfirmed = new BackupRunUnconfirmed({ backupId });
  sending();
  const sent = yield* Effect.result(BackupApi.manualRun(engine, backupId));
  const refused = Result.isFailure(sent) ? sent.failure : undefined;
  // Dokploy's denial comes before the route, so nothing ran.
  if (refused?._tag === "Dokploy.RequestFailed" && DENIALS.has(refused.reason)) {
    return yield* refused;
  }
  if (refused === undefined || refused._tag === "Dokploy.BackupRunFailed") {
    // Dokploy answered, so the run is over and its row final. The rows are
    // read in one request: a retry would see them later, when a scheduled
    // run may have added its own.
    const after = yield* Effect.result(Effect.map(runs(true), newOf));
    const seenAt = yield* Clock.currentTimeMillis;
    const rows = Result.isSuccess(after) ? after.success : undefined;
    // A refusal that left no row came before the run inserted one.
    if (refused !== undefined && rows?.length === 0) return yield* refused;
    const [run] = rows ?? [];
    if (rows?.length !== 1 || run === undefined) return yield* unconfirmed;
    // `true` comes only after the run inserted its row, and Dokploy prunes
    // only the oldest rows, so the run's row is new: when it is the only new
    // row, it is the run's, and a scheduled run would have added another.
    // A 400 can come before the run inserts a row, so a scheduled run's row
    // may stand alone in its place.
    if (refused !== undefined && scheduled(seenAt)) return yield* unconfirmed;
    if (run.status === "error") {
      return yield* new BackupRunFailed({ backupId, deploymentId: run.deploymentId });
    }
    if (refused !== undefined || run.status !== "done") return yield* unconfirmed;
    return { deploymentId: run.deploymentId, finishedAt: run.finishedAt } satisfies BackupRun;
  }
  // The request failed, and the run may go on. A row seen while a tick of
  // the enabled job could have made it may be the scheduled run's.
  const run = yield* followRun(Effect.map(runs(), newOf), scheduled);
  if (run?.status === "error") {
    return yield* new BackupRunFailed({ backupId, deploymentId: run.deploymentId });
  }
  return yield* unconfirmed;
});

/**
 * The dumps Dokploy lists for this backup, newest first, with their sizes
 * and times. Names retain any backup appName prefix and `.bin` suffix for
 * encrypted dumps. Before v0.31.8 Dokploy lists all dumps in the folder;
 * later versions match the backup's appName, from v0.32.0 on the id it ends
 * in, which then ends the file name, or a legacy file name.
 * The listing is sent once: a lost answer fails, and calling this again
 * repeats every check before it is sent again. For a backup on a remote
 * server, an empty folder is reported only once the destination's bucket
 * lists from that server; otherwise this fails with
 * {@link BackupListingUnconfirmed}.
 */
export const listBackupFiles = Effect.fn("Dokploy.listBackupFiles")(function* (
  backup: BackupAttributes,
) {
  yield* checkBackup(backup);
  yield* authorize(backup);
  const files = yield* BackupApi.filesOf(backup.backupId);
  const { serverId } = backup;
  if (files.length > 0 || serverId === undefined) return files;
  // Dokploy reads a missing bucket as an empty folder, so the bucket is
  // listed from the same server, with the same checks first.
  yield* authorize(backup);
  yield* BackupApi.bucketListed(backup.destinationId, serverId).pipe(
    Effect.mapError(
      (cause) => new BackupListingUnconfirmed({ backupId: backup.backupId, serverId, cause }),
    ),
  );
  return files;
});
