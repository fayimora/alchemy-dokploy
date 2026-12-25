import { Data, Duration, Effect, Result } from "effect";
import { RequestFailed } from "./api/errors.ts";
import * as PreviewApi from "./api/previewDeployment.ts";
import {
  ApplicationNotInEnvironment,
  ApplicationNotInOrganization,
  ApplicationNotOnServer,
  ApplicationOwnershipChanged,
  type ApplicationAttributes,
} from "./Application.ts";
import { withApplicationLock } from "./internal/Deploy.ts";
import { checkDuration, outcomeUnknown } from "./internal/DeployQueue.ts";
import { requireRelease } from "./internal/Release.ts";
import { serverPlacement } from "./internal/ServerPlacement.ts";
import { Target } from "./internal/Target.ts";
import { markerLabel } from "./internal/WorkloadMarker.ts";

// The action on an application a stack deployed that makes a preview of it,
// for a script or a test to run. Deploy never runs it. It binds the
// application's target and checks the live row against its attributes
// before it asks Dokploy for anything.
//
// `previewDeployment.create` finds the preview of the branch or tag, or
// makes one with a domain, then queues its deploy and answers. The job makes
// the preview's deployment row when it starts and ends it `done` or `error`
// (`R/preview-deployment.ts` `create`, `runPreviewDeployment` in
// `P/services/application.ts`, v0.32.0).

/** What to preview: a branch of a Git source, or a tag of a Docker image. */
export type PreviewSource =
  | { readonly branch: string; readonly tag?: undefined }
  | { readonly tag: string; readonly branch?: undefined };

/** The source, and how long the whole action may take: 10 minutes unless given, at most an hour. */
export type PreviewOptions = PreviewSource & { readonly timeout?: Duration.Input };

/** A preview whose deploy Dokploy reported finished. */
export interface PreviewDeployment {
  readonly previewDeploymentId: string;
  /** The address Dokploy gave the preview, or `null` when it has no domain. */
  readonly url: string | null;
  /** The deployment row that shows the deploy `done`. */
  readonly deployment: {
    readonly deploymentId: string;
    /** When the row says it finished, in milliseconds since the epoch. */
    readonly finishedAt: number | null;
  };
}

const describe = (source: PreviewSource) =>
  source.branch === undefined ? `tag ${source.tag}` : `branch ${source.branch}`;

