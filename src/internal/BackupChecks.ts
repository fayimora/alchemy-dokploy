import { Effect } from "effect";
import type * as DestinationApi from "../api/destination.ts";
import { bucketNameOf, folderOf, overlap, type Storage } from "./BackupFolder.ts";
import { readInventory, type InventoryRow } from "./BackupInventory.ts";

// Checks a backup and a volume backup both run before they write. Each
// resource passes the error it fails with.

/**
 * Why a destination is refused: extra rclone flags, user info, a query or
 * a fragment in its endpoint, or a bucket field that names no bucket.
 */
export type DestinationRefusal =
  | "destination-flags"
  | "destination-endpoint"
  | "destination-bucket";

/**
 * Fail with `refuse` unless the destination appends no extra rclone flags,
 * its endpoint has no user info, query or fragment, and its bucket field
 * names a bucket.
 */
export const checkDestination = <E>(
  destination: DestinationApi.DestinationRow,
  refuse: new (args: { readonly reason: DestinationRefusal; readonly id: string }) => E,
): Effect.Effect<void, E> => {
  const id = destination.destinationId;
  if (destination.hasAdditionalFlags)
    return Effect.fail(new refuse({ reason: "destination-flags", id }));
  if (destination.hasUnsafeEndpoint) {
    return Effect.fail(new refuse({ reason: "destination-endpoint", id }));
  }
  if (bucketNameOf(destination.bucket) === "") {
    return Effect.fail(new refuse({ reason: "destination-bucket", id }));
  }
  return Effect.void;
};

/** The ids of the other backups and volume backups that write to an overlapping folder. */
export interface FolderConflicts {
  readonly backupIds: ReadonlyArray<string>;
  readonly volumeBackupIds: ReadonlyArray<string>;
}

/**
 * Fail with `refuse` unless no backup or volume backup of the organization
 * but `own` writes to the same bucket in a folder that overlaps the one a
 * backup of `serviceAppName` with `prefix` writes to in `storage`, read
 * fresh. A row in exactly the same folder that keeps every file counts
 * only while `exempt` does not vouch for it, which it does after the row
 * was read.
 */
export const checkFolder = Effect.fn(function* <E, XE = never, XR = never>(
  storage: Storage,
  serviceAppName: string,
  prefix: string,
  own: string | undefined,
  refuse: new (conflicts: FolderConflicts) => E,
  exempt?: (row: InventoryRow) => Effect.Effect<boolean, XE, XR>,
) {
  const folder = folderOf(serviceAppName, prefix, storage.root);
  const risky: Array<InventoryRow> = [];
  for (const row of yield* readInventory()) {
    if (row.id === own || row.bucketKey !== storage.key) continue;
    const relation = overlap(folder, row.folder);
    if (relation === undefined) continue;
    if (
      exempt !== undefined &&
      relation === "equal" &&
      row.keepLatestCount === null &&
      (yield* exempt(row))
    ) {
      continue;
    }
    risky.push(row);
  }
  if (risky.length > 0) {
    const ids = (kind: string) => risky.filter((row) => row.kind === kind).map((row) => row.id);
    return yield* Effect.fail(
      new refuse({ backupIds: ids("backup"), volumeBackupIds: ids("volume-backup") }),
    );
  }
});
