import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Clock, Data, Duration, Effect, Redacted } from "effect";
import * as ApplicationApi from "../api/application.ts";
import type { DeploymentRow, DeploymentStatus, QueueJob } from "../api/deployment.ts";
import * as DockerApi from "../api/docker.ts";
import { ServiceUnverifiable, type Service, type ServiceContainer } from "../api/docker.ts";
import type { RequestFailed } from "../api/errors.ts";
import {
  DEFAULT_QUEUE_TIMEOUT,
  DEFAULT_TIMEOUT,
  DeploymentAmbiguous,
  DeploymentFailed,
  DeploymentTimedOut,
  placedReads,
  drain,
  elapsed,
  rollout,
  withApplicationLock,
  type DeployPhase,
  type DeployReads,
  type DokployReadError,
  type FailureReason,
  type RolloutSucceeded,
} from "./Deploy.ts";
import { checkDuration, outcomeUnknown } from "./DeployQueue.ts";
import { swarmEnv } from "./Env.ts";
import { SERVICE_HEALTH_CHECK } from "./ServiceBundle.ts";

// A generated Service ships its code as one upload of a fresh archive per
// rollout; the stored build folder is never built again by a plain deploy.
// Dokploy answers an upload with `true` before the build, and titles its
// job and row `Manual deployment`, as it does every upload from the
// dashboard. So the job and row are ours only as the one fresh pair of the
// application, and the code that runs is proven by its containers: each
// running container is a current task's, carries the bundle label of the
// archive, is healthy, and they share one image id, unchanged for longer
// than the health check needs to fail a broken start.

/** The title Dokploy gives every upload's job and row. */
export const UPLOAD_TITLE = "Manual deployment";

/**
 * How long the containers must stay unchanged: the health check's start
 * period and as many intervals as it takes to fail, so a process that dies
 * after it first answered is not taken for a success.
 */
export const SERVICE_SETTLE = Duration.seconds(
  SERVICE_HEALTH_CHECK.startPeriodSeconds +
    SERVICE_HEALTH_CHECK.retries * SERVICE_HEALTH_CHECK.intervalSeconds,
);

/** The build of the upload failed. */
export class ServiceBuildFailed extends Data.TaggedError("Dokploy.ServiceBuildFailed")<{
  readonly applicationId: string;
  readonly deploymentId: string;
  readonly status: DeploymentStatus;
}> {
  override get message() {
    return `The build of the upload to Dokploy application ${this.applicationId} ended ${this.status} (deployment ${this.deploymentId}). The previous version may still run, and the failed archive stays stored. Fix or revert the code and deploy again: that uploads it afresh.`;
  }
}

export type ServiceRolloutFailure = Exclude<
  FailureReason,
  "deployment-error" | "deployment-cancelled"
>;

const ROLLOUT_TAILS: Record<ServiceRolloutFailure, string> = {
  "rolled-back":
    "Swarm rolled the update back. The previous container may still serve, but the service names the application's image tag, which now points at the failed build: the next restart of that container, after a failed health check, a node reboot or an eviction, runs the broken build.",
  "update-paused": "Swarm paused the update, so old and new containers may both run.",
  "crash-loop":
    "The new containers keep failing, and the service names the application's image tag, which now points at the failed build: any restart runs it.",
  "config-changed":
    "The service runs another image, replica count or env than this deploy wrote, so another writer changed it.",
  "wrong-code":
    "A container of the new tasks runs another bundle, or belongs to another application or service, than this deploy uploaded.",
};

/** The upload built, and the new version does not run. */
export class ServiceRolloutFailed extends Data.TaggedError("Dokploy.ServiceRolloutFailed")<{
  readonly applicationId: string;
  readonly deploymentId: string;
  readonly reason: ServiceRolloutFailure;
  readonly exitCode?: number;
}> {
  override get message() {
    const exit = this.exitCode === undefined ? "" : ` The last exit code was ${this.exitCode}.`;
    return `The rollout of the upload to Dokploy application ${this.applicationId} failed (deployment ${this.deploymentId}). ${ROLLOUT_TAILS[this.reason]}${exit} The Service may be unavailable. Deploy a working version to fix it; nothing was uploaded again.`;
  }
}

