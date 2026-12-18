import * as DokployCompose from "@distilled.cloud/dokploy/compose";
import * as DokployPatch from "@distilled.cloud/dokploy/patch";
import * as DokploySchedule from "@distilled.cloud/dokploy/schedule";
import * as DokployVolumeBackups from "@distilled.cloud/dokploy/volume_backups";
import { Data, Effect, Redacted, Schema, SchemaGetter } from "effect";
import { DomainRef } from "./application.ts";
import { BackupEntry } from "./database.ts";
import { EnvironmentNotFound } from "./environment.ts";
import { IdsOf, mutation, query, whenNotFound } from "./operation.ts";

/** No Compose service with this id exists in the caller's organization. */
export class ComposeNotFound extends Data.TaggedError("Dokploy.ComposeNotFound")<{
  readonly composeId: string;
}> {
  override get message() {
    return `Dokploy has no Compose service ${this.composeId}.`;
  }
}

// Every procedure that takes a Compose id answers a missing one with a 404
// and the message "Service not found" (`compose/deploy/compose.one.not-found.json`,
// `compose.update.not-found.json`, `compose.deploy.not-found.json`,
// `compose.delete.not-found.json`, `deployment.allByCompose.not-found.json`).
// The dependents' lists check the id with the same finder first.
export const missingCompose = (composeId: string) =>
  whenNotFound(/^Service not found$/, () => new ComposeNotFound({ composeId }));

// Dokploy returns a Compose service's `env` and its Compose file in plain
// text from `create`, `one`, `update` and `delete`, and `one` nests the
// project and environment env and the webhook token too. Only `one` decodes
// the env and the file, straight into `Redacted`; the other answers keep ids
// or nothing.

/** What `compose.create` returns, narrowed to its ids. Fixture: `compose/deploy/compose.create.raw.json`. */
export const CreatedCompose = Schema.Struct({ composeId: Schema.String, appName: Schema.String });
export type CreatedCompose = typeof CreatedCompose.Type;

// Only the number of rows is kept: a file mount holds its content.
const Count = Schema.NullOr(Schema.Array(Schema.Unknown)).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((rows) => rows?.length ?? 0),
    encode: SchemaGetter.transform(() => []),
  }),
);

/**
 * A Compose service as `compose.one` returns it, with only the fields the
 * provider reads. Fixtures: `compose/deploy/compose.one.after-create.json`,
 * `compose.one.with-domain.json`, `compose.create.defaults.json` (the
 * columns by type).
 */
export const ComposeDetail = Schema.Struct({
  composeId: Schema.String,
  name: Schema.String,
  appName: Schema.String,
  description: Schema.NullOr(Schema.String),
  environmentId: Schema.String,
  environment: Schema.Struct({
    projectId: Schema.String,
    project: Schema.Struct({ organizationId: Schema.String }),
  }),
  serverId: Schema.NullOr(Schema.String),
  sourceType: Schema.String,
  composeType: Schema.String,
  composeFile: Schema.RedactedFromValue(Schema.String),
  env: Schema.NullOr(Schema.RedactedFromValue(Schema.String)),
  /** Whether a deploy writes the env to `.env` next to the Compose file. */
  createEnvFile: Schema.Boolean,
  /** Where the Compose file goes, and so the `.env` too, relative to the project's code directory. */
  composePath: Schema.String,
  /** A custom `docker compose` command line, or `""` for Dokploy's. */
  command: Schema.String,
  /** Whether a Git push or the refresh-token webhook deploys; `null` on rows from before the column. */
  autoDeploy: Schema.NullOr(Schema.Boolean),
  randomize: Schema.Boolean,
  isolatedDeployment: Schema.Boolean,
  /** How many services get extra networks at deploy (`serviceNetworks`). */
  serviceNetworkCount: Count,
  /** How many mounts Dokploy writes into the project directory; nothing else about them is kept. */
  mountCount: Count,
  /** The domain rows of the service. */
  domainIds: IdsOf("domainId"),
  /** The database backup rows that name the service. */
  backupIds: IdsOf("backupId"),
}).pipe(
  Schema.encodeKeys({
    serviceNetworkCount: "serviceNetworks",
    mountCount: "mounts",
    domainIds: "domains",
    backupIds: "backups",
  }),
);
export type ComposeDetail = typeof ComposeDetail.Type;

/**
 * Create a raw `docker-compose` service with no file and no description,
 * on the server `serverId` when given. Dokploy appends `-` and six
 * characters to `appName` (`compose/deploy/compose.create.raw.json`); a
 * missing environment is the same 404 as for an application
 * (`findEnvironmentById`). A create on a server only stores the row: it
 * checks that the key may use the server and reaches nothing over SSH
 * (`R/compose.ts:92-145`, Dokploy v0.31.4). Sent once, never retried.
 */
export const create = (input: {
  readonly name: string;
  readonly appName: string;
  readonly environmentId: string;
  readonly serverId?: string;
}) =>
  DokployCompose.createCompose({ ...input, sourceType: "raw", composeType: "docker-compose" }).pipe(
    mutation(
      "compose.create",
      CreatedCompose,
      whenNotFound(
        /^Environment not found$/,
        () => new EnvironmentNotFound({ environmentId: input.environmentId }),
      ),
    ),
  );

export const one = (composeId: string) =>
  DokployCompose.getCompose({ composeId }).pipe(
    query("compose.one", ComposeDetail, missingCompose(composeId)),
  );

