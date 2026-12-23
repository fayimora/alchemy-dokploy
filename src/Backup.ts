import { randomUUID } from "node:crypto";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Result } from "effect";
import * as BackupApi from "./api/backup.ts";
import * as DatabaseApi from "./api/database.ts";
import * as DestinationApi from "./api/destination.ts";
import * as DockerApi from "./api/docker.ts";
import * as ProjectApi from "./api/project.ts";
import { checkDestination, checkFolder, witnessed } from "./internal/BackupChecks.ts";
import { prefixProblem, storageOf, type Storage } from "./internal/BackupFolder.ts";
import {
  claimedPrefixes,
  createPrefixOf,
  stillUnconfirmed,
  withPrefixes,
  type PrefixRecord,
} from "./internal/BackupPrefixes.ts";
import { backupRun, MAX_CRON_LENGTH } from "./internal/Cron.ts";
import { AbsenceNotConfirmed, confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { serverPlacement } from "./internal/ServerPlacement.ts";
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  refuseTypeChange,
  resumedDestroy,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { compactMarker, isCompactMarkerOf, markerLabel } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Backup";

/** The database a backup dumps: a Postgres, MySQL, MariaDB or Mongo an Alchemy stack manages. */
export type BackupDatabase =
  | { readonly postgresId: string }
  | { readonly mysqlId: string }
  | { readonly mariadbId: string }
  | { readonly mongoId: string };

interface BackupCommonProps {
  /**
   * The S3 destination the dumps go to, for example from
   * `Dokploy.Destination.lookup`. One with extra rclone flags, or with user
   * info, a query or a fragment in its endpoint, is refused. A change is
   * written in place.
   */
  destinationId: string;
  /**
   * When to dump, as a cron expression in the Dokploy server's time zone,
   * UTC in the official image: five fields, or six with a fixed second
   * first, or a macro such as `@daily`.
   */
  schedule: string;
  /** Default `true`. */
  enabled?: boolean;
  /**
   * The folder prefix, such as `production/my-app`: lowercase segments
   * joined by single slashes, at most 200 characters. Dokploy puts it before
   * the database's `appName` from v0.31.8 on, and after it on earlier
   * releases. Left out, the backup keeps the prefix state records, and a
   * new backup gets a generated one. A change is written in place: later
   * dumps go to the new folder, and earlier ones stay where they are.
   */
  prefix?: string;
}

interface WithRevision {
  /**
   * Pass the database's `passwordRevision` output. Dokploy's job keeps the
   * password it was scheduled with, and a change of this value rewrites the
   * backup, which schedules the job again with the database's new password.
   */
  databaseRevision: string | undefined;
}

export type BackupProps = BackupCommonProps &
  (
    | {
        database: { readonly postgresId: string };
        /**
         * Optional for Postgres, whose dump logs in over `localhost`
         * without a password.
         */
        databaseRevision?: string | undefined;
        /** The database inside the server to dump. Default: the row's `databaseName`. */
        databaseName?: string;
      }
    | (WithRevision & {
        database: { readonly mysqlId: string } | { readonly mariadbId: string };
        /** The database inside the server to dump. Default: the row's `databaseName`. */
        databaseName?: string;
      })
    | (WithRevision & {
        database: { readonly mongoId: string };
        /**
         * The database inside the server to dump. Required: a Mongo row
         * names none.
         */
        databaseName: string;
      })
  );

export interface BackupAttributes {
  backupId: string;
  /** Dokploy's own name for the backup, such as `backup-hack-neural-card-3k4axr`. */
  appName: string;
  database: BackupDatabase;
  /** The database's `appName`, one segment of the dump folder. */
  databaseAppName: string;
  destinationId: string;
  /**
   * The declared `prefix`, or the one generated once per generation while
   * none was declared. Dokploy puts it before `databaseAppName` from
   * v0.31.8 on, and after it on earlier releases.
   */
  prefix: string;
  schedule: string;
  enabled: boolean;
  /** The database inside the server that is dumped. */
  databaseName: string;
  databaseRevision?: string;
  /**
   * The remote server the database ran on when the backup was made, where
   * Dokploy runs the dump and the upload; left out for the Dokploy server.
   */
  serverId?: string;
  /** The Swarm node of `serverId` when the backup was made. */
  nodeId?: string;
  /** The Dokploy instance and organization the backup lives in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the row's `customName` holds. Destroy and
   * every write go ahead only while it still does.
   */
  markerValue?: string;
  /**
   * The create's random token. The row's `customName` holds it until the
   * marker replaces it; state keeps it after that, to find and delete a
   * row that a create whose answer was lost made late.
   */
  attempt?: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * found: the token the create puts in `customName`, which is the only thing
 * a retry claims a backup by, and the database and folder it was sent for.
 */
interface BackupAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly database: BackupDatabase;
  readonly prefix: string;
  readonly serverId?: string;
  readonly nodeId?: string;
  readonly backupId?: undefined;
  readonly markerValue?: undefined;
  readonly unconfirmedPrefixes?: undefined;
  readonly createPrefix?: undefined;
}

/**
 * The attributes state holds, with the prefixes of writes whose answers
 * were lost and the prefix the create was sent with ({@link PrefixRecord}).
 */
type Settled = BackupAttributes & Omit<PrefixRecord, "prefix" | "attempt">;

type Recorded = Settled | BackupAttempt;

export type Backup = Resource<"Dokploy.Backup", BackupProps, BackupAttributes, never, Providers>;

/**
 * A scheduled dump of a Postgres, MySQL, MariaDB or Mongo database to an
 * S3 destination, made by Dokploy's own backup job. Retention is never set,
 * so Dokploy deletes no file; the dumps stay in the bucket after destroy.
 *
 * The dump and the upload run on the database's server, so the destination
 * must be reachable from there. A backup records the server and its Swarm
 * node, and refuses to write or run once the database runs elsewhere.
 * That stops only the provider's requests: Dokploy's job keeps the
 * database row it was scheduled with and runs each dump at the address the
 * server's registration holds then (`utils/backups/utils.ts:16-42`,
 * `utils/process/execAsync.ts:179-191`, v0.31.4), and a restart of Dokploy
 * schedules every enabled job again from the rows as they are then
 * (`utils/backups/index.ts:68-85`). So deploy with `enabled: false`, and
 * let a run in progress finish, before transferring the database or
 * repointing its server's registration.
 *
 * Ownership is the row's `customName`, a compact marker that appears in
 * every dump's file name. Each generation writes to its own folder: a
 * generated prefix, or the declared one before or after its own database's
 * `appName`. A change of `prefix` is written in place, and moves no file.
 * A change of database replaces the backup, the new one made first.
 * Existing backups cannot be adopted.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const db = yield* Dokploy.MySQL("Db", { ... });
 * yield* Dokploy.Backup("Nightly", {
 *   database: { mysqlId: db.mysqlId },
 *   databaseRevision: db.passwordRevision,
 *   destinationId: Dokploy.Destination.lookup({ destinationId: "Abc123" }).destinationId,
 *   schedule: "0 3 * * *",
 * });
 * ```
 */
export const Backup = Resource<Backup>(TYPE);

/** A prop is invalid or not offered. Nothing was sent. */
export class BackupInvalidProps extends Data.TaggedError("Dokploy.BackupInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy Backup ${this.reason} Nothing was written.`;
  }
}