/** The action was asked for something Dokploy does not take. Nothing was sent. */
export class PreviewInvalidOptions extends Data.TaggedError("Dokploy.PreviewInvalidOptions")<{
  readonly field: "branch" | "tag" | "timeout";
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} of deployPreview ${this.reason} Nothing was sent.`;
  }
}

/** The application's source has no such preview. Nothing was sent. */
export class PreviewSourceMismatch extends Data.TaggedError("Dokploy.PreviewSourceMismatch")<{
  readonly applicationId: string;
  /** What a preview of it needs, or `none` for an uploaded archive, which has none. */
  readonly needs: "branch" | "tag" | "none";
}> {
  override get message() {
    const why = {
      branch: "is built from a Git repository, so its previews need a branch, not a tag",
      tag: "runs a Docker image, so its previews need a tag, not a branch",
      none: "is built from an uploaded archive, which Dokploy makes no previews of",
    }[this.needs];
    return `Dokploy application ${this.applicationId} ${why}. Nothing was sent.`;
  }
}

/**
 * A preview would mount the application's own volumes or host directories
 * and could change its data. Nothing was sent.
 */
export class PreviewDataAtRisk extends Data.TaggedError("Dokploy.PreviewDataAtRisk")<{
  readonly applicationId: string;
  /** Where the application mounts the volumes and host directories. */
  readonly mountPaths: ReadonlyArray<string>;
}> {
  override get message() {
    return `A preview of Dokploy application ${this.applicationId} would use the application's own data at ${this.mountPaths.join(", ")}, because its previews do not have isolated volumes. Dokploy v0.32.0 leaves that off for every application made before it. Nothing was sent. In the dashboard, open the application's preview settings, turn on "Isolated volumes" and save. Each preview then gets its own empty volumes and no host directory.`;
  }
}

/**
 * The preview's deploy ended without success. The error holds none of
 * Dokploy's build output: read the log in the dashboard.
 */
export class PreviewFailed extends Data.TaggedError("Dokploy.PreviewFailed")<{
  readonly previewDeploymentId: string;
  readonly deploymentId: string;
  readonly status: "error" | "cancelled";
}> {
  override get message() {
    return `The deploy of Dokploy preview ${this.previewDeploymentId} ended ${this.status} (deployment ${this.deploymentId}). Read its log in the dashboard. The preview is kept.`;
  }
}

/** The preview's deploy was queued and did not end in time. It may still end. It was not sent again. */
export class PreviewTimedOut extends Data.TaggedError("Dokploy.PreviewTimedOut")<{
  readonly previewDeploymentId: string;
  readonly url: string | null;
  /** The deployment row, once the deploy started. */
  readonly deploymentId?: string;
}> {
  override get message() {
    const phase =
      this.deploymentId === undefined
        ? "had not started"
        : `(deployment ${this.deploymentId}) had not ended`;
    return `Dokploy queued the deploy of preview ${this.previewDeploymentId}, but it ${phase} when the time ran out. It may still end. Follow it in the dashboard; running the action again deploys again.`;
  }
}

/**
 * The request was sent, and whether this action's deploy ran is not shown.
 * It was not sent again.
 */
export class PreviewUnconfirmed extends Data.TaggedError("Dokploy.PreviewUnconfirmed")<{
  readonly applicationId: string;
  readonly source: PreviewSource;
  /**
   * `lost`: no answer arrived, or not in time. `competing`: another deploy
   * of the same preview was queued or started meanwhile, and nothing tells the two apart.
   * `unattributed`: a deployment ended, but until the time ran out Dokploy's
   * queue could not be read or still held a deploy of the preview.
   */
  readonly reason: "lost" | "competing" | "unattributed";
  /** The preview of the branch or tag, when a read after the request found it. */
  readonly previewDeploymentId?: string;
  /** For `unattributed`: the deployment that ended. */
  readonly deploymentId?: string;
  /** For `lost`: whether that preview existed before the request; absent when it was not read. */
  readonly found?: "before" | "new" | "none";
}> {
  override get message() {
    const what = `the preview of ${describe(this.source)} of Dokploy application ${this.applicationId}`;
    const advice =
      "It was not sent again. Check the application's previews in the dashboard; running the action again updates the same preview.";
    if (this.reason === "competing") {
      return `Another deploy of ${what} (${this.previewDeploymentId}) was queued or started at the same time, so which one is this action's is not known. ${advice}`;
    }
    if (this.reason === "unattributed") {
      return `Deployment ${this.deploymentId} of ${what} (${this.previewDeploymentId}) ended, but when the time ran out Dokploy's queue could not be read or still held a deploy of that preview, so it is not known whether that deployment is this action's. ${advice}`;
    }
    const known = {
      before: `Preview ${this.previewDeploymentId} existed before the request, so it is not known whether it was deployed again.`,
      new: `Preview ${this.previewDeploymentId} exists since the request, so Dokploy made it, but it is not known whether its deploy was queued.`,
      none: "No such preview exists now, but the request may still make one.",
      unread: "The previews could not be read, so it is not known whether it exists.",
    }[this.found ?? "unread"];
    return `No answer to the request for ${what} arrived. ${known} ${advice}`;
  }
}

