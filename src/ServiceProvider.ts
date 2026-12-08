import type { DokployOpContext } from "@distilled.cloud/dokploy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import type { ResourceBinding } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Clock, Context, Data, Duration, Effect, FileSystem, Layer, Path, Redacted } from "effect";
import * as ApplicationApi from "./api/application.ts";
import type { Service as SwarmService } from "./api/docker.ts";
import * as DockerApi from "./api/docker.ts";
import * as EnvironmentApi from "./api/environment.ts";
import { environmentApplications } from "./Application.ts";
import { refuseBindingCycles } from "./internal/Connect.ts";
import type { DokployReadError } from "./internal/Deploy.ts";
import { serializeEnv, swarmEnv, type EnvMap } from "./internal/Env.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import type { Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { serverPlacement } from "./internal/ServerPlacement.ts";
import {
  admit,
  checkConfigured,
  configure,
  createApplication,
  deleteApplication,
  findDetail,
  findIntent,
  intentName,
  managedServices,
  markCreated,
  newCreateIntent,
  readOwned,
  replacedGone,
  ServiceCreateUnconfirmed,
  ServiceOwnershipChanged,
  SERVICE_TYPE,
  type ServiceCreateIntent,
  type ServiceParent,
} from "./internal/ServiceApplication.ts";
import {
  bindingEnv,
  boundRevisions,
  checkBoundDatabases,
  sameBoundRevisions,
  type BoundRevision,
} from "./internal/ServiceBindings.ts";
import { bundleServiceProgram } from "./internal/ServiceBundle.ts";
import {
  driftOf,
  runningContainers,
  SERVICE_SETTLE,
  serviceReadsOn,
  uploadRollout,
  type DriftCoverage,
  type ServiceDrift,
  type ServiceProof,
  type ServiceReads,
} from "./internal/ServiceDeploy.ts";
import { envKeyRefusal, ServiceEnvRefused } from "./internal/ServiceHost.ts";
import {
  beginReconcile,
  checkpointAttempt,
  failGone,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { decodeServiceMarker } from "./internal/WorkloadMarker.ts";
import {
  ServiceInvalidProps,
  ServicePlanBuild,
  ServiceResource,
  type ServiceAttributes,
  type ServiceInputs,
} from "./Service.ts";

// The provider of `Dokploy.Service`. Every rollout it starts uploads the
// whole freshly built archive once and proves the new containers run it; a
// deploy with nothing to roll out sends nothing.

/** The state-row type at the fqn is another resource's. Nothing was changed. */
export class ServiceTypeChanged extends Data.TaggedError("Dokploy.ServiceTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Service", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class ServiceRenameUnsupported extends Data.TaggedError("Dokploy.ServiceRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Service", this.fqn, this.formerFqns);
  }
}

/** The Service would move to another environment or server. Nothing was changed. */
export class ServiceReplacementRefused extends Data.TaggedError(
  "Dokploy.ServiceReplacementRefused",
)<{
  readonly applicationId: string | undefined;
  /** What would change: the environment, or the server it runs on. */
  readonly reason: "environment" | "server";
}> {
  override get message() {
    const app = `The Service's application${this.applicationId === undefined ? "" : ` ${this.applicationId}`}`;
    return this.reason === "environment"
      ? `${app} would move to another environment, or its environment is not known yet, and a Service never moves, so nothing was changed. Set environmentId back. To run it elsewhere, declare a second Service there, move its Domain, then remove this one.`
      : `${app} would move to another server, or its server is not known yet, and a Service never moves, since Dokploy cannot move an application through its API, so nothing was changed. Set serverId back. To run it on the other server, declare a second Service there under another logical id, move its Domain, then remove this one.`;
  }
}

/**
 * A Service on a remote server is bound to a database. A server is a
 * Swarm of its own, and the check that the database runs on the same one
 * is not built yet. Nothing was written.
 */
export class ServiceServerBindingUnsupported extends Data.TaggedError(
  "Dokploy.ServiceServerBindingUnsupported",
)<{
  readonly serverId: string;
  /** The env key of each binding. */
  readonly keys: ReadonlyArray<string>;
}> {
  override get message() {
    return `A Service on server ${this.serverId} cannot take database bindings yet (${this.keys.join(", ")}): a server is a Swarm of its own, and this provider does not yet check that a database runs on the same one. Nothing was written. Remove the bindings, or leave serverId out.`;
  }
}

/**
 * Nuke found an application a Service created on a remote server, and
 * leaves it: nuke reads no state, so it has no record of the Swarm node
 * that ran it and cannot show its service gone on that machine. Nothing
 * was deleted.
 */