/**
 * The backup asks for something this provider does not do. Nothing was
 * written, and no manual run was sent.
 *
 * - `adoption`: a `backupId` prop; existing backups cannot be adopted.
 * - `cloud`: the target is Dokploy Cloud.
 * - `remote-server`: deprecated, never sent. Earlier versions refused a
 *   database on a remote server with it; such backups are now made.
 * - `placement-unknown`: the backup row does not name its database, so
 *   where that database runs could not be checked. A backup already there
 *   can still be disabled or destroyed.
 * - `unmanaged`: the database holds no Alchemy ownership marker for its own id.
 * - `destination-flags`: the destination appends extra rclone flags, such
 *   as `--dry-run`, which could make every upload report success and write
 *   nothing.
 * - `destination-endpoint`: the destination's endpoint has user info, a
 *   query or a fragment, which Dokploy writes to its logs as they are.
 * - `destination-bucket`: the destination's bucket field names no bucket,
 *   so its folder cannot be compared with other backups'.
 * - `retention`: the row has a retention count, which deletes files a run
 *   did not write.
 * - `move`: the backup would move to another database in place.
 * - `retained`: an older generation that `RemovalPolicy.retain()` keeps
 *   would go on running beside its replacement.
 */
export class BackupUnsupported extends Data.TaggedError("Dokploy.BackupUnsupported")<{
  readonly reason:
    | "adoption"
    | "cloud"
    /** @deprecated Never sent: a database on a remote server is backed up. */
    | "remote-server"
    | "placement-unknown"
    | "unmanaged"
    | "destination-flags"
    | "destination-endpoint"
    | "destination-bucket"
    | "retention"
    | "move"
    | "retained";
  /** The backup id, or the database's or the destination's for the reasons about them. */
  readonly id: string | undefined;
  /** For `move`: the engine resumes this generation after a destroy that did not finish. */
  readonly destroyUnfinished?: boolean;
}> {
  override get message() {
    const id = this.id ?? "";
    switch (this.reason) {
      case "adoption":
        return `Adopting an existing Dokploy backup${id === "" ? "" : ` (${id})`} is not supported, so nothing was written. Remove backupId to create a new one.`;
      case "cloud":
        return "Dokploy Cloud schedules backups another way, which this provider does not support, so nothing was written.";
      case "remote-server":
        return `Dokploy database ${id} runs on a remote server, which this provider does not support, so nothing was written or run for its backup. A backup already there can still be disabled or destroyed.`;
      case "placement-unknown":
        return `Dokploy answered the backup of database ${id} without the database it dumps, so where that database runs could not be checked, and nothing was written or run. A backup already there can still be disabled or destroyed. Run again.`;
      case "unmanaged":
        return `Dokploy database ${id} holds no ownership marker of an Alchemy stack, so no backup was written for it. A backup dumps only a database an Alchemy stack manages.`;
      case "destination-flags":
        return `Dokploy destination ${id} appends extra rclone flags to every upload, which could make a run report success and upload nothing, so nothing was written or run. Use a destination without extra flags; a backup already scheduled on it keeps running until the destination is fixed or the backup destroyed.`;
      case "destination-endpoint":
        return `Dokploy destination ${id} has user info, a query or a fragment in its endpoint, which Dokploy writes to its logs as they are, so nothing was written or run. Use a destination whose endpoint has none; a backup already scheduled on it keeps running until the destination is fixed or the backup destroyed.`;
      case "destination-bucket":
        return `Dokploy destination ${id} names no bucket in its bucket field, so its folder cannot be checked against other backups' and nothing was written or run. Set a bucket name on the destination.`;
      case "retention":
        return `Dokploy backup ${id} keeps only its newest files, which deletes files it did not write, so it was not run. Clear its retention in the dashboard, or deploy, which clears it.`;
      case "move":
        return `Dokploy backup ${id} would move to another database in place, which this provider never does, so nothing was written. ${this.destroyUnfinished ? destroyUnfinishedAdvice("backup") : "Deploy again: the plan replaces it."}`;
      case "retained":
        return `Dokploy backup ${id} is kept by RemovalPolicy.retain(), so no backup replacing it was written: both would run. Deploy without retain() so the old one is deleted, then add retain() back.`;
    }
  }
}

/** Where a database runs, for a message: `null` is the Dokploy server. */
const placeName = (serverId: string | null) =>
  serverId === null ? "the Dokploy server" : `server ${serverId}`;

/**
 * The backup's database runs on another server than the one it ran on when
 * the backup was made, or moved between a server and the Dokploy server, as
 * a transfer in the dashboard does. Dokploy runs the dump and the upload
 * where the database runs, with the destination's keys, and the
 * destination was chosen for the recorded place. Nothing was written or
 * run, unless `written` says the read came right after the write that
 * turned the job on. A backup there can still be disabled or destroyed.
 */
