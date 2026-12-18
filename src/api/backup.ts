import * as DokployBackup from "@distilled.cloud/dokploy/backup";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { Data, Effect, Schema, SchemaGetter } from "effect";
import { Endpoint } from "./destination.ts";
import {
  Ignored,
  mutation,
  onlyDokployDenials,
  query,
  whenBadRequest,
  whenKnown,
  whenNotFound,
} from "./operation.ts";

// `backup.one` returns the database row whole, its password and MySQL's
// root password included (`backup/backup.one.json`, `backup.one.mysql.json`),
// and `metadata`, which holds a Compose database's user and password. Only
// the database's `appName` and `serverId`, and whether `metadata` is set,
// are decoded. A refused manual run can quote `pg_dump`'s and rclone's
// output; no Dokploy message is kept.

/** No backup with this id exists. */
export class BackupNotFound extends Data.TaggedError("Dokploy.BackupNotFound")<{
  readonly backupId: string;
}> {
  override get message() {
    return `Dokploy has no backup ${this.backupId}.`;
  }
}

/**
 * Dokploy refused a backup's fields before it wrote anything: a field
 * missing, or a `customName` it does not accept. It is the only refusal of
 * `backup.create` that proves no row was inserted.
 */
export class BackupInputRefused extends Data.TaggedError("Dokploy.BackupInputRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the backup's fields, so nothing was written.";
  }
}

/**
 * Dokploy answered a manual backup with a refusal: the dump, the upload or
 * a step after them failed. `runBackup` also fails with it when the
 * request failed but the one run row tied to the run ended in `error`.
 * The backup's run rows say whether a dump was written. Dokploy's message
 * is not kept: it can quote the dump's output.
 */
export class BackupRunFailed extends Data.TaggedError("Dokploy.BackupRunFailed")<{
  readonly backupId: string;
  /**
   * The run row that ended in `error`, when `runBackup` tied one to the
   * run. Left out when Dokploy refused the run and no new run row shows
   * it, as when the refusal came before the run left one.
   */
  readonly deploymentId?: string;
}> {
  override get message() {
    const row =
      this.deploymentId === undefined
        ? "No new run row shows it."
        : `Its run row ${this.deploymentId} ended in error.`;
    return `Dokploy reported the manual run of backup ${this.backupId} as failed. ${row} The run rows show whether a dump was uploaded.`;
  }
}

// `backup.one` answers a missing id with a 404, and the routes that need the
// backup before they write with the same text in a 400
// (`backup.one.not-found.json`, `backup.update.not-found.json`), which
// cannot prove absence: read the backup first.
const missing = (backupId: string) =>
  whenNotFound(/^Backup not found$/, () => new BackupNotFound({ backupId }));

const wrappedMissing = whenKnown(
  "BadRequest",
  /^Backup not found$/,
  "Dokploy found no such backup",
);

/** The engines whose database backups this provider makes. */
export type BackupEngine = "postgres" | "mysql" | "mariadb" | "mongo";

const IsSet = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value !== null && value !== undefined),
    encode: SchemaGetter.transform((set) => (set ? {} : null)),
  }),
);

/** The service a backup or a volume backup nests: its `appName` and server, nothing else. */
export const ServiceRef = Schema.NullOr(
  Schema.Struct({ appName: Schema.String, serverId: Schema.NullOr(Schema.String) }),
);

/**
 * A backup as `backup.one` answers it, with only the fields the provider
 * reads. Fixtures: `backup/backup.one.json`, `backup.one.mysql.json`,
 * `backup.one.defaults.json`, `backup.one.after-update.json`.
 */
export const BackupRow = Schema.Struct({
  backupId: Schema.String,
  /** Dokploy's own name for the backup, `backup-...`. */
  appName: Schema.String,
  schedule: Schema.String,
  /** `null` when the create left it out; Dokploy then never schedules it. */
  enabled: Schema.NullOr(Schema.Boolean),
  /** The database inside the server that is dumped. */
  database: Schema.String,
  prefix: Schema.String,
  customName: Schema.NullOr(Schema.String),
  serviceName: Schema.NullOr(Schema.String),
  destinationId: Schema.String,
  keepLatestCount: Schema.NullOr(Schema.Number),
  backupType: Schema.String,
  databaseType: Schema.String,
  postgresId: Schema.NullOr(Schema.String),
  mysqlId: Schema.NullOr(Schema.String),
  mariadbId: Schema.NullOr(Schema.String),
  mongoId: Schema.NullOr(Schema.String),
  libsqlId: Schema.NullOr(Schema.String),
  composeId: Schema.NullOr(Schema.String),
  /** Whether `metadata` is set; nothing else of it is kept. */
  hasMetadata: IsSet,
  postgres: ServiceRef,
  mysql: ServiceRef,
  mariadb: ServiceRef,
  mongo: ServiceRef,
  libsql: ServiceRef,
  compose: ServiceRef,
  /** The storage the backup writes to; Dokploy nests the destination without its keys. */
  destination: Schema.Struct({ endpoint: Endpoint, bucket: Schema.String }),
}).pipe(Schema.encodeKeys({ hasMetadata: "metadata" }));
export type BackupRow = typeof BackupRow.Type;