/**
 * Update the listed fields; omitted fields keep their value
 * (`compose/deploy/compose.one.after-update.json`). The file
 * is unwrapped only for the request. Dokploy answers the whole row, secrets
 * included, so nothing of it is kept (`compose/deploy/compose.update.json`).
 */
export const update = ({
  composeFile,
  ...input
}: {
  readonly composeId: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly composeFile?: Redacted.Redacted<string>;
  readonly sourceType?: "raw";
  readonly composeType?: "docker-compose";
  readonly autoDeploy?: boolean;
}) =>
  DokployCompose.updateCompose({
    ...input,
    ...(composeFile === undefined ? {} : { composeFile: Redacted.value(composeFile) }),
  }).pipe(
    mutation("compose.update", Schema.Unknown, missingCompose(input.composeId)),
    Effect.asVoid,
  );

/**
 * Replace the env and set whether a deploy writes it to `.env`. Answers
 * `true` (`compose/deploy/compose.saveEnvironment.json`).
 */
export const saveEnvironment = (input: {
  readonly composeId: string;
  readonly env: Redacted.Redacted<string>;
  readonly createEnvFile: boolean;
}) =>
  DokployCompose.saveComposeEnvironment({ ...input, env: Redacted.value(input.env) }).pipe(
    mutation("compose.saveEnvironment", Schema.Literal(true), missingCompose(input.composeId)),
    Effect.asVoid,
  );

/**
 * Queue a deploy. Dokploy answers at once with `{ success, message,
 * composeId }` and no deployment id (`compose/deploy/compose.deploy.first.json`);
 * the row carries `title` and `description`
 * (`compose/deploy/deployment.allByCompose.first-first-sighting.json`). Never with
 * `freshVolumes`, which removes the volumes first. Sent once, never retried.
 */
export const deploy = (input: {
  readonly composeId: string;
  readonly title: string;
  readonly description: string;
}) =>
  DokployCompose.deployCompose(input).pipe(
    mutation("compose.deploy", Schema.Unknown, missingCompose(input.composeId)),
    Effect.asVoid,
  );

/**
 * Delete the row, then take the project down and remove its directory.
 * Named volumes are always kept: `deleteVolumes` is never set. Dokploy
 * swallows every cleanup error and answers the row as it was before the
 * delete, env included (`compose/remove/compose.delete.dc-keep.json`), so
 * nothing of the answer is kept and it proves nothing about the server.
 */
export const remove = (composeId: string) =>
  DokployCompose.deleteCompose({ composeId, deleteVolumes: false }).pipe(
    mutation("compose.delete", Schema.Unknown, missingCompose(composeId)),
    Effect.asVoid,
  );

/**
 * A Compose service's `appName` and its database backup rows, read with
 * `compose.one`; nothing else of the row is kept. Dokploy leaves the
 * destination's keys out of the rows (`findComposeById`).
 */
export const backupsOf = (composeId: string) =>
  DokployCompose.getCompose({ composeId }).pipe(
    query(
      "compose.one",
      Schema.Struct({
        composeId: Schema.String,
        appName: Schema.String,
        backups: Schema.Array(BackupEntry),
      }),
      missingCompose(composeId),
    ),
  );

/**
 * The columns of a Compose service that name other rows, and its domains.
 * Fixtures: `deps-b/references/compose.one.gitea.before.json`,
 * `deps-a/ssh-key/compose.one.after-ssh-key-remove.json`.
 */
export const ComposeReferences = Schema.Struct({
  composeId: Schema.String,
  sourceType: Schema.String,
  customGitSSHKeyId: Schema.NullOr(Schema.String),
  gitlabId: Schema.NullOr(Schema.String),
  bitbucketId: Schema.NullOr(Schema.String),
  giteaId: Schema.NullOr(Schema.String),
  githubId: Schema.NullOr(Schema.String),
  serverId: Schema.NullOr(Schema.String),
  domains: Schema.Array(DomainRef),
});
export type ComposeReferences = typeof ComposeReferences.Type;

/** What a Compose service uses: keys, Git connections, servers, and its domains. */
export const referencesOf = (composeId: string) =>
  DokployCompose.getCompose({ composeId }).pipe(
    query("compose.one", ComposeReferences, missingCompose(composeId)),
  );

// The rows that go with a Compose service when it is deleted, by id only:
// a schedule row holds its command and nests the service's env, a volume
// backup its destination, and a patch its file content.

/** The ids of the volume backups of the service. */
export const volumeBackupIds = (composeId: string) =>
  DokployVolumeBackups.listVolumeBackups({ id: composeId, volumeBackupType: "compose" }).pipe(
    query("volumeBackups.list", IdsOf("volumeBackupId"), missingCompose(composeId)),
  );

/** The ids of the schedules that run in the service's containers. Fixture: `compose/schedules/schedule.list.compose.json`. */
export const scheduleIds = (composeId: string) =>
  DokploySchedule.listSchedules({ id: composeId, scheduleType: "compose" }).pipe(
    query("schedule.list", IdsOf("scheduleId"), missingCompose(composeId)),
  );

/** The ids of the service's patches. Fixture: `compose/git/patch.byEntityId.compose.json`. */
export const patchIds = (composeId: string) =>
  DokployPatch.listPatchesByEntityId({ id: composeId, type: "compose" }).pipe(
    query("patch.byEntityId", IdsOf("patchId"), missingCompose(composeId)),
  );