/**
 * The upload's answer was lost or was not `true`, so Dokploy may have
 * taken it, and an upload row cannot be told to be ours by its title.
 * What was seen afterwards is evidence, never this upload's result.
 */
export class ServiceUploadUnconfirmed extends Data.TaggedError("Dokploy.ServiceUploadUnconfirmed")<{
  readonly applicationId: string;
  /** The one fresh upload row seen afterwards, if any. */
  readonly deploymentId: string | undefined;
  /** That row's last status seen, if known. */
  readonly status: DeploymentStatus | undefined;
  /** The fresh upload rows seen afterwards when there were several, so none is named. */
  readonly ambiguousIds: ReadonlyArray<string>;
  /** Whether the uploaded bundle was then seen running, stable. */
  readonly codeObserved: boolean;
}> {
  override get message() {
    const status = this.status === undefined ? "" : ` (${this.status})`;
    const seen =
      this.deploymentId !== undefined
        ? `Deployment ${this.deploymentId}${status} was seen afterwards, and the uploaded code was ${this.codeObserved ? "" : "not "}seen running, but it cannot be told to be this upload's.`
        : this.ambiguousIds.length > 0
          ? `Upload deployments ${this.ambiguousIds.join(", ")} were seen afterwards, and which one, if any, is this upload's is not known.`
          : "No deployment was seen afterwards.";
    return `The answer to the upload to Dokploy application ${this.applicationId} was lost, so it may have replaced the stored code and queued a build. ${seen} Nothing was uploaded again. Check the application in the dashboard, let any running deploy finish, then deploy again: that uploads the code afresh.`;
  }
}

/** Dokploy refused the upload. The stored code may already be gone. */
export class ServiceUploadRefused extends Data.TaggedError("Dokploy.ServiceUploadRefused")<{
  readonly applicationId: string;
  readonly reason: string;
}> {
  override get message() {
    return `Dokploy refused the upload to Dokploy application ${this.applicationId} (${this.reason}). It may have emptied the stored code before refusing, so never deploy the application from the dashboard now. Fix the cause, then deploy again: that uploads the code afresh.`;
  }
}

/** Another deploy of the application started while this one wrote its config. Nothing was uploaded. */
export class ServiceWriterConflict extends Data.TaggedError("Dokploy.ServiceWriterConflict")<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Another deploy of Dokploy application ${this.applicationId} was queued or ran, or its Swarm service changed, while this deploy wrote its config, so nothing was uploaded. Stop the other writer, then deploy again.`;
  }
}

/**
 * The running containers of the application could not be read as a whole
 * before the deploy wrote anything, through the settle window. Nothing was
 * configured or uploaded.
 */
export class ServiceContainersUnverified extends Data.TaggedError(
  "Dokploy.ServiceContainersUnverified",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `The running containers of Dokploy application ${this.applicationId} could not be read as a whole before the deploy wrote anything: they kept changing, or the reading was not shown to come from its server's Docker, as when Dokploy cannot reach the server over SSH. Nothing was configured or uploaded. Deploy again once the server can be reached.`;
  }
}

/** What the upload waiter reads, and the one upload it sends. */
export interface ServiceReads<E = never, R = never> extends Omit<DeployReads<E, R>, "send"> {
  /** The running containers of the Swarm service `appName`, by short id. */
  readonly containers: (appName: string) => Effect.Effect<ReadonlyArray<string>, E, R>;
  /** One container inspected, or `undefined` when it is gone. */
  readonly inspect: (containerId: string) => Effect.Effect<ServiceContainer | undefined, E, R>;
  /**
   * Run one reading of the containers so that it counts as a whole: as it
   * is on the Dokploy host, and on a remote server between two reads of
   * the recorded Swarm node ({@link DockerApi.bracketed}), `undefined`
   * when the node was not shown both times or the reads ran too long.
   */
  readonly observe: <A, E2, R2>(
    reads: Effect.Effect<A, E2, R2>,
  ) => Effect.Effect<A | undefined, E2, R | R2>;
  /**
   * Send the archive once. `unknown` means the request may have reached
   * Dokploy. A refusal fails with {@link ServiceUploadRefused}.
   */
  readonly upload: (input: {
    readonly applicationId: string;
    readonly zip: Uint8Array;
  }) => Effect.Effect<"sent" | "unknown", E | ServiceUploadRefused, R>;
  /** Runs once with each verified rollout's proof, before it is returned. */
  readonly verified?: (rollout: {
    readonly applicationId: string;
    readonly appName: string;
    readonly proof: ServiceProof;
  }) => Effect.Effect<void, E, R>;
}