/**
 * The fields a create and a full update both send. Retention is never set:
 * a create leaves `keepLatestCount` out, an update sends `null`.
 */
export interface BackupWrite {
  readonly schedule: string;
  readonly enabled: boolean;
  readonly prefix: string;
  readonly customName: string;
  readonly destinationId: string;
  /** The database inside the server to dump. */
  readonly database: string;
}

/**
 * Create a database backup of `engine` database `databaseId`. Through
 * v0.31.10 the answer is empty (`backup/backup.create.json`); v0.31.11
 * returns the inserted row. Discard either answer before the span ends.
 * Find the row under the database's backups. Dokploy inserts, schedules
 * and audits it in one `try`, so any 400 but {@link BackupInputRefused}
 * may come after the insert. Sent once, never retried.
 */
export const create = (engine: BackupEngine, databaseId: string, write: BackupWrite) =>
  DokployBackup.createBackup({
    ...write,
    databaseType: engine,
    backupType: "database",
    [`${engine}Id`]: databaseId,
  }).pipe(
    mutation(
      "backup.create",
      Ignored,
      whenBadRequest(/^Input validation failed$/, () => new BackupInputRefused()),
    ),
  );

/** Read a backup. */
export const one = (backupId: string) =>
  DokployBackup.getBackup({ backupId }).pipe(query("backup.one", BackupRow, missing(backupId)));

/**
 * Write the whole backup: Dokploy requires every field of
 * {@link BackupWrite} but `customName`, which it keeps when left out, and
 * `keepLatestCount`, `serviceName`, `metadata` and `databaseType`
 * (`backup/backup.update.partial.json`). `keepLatestCount`, `serviceName`
 * and `metadata` are sent `null`. It cannot move a backup to another
 * database. Afterwards Dokploy cancels the job and schedules it again when
 * enabled. Answers an empty body. Sent once.
 */
export const update = (backupId: string, engine: BackupEngine, write: BackupWrite) =>
  DokployBackup.updateBackup({
    ...write,
    backupId,
    databaseType: engine,
    keepLatestCount: null,
    serviceName: null,
    metadata: null,
  }).pipe(
    mutation(
      "backup.update",
      Ignored,
      whenBadRequest(/^Input validation failed$/, () => new BackupInputRefused()),
      wrappedMissing,
    ),
  );

/**
 * Delete the row, then cancel its job (`schedule/backup.remove.enabled.json`).
 * The dumps stay in the bucket. Answers the deleted row, of which only the
 * id is kept. Sent once.
 */
export const remove = (backupId: string) =>
  DokployBackup.deleteBackup({ backupId }).pipe(
    mutation("backup.remove", Schema.Struct({ backupId: Schema.String }), wrappedMissing),
    Effect.map((row) => row.backupId),
  );

const MANUAL_RUNS = {
  postgres: (backupId: string) => DokployBackup.manualBackupPostgres({ backupId }),
  mysql: (backupId: string) => DokployBackup.manualBackupMySql({ backupId }),
  mariadb: (backupId: string) => DokployBackup.manualBackupMariadb({ backupId }),
  mongo: (backupId: string) => DokployBackup.manualBackupMongo({ backupId }),
} satisfies Record<BackupEngine, unknown>;

const MANUAL_OPERATIONS: Record<BackupEngine, string> = {
  postgres: "backup.manualBackupPostgres",
  mysql: "backup.manualBackupMySql",
  mariadb: "backup.manualBackupMariadb",
  mongo: "backup.manualBackupMongo",
};

/**
 * Dump the database and upload it now, then apply the backup's retention.
 * The request lasts the whole run and answers `true`
 * (`backup/backup.manualBackupPostgres.success.json`); every run leaves a
 * run row. Any refusal is {@link BackupRunFailed}, with no Dokploy text
 * (`backup.manualBackupPostgres.wrong-database.json`,
 * `backup.manualBackupMySql.mysql-wrong-database.json`). A 401 or 403
 * counts as Dokploy's denial, a `RequestFailed` with reason
 * `Unauthorized` or `Forbidden`, only as its JSON error of this procedure
 * ({@link onlyDokployDenials}). Sent once: a retry would dump again.
 */
export const manualRun = (engine: BackupEngine, backupId: string) =>
  MANUAL_RUNS[engine](backupId).pipe(
    onlyDokployDenials(MANUAL_OPERATIONS[engine]),
    mutation(MANUAL_OPERATIONS[engine], Schema.Literal(true), (failure) =>
      failure._tag === "BadRequest" ? new BackupRunFailed({ backupId }) : undefined,
    ),
    Effect.asVoid,
  );