export class BackupDatabaseMoved extends Data.TaggedError("Dokploy.BackupDatabaseMoved")<{
  readonly databaseId: string;
  /** The server state recorded, `null` for the Dokploy server. */
  readonly recorded: string | null;
  /** The server Dokploy now names, `null` for the Dokploy server. */
  readonly live: string | null;
  /**
   * Set when the read that showed the move came right after a write that
   * turned the job on: that write was sent, so the job may now run there.
   */
  readonly written?: boolean;
}> {
  override get message() {
    const moved = `Dokploy database ${this.databaseId} now runs on ${placeName(this.live)}, not on ${placeName(this.recorded)} where its backup was made`;
    if (this.written === true) {
      return `${moved}, which the read after the write that turned its backup's job on showed: that write was sent, so the job may now dump there and send the destination's keys there. Deploy with enabled: false, or destroy the backup, which still works.`;
    }
    return `${moved}, so nothing was written or run: the dump and the upload would run there, and the destination may not be reachable, or may reach another store, from there. A backup there can still be disabled or destroyed. To back it up where it runs now, remove the backup from the stack, deploy, and declare it again.`;
  }
}

/**
 * The first backup of a database on a server, or the first since its
 * server was recorded, found no Swarm service of that database, carrying
 * its id, on the node the server's address reaches now. That node is not
 * shown to be the database's, so it was not recorded, and nothing was
 * written or run: the job would send the destination's keys there.
 */
export class BackupDatabaseUnplaced extends Data.TaggedError("Dokploy.BackupDatabaseUnplaced")<{
  readonly databaseId: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy database ${this.databaseId} names server ${this.serverId}, but no Swarm service of that database was found on the node the server's address reaches now, so that node is not shown to be the database's, and nothing was written or run. Deploy the database, or check that the server still is the machine it runs on, then run again.`;
  }
}

/**
 * Another backup the organization holds writes to the same storage, in a
 * folder that equals, contains or sits inside this backup's, so its
 * retention, now or once someone turns it on, could delete this backup's
 * dumps, or this one's theirs. Nothing was written.
 */
export class BackupFolderAtRisk extends Data.TaggedError("Dokploy.BackupFolderAtRisk")<{
  readonly backupIds: ReadonlyArray<string>;
  readonly volumeBackupIds: ReadonlyArray<string>;
}> {
  override get message() {
    const listed = [
      ["backups", this.backupIds],
      ["volume backups", this.volumeBackupIds],
    ] as const;
    const parts = listed
      .filter(([, ids]) => ids.length > 0)
      .map(([what, ids]) => `${what} ${ids.join(", ")}`)
      .join(" and ");
    return `Dokploy ${parts} write to the same storage in a folder that overlaps this backup's, so nothing was written. Give them their own prefix or destination in the dashboard, or declare another prefix or destination for this backup.`;
  }
}

/** More than one backup holds this resource's create token, so none is claimed. */
export class BackupOwnershipAmbiguous extends Data.TaggedError("Dokploy.BackupOwnershipAmbiguous")<{
  readonly backupIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy backups hold this resource's create token: ${this.backupIds.join(", ")}. They are disabled. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The row no longer holds the `customName`, the database or the folder
 * state recorded, so it is not shown to be this resource's. Nothing was
 * changed, unless `written` says the read came right after a write. An
 * action also needs the recorded database name (`database`)
 * and destination (`destination`).
 */
export class BackupOwnershipChanged extends Data.TaggedError("Dokploy.BackupOwnershipChanged")<{
  readonly backupId: string;
  readonly reason: "marker" | "database" | "prefix" | "destination";
  /** Set when the read right after a write showed it: that write was sent. */
  readonly written?: boolean;
}> {
  override get message() {
    const what = {
      marker: "its customName no longer holds this resource's marker",
      database: "it dumps another database than the one recorded",
      prefix: "it writes to another folder than the one recorded",
      destination: "it writes to another destination than the one recorded",
    }[this.reason];
    const sent =
      this.written === true ? "The write before this read was sent." : "Nothing was changed.";
    return `Dokploy backup ${this.backupId} is not shown to be this resource's: ${what}. ${sent} Check it in the dashboard.`;
  }
}

/**
 * The create's answer was lost, and no backup holds its token. Dokploy may
 * still insert it, disabled. Nothing is created again in this run; the
 * next deploy looks for the token again first.
 */
export class BackupCreateUnconfirmed extends Data.TaggedError("Dokploy.BackupCreateUnconfirmed")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The answer to the create of Dokploy backup ${this.fqn} was lost, and no backup holds its token yet. Deploy again: it looks for the token before it creates another.`;
  }
}

/**
 * Dokploy accepted the write, but a read right after it does not hold
 * every declared field. The next deploy writes it again.
 */
export class BackupWriteNotApplied extends Data.TaggedError("Dokploy.BackupWriteNotApplied")<{
  readonly backupId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of backup ${this.backupId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/** Dokploy answered the delete, but the backup is still there. */
export class BackupDeleteUnconfirmed extends Data.TaggedError("Dokploy.BackupDeleteUnconfirmed")<{
  readonly backupId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of backup ${this.backupId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The backup would be created, or with `change: "prefix"` written to
 * another folder, where state cannot record the create token or the new
 * prefix first, as in drift repair, so a write whose answer is lost could
 * leave a row state does not claim. Nothing was written.
 */
export class BackupRepairNeedsDeploy extends Data.TaggedError("Dokploy.BackupRepairNeedsDeploy")<{
  readonly fqn: string;
  readonly change?: "prefix";
}> {
  override get message() {
    if (this.change === "prefix") {
      return `The Dokploy backup of ${this.fqn} would get a new prefix where state cannot record it first, as in drift repair, so nothing was written. Run a deploy, which changes it.`;
    }
    return `The Dokploy backup of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class BackupTypeChanged extends Data.TaggedError("Dokploy.BackupTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Backup", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class BackupRenameUnsupported extends Data.TaggedError("Dokploy.BackupRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Backup", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in. */
interface DesiredBackup {
  readonly database: BackupDatabase;
  readonly destinationId: string;
  readonly schedule: string;
  readonly enabled: boolean;
  readonly databaseName: string | undefined;
  readonly databaseRevision: string | undefined;
  /** The declared prefix; `undefined` keeps the recorded or a generated one. */
  readonly prefix: string | undefined;
}

const ID_FIELDS = {
  postgresId: "postgres",
  mysqlId: "mysql",
  mariadbId: "mariadb",
  mongoId: "mongo",
} as const satisfies Record<string, BackupApi.BackupEngine>;

const PROPS = new Set([
  "database",
  "databaseRevision",
  "databaseName",
  "destinationId",
  "schedule",
  "enabled",
  "prefix",
]);

/** The engine and id of a backup's database. */
export const databaseOf = (database: BackupDatabase) => {
  const [field, id] = Object.entries(database)[0] as [keyof typeof ID_FIELDS, string];
  return { engine: ID_FIELDS[field], id };
};

const sameDatabase = (a: BackupDatabase, b: BackupDatabase) => {
  const left = databaseOf(a);
  const right = databaseOf(b);
  return left.engine === right.engine && left.id === right.id;
};

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const invalid = (field: string, reason: string) => new BackupInvalidProps({ field, reason });

/** Fail unless `value` names exactly one database of an engine Dokploy backs up. */
const checkDatabase = (value: unknown): Effect.Effect<BackupDatabase, BackupInvalidProps> => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value);
    const [field, id] = entries[0] ?? [];
    if (entries.length === 1 && field !== undefined && field in ID_FIELDS && isText(id)) {
      return Effect.succeed({ [field]: id } as BackupDatabase);
    }
  }
  return Effect.fail(
    invalid(
      "database",
      "must be one of { postgresId }, { mysqlId }, { mariadbId } or { mongoId }, a non-empty string.",
    ),
  );
};

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field.
 */