export class ServiceNukeRemoteRefused extends Data.TaggedError("Dokploy.ServiceNukeRemoteRefused")<{
  readonly applicationId: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Nuke leaves Dokploy application ${this.applicationId} of a Service on server ${this.serverId}, and deleted nothing: nuke has no record of the Swarm node that ran it, so it cannot show its service gone on that machine. Destroy it from the stack that created it, or check the server by hand and delete it in the dashboard.`;
  }
}

/** The code built at apply is not the code the plan showed. Nothing was sent. */
export class ServicePlanStale extends Data.TaggedError("Dokploy.ServicePlanStale")<{
  /** `undefined` when the props hold no planned bundle, as in state an older release wrote. */
  readonly planned: string | undefined;
  readonly built: string;
}> {
  override get message() {
    const planned =
      this.planned === undefined
        ? "the plan built no bundle"
        : `the plan built bundle ${this.planned}`;
    return `The Service code changed between the plan and the deploy: ${planned}, the deploy built ${this.built}. Nothing was sent. Plan and deploy again.`;
  }
}

/**
 * The Service would be changed where state cannot record the attempt
 * first, as in drift repair. Nothing was written.
 */
export class ServiceRepairNeedsDeploy extends Data.TaggedError("Dokploy.ServiceRepairNeedsDeploy")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Service ${this.fqn} would be changed where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy instead: it records each step before it sends it.`;
  }
}

/** Swarm does not have exactly one node, ready and active. Nothing was written. */
export class ServiceSingleNodeRequired extends Data.TaggedError(
  "Dokploy.ServiceSingleNodeRequired",
)<{
  /** `undefined` before the application is created. */
  readonly applicationId: string | undefined;
  /** How many nodes Swarm lists, or `undefined` when the list could not be read. */
  readonly nodes: number | undefined;
  /** How many of them are ready and active. */
  readonly ready: number;
}> {
  override get message() {
    const found =
      this.nodes === undefined
        ? "The Swarm node list could not be read"
        : `Swarm lists ${this.nodes} ${this.nodes === 1 ? "node" : "nodes"}, ${this.ready} ready and active`;
    const withheld =
      this.applicationId === undefined
        ? "no application was created"
        : `nothing was written to Dokploy application ${this.applicationId}`;
    return `A Service's rollout is proven by reading its containers on the Dokploy server's own node, so it deploys only to a Swarm of exactly one node, ready and active. ${found}, so ${withheld}.`;
  }
}