/**
 * {@link ServiceReads} through the API layer, with the Docker reads sent to
 * `placement`, where the application runs. Dokploy builds an uploaded
 * archive on `buildServerId || serverId` and runs its service there
 * (`deployApplication` in `packages/server/src/services/application.ts`,
 * `mechanizeDockerContainer` in `packages/server/src/utils/builders/index.ts`,
 * v0.31.4), so the bundle label is read on that server's containers. A
 * server answers a container listing with nothing when Dokploy cannot
 * reach it, so each reading there runs between two reads of its node, and
 * an empty one is never taken for a container that is not running: the
 * rollout waits on it and the drift check reads it again.
 */
export const serviceReadsOn = (
  placement: DockerApi.Placement,
): ServiceReads<DokployReadError, DokployOpContext> => {
  const reads = placedReads(placement);
  return {
    rows: reads.rows,
    queue: reads.queue,
    service: reads.service,
    tasks: reads.tasks,
    taskSpec: reads.taskSpec,
    containers: (appName) =>
      DockerApi.listRunningSwarmContainers(appName, placement).pipe(
        Effect.map((lines) => lines.map((line) => line.containerId)),
      ),
    inspect: (containerId) => DockerApi.inspectServiceContainer(containerId, placement),
    observe: (observed) =>
      placement._tag === "Local" ? observed : DockerApi.bracketed(placement, observed),
    upload: uploadArchive,
  };
};

/**
 * Send the archive once. On a remote server Dokploy sets the drop source,
 * empties the code folder there over SSH, ignoring a failure, and copies
 * each file over SFTP, failing the request when a copy fails (`dropDeployment`
 * in `apps/dokploy/server/api/routers/application.ts`, `unzipDrop` in
 * `packages/server/src/utils/builders/drop.ts`, v0.31.4). A folder left
 * with older files builds the same image: the Dockerfile copies only the
 * files the archive names.
 */
const uploadArchive: ServiceReads<DokployReadError, DokployOpContext>["upload"] = (input) =>
  ApplicationApi.dropDeployment(input).pipe(
    Effect.as("sent" as const),
    Effect.catchTags({
      "Dokploy.RequestFailed": (error: RequestFailed) => {
        const { reason } = error;
        return outcomeUnknown(error)
          ? Effect.succeed("unknown" as const)
          : Effect.fail(new ServiceUploadRefused({ applicationId: input.applicationId, reason }));
      },
      // A success that is not exactly `true` says nothing about what Dokploy did.
      "Dokploy.UnexpectedResponse": () => Effect.succeed("unknown" as const),
    }),
  );

/** {@link ServiceReads} through the API layer, for an application on the Dokploy host. */
export const serviceReads = serviceReadsOn(DockerApi.LOCAL);

/**
 * Every running container of `appName`, inspected, or `undefined` when
 * one went away between the listing and its inspection, or the reading
 * did not count as a whole ({@link ServiceReads.observe}): the whole set
 * is then read again, never one item dropped.
 */
export const runningContainers = <E, R>(reads: ServiceReads<E, R>, appName: string) =>
  reads.observe(
    Effect.gen(function* () {
      const ids = yield* reads.containers(appName);
      const inspected: Array<ServiceContainer> = [];
      for (const id of ids) {
        const container = yield* reads.inspect(id);
        if (container === undefined) return undefined;
        inspected.push(container);
      }
      return inspected as ReadonlyArray<ServiceContainer>;
    }),
  );

/**
 * {@link runningContainers}, read again whole every two seconds while a
 * reading does not count, then {@link ServiceContainersUnverified} once
 * {@link SERVICE_SETTLE} has passed. The deadline covers the whole loop,
 * a reading still in flight included, so a reading that first counts
 * after it is never used. A reading that counts and lists no container is
 * an answer, as before a first rollout.
 */