export const checkProps = Effect.fn(function* (props: BackupProps) {
  for (const key of Object.keys(props)) {
    if (key === "backupId") {
      const backupId = (props as { readonly backupId?: unknown }).backupId;
      return yield* new BackupUnsupported({
        reason: "adoption",
        id: typeof backupId === "string" ? backupId : undefined,
      });
    }
    if (!PROPS.has(key)) return yield* invalid(key, "is not offered.");
  }
  const database = yield* checkDatabase(props.database);
  if (!isText(props.destinationId)) {
    return yield* invalid("destinationId", "must be a non-empty string.");
  }
  if (!isText(props.schedule)) return yield* invalid("schedule", "must be a non-empty string.");
  const run = backupRun(props.schedule);
  if (!run.ok) {
    return yield* invalid(
      "schedule",
      {
        parse: "is not a cron expression Dokploy's scheduler reads.",
        never: "has no next run, so Dokploy would never run it.",
        "sub-minute": "runs more than once a minute.",
        "too-long": `must be at most ${MAX_CRON_LENGTH} characters.`,
      }[run.reason],
    );
  }
  if (props.enabled !== undefined && typeof props.enabled !== "boolean") {
    return yield* invalid("enabled", "must be a boolean.");
  }
  if (props.databaseName !== undefined && !isText(props.databaseName)) {
    return yield* invalid("databaseName", "must be a non-empty string.");
  }
  if ("mongoId" in database && props.databaseName === undefined) {
    return yield* invalid("databaseName", "is required for Mongo, whose row names no database.");
  }
  if (props.databaseRevision !== undefined && typeof props.databaseRevision !== "string") {
    return yield* invalid("databaseRevision", "must be a string.");
  }
  const problem = props.prefix === undefined ? undefined : prefixProblem(props.prefix);
  if (problem !== undefined) return yield* invalid("prefix", problem);
  return {
    database,
    destinationId: props.destinationId,
    schedule: props.schedule,
    enabled: props.enabled ?? true,
    databaseName: props.databaseName,
    databaseRevision: props.databaseRevision,
    prefix: props.prefix,
  } satisfies DesiredBackup;
});

/** The `customName` a create sends: a random token only this attempt knows. */
const attemptName = (token: string) => `alchemy-attempt-${token}`;

/** The full write that gives the row the declared settings and `customName`. */
const writeOf = (
  desired: DesiredBackup,
  databaseName: string,
  prefix: string,
  customName: string,
): BackupApi.BackupWrite => ({
  schedule: desired.schedule,
  enabled: desired.enabled,
  prefix,
  customName,
  destinationId: desired.destinationId,
  database: databaseName,
});

/** The fields of `write`, and of what an update clears, that the row does not hold. */
const unapplied = (row: BackupApi.BackupRow, write: BackupApi.BackupWrite) => {
  const fields: Array<string> = [];
  if (row.customName !== write.customName) fields.push("customName");
  if (row.schedule !== write.schedule) fields.push("schedule");
  if (row.enabled !== write.enabled) fields.push("enabled");
  if (row.prefix !== write.prefix) fields.push("prefix");
  if (row.destinationId !== write.destinationId) fields.push("destinationId");
  if (row.database !== write.database) fields.push("databaseName");
  if (row.keepLatestCount !== null) fields.push("keepLatestCount");
  if (row.serviceName !== null) fields.push("serviceName");
  if (row.hasMetadata) fields.push("metadata");
  return fields;
};

/**
 * Why the row is not the one state recorded: another database, or a
 * prefix outside `prefixes`, by default the recorded prefix and those of
 * writes whose answers were lost.
 */
const targetChange = (
  row: BackupApi.BackupRow,
  recorded: Recorded,
  prefixes: ReadonlyArray<string> = claimedPrefixes(recorded),
) => {
  const { engine, id } = databaseOf(recorded.database);
  if (row.backupType !== "database" || row.databaseType !== engine || row[`${engine}Id`] !== id) {
    return "database" as const;
  }
  return prefixes.includes(row.prefix) ? undefined : ("prefix" as const);
};

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

const findBackup = (backupId: string) =>
  BackupApi.one(backupId).pipe(Effect.catchTag("Dokploy.BackupNotFound", () => Effect.undefined));

/** The database's backups; none once the database is gone, which takes them with it. */
const databaseBackups = (database: BackupDatabase) => {
  const { engine, id } = databaseOf(database);
  return DatabaseApi.backupsOf(engine, id).pipe(
    Effect.map((row) => row.backups),
    Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.succeed([])),
  );
};

/** The backup an interrupted create made: the one row of the database whose `customName` is the token. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return undefined;
  const customName = attemptName(recorded.attempt);
  const found = (yield* databaseBackups(recorded.database)).filter(
    (row) => row.customName === customName,
  );
  if (found.length > 1) {
    return yield* new BackupOwnershipAmbiguous({ backupIds: found.map((row) => row.backupId) });
  }
  return found[0];
});

/** What the backup writes to, read before any write: the database and the destination. */
interface Admitted {
  readonly databaseAppName: string;
  readonly databaseName: string;
  readonly storage: Storage;
  /** The server the backup's database runs on, `null` for the Dokploy server. */
  readonly serverId: string | null;
  /** The Swarm node of `serverId`, as recorded or as read for a new backup. */
  readonly nodeId: string | undefined;
}