/** What runs is not what the last deploy proved, so another writer deployed. Nothing was sent. */
export class ServiceDrifted extends Data.TaggedError("Dokploy.ServiceDrifted")<{
  readonly applicationId: string;
  readonly drift: ReadonlyArray<ServiceDrift>;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} changed since the last deploy proved it (${this.drift.join(", ")}): another writer, such as a dashboard upload or deploy, ran. Nothing was sent, and no new env reached it. Stop the other writer, then change reuploadRevision in the declaration and deploy: that uploads the local code afresh.`;
  }
}

/**
 * No running container of the application could be compared with the last
 * proof, through the settle window. Nothing was sent.
 */
export class ServiceDriftUnverified extends Data.TaggedError("Dokploy.ServiceDriftUnverified")<{
  readonly applicationId: string;
  readonly reason:
    | Extract<DriftCoverage, { readonly _tag: "Unverified" }>["reason"]
    | "service-unverifiable"
    | "server-unreachable";
}> {
  override get message() {
    const why =
      this.reason === "no-containers"
        ? "no container of it was running"
        : this.reason === "service-unverifiable"
          ? "its Swarm service could be neither found nor shown absent, as when its server cannot be reached"
          : this.reason === "server-unreachable"
            ? "Dokploy could not read its server's Swarm node, as when it cannot reach the server over SSH"
            : "its containers could not be read as a whole: they kept changing, or their server could not be reached";
    return `Could not check what runs in Dokploy application ${this.applicationId}: ${why}, so whether another writer deployed to it is not known. Nothing was sent. A retry usually succeeds once its container runs again. If it stays down, change reuploadRevision in the declaration and deploy: that uploads the local code afresh.`;
  }
}

const DEFAULT_PORT = 3000;

/**
 * The reads and the upload of a Service rollout, with the Docker reads
 * sent to where the application runs: Dokploy's, unless a test replaces them.
 */
export const ServiceRolloutReads = Context.Reference<
  (placement: DockerApi.Placement) => ServiceReads<DokployReadError, DokployOpContext>
>("Dokploy/ServiceRolloutReads", { defaultValue: () => serviceReadsOn });

/** What the state row records, from before the create until the next success. */
interface ServiceRecord {
  readonly target: TargetStamp;
  readonly environmentId: string;
  /** The remote server the application was created on; absent for the Dokploy host. */
  readonly serverId?: string;
  /** The Swarm node of that server, which every write there requires. */
  readonly nodeId?: string;
  /** Held from right before the create until the row carries the marker. */
  readonly intent?: ServiceCreateIntent;
  readonly applicationId?: string;
  readonly appName?: string;
  /** No upload was ever sent. */
  readonly neverDeployed?: boolean;
  /** The last verified rollout. */
  readonly proof?: ServiceProof;
  /** A rollout started and not proven; `sent` once the upload may have gone. */
  readonly pending?: { readonly bundleHash: string; readonly sent: boolean };
  readonly port?: number;
  readonly reuploadRevision?: string;
  /** The database and password revision of each binding the last proof rolled out. */
  readonly bound?: ReadonlyArray<BoundRevision>;
  /** The marker `list` saw, for a delete that has no state. */
  readonly markerValue?: string;
  readonly propsUnapplied?: boolean;
}

/** The parent a recorded Service's application must still be in. */
const parentOf = (record: ServiceRecord): ServiceParent => ({
  environmentId: record.environmentId,
  organizationId: record.target.organizationId,
  serverId: record.serverId ?? null,
});

/**
 * Where the recorded Service's application runs: the Dokploy host, or its
 * server, which must still run the recorded Swarm node as its one ready
 * manager. A row `list` found has no node recorded, and takes the one the
 * server runs now.
 */
const placementOf = (record: ServiceRecord) =>
  record.serverId === undefined
    ? Effect.succeed(DockerApi.LOCAL)
    : serverPlacement(record.serverId, record.nodeId ?? record.intent?.nodeId);

/** What shows a recorded generation's Swarm service gone, for {@link replacedGone}. */
const generationOf = (record: ServiceRecord) => ({
  ...(record.applicationId === undefined ? {} : { applicationId: record.applicationId }),
  ...(record.appName === undefined ? {} : { appName: record.appName }),
  ...(record.serverId === undefined ? {} : { serverId: record.serverId }),
  ...((record.nodeId ?? record.intent?.nodeId) === undefined
    ? {}
    : { nodeId: (record.nodeId ?? record.intent?.nodeId)! }),
  ...(record.proof === undefined ? {} : { serviceId: record.proof.serviceId }),
});

/**
 * The generations a reconcile of `instanceId` replaces, newest first, as
 * the state row records them while the replacement is not yet created.
 * None outside a replacement.
 */
const replacedGenerations = Effect.fn(function* (fqn: string, instanceId: string) {
  const row = yield* stateRow(fqn, SERVICE_TYPE);
  if (row?.status !== "replacing" || row.instanceId !== instanceId) return [];
  type Generation = { readonly status?: string; readonly attr?: unknown; readonly old?: unknown };
  const found: Array<ServiceRecord> = [];
  let old = (row as unknown as Generation).old as Generation | undefined;
  while (old !== undefined) {
    if (old.attr !== undefined) found.push(old.attr as ServiceRecord);
    old =
      old.status === "replacing" || old.status === "replaced"
        ? (old.old as Generation | undefined)
        : undefined;
  }
  return found;
});

/**
 * {@link placementOf} for a drift reading of a recorded Service. Its
 * server's node is read through Docker over SSH, so a server Dokploy
 * cannot reach fails that read like any request; that is no reading of
 * what runs, and fails with {@link ServiceDriftUnverified} (reason
 * `server-unreachable`). A refused permission, an unusable server and
 * another node keep their own errors.
 */
const driftPlacementOf = (record: ServiceRecord & { readonly applicationId: string }) =>
  Effect.mapError(placementOf(record), (error) =>
    error._tag === "Dokploy.RequestFailed" &&
    error.operation === "cluster.getNodes" &&
    error.reason !== "Unauthorized" &&
    error.reason !== "Forbidden"
      ? new ServiceDriftUnverified({
          applicationId: record.applicationId,
          reason: "server-unreachable",
        })
      : error,
  );

/** Fail unless Swarm lists exactly one node, ready and active, where the containers are read. */
const checkSingleNode = Effect.fn(function* (
  applicationId: string | undefined,
  placement: DockerApi.Placement,
) {
  const nodes = yield* DockerApi.nodes(placement);
  const ready = (nodes ?? []).filter(
    (node) => node.status === "Ready" && node.availability === "Active",
  ).length;
  if (nodes?.length !== 1 || ready !== 1) {
    return yield* new ServiceSingleNodeRequired({ applicationId, nodes: nodes?.length, ready });
  }
});

/** Whether the Swarm service runs exactly `env`, as Dokploy hands it to Swarm. */
const runsEnv = (service: SwarmService | undefined, env: Redacted.Redacted<string>) => {
  if (service === undefined) return false;
  const [running, desired] = [Redacted.value(service.env), Redacted.value(swarmEnv(env))];
  return running.length === desired.length && running.every((line, i) => line === desired[i]);
};

/** Whether the Service's application exists, an absence confirmed by its environment's list. */
const serviceExists = (target: TargetStamp, applicationId: string, environmentId: string) =>
  confirmedExists(
    "application",
    target,
    applicationId,
    Effect.map(findDetail(applicationId), (live) => live !== undefined),
    Effect.map(environmentApplications(environmentId), (entries) =>
      entries.some((entry) => entry.applicationId === applicationId),
    ),
  );

const currentOwner = Effect.fn(function* (fqn: string) {
  return { stack: (yield* Stack).name, stage: yield* Stage, logicalId: fqn } satisfies Owner;
});

/** The checked props that decide the application and its code. */
const checkInputs = Effect.fn(function* (news: ServiceInputs) {
  const { environmentId, main, reuploadRevision, bundleHash, serverId } = news;
  const port = news.port ?? DEFAULT_PORT;
  if (typeof environmentId !== "string" || environmentId === "") {
    return yield* new ServiceInvalidProps({ field: "environmentId", reason: "must be an id" });
  }
  if (typeof main !== "string" || main === "") {
    return yield* new ServiceInvalidProps({ field: "main", reason: "must name a local module" });
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return yield* new ServiceInvalidProps({
      field: "port",
      reason: "must be a whole number from 1024 to 65535",
    });
  }
  if (reuploadRevision !== undefined && typeof reuploadRevision !== "string") {
    return yield* new ServiceInvalidProps({
      field: "reuploadRevision",
      reason: "must be a string",
    });
  }
  if (serverId !== undefined && (typeof serverId !== "string" || serverId === "")) {
    return yield* new ServiceInvalidProps({
      field: "serverId",
      reason: "must be a server id: a string that is not empty",
    });
  }
  return { environmentId, main, port, reuploadRevision, bundleHash, serverId };
});

type Bindings = ReadonlyArray<ResourceBinding<unknown>>;

/**
 * The env the process gets, as Dokploy stores it: the env prop, what config
 * reads captured, one connection URL per database binding, and the host's
 * own keys. A key from two sources fails, equal values included, as does a
 * reserved key or a value that uses Dokploy's `${{...}}` interpolation.
 */
const desiredEnv = Effect.fn(function* (news: ServiceInputs, port: number, bindings: Bindings) {
  const user: EnvMap = news.userEnv ?? {};
  const captured: EnvMap = news.env ?? {};
  const bound = yield* bindingEnv(bindings);
  for (const key of [...Object.keys(user), ...Object.keys(captured)]) {
    const reason = envKeyRefusal(key);
    if (reason !== undefined) return yield* new ServiceEnvRefused({ key, reason });
  }
  // A bound key starts with DOKPLOY_, which neither of the others may use.
  for (const key of Object.keys(captured)) {
    if (Object.hasOwn(user, key)) return yield* new ServiceEnvRefused({ key, reason: "duplicate" });
  }
  for (const [key, value] of Object.entries({ ...user, ...captured })) {
    const text = Redacted.isRedacted(value) ? Redacted.value(value) : value;
    if (typeof text === "string" && text.includes("${{")) {
      return yield* new ServiceInvalidProps({
        field: `env.${key}`,
        reason: "uses Dokploy's ${{...}} interpolation, which a Service does not support",
      });
    }
  }
  return yield* serializeEnv({
    ...user,
    ...captured,
    ...bound,
    PORT: String(port),
    ALCHEMY_STACK_NAME: (yield* Stack).name,
    ALCHEMY_STAGE: yield* Stage,
    ALCHEMY_PHASE: "runtime",
  });
});

/** The props that decide a rollout, resolved: `undefined` while one is not known. */
const knownInputs = (news: ServiceInputs) => {
  const { environmentId, main, port, userEnv, env, reuploadRevision, bundleHash } = news;
  const known = { environmentId, main, port, userEnv, env, reuploadRevision, bundleHash };
  return isResolved(known) ? (known as ServiceInputs) : undefined;
};

/**
 * How what runs differs from the last proof, and the Swarm service read. A
 * reading with no running container to compare is never taken as clean,
 * and a service that could be neither found nor shown absent, as on a
 * server that cannot be reached, is never taken as gone: either is read
 * again for up to the settle window, then fails with
 * {@link ServiceDriftUnverified}.
 */
const observeDrift = Effect.fn(function* (
  record: ServiceRecord & { readonly proof: ServiceProof },
  placement: DockerApi.Placement,
) {
  const reads = (yield* ServiceRolloutReads)(placement);
  const applicationId = record.applicationId!;
  const appName = record.appName!;
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(SERVICE_SETTLE);
  while (true) {
    const [rows, jobs, resolved, containers] = yield* Effect.all([
      reads.rows(applicationId),
      reads.queue(),
      reads.service({
        applicationId,
        appName,
        serviceId: record.proof.serviceId,
        neverDeployed: false,
      }),
      runningContainers(reads, appName),
    ]);
    const service = resolved._tag === "Found" ? resolved.service : undefined;
    const { drift, coverage } = driftOf(
      { ...record.proof, applicationId },
      { rows, jobs, service, containers },
    );
    const unverifiable = resolved._tag === "Unverifiable";
    if (!unverifiable && (drift.length > 0 || coverage._tag === "Verified")) {
      return { drift, service };
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* new ServiceDriftUnverified({
        applicationId,
        reason:
          unverifiable || coverage._tag === "Verified" ? "service-unverifiable" : coverage.reason,
      });
    }
    yield* Effect.sleep("2 seconds");
  }
});

const successAttributes = (
  record: ServiceRecord & { readonly applicationId: string; readonly appName: string },
  proof: ServiceProof,
  inputs: { readonly port: number; readonly reuploadRevision: string | undefined },
  bound: ReadonlyArray<BoundRevision>,
): ServiceAttributes & ServiceRecord => ({
  applicationId: record.applicationId,
  appName: record.appName,
  environmentId: record.environmentId,
  port: inputs.port,
  bundleHash: proof.bundleHash,
  imageId: proof.imageId,
  serviceId: proof.serviceId,
  observedDeploymentId: proof.deploymentId,
  ...(record.serverId === undefined ? {} : { serverId: record.serverId }),
  ...(record.nodeId === undefined ? {} : { nodeId: record.nodeId }),
  target: record.target,
  proof,
  ...(inputs.reuploadRevision === undefined ? {} : { reuploadRevision: inputs.reuploadRevision }),
  ...(bound.length === 0 ? {} : { bound }),
});

/** What `read` reports of how a Service moved on, in categories that hold no live value. */
export type ServiceReadDrift = ServiceDrift | "ownership" | "moved" | "unverified";

/**
 * How the recorded Service's application moved on: no longer its own or
 * moved out of its parent, or, for one that was proven, a rollout of
 * another writer, or containers that could not be read. Writes nothing.
 */
const readDrift = Effect.fn(function* (
  record: ServiceRecord & { readonly applicationId: string },
  fqn: string,
) {
  const owner = yield* currentOwner(fqn);
  const owned = yield* Effect.result(readOwned(record.applicationId, owner, parentOf(record)));
  if (owned._tag === "Failure") {
    const error = owned.failure;
    if (error._tag === "Dokploy.ServiceMoved") return ["moved"] as Array<ServiceReadDrift>;
    if (
      error._tag === "Dokploy.ServiceOwnershipChanged" ||
      error._tag === "Dokploy.ServiceOwnedElsewhere"
    ) {
      return ["ownership"] as Array<ServiceReadDrift>;
    }
    return yield* error;
  }
  const { proof } = record;
  if (proof === undefined || record.pending !== undefined) return [] as Array<ServiceReadDrift>;
  return yield* Effect.flatMap(driftPlacementOf(record), (placement) =>
    observeDrift({ ...record, proof }, placement),
  ).pipe(
    Effect.map(({ drift }): Array<ServiceReadDrift> => [...drift]),
    Effect.catchTag("Dokploy.ServiceDriftUnverified", () =>
      Effect.succeed<Array<ServiceReadDrift>>(["unverified"]),
    ),
  );
});

/**
 * The plan-time build of a Service's code, which `Dokploy.providers()`
 * provides to the stack's program: the plan records the bundle hash every
 * deploy of the declaration must send.
 */
export const ServicePlanBuildLive = Layer.effect(
  ServicePlanBuild,
  Effect.map(Effect.context<FileSystem.FileSystem | Path.Path>(), (files) => ({
    bundleHash: (main: string) =>
      bundleServiceProgram(main).pipe(
        Effect.map((program) => program.hash),
        Effect.provide(files),
      ),
  })),
);

export const ServiceProvider = () =>
  Provider.effect(
    ServiceResource,
    Effect.gen(function* () {
      const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      const build = (main: string) => bundleServiceProgram(main).pipe(Effect.provide(files));
      const refuseMoved = (fqn: string) =>
        Effect.andThen(
          refuseRename(fqn, (formerFqns) => new ServiceRenameUnsupported({ fqn, formerFqns })),
          refuseTypeChange(fqn, SERVICE_TYPE, ServiceTypeChanged),
        );

      return {
        // Physical ids only: the rest changes on every rollout.
        stables: ["applicationId", "appName"],

        diff: Effect.fn(function* ({ fqn, olds, news, output, oldBindings, newBindings }) {
          yield* refuseMoved(fqn);
          yield* refuseBindingCycles(fqn);
          if (output === undefined) return undefined;
          const record = output as unknown as ServiceRecord;
          yield* (yield* Target).bind(record.target);
          const inputs = news as unknown as ServiceInputs;
          if (!isResolved(inputs.environmentId) || inputs.environmentId !== record.environmentId) {
            return yield* new ServiceReplacementRefused({
              applicationId: record.applicationId,
              reason: "environment",
            });
          }
          // Nor to another server: Dokploy cannot move one through its API.
          if (!isResolved(inputs.serverId) || inputs.serverId !== record.serverId) {
            return yield* new ServiceReplacementRefused({
              applicationId: record.applicationId,
              reason: "server",
            });
          }
          // A create that did not finish is finished by the next reconcile.
          if (record.applicationId === undefined) return { action: "update" as const };
          if (!(yield* serviceExists(record.target, record.applicationId, record.environmentId))) {
            // A replacement is created before this generation is removed,
            // and on a server Dokploy deletes the row before the service,
            // going on when that fails. So the service must be shown gone
            // there first, or the replacement would run beside it.
            yield* replacedGone(generationOf(record));
            return { action: "replace" as const };
          }
          const { proof } = record;
          // A rollout whose upload was never sent explains no new deployment
          // row, bundle or image, so what runs is still compared with the
          // last proof; one that may have been sent explains any of them.
          const unsent = record.pending?.sent === false;
          if (
            proof === undefined ||
            (!unsent && (record.pending !== undefined || record.propsUnapplied))
          ) {
            return { action: "update" as const };
          }
          // A settled Service must still be its own, where it was made, and
          // run with nothing it refuses, whatever else the plan finds.
          const owner = yield* currentOwner(fqn);
          yield* admit(yield* readOwned(record.applicationId, owner, parentOf(record)));
          // Another writer's rollout fails the plan until reuploadRevision changes.
          let running: SwarmService | undefined;
          if (inputs.reuploadRevision === record.reuploadRevision) {
            const observed = yield* observeDrift(
              { ...record, proof },
              yield* driftPlacementOf({ ...record, applicationId: record.applicationId }),
            );
            if (observed.drift.length > 0) {
              return yield* new ServiceDrifted({
                applicationId: record.applicationId,
                drift: observed.drift,
              });
            }
            running = observed.service;
          }
          // The rollout that was not sent finishes on the next deploy.
          if (unsent) return { action: "update" as const };
          const known = knownInputs(inputs);
          if (known === undefined || !isResolved(newBindings)) return undefined;
          const port = known.port ?? DEFAULT_PORT;
          const previous = olds as unknown as ServiceInputs | undefined;
          const env = yield* desiredEnv(known, port, newBindings as Bindings);
          const envBefore =
            previous === undefined
              ? undefined
              : yield* desiredEnv(previous, previous.port ?? DEFAULT_PORT, oldBindings).pipe(
                  Effect.map(Redacted.value),
                  Effect.orElseSucceed(() => undefined),
                );
          const envChanged = Redacted.value(env) !== envBefore;
          // The plan built the code when it evaluated the declaration.
          const changed =
            known.bundleHash !== proof.bundleHash ||
            port !== record.port ||
            known.reuploadRevision !== record.reuploadRevision ||
            known.main !== previous?.main ||
            envChanged ||
            // A password revision that moved rolls out even when the URL
            // reads as before, as after a rotation and back.
            !sameBoundRevisions(record.bound, boundRevisions(newBindings as Bindings)) ||
            // The service may run another env, its PORT included, than the
            // one this Service last rolled out.
            !runsEnv(running, env);
          return { action: changed ? ("update" as const) : ("noop" as const) };
        }),

        /**
         * A Service never adopts: without state there is nothing to read.
         * With state, as `alchemy drift` reads it, the recorded attributes
         * come back as they are, with `drift` naming how the application
         * moved on since: never a live value in their place.
         */
        read: Effect.fn(function* ({ fqn, output, previous }) {
          yield* refuseMoved(fqn);
          const target = yield* Target;
          // A replacement is admitted on the target of the generation it
          // replaces, once that generation's service is shown gone from its
          // server.
          if (previous !== undefined) {
            const replaced = previous as unknown as ServiceRecord;
            yield* target.bind(replaced.target);
            yield* replacedGone(generationOf(replaced));
          }
          if (output === undefined) return undefined;
          const record = output as unknown as ServiceRecord;
          yield* target.bind(record.target);
          if (record.applicationId === undefined) return output;
          if (!(yield* serviceExists(record.target, record.applicationId, record.environmentId))) {
            return undefined;
          }
          const drift = yield* readDrift({ ...record, applicationId: record.applicationId }, fqn);
          return drift.length === 0 ? output : { ...output, drift };
        }),

        /**
         * Every application a Service created on the target, from any stack
         * and stage: those whose label is a Service marker naming the
         * application's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the
         * origin of the target.
         */
        list: Effect.fn(function* () {
          const stamp = yield* (yield* Target).bind();
          yield* checkNukeOrigin(stamp);
          return (yield* managedServices()).map(({ live, markerValue }) => {
            const record: ServiceRecord & { readonly applicationId: string } = {
              applicationId: live.applicationId,
              appName: live.appName,
              environmentId: live.environmentId,
              ...(live.serverId === null ? {} : { serverId: live.serverId }),
              target: stamp,
              markerValue,
            };
            return record as unknown as ServiceAttributes;
          });
        }),

        // A Service goes before its environment and project, and before a
        // database it may use.
        nuke: {
          dependsOn: [
            "Dokploy.Project",
            "Dokploy.Environment",
            "Dokploy.Postgres",
            "Dokploy.MySQL",
            "Dokploy.Mongo",
            "Dokploy.Redis",
          ],
        },

        reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, bindings, ...given }) {
          const begun = yield* beginReconcile(
            fqn,
            SERVICE_TYPE,
            instanceId,
            given.olds,
            given.output,
          );
          yield* refuseMoved(fqn);
          const record = begun.output as unknown as ServiceRecord | undefined;
          const target = yield* Target;
          const stamp = yield* target.bind(record?.target);
          const declared = news as unknown as ServiceInputs;
          const inputs = yield* checkInputs(declared);
          if (record !== undefined && inputs.environmentId !== record.environmentId) {
            return yield* new ServiceReplacementRefused({
              applicationId: record.applicationId,
              reason: "environment",
            });
          }
          if (record !== undefined && inputs.serverId !== record.serverId) {
            return yield* new ServiceReplacementRefused({
              applicationId: record.applicationId,
              reason: "server",
            });
          }
          // A server is its own Swarm, and no binding checks yet that its
          // database runs on the same one.
          if (inputs.serverId !== undefined && bindings.length > 0) {
            return yield* new ServiceServerBindingUnsupported({
              serverId: inputs.serverId,
              keys: bindings.map(({ data }) => {
                const key = (data as { readonly key?: unknown } | undefined)?.key;
                return typeof key === "string" ? key : "";
              }),
            });
          }
          // A replacement, resumed or not, creates and uploads nothing until
          // the service of each generation it replaces is shown gone from
          // its server.
          for (const replaced of yield* replacedGenerations(fqn, instanceId)) {
            yield* target.bind(replaced.target);
            yield* replacedGone(generationOf(replaced));
          }
          // Each bound database is checked before any write or URL is made.
          yield* checkBoundDatabases(bindings);
          const env = yield* desiredEnv(declared, inputs.port, bindings);
          // Only the code the plan built is ever sent.
          const program = yield* build(inputs.main);
          if (inputs.bundleHash !== program.hash) {
            return yield* new ServicePlanStale({ planned: inputs.bundleHash, built: program.hash });
          }
          const owner = yield* currentOwner(fqn);
          const parent: ServiceParent = {
            environmentId: inputs.environmentId,
            organizationId: stamp.organizationId,
            serverId: inputs.serverId ?? null,
          };
          // A server must take the Service, with the Swarm node state
          // recorded for it, before anything is written there. Every
          // write, the upload and the success read it again first.
          const placement =
            inputs.serverId === undefined
              ? DockerApi.LOCAL
              : yield* serverPlacement(inputs.serverId, record?.nodeId ?? record?.intent?.nodeId);
          const placed =
            placement._tag === "Server"
              ? Effect.asVoid(serverPlacement(placement.serverId, placement.nodeId))
              : Effect.void;
          const reads = (yield* ServiceRolloutReads)(placement);
          // Every write is recorded in the row first. Where the row cannot
          // record it, as in drift repair, nothing is written.
          const checkpoint = (attr: ServiceRecord) =>
            Effect.flatMap(checkpointAttempt(fqn, SERVICE_TYPE, instanceId, attr), (recorded) =>
              recorded ? Effect.void : Effect.fail(new ServiceRepairNeedsDeploy({ fqn })),
            );
          const base: ServiceRecord = {
            target: stamp,
            environmentId: inputs.environmentId,
            ...(placement._tag === "Server"
              ? { serverId: placement.serverId, nodeId: placement.nodeId }
              : {}),
          };

          // The row: made now, found by the token of a create whose answer
          // was lost, or the one state records. It is used only once it
          // carries this Service's marker.
          let current: ServiceRecord & { readonly applicationId: string; readonly appName: string };
          if (record?.applicationId !== undefined && record.intent === undefined) {
            current = { ...record, applicationId: record.applicationId, appName: record.appName! };
          } else {
            let intent = record?.intent;
            let made: { readonly applicationId: string; readonly appName: string } | undefined =
              record?.applicationId === undefined
                ? undefined
                : { applicationId: record.applicationId, appName: record.appName! };
            if (made === undefined && intent !== undefined) {
              made = yield* findIntent(intent);
              if (made === undefined) {
                return yield* new ServiceCreateUnconfirmed({ attemptName: intentName(intent) });
              }
            }
            if (made === undefined) {
              const fresh = yield* newCreateIntent({
                id,
                instanceId,
                environmentId: inputs.environmentId,
                target: stamp,
                ...(placement._tag === "Server"
                  ? { server: { serverId: placement.serverId, nodeId: placement.nodeId } }
                  : {}),
              });
              intent = fresh;
              // The environment must exist, the key must read containers,
              // and Swarm must have one node, or no rollout could be proven.
              // A server's placement already holds one node.
              yield* EnvironmentApi.one(inputs.environmentId);
              yield* reads.containers(fresh.base);
              yield* target.assertWritable;
              if (placement._tag === "Local") yield* checkSingleNode(undefined, placement);
              // State records the server and node before the create, and a
              // later run recovers its row only there, on that node.
              yield* checkpoint({ ...base, intent: fresh });
              let sending = false;
              const guard = Effect.andThen(
                placed,
                Effect.sync(() => {
                  sending = true;
                }),
              );
              made = yield* createApplication(fresh, guard).pipe(
                // Nothing was sent, as when the server dropped at its last
                // check, or Dokploy refused the create: no row exists to
                // find later, so the intent goes. The server and node stay.
                Effect.tapError((error) =>
                  !sending || ApplicationApi.createRefused(error) ? checkpoint(base) : Effect.void,
                ),
              );
            }
            const row = made;
            yield* checkpoint({ ...base, intent, ...row, neverDeployed: true });
            yield* target.assertWritable;
            yield* markCreated(row, intent!, owner, placed);
            current = { ...base, ...row, neverDeployed: true };
            yield* checkpoint(current);
          }
          const { applicationId, appName } = current;

          const detail = yield* readOwned(applicationId, owner, parent).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () =>
              failGone(
                fqn,
                SERVICE_TYPE,
                instanceId,
                new ObjectGone({ object: "application", id: applicationId, replaceable: true }),
              ),
            ),
          );
          yield* admit(detail);
          const { proof } = current;
          // A rollout of this Service whose upload may have been sent explains
          // any change since the last proof; the upload checks for other
          // writers itself. One never sent wrote at most the config, which
          // explains no new deployment row, bundle or image, so what runs is
          // still compared with the proof. Another writer's rollout fails
          // until reuploadRevision changes.
          const checked =
            proof !== undefined &&
            (current.pending === undefined || current.pending.sent === false) &&
            inputs.reuploadRevision === current.reuploadRevision;
          let running: SwarmService | undefined;
          if (checked) {
            const observed = yield* observeDrift({ ...current, proof }, placement);
            if (observed.drift.length > 0) {
              return yield* new ServiceDrifted({ applicationId, drift: observed.drift });
            }
            running = observed.service;
          }
          const configured = yield* checkConfigured(detail, env, owner, parent, "send").pipe(
            Effect.as(true),
            Effect.catchTag("Dokploy.ServiceConfigChanged", () => Effect.succeed(false)),
          );
          const bound = boundRevisions(bindings);
          // The last proof stands only for its code, the port it verified,
          // the env the service runs, not just the env the row holds, and
          // the password revisions it rolled out.
          if (
            checked &&
            current.neverDeployed !== true &&
            configured &&
            program.hash === proof.bundleHash &&
            current.port === inputs.port &&
            runsEnv(running, env) &&
            sameBoundRevisions(current.bound, bound)
          ) {
            return successAttributes(current, proof, inputs, bound);
          }

          yield* target.assertWritable;
          if (placement._tag === "Local") yield* checkSingleNode(applicationId, placement);
          const pending = { bundleHash: program.hash, sent: false };
          const prepare = Effect.gen(function* () {
            yield* placed;
            const live = yield* readOwned(applicationId, owner, parent);
            yield* admit(live);
            yield* configure(live, env);
          });
          const beforeSend = Effect.gen(function* () {
            yield* placed;
            const live = yield* readOwned(applicationId, owner, parent);
            yield* checkConfigured(live, env, owner, parent, "send");
            const { neverDeployed: _, ...sent } = current;
            yield* checkpoint({ ...sent, pending: { ...pending, sent: true } });
          });
          const beforeSuccess = Effect.andThen(
            placed,
            Effect.flatMap(readOwned(applicationId, owner, parent), (live) =>
              checkConfigured(live, env, owner, parent, "success"),
            ),
          );
          type Steps = typeof prepare | typeof beforeSend | typeof beforeSuccess;
          yield* checkpoint({ ...current, pending });
          const verified = yield* uploadRollout<
            DokployReadError,
            DokployOpContext,
            Effect.Error<Steps>,
            Effect.Services<Steps>
          >(reads, {
            origin: stamp.origin,
            applicationId,
            appName,
            logicalId: id,
            zip: program.archive,
            bundleHash: program.hash,
            env,
            ...(proof === undefined ? {} : { serviceId: proof.serviceId }),
            neverDeployed: current.neverDeployed === true,
            prepare,
            beforeSend,
            beforeSuccess,
          });
          return successAttributes(current, verified, inputs, bound);
        }),

        delete: Effect.fn(function* ({ fqn, output, session, force }) {
          yield* refuseTypeChange(fqn, SERVICE_TYPE, ServiceTypeChanged);
          const record = output as unknown as ServiceRecord;
          yield* (yield* Target).bind(record.target);
          let owner = yield* currentOwner(fqn);
          if (force === true) {
            // Nuke passes what `list` saw: a Service marker naming this id.
            const listed =
              record.markerValue === undefined
                ? undefined
                : decodeServiceMarker(record.markerValue);
            if (listed === undefined || listed.projectId !== record.applicationId) {
              return yield* new ServiceOwnershipChanged({
                applicationId: record.applicationId ?? "",
              });
            }
            if (record.serverId !== undefined) {
              return yield* new ServiceNukeRemoteRefused({
                applicationId: record.applicationId,
                serverId: record.serverId,
              });
            }
            owner = { stack: listed.stack, stage: listed.stage, logicalId: listed.logicalId };
          }
          let applicationId = record.applicationId;
          if (applicationId === undefined) {
            if (record.intent === undefined) return;
            applicationId = (yield* findIntent(record.intent))?.applicationId;
            if (applicationId === undefined) return;
          }
          yield* deleteApplication({
            applicationId,
            ...(record.appName === undefined ? {} : { appName: record.appName }),
            owner,
            target: record.target,
            environmentId: record.environmentId,
            ...(record.serverId === undefined ? {} : { serverId: record.serverId }),
            ...((record.nodeId ?? record.intent?.nodeId) === undefined
              ? {}
              : { nodeId: (record.nodeId ?? record.intent?.nodeId)! }),
            ...(record.intent === undefined ? {} : { intent: record.intent }),
            ...(record.proof === undefined ? {} : { serviceId: record.proof.serviceId }),
            neverDeployed: record.neverDeployed === true,
            session,
          });
        }),
      };
    }),
  );
