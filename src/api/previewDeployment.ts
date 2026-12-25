import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployDeployment from "@distilled.cloud/dokploy/deployment";
import * as DokployPreview from "@distilled.cloud/dokploy/preview_deployment";
import { Data, Effect, Schema } from "effect";
import { missingApplication } from "./application.ts";
import { DeploymentRow } from "./deployment.ts";
import {
  mutation,
  onlyDokployDenials,
  query,
  whenConflict,
  whenKnown,
  whenNotFound,
  whenUnclassified,
} from "./operation.ts";
import { createPreviewDeployment } from "./sdkGaps.ts";

/** The preview no longer exists: it was removed in the dashboard, or with its application. */
export class PreviewNotFound extends Data.TaggedError("Dokploy.PreviewNotFound")<{
  readonly previewDeploymentId: string;
}> {
  override get message() {
    return `Dokploy has no preview ${this.previewDeploymentId}. It was removed.`;
  }
}

/** Dokploy refused another preview of the application, which has as many as it allows. */
export class PreviewLimitReached extends Data.TaggedError("Dokploy.PreviewLimitReached")<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} already has as many previews as its preview limit allows, so nothing was deployed. Dokploy keeps previews until someone removes them: remove one in the dashboard, or raise the limit in the application's preview settings.`;
  }
}

/**
 * Dokploy is still making the preview of the same branch or tag for another
 * request, so it refused this one.
 */
export class PreviewBeingCreated extends Data.TaggedError("Dokploy.PreviewBeingCreated")<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Another request is still making the same preview of Dokploy application ${this.applicationId}, so nothing was deployed. Run it again once that preview has a domain. If it never gets one, remove it in the dashboard first.`;
  }
}

/**
 * What of an application decides whether and how a preview of it may be
 * made. A bind mount's host path and a file mount's content are dropped.
 * `previewIsolatedVolumes` exists from Dokploy v0.32.0 on.
 */
export const PreviewedApplication = Schema.Struct({
  applicationId: Schema.String,
  appName: Schema.String,
  environmentId: Schema.String,
  environment: Schema.Struct({
    projectId: Schema.String,
    project: Schema.Struct({ organizationId: Schema.String }),
  }),
  serverId: Schema.NullOr(Schema.String),
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  sourceType: Schema.String,
  previewIsolatedVolumes: Schema.Boolean,
  mounts: Schema.Array(Schema.Struct({ type: Schema.String, mountPath: Schema.String })),
});
export type PreviewedApplication = typeof PreviewedApplication.Type;

export const applicationOf = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", PreviewedApplication, missingApplication(applicationId)),
  );

/**
 * A preview as `previewDeployment.all` lists it: `branch` for a Git source,
 * `imageTag` for a Docker image, and `pullRequestId` for one a pull request
 * made, which a create never updates.
 */
export const PreviewRow = Schema.Struct({
  previewDeploymentId: Schema.String,
  branch: Schema.NullOr(Schema.String),
  imageTag: Schema.NullOr(Schema.String),
  pullRequestId: Schema.NullOr(Schema.String),
});
export type PreviewRow = typeof PreviewRow.Type;

/** The application's previews, newest first. */
export const all = (applicationId: string) =>
  DokployPreview.listPreviewDeployments({ applicationId }).pipe(
    query("previewDeployment.all", Schema.Array(PreviewRow), missingApplication(applicationId)),
  );

/** The deployment rows of a preview, newest first. Dokploy keeps the newest ten. */
export const deployments = (previewDeploymentId: string) =>
  DokployDeployment.listDeploymentsByType({
    id: previewDeploymentId,
    type: "previewDeployment",
  }).pipe(
    query(
      "deployment.allByType",
      Schema.Array(DeploymentRow),
      whenNotFound(
        /^Preview Deployment not found$/,
        () => new PreviewNotFound({ previewDeploymentId }),
      ),
    ),
  );

const PreviewJob = Schema.Struct({
  data: Schema.Struct({ previewDeploymentId: Schema.optional(Schema.String) }),
});

/** How many deploys of the preview wait or run in Dokploy's queue. */
export const queuedJobs = (previewDeploymentId: string) =>
  DokployDeployment.getDeploymentQueueList({}).pipe(
    query("deployment.queueList", Schema.Array(PreviewJob)),
    Effect.map(
      (jobs) => jobs.filter((job) => job.data.previewDeploymentId === previewDeploymentId).length,
    ),
  );

const CreatedPreview = Schema.Struct({
  previewDeploymentId: Schema.String,
  /** Absent or `null` for a preview without a domain. */
  url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CreatedPreview = typeof CreatedPreview.Type;

/**
 * Make the preview of a branch or an image tag, or find the one it has, and
 * queue its deploy (`upsertPreviewDeployment` in
 * `P/services/preview-deployment.ts`). Dokploy answers once the job is
 * queued, before it runs. Sent once: a repeat deploys again.
 */
export const create = (input: {
  readonly applicationId: string;
  readonly branch?: string;
  readonly tag?: string;
}) =>
  createPreviewDeployment(input).pipe(
    onlyDokployDenials("previewDeployment.create"),
    mutation(
      "previewDeployment.create",
      CreatedPreview,
      missingApplication(input.applicationId),
      // A 412.
      whenUnclassified(
        /^This application reached its limit of \d+ previews$/,
        () => new PreviewLimitReached({ applicationId: input.applicationId }),
      ),
      whenConflict(
        /^This preview is already being created$/,
        () => new PreviewBeingCreated({ applicationId: input.applicationId }),
      ),
      whenKnown(
        "BadRequest",
        /^The preview wildcard domain must start with "\*\."$/,
        "the application's preview wildcard domain does not start with *.",
      ),
    ),
  );