const wholeContainers = <E, R>(reads: ServiceReads<E, R>, applicationId: string, appName: string) =>
  Effect.gen(function* () {
    while (true) {
      const seen = yield* runningContainers(reads, appName);
      if (seen !== undefined) return seen;
      yield* Effect.sleep("2 seconds");
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: SERVICE_SETTLE,
      orElse: () => Effect.fail(new ServiceContainersUnverified({ applicationId })),
    }),
  );

/** What a verified upload proves, as of its last read. */
export interface ServiceProof {
  readonly bundleHash: string;
  /** The image id every container ran; recorded, never required to match an earlier proof's. */
  readonly imageId: string;
  readonly serviceId: string;
  /** The upload row seen through to the end. */
  readonly deploymentId: string;
  readonly forceUpdate: number;
  readonly taskIds: ReadonlyArray<string>;
}

/** What one upload rollout sends and must reach. */
export interface UploadInput<E = never, R = never> {
  /** The Dokploy origin the application lives on, for the deploy lock. */
  readonly origin: string;
  readonly applicationId: string;
  readonly appName: string;
  readonly logicalId: string;
  /** The archive, and the bundle hash its image labels. */
  readonly zip: Uint8Array;
  readonly bundleHash: string;
  /** The env the service must run, as Dokploy stores it. */
  readonly env: Redacted.Redacted<string>;
  /** The service id of the last proof, a hint only. */
  readonly serviceId?: string;
  /** No upload was ever sent to the application, so empty reads may show there is no service. */
  readonly neverDeployed?: boolean;
  /**
   * Runs once nothing is queued or running and the container reads work:
   * the row checks and config writes.
   */
  readonly prepare: Effect.Effect<void, E, R>;
  /**
   * Runs right before the upload, after the last reads: the fresh row
   * check and the checkpoint that an upload may be sent. A failure sends
   * nothing.
   */
  readonly beforeSend: Effect.Effect<void, E, R>;
  /** Runs once the containers are proven, before the last queue read: the row check again. */
  readonly beforeSuccess: Effect.Effect<void, E, R>;
  /** From the drain until the upload's row is first listed; every request and hook until then runs within it. */
  readonly queueTimeout?: Duration.Input;
  /** From the row's first listing until the verdict; every request and hook since runs within it. */
  readonly timeout?: Duration.Input;
  readonly settle?: Duration.Input;
}

const fresh = (rows: ReadonlyArray<DeploymentRow>, known: ReadonlyArray<string>) =>
  rows.filter((row) => !known.includes(row.deploymentId));

const ownJobs = (jobs: ReadonlyArray<QueueJob>, applicationId: string) =>
  jobs.filter((job) => job.data.applicationId === applicationId);

/** The row a waiter failure names, and its status, as evidence after a lost answer. */
const observedRow = (error: unknown) =>
  error instanceof DeploymentFailed
    ? { deploymentId: error.deploymentId, status: error.status }
    : error instanceof DeploymentAmbiguous
      ? { deploymentId: error.deploymentId, status: error.ownStatus }
      : error instanceof DeploymentTimedOut
        ? { deploymentId: error.deploymentId, status: undefined }
        : { deploymentId: undefined, status: undefined };

/** The Service's error for a waiter failure; others pass through. */
const serviceFailure = <F>(applicationId: string, error: F) => {
  if (!(error instanceof DeploymentFailed)) return error;
  const { deploymentId, status, reason, exitCode } = error;
  return reason === "deployment-error" || reason === "deployment-cancelled"
    ? new ServiceBuildFailed({ applicationId, deploymentId, status })
    : new ServiceRolloutFailed({
        applicationId,
        deploymentId,
        reason,
        ...(exitCode === undefined ? {} : { exitCode }),
      });
};

/**
 * Roll the application out to `input.zip` with exactly one upload, or
 * none, and return its proof. Under the application's deploy lock it
 * drains earlier deploys, reads the rows, the service and the containers,
 * which fails before any write when the key may not read them, runs
 * `prepare`, reads again and sends nothing when another deploy, row or
 * service change appeared since, runs `beforeSend`, uploads once, and
 * follows the one fresh upload job and row. The rollout counts once the
 * row is `done`, the service carries the next `ForceUpdate` and the env,
 * Swarm completed the update, and every running container is a current
 * task's, healthy, labelled with the bundle hash and on one image id, for
 * {@link SERVICE_SETTLE} without a change. `beforeSuccess` then runs, and
 * a last read requires the row still listed and `done`, and no other job
 * or row. An upload whose answer was
 * lost is never certified, even when the bundle runs. Every request and
 * hook runs within what is left of its phase's deadline.
 */
