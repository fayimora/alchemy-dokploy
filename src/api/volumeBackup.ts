import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Schema } from "effect";
import { missingApplication } from "./application.ts";
import { ServiceRef } from "./backup.ts";
import { missingCompose } from "./compose.ts";
import { missingDatabase, type Engine } from "./database.ts";
import { IdsOf, mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";

// `volumeBackups.one` nests the whole Compose row, its env, its file and
// its webhook token in plain text (`volume/volumeBackups.one.json`); none
// is decoded. The other answers carry no secret.

/** No volume backup with this id exists. */
export class VolumeBackupNotFound extends Data.TaggedError("Dokploy.VolumeBackupNotFound")<{
  readonly volumeBackupId: string;
}> {
  override get message() {
    return `Dokploy has no volume backup ${this.volumeBackupId}.`;
  }
}

/**
 * Dokploy refused the volume: it ties no volume of that name to the service
 * (`volume/volumeBackups.create.foreign-volume.json`). Nothing was written.
 */
export class VolumeNotOwnedByService extends Data.TaggedError("Dokploy.VolumeNotOwnedByService")<{
  readonly volumeName: string;
}> {
  override get message() {
    return `Dokploy does not tie volume ${this.volumeName} to the service, so no volume backup was written.`;
  }
}

/**
 * Dokploy refused a volume backup's fields before it wrote anything: a
 * field missing or not in its format (`volume/volumeBackups.update.partial.json`).
 */
export class VolumeBackupInputRefused extends Data.TaggedError("Dokploy.VolumeBackupInputRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the volume backup's fields, so nothing was written.";
  }
}

/**
 * Dokploy refused the volume backup because it does not name exactly one
 * service (`volume/volumeBackups.create.no-service.json`). Nothing was
 * written.
 */
export class VolumeBackupTargetRefused extends Data.TaggedError(
  "Dokploy.VolumeBackupTargetRefused",
)<Record<never, never>> {
  override get message() {
    return "Dokploy refused the volume backup: it must name exactly one service. Nothing was written.";
  }
}

// Every route that takes a volume backup id looks the row up first and
// answers a missing one with a 404 (`volume/volumeBackups.one.after-delete.json`).
const missing = (volumeBackupId: string) =>
  whenNotFound(/^Volume backup not found$/, () => new VolumeBackupNotFound({ volumeBackupId }));

const refusedInput = whenBadRequest(
  /^Input validation failed$/,
  () => new VolumeBackupInputRefused(),
);

const refusedTarget = whenBadRequest(
  /^A volume backup must target exactly one service$/,
  () => new VolumeBackupTargetRefused(),
);

/** The services a volume backup can belong to, by Dokploy's name for the kind. */
export type VolumeBackupKind = "application" | "compose" | Engine | "libsql";

/** The same "Service not found" 404 as on the service's own routes. */
const missingService = (kind: VolumeBackupKind, id: string) =>
  kind === "application"
    ? missingApplication(id)
    : kind === "compose"
      ? missingCompose(id)
      : missingDatabase(kind, id);

/**
 * A volume backup row, with only the fields the provider reads. Fixtures:
 * `volume/volumeBackups.create.*.json`, `volumeBackups.one.json`,
 * `volumeBackups.update.enable.json`.
 */
export const VolumeBackupRow = Schema.Struct({
  volumeBackupId: Schema.String,
  name: Schema.String,
  volumeName: Schema.String,
  prefix: Schema.String,
  /** As sent; Dokploy defaults it to `application`, even for a Compose volume. */
  serviceType: Schema.String,
  /** Dokploy's own name for the volume backup, `volumeBackup-...`. */
  appName: Schema.String,
  serviceName: Schema.NullOr(Schema.String),
  turnOff: Schema.Boolean,
  cronExpression: Schema.String,
  keepLatestCount: Schema.NullOr(Schema.Number),
  enabled: Schema.NullOr(Schema.Boolean),
  applicationId: Schema.NullOr(Schema.String),
  postgresId: Schema.NullOr(Schema.String),
  mysqlId: Schema.NullOr(Schema.String),
  mariadbId: Schema.NullOr(Schema.String),
  mongoId: Schema.NullOr(Schema.String),
  redisId: Schema.NullOr(Schema.String),
  libsqlId: Schema.NullOr(Schema.String),
  composeId: Schema.NullOr(Schema.String),
  destinationId: Schema.String,
});
export type VolumeBackupRow = typeof VolumeBackupRow.Type;

/**
 * A volume backup as a service lists it, with the service it belongs to
 * nested as its `appName` and server. Fixture: `volume/volumeBackups.list.compose.json`.
 */
export const ListedVolumeBackup = Schema.Struct({
  ...VolumeBackupRow.fields,
  application: ServiceRef,
  postgres: ServiceRef,
  mysql: ServiceRef,
  mariadb: ServiceRef,
  mongo: ServiceRef,
  redis: ServiceRef,
  libsql: ServiceRef,
  compose: ServiceRef,
});
export type ListedVolumeBackup = typeof ListedVolumeBackup.Type;

/**
 * The fields a create and a full update both send, for a volume of one
 * service of a Compose. Every write sends `serviceType: "compose"`, since
 * Dokploy stores what it gets and defaults to `application`; `turnOff:
 * false`, so no run stops the service; and `keepLatestCount: null`, so no
 * run deletes a file.
 */
export interface VolumeBackupWrite {
  readonly name: string;
  readonly volumeName: string;
  readonly prefix: string;
  /** The Compose service whose containers mount the volume. */
  readonly serviceName: string;
  readonly cronExpression: string;
  readonly destinationId: string;
  readonly enabled: boolean;
}