/** Any JSON array, decoded to `undefined`: only that the listing ran is kept. */
const Listed = Schema.Array(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.Undefined, {
    decode: SchemaGetter.transform(() => undefined),
    encode: SchemaGetter.transform(() => []),
  }),
);

/**
 * The search that lists the root of a destination's bucket field. Dokploy
 * splits `search` at its last `/`: the part before is the folder, with
 * its slashes trimmed, and the part after filters names. So `/` lists the
 * root with no filter, as an empty search would (`routers/backup.ts:537-547`
 * and `578-586`, v0.31.4; `utils/backups/utils.ts:71-76`). An empty search
 * never reaches the route: `@dokploy/trpc-openapi` 0.0.18
 * (`apps/dokploy/package.json:69`) drops every empty query value, so
 * `search=` arrives missing, and the required `search` (router line 510)
 * fails with a 400 `Input validation failed` before the route runs.
 */
export const ROOT_SEARCH = "/";

/**
 * The 400s of `backup.listBackupFiles` whose message is fixed, with the
 * description the provider gives each. Any other message, such as an SSH
 * error that names the server's address, is dropped. The route sends every
 * failure as a 400 with the error's message (router lines 587-596), and
 * `execAsyncRemote` fails with these (`utils/process/execAsync.ts:173-290`).
 */
const LISTING_REFUSALS = [
  [/^Input validation failed$/, "Dokploy refused the request's input"],
  [/^Destination not found$/, "the destination was not found"],
  [/^Server not found$/, "the server was not found"],
  [/^No SSH key available for this server$/, "the server has no SSH key"],
  [/^SSH connection error: /, "Dokploy could not connect to the server over SSH"],
  [/^Authentication failed: /, "the server refused Dokploy's SSH key"],
  [
    /^Remote command failed with exit code \d+$/,
    "rclone failed on the server: it could not reach the endpoint, or found no such bucket",
  ],
  [/^Failed to parse backup files list$/, "rclone printed no JSON listing"],
] as const;

/**
 * List the root of a destination's bucket field from server `serverId`,
 * to show that the server reaches the bucket. `backup.listBackupFiles`
 * with {@link ROOT_SEARCH} runs `rclone lsjson` of `:s3:<bucket field>`
 * over SSH on that server, parses its output as JSON, and answers the
 * entries it lists, `[]` for an empty bucket, or any failure as a 400, a
 * missing bucket's "directory not found" included
 * (`routers/backup.ts:506-598`, v0.31.4). The probe of this route
 * (`remote/main/backup.listBackupFiles.with-server.json`) searched a
 * backup's folder, not the root, and kept only how many entries it
 * answered. The entries are not kept. Sent once, with no retry, as
 * {@link filesOf}. A failure is a `RequestFailed` with no Dokploy text,
 * described when its message is one of {@link LISTING_REFUSALS}.
 */
export const bucketListed = (destinationId: string, serverId: string) =>
  DokployBackup.listBackupFiles({ destinationId, search: ROOT_SEARCH, serverId }).pipe(
    Retry.none,
    query(
      "backup.listBackupFiles",
      Listed,
      ...LISTING_REFUSALS.map(([message, description]) =>
        whenKnown("BadRequest", message, description),
      ),
    ),
  );

/** A dump in a backup's folder. Fixture: `backup/backup.listBackupFilesByBackupId.json`. */
export const BackupFile = Schema.Struct({
  /** The exact object name, including any backup appName prefix and encryption suffix `.bin`. */
  name: Schema.String,
  size: Schema.Number,
  /** When the storage last wrote it, as an ISO time. */
  modifiedAt: Schema.String,
}).pipe(Schema.encodeKeys({ name: "Name", size: "Size", modifiedAt: "ModTime" }));
export type BackupFile = typeof BackupFile.Type;

/**
 * The dumps Dokploy lists, newest first. Through v0.31.7 it lists all dumps
 * in the folder. From v0.31.8 it filters by the backup's appName and legacy
 * names, including encrypted dumps (`getBackupFilesInclude` in
 * `utils/backups/utils.ts`). A missing folder lists nothing.
 * Sent once, with no retry: Dokploy resolves the database's
 * server again for each request and runs `rclone` there with the
 * destination's keys (`utils/backups/files.ts:43-102,112-138`, v0.31.4), so
 * a retry could reach a server the caller's checks never saw.
 */
export const filesOf = (backupId: string) =>
  DokployBackup.listBackupFilesByBackupId({ backupId }).pipe(
    Retry.none,
    query("backup.listBackupFilesByBackupId", Schema.Array(BackupFile), missing(backupId)),
  );