export const uploadRollout = <E, R, E2, R2>(
  reads: ServiceReads<E, R>,
  input: UploadInput<E2, R2>,
) =>
  Effect.gen(function* () {
    const { applicationId, appName } = input;
    let answer: "sent" | "unknown" | undefined;
    // Every request and hook runs within what is left of its phase: the
    // queue deadline from the drain until the upload's row is first listed,
    // then the rollout deadline from that listing, as the waiter counts
    // them. One still unanswered then is cut off, so a stalled read fails
    // the phase without holding the lock past its deadline, and a stalled
    // upload may have reached Dokploy, so it is never sent again.
    const startedAt = yield* Clock.monotonicTimeNanos;
    const queueTimeout =
      checkDuration("queueTimeout", input.queueTimeout, DEFAULT_QUEUE_TIMEOUT) ??
      DEFAULT_QUEUE_TIMEOUT;
    const timeout = checkDuration("timeout", input.timeout, DEFAULT_TIMEOUT) ?? DEFAULT_TIMEOUT;
    let sending = false;
    let quietRows: ReadonlyArray<string> = [];
    let own: { readonly row: DeploymentRow; readonly seenAt: bigint } | undefined;
    // Every fresh upload row seen since the send, with its last status: the
    // evidence a lost answer reports when a failure names no row.
    const candidates = new Map<string, DeploymentStatus>();
    const timedOut = Effect.flatMap(Clock.monotonicTimeNanos, (now) => {
      const phase: DeployPhase =
        own === undefined
          ? sending
            ? "queued"
            : "draining"
          : own.row.status === "running"
            ? "running"
            : "verifying";
      return Effect.fail(
        new DeploymentTimedOut({
          applicationId,
          deploymentId: own?.row.deploymentId,
          phase,
          waited: elapsed(own?.seenAt ?? startedAt, now),
        }),
      );
    });
    const bounded = <A, F, Q>(
      request: Effect.Effect<A, F, Q>,
      onTimeout: Effect.Effect<A, DeploymentTimedOut> = timedOut,
    ) =>
      Effect.flatMap(Clock.monotonicTimeNanos, (now) => {
        const budget = own === undefined ? queueTimeout : timeout;
        const left =
          Duration.toMillis(budget) - Duration.toMillis(elapsed(own?.seenAt ?? startedAt, now));
        return left <= 0
          ? timedOut
          : Effect.timeoutOrElse(request, { duration: left, orElse: () => onTimeout });
      });
    // The first fresh upload row seen after the send starts the rollout deadline.
    const watch = (rows: ReadonlyArray<DeploymentRow>) =>
      Effect.flatMap(Clock.monotonicTimeNanos, (now) =>
        Effect.sync(() => {
          if (!sending) return;
          for (const item of fresh(rows, quietRows)) {
            if (item.title === UPLOAD_TITLE) candidates.set(item.deploymentId, item.status);
          }
          const row = fresh(rows, quietRows).find((item) =>
            own === undefined
              ? item.title === UPLOAD_TITLE
              : item.deploymentId === own.row.deploymentId,
          );
          if (row !== undefined) own = { row, seenAt: own?.seenAt ?? now };
        }),
      );
    const limited: ServiceReads<E | DeploymentTimedOut, R> = {
      rows: (id) => bounded(reads.rows(id)).pipe(Effect.tap(watch)),
      queue: () => bounded(reads.queue()),
      service: (query) => bounded(reads.service(query)),
      tasks: (name) => bounded(reads.tasks(name)),
      taskSpec: (taskId) => bounded(reads.taskSpec(taskId)),
      containers: (name) => bounded(reads.containers(name)),
      inspect: (containerId) => bounded(reads.inspect(containerId)),
      observe: reads.observe,
      upload: (upload) =>
        Effect.suspend(() => {
          sending = true;
          return bounded(reads.upload(upload), Effect.succeed("unknown" as const));
        }),
    };
    const deployReads: DeployReads<E | DeploymentTimedOut | ServiceUploadRefused, R> = {
      ...limited,
      send: () =>
        limited.upload({ applicationId, zip: input.zip }).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              answer = outcome;
            }),
          ),
        ),
    };
    const drained = yield* drain(deployReads, {
      applicationId,
      ...(input.queueTimeout === undefined ? {} : { queueTimeout: input.queueTimeout }),
    });
    // The quiet set: what another writer would change. A service that can
    // be neither found nor shown absent, or containers the key may not
    // read, fail here, before any write.
    quietRows = (yield* limited.rows(applicationId)).map((row) => row.deploymentId);
    const quiet = yield* limited.service({
      applicationId,
      appName,
      ...(input.serviceId === undefined ? {} : { serviceId: input.serviceId }),
      neverDeployed: input.neverDeployed === true,
    });
    if (quiet._tag === "Unverifiable") {
      return yield* new ServiceUnverifiable({
        applicationId,
        appName,
        reason: quiet.reason,
        withheld: "writes",
      });
    }
    // The containers must be read as a whole before any write. On a
    // server a reading that was not bracketed by its node proves nothing,
    // so it is made again, whole, and nothing is written if none counts.
    yield* bounded(wholeContainers(limited, applicationId, appName));
    yield* bounded(input.prepare);
    const quietService = quiet._tag === "Found" ? quiet.service : undefined;

    const verdict = yield* Effect.result(
      rollout<
        E | DeploymentTimedOut | ServiceUploadRefused,
        R,
        E | E2 | DeploymentTimedOut | ServiceWriterConflict,
        R | R2
      >(deployReads, drained, {
        applicationId,
        appName,
        logicalId: input.logicalId,
        image: `${appName}:latest`,
        replicas: 1,
        ...(quietService === undefined ? {} : { serviceId: quietService.id }),
        neverDeployed: input.neverDeployed === true && quietService === undefined,
        config: {
          command: null,
          args: null,
          resources: {
            memoryLimit: null,
            memoryReservation: null,
            cpuLimit: null,
            cpuReservation: null,
          },
          env: swarmEnv(input.env),
          ports: undefined,
          removedPorts: [],
          swarm: undefined,
          labels: undefined,
        },
        ...(input.timeout === undefined ? {} : { timeout: input.timeout }),
        settle: input.settle ?? SERVICE_SETTLE,
        send: { _tag: "Fixed", title: UPLOAD_TITLE },
        checkBaseline: ({ rows, jobs, service }) =>
          fresh(rows, quietRows).length > 0 ||
          ownJobs(jobs, applicationId).length > 0 ||
          !sameService(service, quietService)
            ? Effect.fail(new ServiceWriterConflict({ applicationId }))
            : Effect.void,
        afterBaseline: bounded(input.beforeSend),
        containers: { bundle: input.bundleHash, read: runningContainers(limited, appName) },
      }),
    );
    if (verdict._tag === "Failure") {
      const error = verdict.failure;
      // After a lost answer, a failed build, rollout or read is no more this
      // upload's than a success would be.
      if (answer === "unknown") {
        const named = observedRow(error);
        const deploymentId =
          named.deploymentId ?? (candidates.size === 1 ? [...candidates.keys()][0] : undefined);
        return yield* new ServiceUploadUnconfirmed({
          applicationId,
          deploymentId,
          status:
            named.status ?? (deploymentId === undefined ? undefined : candidates.get(deploymentId)),
          ambiguousIds: deploymentId === undefined ? [...candidates.keys()] : [],
          codeObserved: false,
        });
      }
      return yield* Effect.fail(serviceFailure(applicationId, error));
    }
    const succeeded: RolloutSucceeded = verdict.success;
    if (answer === "unknown") {
      return yield* new ServiceUploadUnconfirmed({
        applicationId,
        deploymentId: succeeded.deploymentId,
        status: "done",
        ambiguousIds: [],
        codeObserved: true,
      });
    }
    yield* bounded(input.beforeSuccess);
    // The row followed must still be listed and done, and nothing else may
    // have been queued or listed since the baseline.
    const [rows, jobs] = yield* Effect.all([limited.rows(applicationId), limited.queue()]);
    const followed = rows.find((row) => row.deploymentId === succeeded.deploymentId);
    if (followed?.status !== "done") {
      return yield* new DeploymentAmbiguous({
        applicationId,
        deploymentId: succeeded.deploymentId,
        ownStatus: followed?.status,
        cause: "row-changed",
        competitorDeploymentIds: [],
        competitorJobCount: 0,
      });
    }
    const others = fresh(rows, quietRows).filter(
      (row) => row.deploymentId !== succeeded.deploymentId,
    );
    const queued = ownJobs(jobs, applicationId);
    if (others.length > 0 || queued.length > 0) {
      return yield* new DeploymentAmbiguous({
        applicationId,
        deploymentId: succeeded.deploymentId,
        ownStatus: "done",
        cause: "competing-deploy",
        competitorDeploymentIds: others.map((row) => row.deploymentId),
        competitorJobCount: queued.length,
      });
    }
    const proof: ServiceProof = {
      bundleHash: input.bundleHash,
      imageId: succeeded.imageId!,
      serviceId: succeeded.serviceId,
      deploymentId: succeeded.deploymentId,
      forceUpdate: succeeded.forceUpdate,
      taskIds: succeeded.taskIds,
    };
    if (reads.verified !== undefined) {
      yield* bounded(reads.verified({ applicationId, appName, proof }));
    }
    return proof;
  }).pipe(withApplicationLock(input.origin, input.applicationId));