/** Where state records the backup's database. */
interface RecordedPlace {
  readonly database: BackupDatabase;
  /** Left out for the Dokploy server, as state made before servers were recorded leaves it. */
  readonly serverId?: string | undefined;
  readonly nodeId?: string | undefined;
}

// Dokploy v0.31.4 runs a database's dump and its upload where the database
// runs: `execAsyncRemote(<database>.serverId, ...)` for a database on a
// server, over SSH on that server's host shell, and in its own container
// otherwise (`utils/backups/postgres.ts:49-51`, `mysql.ts:47-49`,
// `mariadb.ts:48-50`, `mongo.ts:46-48`). A manual run reads the database
// row as it is then (`routers/backup.ts:326-464`); a scheduled job keeps
// the row it was scheduled with, which a write of the backup reads again
// (`utils/backups/utils.ts:16-54`, `routers/backup.ts:217-264`).

/**
 * Fail unless the backup row shows its database where state recorded it:
 * the nested database, present, on the recorded server, or on the Dokploy
 * server when none is recorded. Another place, such as one a transfer in
 * the dashboard moved it to, fails with {@link BackupDatabaseMoved}. A row
 * without the nested database fails with `placement-unknown`: Dokploy joins
 * it (`services/backup.ts:28-41`, v0.31.4), so its absence shows nothing
 * about where the database runs.
 */
export const checkPlacement = (
  row: BackupApi.BackupRow,
  recorded: RecordedPlace,
  written?: true,
) => {
  const { engine, id } = databaseOf(recorded.database);
  const nested = row[engine];
  if (nested === null || nested === undefined) {
    return Effect.fail(new BackupUnsupported({ reason: "placement-unknown", id }));
  }
  const serverId = recorded.serverId ?? null;
  return nested.serverId === serverId
    ? Effect.void
    : Effect.fail(
        new BackupDatabaseMoved({
          databaseId: id,
          recorded: serverId,
          live: nested.serverId,
          ...(written === undefined ? {} : { written }),
        }),
      );
};

/**
 * Fail unless the recorded server, when there is one, can take workloads
 * and still runs the recorded Swarm node: `WorkloadServerUnusable`
 * otherwise, `node-changed` when its address now reaches another machine.
 * `cluster.getNodes` fails when Dokploy cannot reach the server, so an
 * unreachable server fails too.
 */
export const checkNode = (recorded: RecordedPlace) =>
  recorded.serverId === undefined
    ? Effect.void
    : Effect.asVoid(serverPlacement(recorded.serverId, recorded.nodeId));

/** Fail with `unmanaged` unless the database row holds an Alchemy marker for its own id. */
const checkManaged = (row: DatabaseApi.DatabaseBackups, id: string) => {
  const label = markerLabel(row.labelsSwarm);
  return (label === undefined ? undefined : decodeMarker(label))?.projectId === id
    ? Effect.void
    : Effect.fail(new BackupUnsupported({ reason: "unmanaged", id }));
};

/**
 * Right before a create, once every other read is done: the server's
 * node, then the database row read again, which must still name the
 * server the backup was admitted on and hold its marker. Dokploy runs the
 * new backup's job where that row says.
 */
const confirmDatabase = Effect.fn(function* (database: BackupDatabase, place: RecordedPlace) {
  yield* checkNode(place);
  const { engine, id } = databaseOf(database);
  const row = yield* DatabaseApi.backupsOf(engine, id);
  const serverId = place.serverId ?? null;
  if (row.serverId !== serverId) {
    return yield* new BackupDatabaseMoved({
      databaseId: id,
      recorded: serverId,
      live: row.serverId,
    });
  }
  yield* checkManaged(row, id);
});

/**
 * Fail unless the target is self-hosted, the database holds the ownership
 * marker of an Alchemy stack, any stack, for its own id, runs where
 * `recorded` says, or anywhere for a new backup, on a server that can take
 * workloads and runs the recorded node, or, with no node recorded yet,
 * runs the database's own Swarm service, and the destination passes
 * {@link checkDestination}. `disabling` an existing backup admits a
 * database that moved, and skips the server's node: a disabled job runs
 * nothing there.
 */
const admit = Effect.fn(function* (
  desired: DesiredBackup,
  stamp: TargetStamp,
  recorded: RecordedPlace | undefined,
  disabling: boolean,
) {
  if (stamp.instanceId === undefined) {
    return yield* new BackupUnsupported({ reason: "cloud", id: undefined });
  }
  const { engine, id } = databaseOf(desired.database);
  const row = yield* DatabaseApi.backupsOf(engine, id);
  // State without a recorded server counts as the Dokploy server only
  // while the row reads no server.
  const serverId = recorded === undefined ? row.serverId : (recorded.serverId ?? null);
  if (row.serverId !== serverId && !disabling) {
    return yield* new BackupDatabaseMoved({
      databaseId: id,
      recorded: serverId,
      live: row.serverId,
    });
  }
  yield* checkManaged(row, id);
  const databaseName = desired.databaseName ?? row.databaseName;
  if (databaseName === undefined) {
    return yield* invalid("databaseName", "is required: the database row names none.");
  }
  const destination = yield* DestinationApi.one(desired.destinationId);
  yield* checkDestination(destination, BackupUnsupported);
  let nodeId = recorded?.nodeId;
  if (serverId !== null && !disabling) {
    const placement = yield* serverPlacement(serverId, nodeId);
    // The node is recorded only once the database's own service is found
    // on it: the panel row alone does not show that the address the
    // registration reaches now is still the database's machine.
    if (nodeId === undefined) {
      const found = yield* DockerApi.resolveService(
        { applicationId: id, appName: row.appName, workload: engine, neverDeployed: false },
        placement,
      );
      if (found._tag !== "Found") {
        return yield* new BackupDatabaseUnplaced({ databaseId: id, serverId });
      }
    }
    nodeId = placement.nodeId;
  }
  return {
    databaseAppName: row.appName,
    databaseName,
    storage: storageOf(destination),
    serverId,
    nodeId,
  } satisfies Admitted;
});

/** A server and its node as attributes hold them: both left out for the Dokploy server. */
const placementOf = (place: {
  readonly serverId?: string | null | undefined;
  readonly nodeId?: string | undefined;
}) =>
  place.serverId === null || place.serverId === undefined
    ? {}
    : {
        serverId: place.serverId,
        ...(place.nodeId === undefined ? {} : { nodeId: place.nodeId }),
      };

