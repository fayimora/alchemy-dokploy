import * as DokployDeployment from "@distilled.cloud/dokploy/deployment";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { Effect, Schema, SchemaGetter } from "effect";
import { missingApplication } from "./application.ts";
import { missingBackup } from "./backup.ts";
import { missingCompose } from "./compose.ts";
import { query, queryNarrowed } from "./operation.ts";
import { missingVolumeBackup } from "./volumeBackup.ts";

/** An ISO time from Dokploy or Docker, decoded to milliseconds since the epoch. */
export const Timestamp = Schema.String.check(
  Schema.makeFilter((text) => !Number.isNaN(Date.parse(text))),
).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((text) => Date.parse(text)),
    encode: SchemaGetter.transform((ms) => new Date(ms).toISOString()),
  }),
);

export const DeploymentStatus = Schema.Literals(["running", "done", "error", "cancelled"]);
export type DeploymentStatus = typeof DeploymentStatus.Type;

// A row's `errorMessage` is `An error have occurred: <error.message>`, which
// can quote build output. Only whether it is set is kept.
const IsSet = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((text) => text !== null && text !== ""),
    encode: SchemaGetter.transform((set) => (set ? "set" : null)),
  }),
);

// After a Git build, Dokploy sets a row's description to `Commit: <hash>`
// right before the final status (`extras/deployment.all.git-finished.json`).
// Only a full hash is kept; any other description, ours included, is dropped.
const COMMIT = /^Commit: ([0-9a-f]{40})$/;
const Commit = Schema.optional(Schema.NullOr(Schema.String)).pipe(
  Schema.decodeTo(Schema.optional(Schema.String), {
    decode: SchemaGetter.transform((text) => (text == null ? undefined : COMMIT.exec(text)?.[1])),
    encode: SchemaGetter.transform((commit) => (commit === undefined ? null : `Commit: ${commit}`)),
  }),
);

/**
 * A deployment row of an application or a Compose service. Fixtures:
 * `deploy/deployment.all.*.json`, `extras/deployment.all.git-*.json`,
 * `compose/deploy/deployment.allByCompose.*.json`.
 */
export const DeploymentRow = Schema.Struct({
  deploymentId: Schema.String,
  title: Schema.String,
  status: DeploymentStatus,
  createdAt: Timestamp,
  startedAt: Schema.NullOr(Timestamp),
  finishedAt: Schema.NullOr(Timestamp),
  /** Whether Dokploy set an error message; the text is not kept. */
  hasErrorMessage: IsSet,
  /** The commit a Git build checked out, once Dokploy has written it. */
  commit: Commit,
}).pipe(Schema.encodeKeys({ hasErrorMessage: "errorMessage", commit: "description" }));
export type DeploymentRow = typeof DeploymentRow.Type;

/**
 * A job in Dokploy's deploy queue, waiting or running. An application's job
 * names it in `applicationId`, a Compose service's in `composeId`. Fixtures:
 * `deploy/deployment.queueList.second-waiting.json`,
 * `deploy/deployment.queueList.back-to-back.json`,
 * `compose/deploy/deployment.queueList.first-first-sighting.json`.
 */
export const QueueJob = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  data: Schema.Struct({
    applicationId: Schema.optional(Schema.String),
    composeId: Schema.optional(Schema.String),
    titleLog: Schema.optional(Schema.String),
  }),
});
export type QueueJob = typeof QueueJob.Type;

/**
 * The deployment rows of an application, newest first. Dokploy keeps the
 * newest ten. A missing application is a 404
 * (`deploy/deployment.all.not-found.json`).
 */
export const all = (applicationId: string) =>
  DokployDeployment.listDeployments({ applicationId }).pipe(
    query("deployment.all", Schema.Array(DeploymentRow), missingApplication(applicationId)),
  );

/**
 * Whether any deployment of an application keeps a saved rollback context,
 * which its row names in `rollbackId`. `application.one` lists no deployments.
 */
export const keepsRollbacks = (applicationId: string) =>
  DokployDeployment.listDeployments({ applicationId }).pipe(
    query(
      "deployment.all",
      Schema.Array(Schema.Struct({ rollbackId: Schema.NullOr(Schema.String) })),
      missingApplication(applicationId),
    ),
    Effect.map((rows) => rows.some((row) => row.rollbackId !== null)),
  );

/**
 * The deployment rows of a Compose service, newest first. `deployment.all`
 * lists none of them (`compose/deploy/deployment.all.compose-id.json`). A
 * missing service is a 404 (`compose/deploy/deployment.allByCompose.not-found.json`).
 */
export const allByCompose = (composeId: string) =>
  DokployDeployment.listDeploymentsByCompose({ composeId }).pipe(
    query("deployment.allByCompose", Schema.Array(DeploymentRow), missingCompose(composeId)),
  );

/**
 * The run rows of a backup or a volume backup, newest first. Each run, manual
 * or scheduled, leaves one; Dokploy writes no error text on them. Fixtures:
 * `backups/backup/deployment.allByType.*.json`,
 * `backups/volume/deployment.allByType.*.json`. A missing backup is a 404
 * (`findBackupById`, `findVolumeBackupById`). With `once`, the read is
 * one HTTP request, with none of the SDK's retries, for a caller that must
 * see the rows as they were at one moment.
 */
export const allByType = (type: "backup" | "volumeBackup", id: string, once = false) =>
  DokployDeployment.listDeploymentsByType({ id, type }).pipe(
    (call) => (once ? Retry.none(call) : call),
    query(
      "deployment.allByType",
      Schema.Array(DeploymentRow),
      type === "backup" ? missingBackup(id) : missingVolumeBackup(id),
    ),
  );

/** Every job in the server's deploy queue, for every service; callers filter. */
export const queue = () =>
  DokployDeployment.getDeploymentQueueList({}).pipe(
    query("deployment.queueList", Schema.Array(QueueJob)),
  );

/**
 * The last `tail` lines of a deployment's log, as one string. Dokploy
 * reads the log over SSH on the application's server, or on the Dokploy
 * host, and answers an empty string for a log it cannot find
 * (`routers/deployment.ts:284-320`, Dokploy v0.31.4;
 * `remote/main/deployment.readLogs.application.json`). The log quotes
 * build output, which can hold env values, so callers only test it and
 * never keep, log or return it.
 */
export const readLogs = (deploymentId: string, tail: number) =>
  DokployDeployment.readDeploymentLogs({ deploymentId, tail }).pipe(
    queryNarrowed("deployment.readLogs", Schema.String, (log) => Effect.succeed(log)),
  );