const sameService = (a: Service | undefined, b: Service | undefined) =>
  a?.id === b?.id && a?.forceUpdate === b?.forceUpdate;

/** How what runs differs from the last proof. New task or container ids alone are not drift. */
export type ServiceDrift = "service" | "force-update" | "deployments" | "bundle" | "image";

/** What a plan reads to compare with the last proof. */
export interface DriftObservation {
  readonly rows: ReadonlyArray<DeploymentRow>;
  readonly jobs: ReadonlyArray<QueueJob>;
  readonly service: Service | undefined;
  /** The running containers, or `undefined` when they could not all be read. */
  readonly containers: ReadonlyArray<ServiceContainer> | undefined;
}

/**
 * How far a drift reading goes. Without readable running containers the
 * bundle and image cannot be compared, so no drift there is not a clean
 * reading.
 */
export type DriftCoverage =
  | { readonly _tag: "Verified" }
  | { readonly _tag: "Unverified"; readonly reason: "containers-unreadable" | "no-containers" };

/** What {@link driftOf} found, and whether the containers were there to compare. */
export interface DriftReport {
  readonly drift: ReadonlyArray<ServiceDrift>;
  readonly restarted: boolean;
  readonly coverage: DriftCoverage;
}

/**
 * How the application moved on from `proof`: another service or
 * `ForceUpdate`, a deployment row newer than the proof's or a job queued,
 * a running container with another bundle label or image id. `restarted`
 * says the tasks or containers were replaced or restarted since, which a
 * plan reports without counting it as drift. An empty or unread container
 * list proves neither, and makes the report `Unverified`: a drift it
 * names still holds, but its absence says nothing about what runs.
 */