const fixed = { serviceType: "compose", turnOff: false, keepLatestCount: null } as const;

/** Create a volume backup of a Compose's volume. Answers the row. Sent once, never retried. */
export const create = (composeId: string, write: VolumeBackupWrite) =>
  Dokploy.volumeBackups
    .createVolumeBackup({ ...write, ...fixed, composeId })
    .pipe(
      mutation(
        "volumeBackups.create",
        VolumeBackupRow,
        missingCompose(composeId),
        refusedInput,
        refusedTarget,
        (failure) =>
          failure._tag === "Unauthorized" &&
          /^This volume does not belong to the service\.$/.test(failure.message)
            ? new VolumeNotOwnedByService({ volumeName: write.volumeName })
            : undefined,
      ),
    );

/**
 * Read a volume backup. The Compose it nests, env and file included, and
 * its destination are dropped.
 */
export const one = (volumeBackupId: string) =>
  Dokploy.volumeBackups
    .getVolumeBackup({ volumeBackupId })
    .pipe(query("volumeBackups.one", VolumeBackupRow, missing(volumeBackupId)));

/**
 * A volume backup row with the Compose it belongs to, by its id and the
 * server it runs on now (`$.compose.serverId` in `volumeBackups.one.json`);
 * `null` for a row of no Compose. Dokploy reads both again at each run.
 */
export const PlacedVolumeBackupRow = Schema.Struct({
  ...VolumeBackupRow.fields,
  compose: Schema.NullOr(
    Schema.Struct({ composeId: Schema.String, serverId: Schema.NullOr(Schema.String) }),
  ),
});
export type PlacedVolumeBackupRow = typeof PlacedVolumeBackupRow.Type;

/**
 * Read a volume backup with its Compose's id and server. The rest of the
 * Compose it nests, env and file included, and its destination are dropped.
 */
export const placed = (volumeBackupId: string) =>
  Dokploy.volumeBackups
    .getVolumeBackup({ volumeBackupId })
    .pipe(query("volumeBackups.one", PlacedVolumeBackupRow, missing(volumeBackupId)));

/**
 * Write the whole volume backup: Dokploy validates an update as a create
 * (`volume/volumeBackups.update.partial.json`). It refuses a move to
 * another service, and cancels the job, then schedules it again when the
 * row is enabled. Answers the row. Sent once.
 */
export const update = (volumeBackupId: string, write: VolumeBackupWrite) =>
  Dokploy.volumeBackups
    .updateVolumeBackup({ ...write, ...fixed, volumeBackupId })
    .pipe(
      mutation(
        "volumeBackups.update",
        VolumeBackupRow,
        missing(volumeBackupId),
        refusedInput,
        refusedTarget,
      ),
    );

/**
 * Delete the row (wire `volumeBackups.delete`). Dokploy never cancels the
 * job of an enabled row, which then fails at each tick until Dokploy
 * restarts; disable it first. Answers an empty body
 * (`volume/volumeBackups.delete.enabled.json`). Sent once.
 */
export const remove = (volumeBackupId: string) =>
  Dokploy.volumeBackups
    .deleteVolumeBackup({ volumeBackupId })
    .pipe(mutation("volumeBackups.delete", Schema.Unknown, missing(volumeBackupId)), Effect.asVoid);

/**
 * Tar the volume and upload it now, once (wire `volumeBackups.runManually`),
 * on the server of the volume backup's service. The request lasts the whole
 * run and answers an empty body whether the run uploaded or failed; only the
 * run row tells which (`volume/volumeBackups.runManually.compose.json`,
 * `.missing-bucket.json`). Dokploy answers `false` when the run failed
 * when the run threw, before or after it made its run row
 * (`routers/volume-backups.ts:309-339` in Dokploy v0.31.4). Answers whether
 * the answer was `false`. Any other answer, such as a page a proxy in front
 * of Dokploy sent without forwarding the request, fails as not Dokploy's. Sent once: a retry tars again. No
 * timeout of its own is set, so the client's applies: Node's `fetch` gives
 * up on an answer whose headers take more than 300 seconds (undici's
 * `headersTimeout`), and a proxy in front of Dokploy may give up sooner,
 * while the run goes on; a long run, or rclone retrying a destination it
 * cannot reach, can fail the request so.
 */
// The empty body Dokploy answers a run with, which the SDK reads as `{}`,
// or `false`.
const RunAnswer = Schema.Union([Schema.Record(Schema.String, Schema.Never), Schema.Literal(false)]);

export const runManually = (volumeBackupId: string) =>
  Dokploy.volumeBackups.runVolumeBackupManually({ volumeBackupId }).pipe(
    mutation("volumeBackups.runManually", RunAnswer, missing(volumeBackupId)),
    Effect.map((answer) => answer !== false),
  );

/** The volume backups of one service, newest first. */
export const list = (kind: VolumeBackupKind, id: string) =>
  Dokploy.volumeBackups
    .listVolumeBackups({ id, volumeBackupType: kind })
    .pipe(query("volumeBackups.list", Schema.Array(ListedVolumeBackup), missingService(kind, id)));

/** The ids of the volume backups of one service, and nothing else of them. */
export const idsOf = (kind: VolumeBackupKind, id: string) =>
  Dokploy.volumeBackups
    .listVolumeBackups({ id, volumeBackupType: kind })
    .pipe(query("volumeBackups.list", IdsOf("volumeBackupId"), missingService(kind, id)));