// What Dokploy takes (`P/utils/git-branch-validation.ts`, `P/utils/image-tag.ts`).
const BRANCH = /^[a-zA-Z0-9._\-/#]+$/;
const TAG = /^\w[\w.-]{0,127}$/;

const DEFAULT_TIMEOUT = Duration.minutes(10);
const POLL = Duration.seconds(2);
/** How long the look at the previews after an answer that never came may take. */
const LOOKUP_WITHIN = Duration.seconds(10);

/** Check the options before any request: exactly one of `branch` and `tag`, and the timeout. */
const checkOptions = Effect.fn(function* (options: PreviewOptions) {
  const { branch, tag } = options as { readonly branch?: unknown; readonly tag?: unknown };
  const invalid = (field: PreviewInvalidOptions["field"], reason: string) =>
    new PreviewInvalidOptions({ field, reason });
  if ((branch === undefined) === (tag === undefined)) {
    return yield* invalid("branch", "or the tag must be given, and not both.");
  }
  if (branch !== undefined && !(typeof branch === "string" && BRANCH.test(branch))) {
    return yield* invalid("branch", "must be letters, digits, and any of . _ - / #.");
  }
  if (tag !== undefined && !(typeof tag === "string" && TAG.test(tag))) {
    return yield* invalid("tag", "must be a Docker image tag, without the image name.");
  }
  const timeout = checkDuration("timeout", options.timeout, DEFAULT_TIMEOUT);
  if (timeout === undefined) {
    return yield* invalid("timeout", "must be longer than zero and at most one hour.");
  }
  const source = (branch === undefined ? { tag } : { branch }) as PreviewSource;
  return { source, timeout };
});

/**
 * Fail unless the live application is the one `application` describes: it
 * holds the recorded marker and app name, is in the recorded organization,
 * project and environment and runs where recorded, on a remote server on
 * the recorded Swarm node. Its source must have such previews, and a
 * preview must not reach its data.
 */
const checkApplication = Effect.fn(function* (
  application: ApplicationAttributes,
  source: PreviewSource,
) {
  const { applicationId, markerValue, serverId } = application;
  if (serverId !== undefined) yield* serverPlacement(serverId, application.nodeId);
  const live = yield* PreviewApi.applicationOf(applicationId);
  if (
    !application.claimed ||
    markerValue === undefined ||
    markerLabel(live.labelsSwarm) !== markerValue ||
    live.appName !== application.appName
  ) {
    return yield* new ApplicationOwnershipChanged({ applicationId });
  }
  if (live.environment.project.organizationId !== application.target.organizationId) {
    return yield* new ApplicationNotInOrganization({ applicationId });
  }
  const { environmentId } = application;
  if (
    live.environmentId !== environmentId ||
    live.environment.projectId !== application.projectId
  ) {
    return yield* new ApplicationNotInEnvironment({ applicationId, environmentId });
  }
  if (live.serverId !== (serverId ?? null)) {
    return yield* new ApplicationNotOnServer({
      applicationId,
      serverId: serverId ?? null,
      live: live.serverId,
    });
  }
  const needs =
    live.sourceType === "docker" ? "tag" : live.sourceType === "drop" ? "none" : "branch";
  if (needs === "none" || source[needs] === undefined) {
    return yield* new PreviewSourceMismatch({ applicationId, needs });
  }
  // A managed file is copied into each preview; anything else is shared.
  const shared = live.mounts.filter((mount) => mount.type !== "file");
  if (!live.previewIsolatedVolumes && shared.length > 0) {
    return yield* new PreviewDataAtRisk({
      applicationId,
      mountPaths: shared.map((mount) => mount.mountPath),
    });
  }
});

/** The preview of the branch or tag that no pull request made, which a create updates. */
const findPreview = (applicationId: string, source: PreviewSource) =>
  Effect.map(PreviewApi.all(applicationId), (rows) =>
    rows.find(
      (row) =>
        row.pullRequestId === null &&
        (source.branch === undefined ? row.imageTag === source.tag : row.branch === source.branch),
    ),
  );

/**
 * Fail with what is known of a request no answer came to: the previews are
 * read once, within {@link LOOKUP_WITHIN}, and compared with `existing`, the
 * one found right before it.
 */
const unanswered = Effect.fn(function* (
  applicationId: string,
  source: PreviewSource,
  existing: PreviewApi.PreviewRow | undefined,
) {
  const looked = yield* Effect.result(
    findPreview(applicationId, source).pipe(Effect.timeout(LOOKUP_WITHIN)),
  );
  const lost = { applicationId, source, reason: "lost" } as const;
  if (Result.isFailure(looked)) return yield* new PreviewUnconfirmed(lost);
  const now = looked.success;
  if (now === undefined) return yield* new PreviewUnconfirmed({ ...lost, found: "none" });
  const { previewDeploymentId } = now;
  const found = previewDeploymentId === existing?.previewDeploymentId ? "before" : "new";
  return yield* new PreviewUnconfirmed({ ...lost, previewDeploymentId, found });
});

/** How far the action got, for what it says when its time runs out. */
interface Progress {
  /** The preview found right before the request, once it is sent. */
  sent: { readonly existing: PreviewApi.PreviewRow | undefined } | undefined;
  answered: PreviewApi.CreatedPreview | undefined;
  deploymentId: string | undefined;
  /** Whether that deployment showed as ended. */
  ended: boolean;
}

/**
 * Deploy a preview of an application's Git branch or Docker image tag, and
 * wait until Dokploy reports the deploy finished. Dokploy keeps one preview
 * per branch or tag, so running it again deploys the same preview again.
 *
 * Needs Dokploy v0.32.0. Before it sends anything, the application must
 * still be the one `application` describes, and its previews must not
 * share its volumes or host directories ({@link PreviewDataAtRisk}). A
 * deploy of the same preview that is queued or running ends first, and this
 * process deploys one preview of an application at a time. The
 * request is sent once and never again: a retry would deploy again. When
 * its answer is lost, the preview is looked up by branch or tag, and
 * {@link PreviewUnconfirmed} says what is known.
 *
 * A finished deploy means that Dokploy built the image and updated the
 * preview's service, not that the program in it answers. Dokploy never
 * removes such a preview by itself. It goes when its application is
 * deleted, a destroy included, or when someone removes it in the dashboard.
 *
 * @example
 * ```typescript
 * const preview = yield* Dokploy.deployPreview(web, { branch: "feature/login" });
 * // preview.url
 * ```
 */
export const deployPreview = Effect.fn("Dokploy.deployPreview")(function* (
  application: ApplicationAttributes,
  options: PreviewOptions,
) {
  const { source, timeout } = yield* checkOptions(options);
  const { applicationId } = application;
  const progress: Progress = {
    sent: undefined,
    answered: undefined,
    deploymentId: undefined,
    ended: false,
  };
  return yield* deployOnce(application, source, progress).pipe(
    withApplicationLock(application.target.origin, applicationId),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: Effect.fn(function* () {
        const { sent, answered, deploymentId, ended } = progress;
        if (sent === undefined) {
          return yield* new RequestFailed({
            operation: "deployPreview",
            reason: "Timeout",
            description: "its checks did not finish in time, so no preview was asked for",
          });
        }
        if (answered === undefined) return yield* unanswered(applicationId, source, sent.existing);
        const { previewDeploymentId } = answered;
        if (ended) {
          return yield* new PreviewUnconfirmed({
            applicationId,
            source,
            reason: "unattributed",
            previewDeploymentId,
            deploymentId,
          });
        }
        return yield* new PreviewTimedOut({
          previewDeploymentId,
          url: answered.url ?? null,
          ...(deploymentId === undefined ? {} : { deploymentId }),
        });
      }),
    }),
  );
});

