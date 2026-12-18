import { Data, Effect } from "effect";
import * as ComposeApi from "../api/compose.ts";
import * as DatabaseApi from "../api/database.ts";
import * as DestinationApi from "../api/destination.ts";
import type { WorkloadList } from "../api/environment.ts";
import * as ProjectApi from "../api/project.ts";
import * as UserApi from "../api/user.ts";
import * as VolumeBackupApi from "../api/volumeBackup.ts";
import {
  folderOf,
  storageOf,
  type BackupLayout,
  type Folder,
  type Storage,
} from "./BackupFolder.ts";

/**
 * The organization's backups could not all be read, so nothing that
 * depends on them was written. `role`: the API key is not an owner's or an
 * admin's, and Dokploy shows a member only the projects and services it
 * was given. `destination`: a backup names a destination the organization
 * does not list, so one changed during the read.
 */
export class BackupInventoryIncomplete extends Data.TaggedError(
  "Dokploy.BackupInventoryIncomplete",
)<{
  readonly reason: "role" | "destination";
}> {
  override get message() {
    return this.reason === "role"
      ? "Reading every backup of the organization needs an owner's or an admin's API key; Dokploy shows a member only what it was given. Nothing was written."
      : "A backup names a destination the organization does not list, so the backups changed while they were read. Nothing was written. Run again.";
  }
}

/** A backup or a volume backup of the organization: where it writes and what its runs delete, nothing else. */
export interface InventoryRow {
  /** `backup` for a database, Compose or web-server backup. */
  readonly kind: "backup" | "volume-backup";
  readonly id: string;
  readonly destinationId: string;
  /** The bucket its destination writes to (see {@link storageOf}). */
  readonly bucketKey: string;
  /** Its folder in that bucket, the destination's root included. */
  readonly folder: Folder;
  /** A volume backup's volume; its tars are named `<volumeName>-<time>.tar`. */
  readonly volumeName?: string;
  /** How many files the row's runs keep in its folder, deleting older ones; `null` keeps all. */
  readonly keepLatestCount: number | null;
}

/**
 * A row before its destination is read: the folder's service and prefix,
 * without the root, and the storage when the row nests its destination.
 */
type Found = Omit<InventoryRow, "bucketKey" | "folder"> & {
  readonly service: string;
  readonly prefix: string | null;
  readonly storage?: Storage;
};

const DATABASE_LISTS = ["postgres", "mysql", "mariadb", "mongo", "libsql"] as const;

const VOLUME_KINDS: Record<WorkloadList, VolumeBackupApi.VolumeBackupKind> = {
  applications: "application",
  compose: "compose",
  libsql: "libsql",
  mariadb: "mariadb",
  mongo: "mongo",
  mysql: "mysql",
  postgres: "postgres",
  redis: "redis",
};

/** A Compose service's folder name: `<compose appName>_<service>`, or the Compose's own. */
const composeFolder = (appName: string, serviceName: string | null) =>
  serviceName ? `${appName}_${serviceName}` : appName;

/** The service folder Dokploy puts a volume backup's tars in, as `getVolumeServiceAppName` picks it. */
const volumeService = (row: VolumeBackupApi.ListedVolumeBackup): string => {
  if (row.compose?.appName) return composeFolder(row.compose.appName, row.serviceName);
  return (
    row.application?.appName ||
    row.postgres?.appName ||
    row.mysql?.appName ||
    row.mariadb?.appName ||
    row.mongo?.appName ||
    row.redis?.appName ||
    row.libsql?.appName ||
    row.appName
  );
};

// A service deleted after `project.all` listed it took its backups with it,
// by cascade, so it has none.
const none = () => Effect.succeed([]);

/**
 * Read every backup and volume backup row the organization holds, fresh:
 * `user.get` must give an owner's or an admin's role, then `project.all`,
 * each database's and Compose's backups, each service's volume backups, the
 * caller's web-server backups with their destinations' storage, and last
 * `destination.all`. One request per service and per database.
 *
 * It cannot see another user's web-server backups, the other rows of
 * other organizations or instances that write to the same bucket, writers
 * outside Dokploy, or the same storage reached through another endpoint
 * spelling.
 */
export const readInventory = Effect.fn("Dokploy.BackupInventory")(function* (layout: BackupLayout) {
  const membership = yield* UserApi.get();
  if (membership.role !== "owner" && membership.role !== "admin") {
    return yield* new BackupInventoryIncomplete({ reason: "role" });
  }
  const found: Array<Found> = [];
  for (const environment of yield* ProjectApi.serviceIds()) {
    for (const engine of DATABASE_LISTS) {
      for (const databaseId of environment[engine]) {
        const backups = yield* DatabaseApi.backupsOf(engine, databaseId).pipe(
          Effect.map((database) =>
            database.backups.map((backup) => ({ backup, appName: database.appName })),
          ),
          Effect.catchTag("Dokploy.DatabaseNotFound", none),
        );
        for (const { backup, appName } of backups) {
          found.push({
            kind: "backup",
            id: backup.backupId,
            destinationId: backup.destinationId,
            service: appName,
            prefix: backup.prefix,
            keepLatestCount: backup.keepLatestCount,
          });
        }
      }
    }
    for (const composeId of environment.compose) {
      const backups = yield* ComposeApi.backupsOf(composeId).pipe(
        Effect.map((compose) =>
          compose.backups.map((backup) => ({ backup, appName: compose.appName })),
        ),
        Effect.catchTag("Dokploy.ComposeNotFound", none),
      );
      for (const { backup, appName } of backups) {
        found.push({
          kind: "backup",
          id: backup.backupId,
          destinationId: backup.destinationId,
          service: composeFolder(appName, backup.serviceName),
          prefix: backup.prefix,
          keepLatestCount: backup.keepLatestCount,
        });
      }
    }
    for (const [list, kind] of Object.entries(VOLUME_KINDS) as Array<
      [WorkloadList, VolumeBackupApi.VolumeBackupKind]
    >) {
      for (const serviceId of environment[list]) {
        const rows = yield* VolumeBackupApi.list(kind, serviceId).pipe(
          Effect.catchTag(
            ["Dokploy.ApplicationNotFound", "Dokploy.ComposeNotFound", "Dokploy.DatabaseNotFound"],
            none,
          ),
        );
        for (const row of rows) {
          found.push({
            kind: "volume-backup",
            id: row.volumeBackupId,
            destinationId: row.destinationId,
            service: volumeService(row),
            prefix: row.prefix,
            volumeName: row.volumeName,
            keepLatestCount: row.keepLatestCount,
          });
        }
      }
    }
  }
  for (const backup of yield* UserApi.webServerBackups()) {
    found.push({
      kind: "backup",
      id: backup.backupId,
      destinationId: backup.destinationId,
      service: backup.appName,
      prefix: backup.prefix,
      // Its destination may be another organization's, which
      // `destination.all` does not list.
      storage: storageOf(backup.destination),
      keepLatestCount: backup.keepLatestCount,
    });
  }
  const storages = new Map(
    (yield* DestinationApi.all()).map((destination) => [
      destination.destinationId,
      storageOf(destination),
    ]),
  );
  const rows: Array<InventoryRow> = [];
  for (const { service, prefix, storage: nested, ...row } of found) {
    const storage = nested ?? storages.get(row.destinationId);
    if (storage === undefined) {
      return yield* new BackupInventoryIncomplete({ reason: "destination" });
    }
    rows.push({
      ...row,
      bucketKey: storage.key,
      folder: folderOf(service, prefix, storage.root, layout),
    });
  }
  return rows;
});