/**
 * The id of a backup of an older generation of this resource that is still
 * there under `RemovalPolicy.retain()`, while a replacement is in flight or
 * its delete of the old backup has not finished: the engine would keep it,
 * and it would run beside the new one.
 */
const retainedGeneration = Effect.fn(function* (fqn: string) {
  if ((yield* Stack).resources[fqn]?.RemovalPolicy !== "retain") return undefined;
  const row = yield* stateRow(fqn, TYPE);
  let old = row?.status === "replacing" || row?.status === "replaced" ? row.old : undefined;
  while (old !== undefined) {
    const attr = old.attr as Recorded | undefined;
    if (attr !== undefined) {
      const backupId = attr.backupId ?? (yield* findAttempt(attr))?.backupId;
      if (backupId !== undefined && (yield* findBackup(backupId)) !== undefined) return backupId;
    }
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  return undefined;
});

/** The attributes of a row Dokploy answers, as `list` reports it. */
const listedAttributes = (
  row: BackupApi.BackupRow,
  engine: BackupApi.BackupEngine,
  target: TargetStamp,
): BackupAttributes => ({
  backupId: row.backupId,
  appName: row.appName,
  database: { [`${engine}Id`]: row[`${engine}Id`] ?? "" } as BackupDatabase,
  databaseAppName: row[engine]?.appName ?? "",
  destinationId: row.destinationId,
  prefix: row.prefix,
  schedule: row.schedule,
  enabled: row.enabled === true,
  databaseName: row.database,
  target,
  markerValue: row.customName ?? undefined,
});

/** Whether the backup exists, with a reported absence confirmed by its database's list. */
const backupExists = (output: BackupAttributes) =>
  confirmedExists(
    "backup",
    output.target,
    output.backupId,
    Effect.map(findBackup(output.backupId), (live) => live !== undefined),
    Effect.map(databaseBackups(output.database), (rows) =>
      rows.some((row) => row.backupId === output.backupId),
    ),
  );

/**
 * The backup row, read once, or `undefined` once its database's list
 * agrees it is gone. A row the direct read misses but the list still shows
 * fails with {@link AbsenceNotConfirmed}. Nothing is cached: drift reads
 * the row now, and judges it by this one answer.
 */
const observeBackup = Effect.fn(function* (recorded: BackupAttributes) {
  const live = yield* findBackup(recorded.backupId);
  if (live !== undefined) return live;
  const listed = yield* databaseBackups(recorded.database);
  if (listed.some((row) => row.backupId === recorded.backupId)) {
    return yield* new AbsenceNotConfirmed({ object: "backup", id: recorded.backupId });
  }
  return undefined;
});

/**
 * Bring the backup to the props: read it, check the witness, the database
 * and the folder, then write the whole backup, the marker in `customName`
 * and retention cleared, and read it back. Every reconcile writes: Dokploy
 * schedules the job again only on a write, and that is what gives the job
 * a database's new password.
 *
 * A declared prefix the row does not hold is written in place, to the
 * folder checked right before. Any write whose answer is lost can land
 * later, after writes that succeeded, so state first records the prefix
 * it sends among the unconfirmed ones, through `checkpoint`, and keeps it
 * there unless the write is confirmed.
 */
const converge = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly current: Settled;
  readonly desired: DesiredBackup;
  readonly admitted: Admitted;
  readonly owner: Owner;
  readonly checkpoint: (attr: Recorded) => ReturnType<typeof checkpointAttributes>;
}) {
  const { current, desired, admitted } = input;
  const { backupId } = current;
  const target = yield* Target;
  const expected = compactMarker(input.owner, backupId);
  const readLive = Effect.flatMap(findBackup(backupId), (live) =>
    live === undefined
      ? Effect.fail(new ObjectGone({ object: "backup", id: backupId, replaceable: true }))
      : Effect.succeed(live),
  );
  const live = yield* readLive;
  if (!witnessed(live.customName, current, expected, attemptName)) {
    return yield* new BackupOwnershipChanged({ backupId, reason: "marker" });
  }
  const changed = targetChange(live, current);
  if (changed !== undefined)
    return yield* new BackupOwnershipChanged({ backupId, reason: changed });
  const prefix = desired.prefix ?? current.prefix;
  const write = writeOf(desired, admitted.databaseName, prefix, expected);
  // The row the write enables the job on, read after the database was
  // admitted, must still show the database where state recorded it: the
  // write schedules the job with the database as the row then reads.
  if (write.enabled) yield* checkPlacement(live, current);
  // Read again right before the write that enables the job: a backup made
  // since the last read could share the folder. The folder is the one the
  // write gives the row.
  yield* checkFolder(
    admitted.storage,
    admitted.databaseAppName,
    prefix,
    backupId,
    BackupFolderAtRisk,
  );
  let last = live;
  if (write.enabled) {
    // Once every other read is done, the server's node, then the row read
    // again: an address that now reaches another machine, or a database
    // moved during the reads above, would get the destination's keys at
    // the first run. A write that turns the job off needs neither.
    yield* checkNode(current);
    const fresh = yield* readLive;
    if (!witnessed(fresh.customName, current, expected, attemptName)) {
      return yield* new BackupOwnershipChanged({ backupId, reason: "marker" });
    }
    const again = targetChange(fresh, current);
    if (again !== undefined) return yield* new BackupOwnershipChanged({ backupId, reason: again });
    yield* checkPlacement(fresh, current);
    last = fresh;
  }
  yield* target.assertWritable;
  // The prefix this write sends goes into state first, beside the one the
  // row was last read with.
  const lost = stillUnconfirmed(current, last.prefix);
  const origin = createPrefixOf(current);
  const witness = withPrefixes(current, last.prefix, [...lost, prefix], origin);
  // Drift repair records nothing; it writes only the folder the row has.
  if (!(yield* input.checkpoint(witness)) && prefix !== last.prefix) {
    return yield* new BackupRepairNeedsDeploy({ fqn: input.fqn, change: "prefix" });
  }
  yield* BackupApi.update(backupId, databaseOf(current.database).engine, write);
  // Dokploy keeps its jobs in its own process, so this verifies the
  // configuration, not a registered job.
  const written = yield* readLive;
  const moved = targetChange(written, witness);
  if (moved !== undefined) {
    return yield* new BackupOwnershipChanged({ backupId, reason: moved, written: true });
  }
  if (write.enabled) yield* checkPlacement(written, current, true);
  const fields = unapplied(written, write);
  if (fields.length > 0) return yield* new BackupWriteNotApplied({ backupId, fields });
  // This write is confirmed; earlier lost ones may still land.
  return withPrefixes<Settled>(
    {
      backupId,
      appName: live.appName,
      database: current.database,
      databaseAppName: admitted.databaseAppName,
      destinationId: desired.destinationId,
      prefix,
      schedule: desired.schedule,
      enabled: desired.enabled,
      databaseName: admitted.databaseName,
      ...(desired.databaseRevision === undefined
        ? {}
        : { databaseRevision: desired.databaseRevision }),
      ...placementOf(current),
      target: current.target,
      markerValue: expected,
      ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
    } satisfies BackupAttributes,
    prefix,
    lost,
    origin,
  );
});

