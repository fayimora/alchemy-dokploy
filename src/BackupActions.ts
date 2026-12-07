import { Data, Effect, Result } from "effect";
import * as BackupApi from "./api/backup.ts";
import * as DeploymentApi from "./api/deployment.ts";
import * as DestinationApi from "./api/destination.ts";
import type { ApiError } from "./api/errors.ts";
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
 * answer was lost, or the run rows do not show exactly one new run that
 * ended as the answer says. It is not retried: a retry dumps again.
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
  return engine;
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
 * during it shows only here.
 */
const authorize = Effect.fn(function* (backup: BackupAttributes) {
  yield* checkNode(backup);
  yield* checkRow(yield* BackupApi.one(backup.backupId), backup);
});

/**
 * Dump the backup's database and upload it now, once. Succeeds only when
 * Dokploy answers that the run finished and the backup has exactly one new
 * run row, finished `done`. Fails with `BackupRunFailed` only when Dokploy
 * refused the run and the one new run row ended in `error`: Dokploy
 * answers a step that fails after a finished upload with the same refusal.
 * Anything else fails with {@link BackupRunUnconfirmed}. Never retried.
 *
 * @example
 * ```typescript
 * const run = yield* Dokploy.runBackup(nightly);
 * ```
 */
export const runBackup = Effect.fn("Dokploy.runBackup")(function* (backup: BackupAttributes) {
  const engine = yield* checkBackup(backup);
  const { backupId } = backup;
  const runs = DeploymentApi.allByType("backup", backupId);
  const before = new Set((yield* runs).map((row) => row.deploymentId));
  yield* authorize(backup);
  const sent = yield* Effect.result(BackupApi.manualRun(engine, backupId));
  const refused = Result.isFailure(sent) ? sent.failure : undefined;
  if (refused !== undefined && refused._tag !== "Dokploy.BackupRunFailed") {
    return yield* new BackupRunUnconfirmed({ backupId });
  }
  const after = yield* Effect.result(runs);
  const fresh = Result.isSuccess(after)
    ? after.success.filter((row) => !before.has(row.deploymentId))
    : [];
  const [run] = fresh;
  if (fresh.length !== 1 || run?.status !== (refused === undefined ? "done" : "error")) {
    return yield* new BackupRunUnconfirmed({ backupId });
  }
  if (refused !== undefined) return yield* refused;
  return { deploymentId: run.deploymentId, finishedAt: run.finishedAt } satisfies BackupRun;
});

/**
 * The dumps in the backup's folder, newest first, with their sizes and
 * times. Files another backup wrote to the same folder are listed too.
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