export const driftOf = (
  proof: ServiceProof & { readonly applicationId: string },
  observation: DriftObservation,
): DriftReport => {
  const drift: Array<ServiceDrift> = [];
  const { service, containers } = observation;
  if (service === undefined || service.id !== proof.serviceId) drift.push("service");
  else if (service.forceUpdate !== proof.forceUpdate) drift.push("force-update");
  const newest = observation.rows.toSorted((a, b) => b.createdAt - a.createdAt)[0];
  if (
    (newest !== undefined && newest.deploymentId !== proof.deploymentId) ||
    ownJobs(observation.jobs, proof.applicationId).length > 0
  ) {
    drift.push("deployments");
  }
  const running = containers ?? [];
  if (running.some((container) => container.bundle !== proof.bundleHash)) drift.push("bundle");
  if (running.some((container) => container.image !== proof.imageId)) drift.push("image");
  const restarted = running.some(
    (container) =>
      container.restartCount > 0 ||
      (container.taskId !== undefined && !proof.taskIds.includes(container.taskId)),
  );
  const coverage: DriftCoverage =
    containers === undefined
      ? { _tag: "Unverified", reason: "containers-unreadable" }
      : containers.length === 0
        ? { _tag: "Unverified", reason: "no-containers" }
        : { _tag: "Verified" };
  return { drift, restarted, coverage };
};
