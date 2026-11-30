import * as Dokploy from "@distilled.cloud/dokploy";
import { Schema, SchemaGetter } from "effect";
import { missingApplication } from "./application.ts";
import { query } from "./operation.ts";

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

/**
 * A deployment row of an application. Fixtures: `deploy/deployment.all.*.json`.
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
}).pipe(Schema.encodeKeys({ hasErrorMessage: "errorMessage" }));
export type DeploymentRow = typeof DeploymentRow.Type;

/**
 * A job in Dokploy's deploy queue, waiting or running. Jobs of other
 * services carry no `applicationId`. Fixtures:
 * `deploy/deployment.queueList.second-waiting.json`,
 * `deploy/deployment.queueList.back-to-back.json`.
 */
export const QueueJob = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  data: Schema.Struct({
    applicationId: Schema.optional(Schema.String),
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
  Dokploy.deployment
    .listDeployments({ applicationId })
    .pipe(query("deployment.all", Schema.Array(DeploymentRow), missingApplication(applicationId)));

/** Every job in the server's deploy queue, for every service; callers filter. */
export const queue = () =>
  Dokploy.deployment
    .getDeploymentQueueList({})
    .pipe(query("deployment.queueList", Schema.Array(QueueJob)));