/**
 * Delete the backup and read it gone. Dokploy cancels the job as it
 * deletes the row, enabled or not. The dumps stay in the bucket.
 */
const removeBackup = Effect.fn(function* (backupId: string) {
  // Its 400 "Backup not found", the only one with a description, means
  // gone; the read below decides.
  yield* BackupApi.remove(backupId).pipe(
    Effect.catchTag("Dokploy.RequestFailed", (error) =>
      error.reason === "BadRequest" && error.description !== undefined
        ? Effect.void
        : Effect.fail(error),
    ),
  );
  if ((yield* findBackup(backupId)) !== undefined) {
    return yield* new BackupDeleteUnconfirmed({ backupId });
  }
});

/**
 * The backups other than `own` that a create of this resource whose
 * answer was lost made after its retry claimed its own: disabled, holding
 * its token in `customName`, and on the database and folder state records.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string) {
  if (recorded.attempt === undefined) return [];
  const customName = attemptName(recorded.attempt);
  const found: Array<string> = [];
  for (const entry of yield* databaseBackups(recorded.database)) {
    if (entry.backupId === own || entry.customName !== customName) continue;
    const row = yield* findBackup(entry.backupId);
    if (
      row !== undefined &&
      row.customName === customName &&
      row.enabled !== true &&
      // A create is sent with one prefix, which later writes do not change.
      targetChange(row, recorded, [createPrefixOf(recorded)]) === undefined
    ) {
      found.push(row.backupId);
    }
  }
  return found;
});

/** Delete each of {@link strays}. */
const removeStrays = Effect.fn(function* (recorded: Recorded, own: string) {
  const backupIds = yield* strays(recorded, own);
  if (backupIds.length > 0) yield* (yield* Target).assertDeletable;
  for (const backupId of backupIds) yield* removeBackup(backupId);
});

/** Whether the live row differs from what the props would write. */
const drifted = (
  output: BackupAttributes,
  desired: DesiredBackup,
  live: BackupApi.BackupRow | undefined,
) => {
  if (live === undefined || output.markerValue === undefined) return true;
  const write = writeOf(
    desired,
    desired.databaseName ?? output.databaseName,
    desired.prefix ?? output.prefix,
    output.markerValue,
  );
  return (
    targetChange(live, output) !== undefined ||
    // A row a lost write moved is written again, and its prefix confirmed.
    live.prefix !== output.prefix ||
    unapplied(live, write).length > 0
  );
};