/** {@link deployPreview} without its deadline, recording in `progress` how far it got. */
const deployOnce = Effect.fn(function* (
  application: ApplicationAttributes,
  source: PreviewSource,
  progress: Progress,
) {
  const { applicationId } = application;
  const target = yield* Target;
  yield* target.bind(application.target);
  yield* requireRelease("deployPreview");
  yield* checkApplication(application, source);
  yield* target.assertWritable;
  const existing = yield* findPreview(applicationId, source);
  // A deploy of the preview that is under way would pass for this one.
  const before = existing === undefined ? [] : yield* idleDeployments(existing.previewDeploymentId);
  // Read again right before the send, after any wait.
  yield* checkApplication(application, source);
  progress.sent = { existing };
  const sent = yield* Effect.result(PreviewApi.create({ applicationId, ...source }));
  if (Result.isFailure(sent)) {
    if (!outcomeUnknown(sent.failure) && sent.failure._tag !== "Dokploy.UnexpectedResponse") {
      return yield* sent.failure;
    }
    return yield* unanswered(applicationId, source, existing);
  }
  const { previewDeploymentId, url = null } = sent.success;
  progress.answered = sent.success;
  let readAgain = true;
  while (true) {
    // A read that fails says nothing about the deploy, so it is read again.
    // The queue is read before the rows: while it holds a deploy of the
    // preview, a finished row may be another's, whose turn came first.
    const jobs = yield* PreviewApi.queuedJobs(previewDeploymentId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const rows = yield* PreviewApi.deployments(previewDeploymentId).pipe(
      Effect.catchTags({
        "Dokploy.RequestFailed": () => Effect.succeed([]),
        "Dokploy.UnexpectedResponse": () => Effect.succeed([]),
      }),
    );
    const fresh = rows.filter((row) => !before.includes(row.deploymentId));
    // Of two jobs, a waiting one may be removed before it has a row, and
    // then the other's row would pass for this action's.
    if (fresh.length > 1 || (jobs ?? 0) > 1) {
      return yield* new PreviewUnconfirmed({
        applicationId,
        source,
        reason: "competing",
        previewDeploymentId,
      });
    }
    const [row] = fresh;
    if (row !== undefined) {
      progress.deploymentId = row.deploymentId;
      progress.ended = row.status !== "running";
    }
    if (jobs !== 0) {
      // The job may have left the queue between the two reads: look again
      // at once, then wait.
      if (progress.ended && readAgain) {
        readAgain = false;
        continue;
      }
      readAgain = true;
      yield* Effect.sleep(POLL);
      continue;
    }
    if (row?.status === "error" || row?.status === "cancelled") {
      return yield* new PreviewFailed({
        previewDeploymentId,
        deploymentId: row.deploymentId,
        status: row.status,
      });
    }
    if (row?.status === "done") {
      return {
        previewDeploymentId,
        url,
        deployment: { deploymentId: row.deploymentId, finishedAt: row.finishedAt },
      } satisfies PreviewDeployment;
    }
    yield* Effect.sleep(POLL);
  }
});

/** The ids of the preview's deployment rows once none runs and no deploy of it is queued. */
const idleDeployments = Effect.fn(function* (previewDeploymentId: string) {
  while (true) {
    // The queue first: a job that starts in between shows as a row.
    const jobs = yield* PreviewApi.queuedJobs(previewDeploymentId);
    const rows = yield* PreviewApi.deployments(previewDeploymentId);
    if (jobs === 0 && !rows.some((row) => row.status === "running")) {
      return rows.map((row) => row.deploymentId);
    }
    yield* Effect.sleep(POLL);
  }
});