export const BackupProvider = () =>
  Provider.succeed(Backup, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["backupId", "appName"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new BackupRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BackupTypeChanged);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // A backup never moves to another database: the new one is made, in
      // its own folder, before the old one is deleted.
      const replace = { action: "replace" } as const;
      const database = (news as { readonly database?: unknown }).database;
      const declared = isResolved(database) ? yield* checkDatabase(database) : undefined;
      if (declared === undefined || !sameDatabase(declared, recorded.database)) {
        // The engine would keep a retained old backup running beside the
        // new one, so a replacement that might happen is refused before
        // any write.
        if ((yield* Stack).resources[fqn]?.RemovalPolicy === "retain") {
          return yield* new BackupUnsupported({ reason: "retained", id: recorded.backupId });
        }
        return replace;
      }
      // An older generation still there, now under retain(), would be
      // dropped from state still running once this one settles, even
      // when nothing else changed.
      const retained = yield* retainedGeneration(fqn);
      if (retained !== undefined) {
        return yield* new BackupUnsupported({ reason: "retained", id: retained });
      }
      if (recorded.backupId === undefined) return undefined;
      if (!(yield* backupExists(recorded))) return replace;
      if (!isResolved(news)) return undefined;
      const desired = yield* checkProps(news as BackupProps);
      const live = yield* findBackup(recorded.backupId);
      if (drifted(recorded, desired, live)) return { action: "update" as const };
      if ((yield* strays(recorded, recorded.backupId)).length > 0) {
        return { action: "update" as const };
      }
      // A job left enabled on a database moved elsewhere, or on a server
      // whose address now reaches another machine, would go on dumping
      // there.
      if (desired.enabled && live !== undefined) {
        yield* checkPlacement(live, recorded);
        yield* checkNode(recorded);
      }
      // Nothing to write, but the destination may have changed since the
      // last deploy, and a backup made since then could share the folder.
      const destination = yield* DestinationApi.one(desired.destinationId);
      yield* checkDestination(destination, BackupUnsupported);
      yield* checkFolder(
        storageOf(destination),
        recorded.databaseAppName,
        recorded.prefix,
        recorded.backupId,
        BackupFolderAtRisk,
      );
      return undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new BackupRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BackupTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.backupId === undefined) return output;
        // One read decides both whether the row exists and where it runs,
        // so a row gone between two reads is never judged by the first.
        const live = yield* observeBackup(recorded);
        if (live === undefined) return undefined;
        // Drift detection compares this answer with state, and would report
        // a job left running on a moved database, or on a server whose
        // address now reaches another machine, as unchanged. So a job the
        // row shows enabled, whatever state says, must still run where
        // state records it: a mismatch, or a read that fails, fails the
        // read, and state keeps its server and node. Only a backup on a
        // server reads the node; a deploy with `enabled: false` and destroy
        // do not come here.
        const enabled = live.enabled === true;
        if (enabled) {
          yield* checkPlacement(live, recorded);
          yield* checkNode(recorded);
        }
        // A job turned on or off in the dashboard is drift.
        return enabled === recorded.enabled ? recorded : { ...recorded, enabled };
      }
      const backupId = (olds as { readonly backupId?: unknown } | undefined)?.backupId;
      if (backupId !== undefined) {
        return yield* new BackupUnsupported({
          reason: "adoption",
          id: typeof backupId === "string" ? backupId : undefined,
        });
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no backup is claimed by its name.
      return undefined;
    }),

    /**
     * Every backup an Alchemy stack created on the target, from any stack
     * and stage: those whose `customName` is a compact marker naming the
     * backup's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the origin
     * of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const listed: Array<BackupAttributes> = [];
      for (const environment of yield* ProjectApi.serviceIds()) {
        for (const field of Object.keys(ID_FIELDS) as Array<keyof typeof ID_FIELDS>) {
          const engine = ID_FIELDS[field];
          for (const id of environment[engine]) {
            for (const entry of yield* databaseBackups({ [field]: id } as BackupDatabase)) {
              if (!isCompactMarkerOf(entry.customName, entry.backupId)) continue;
              const live = yield* findBackup(entry.backupId);
              if (live !== undefined) listed.push(listedAttributes(live, engine, stamp));
            }
          }
        }
      }
      return listed;
    }),

    // Backups go before the databases, environments and projects that hold them.
    nuke: {
      dependsOn: [
        "Dokploy.Postgres",
        "Dokploy.MySQL",
        "Dokploy.MariaDB",
        "Dokploy.Mongo",
        "Dokploy.Environment",
        "Dokploy.Project",
      ],
    },

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new BackupRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BackupTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      if (recorded !== undefined && !sameDatabase(recorded.database, desired.database)) {
        return yield* new BackupUnsupported({
          reason: "move",
          id: recorded.backupId,
          destroyUnfinished: (yield* resumedDestroy(fqn, TYPE, instanceId)) !== undefined,
        });
      }
      const owner = yield* currentOwner(fqn);
      const retained = yield* retainedGeneration(fqn);
      if (retained !== undefined) {
        return yield* new BackupUnsupported({ reason: "retained", id: retained });
      }
      const disabling = !desired.enabled && recorded?.backupId !== undefined;
      const admitted = yield* admit(desired, stamp, recorded, disabling);
      const attributesOf = (backupId: string, appName: string, prefix: string, attempt?: string) =>
        ({
          backupId,
          appName,
          database: desired.database,
          databaseAppName: admitted.databaseAppName,
          destinationId: desired.destinationId,
          prefix,
          schedule: desired.schedule,
          enabled: false,
          databaseName: admitted.databaseName,
          ...placementOf(admitted),
          target: stamp,
          ...(attempt === undefined ? {} : { attempt }),
        }) satisfies BackupAttributes;
      let current = recorded?.backupId === undefined ? undefined : recorded;
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          current = attributesOf(found.backupId, "", recorded.prefix, recorded.attempt);
        }
      }
      // A retry reuses the folder its token was sent with, and the write
      // after the create moves the row to a prefix declared since. Without
      // a declared one, the generated folder is fixed per generation.
      const prefix =
        current?.prefix ??
        recorded?.prefix ??
        desired.prefix ??
        (yield* createPhysicalName({ id, instanceId }));
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      if (current === undefined) {
        yield* checkFolder(
          admitted.storage,
          admitted.databaseAppName,
          prefix,
          undefined,
          BackupFolderAtRisk,
        );
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID().replaceAll("-", "");
        // The server and node go into state with the token: a retry finds
        // the row only while the database still runs there.
        const attempt = {
          attempt: token,
          target: stamp,
          database: desired.database,
          prefix,
          ...placementOf(admitted),
        };
        yield* target.assertWritable;
        if (!(yield* checkpoint(attempt))) return yield* new BackupRepairNeedsDeploy({ fqn });
        // The organization's backups, read for the folder check, include
        // the database row, but it is not checked there: read it again,
        // with the node, right before the create, disabled or not.
        yield* confirmDatabase(desired.database, attempt);
        const { engine, id: databaseId } = databaseOf(desired.database);
        // Disabled until the full write, so a create that lands while its
        // answer is lost leaves no job running.
        const sent = yield* Effect.result(
          BackupApi.create(engine, databaseId, {
            ...writeOf(desired, admitted.databaseName, prefix, attemptName(token)),
            enabled: false,
          }),
        );
        const refused = Result.isFailure(sent) ? sent.failure : undefined;
        // The one refusal that proves no row was inserted.
        if (refused?._tag === "Dokploy.BackupInputRefused") return yield* refused;
        // Before v0.31.11 the answer has no id. Use the same token lookup
        // on every release, including after a lost answer.
        const made = yield* findAttempt(attempt);
        if (made === undefined) {
          // A 400 is an answer: Dokploy refused, and inserted nothing.
          if (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
            return yield* refused;
          }
          return yield* new BackupCreateUnconfirmed({ fqn });
        }
        current = attributesOf(made.backupId, "", prefix, token);
        yield* checkpoint(current);
      }
      // Before the folder check, which such a backup, in the same folder,
      // would fail.
      yield* removeStrays(current, current.backupId);
      return yield* converge({ fqn, current, desired, admitted, owner, checkpoint });
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, BackupTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const backupId = recorded.backupId ?? (yield* findAttempt(recorded))?.backupId;
      if (backupId === undefined) return;
      yield* removeStrays(recorded, backupId);
      const live = yield* findBackup(backupId);
      if (live === undefined) return;
      if (force === true) {
        // Nuke passes what `list` saw: a compact marker naming this id.
        if (
          !isCompactMarkerOf(recorded.markerValue, backupId) ||
          live.customName !== recorded.markerValue
        ) {
          return yield* new BackupOwnershipChanged({ backupId, reason: "marker" });
        }
      } else {
        const expected = compactMarker(yield* currentOwner(fqn), backupId);
        if (!witnessed(live.customName, recorded, expected, attemptName)) {
          return yield* new BackupOwnershipChanged({ backupId, reason: "marker" });
        }
      }
      const changed = targetChange(live, recorded);
      if (changed !== undefined) {
        return yield* new BackupOwnershipChanged({ backupId, reason: changed });
      }
      yield* target.assertDeletable;
      yield* removeBackup(backupId);
    }),
  });
