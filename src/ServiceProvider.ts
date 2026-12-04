import type { DokployOpContext } from "@distilled.cloud/dokploy";
import { Artifacts } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Context, Data, Effect, FileSystem, Path, Redacted } from "effect";
import * as DomainApi from "./api/domain.ts";
import * as EnvironmentApi from "./api/environment.ts";
import * as ProjectApi from "./api/project.ts";
import { environmentApplications } from "./Application.ts";
import type { DokployReadError } from "./internal/Deploy.ts";
import { outcomeUnknown } from "./internal/DeployQueue.ts";
import { serializeEnv, type EnvMap } from "./internal/Env.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import type { Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  admit,
  checkConfigured,
  configure,
  createApplication,
  deleteApplication,
  findDetail,
  findIntent,
  intentName,
  markCreated,
  newCreateIntent,
  readOwned,
  ServiceCreateUnconfirmed,
  ServiceOwnershipChanged,
  SERVICE_TYPE,
  type ServiceCreateIntent,
} from "./internal/ServiceApplication.ts";
import { bundleServiceProgram } from "./internal/ServiceBundle.ts";
import {
  driftOf,
  runningContainers,
  serviceReads,
  uploadRollout,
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
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { decodeServiceMarker, markerLabel } from "./internal/WorkloadMarker.ts";
import {
  ServiceInvalidProps,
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

/** The Service would move to another environment. Nothing was changed. */
export class ServiceReplacementRefused extends Data.TaggedError(
  "Dokploy.ServiceReplacementRefused",
)<{
  readonly applicationId: string | undefined;
}> {
  override get message() {
    return `The Service's application${this.applicationId === undefined ? "" : ` ${this.applicationId}`} would move to another environment, or its environment is not known yet, and a Service never moves, so nothing was changed. Set environmentId back. To run it elsewhere, declare a second Service there, move its Domain, then remove this one.`;
  }
}

/** The code built at apply is not the code the plan showed. Nothing was sent. */
export class ServicePlanStale extends Data.TaggedError("Dokploy.ServicePlanStale")<{
  readonly planned: string;
  readonly built: string;
}> {
  override get message() {
    return `The Service code changed between the plan and the deploy: the plan built bundle ${this.planned}, the deploy built ${this.built}. Nothing was sent. Plan and deploy again.`;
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
 * Deleting the application would delete domains it holds that no resource
 * of this stack manages: Dokploy deletes them with it. Nothing was deleted.
 */
export class ServiceHasDomains extends Data.TaggedError("Dokploy.ServiceHasDomains")<{
  readonly applicationId: string;
  readonly domainIds: ReadonlyArray<string>;
  /** Whether nuke asked for the delete, with no state of the stack that made the Service. */
  readonly nuke: boolean;
}> {
  override get message() {
    const listed = this.domainIds.join(", ");
    return this.nuke
      ? `Dokploy application ${this.applicationId} has domains ${listed}, which nuke cannot show the stack that made it also made, so nothing was deleted. Destroy that stack with alchemy destroy, whose state records its domains, or delete or move them in the dashboard first.`
      : `Dokploy application ${this.applicationId} has domains ${listed}, which no resource of this stack manages, so nothing was deleted. Delete or move them in the dashboard first.`;
  }
}

const DEFAULT_PORT = 3000;

/** The reads and the upload of a Service rollout: Dokploy's, unless a test replaces them. */
export const ServiceRolloutReads = Context.Reference<
  ServiceReads<DokployReadError, DokployOpContext>
>("Dokploy/ServiceRolloutReads", { defaultValue: () => serviceReads });

/** What the state row records, from before the create until the next success. */
interface ServiceRecord {
  readonly target: TargetStamp;
  readonly environmentId: string;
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
  /** The marker `list` saw, for a delete that has no state. */
  readonly markerValue?: string;
  readonly propsUnapplied?: boolean;
}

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

/** Dokploy answered the create with a refusal, so it made no row. */
const createRefused = (error: { readonly _tag: string }) =>
  error._tag === "Dokploy.EnvironmentNotFound" ||
  (error._tag === "Dokploy.RequestFailed" &&
    (error as { readonly operation?: string }).operation === "application.create" &&
    !outcomeUnknown(error));

const currentOwner = Effect.fn(function* (fqn: string) {
  return { stack: (yield* Stack).name, stage: yield* Stage, logicalId: fqn } satisfies Owner;
});

/** The checked props that decide the application and its code. */
const checkInputs = Effect.fn(function* (news: ServiceInputs) {
  const { environmentId, main, reuploadRevision } = news;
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
  return { environmentId, main, port, reuploadRevision };
});

/**
 * The env the process gets, as Dokploy stores it: the env prop, what config
 * reads captured, and the host's own keys. A key from two sources fails,
 * equal values included, as does a reserved key or a value that uses
 * Dokploy's `${{...}}` interpolation.
 */
const desiredEnv = Effect.fn(function* (news: ServiceInputs, port: number) {
  const user: EnvMap = news.userEnv ?? {};
  const captured: EnvMap = news.env ?? {};
  for (const key of [...Object.keys(user), ...Object.keys(captured)]) {
    const reason = envKeyRefusal(key);
    if (reason !== undefined) return yield* new ServiceEnvRefused({ key, reason });
  }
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
    PORT: String(port),
    ALCHEMY_STACK_NAME: (yield* Stack).name,
    ALCHEMY_STAGE: yield* Stage,
    ALCHEMY_PHASE: "runtime",
  });
});

/** The props that decide a rollout, resolved: `undefined` while one is not known. */
const knownInputs = (news: ServiceInputs) => {
  const { environmentId, main, port, userEnv, env, reuploadRevision } = news;
  const known = { environmentId, main, port, userEnv, env, reuploadRevision };
  return isResolved(known) ? (known as ServiceInputs) : undefined;
};

/** How what runs differs from the last proof, read now. */
const observeDrift = Effect.fn(function* (
  record: ServiceRecord & { readonly proof: ServiceProof },
) {
  const reads = yield* ServiceRolloutReads;
  const applicationId = record.applicationId!;
  const appName = record.appName!;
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
  return driftOf(
    { ...record.proof, applicationId },
    {
      rows,
      jobs,
      service: resolved._tag === "Found" ? resolved.service : undefined,
      containers,
    },
  ).drift;
});

const successAttributes = (
  record: ServiceRecord & { readonly applicationId: string; readonly appName: string },
  proof: ServiceProof,
  inputs: { readonly port: number; readonly reuploadRevision: string | undefined },
): ServiceAttributes & ServiceRecord => ({
  applicationId: record.applicationId,
  appName: record.appName,
  environmentId: record.environmentId,
  port: inputs.port,
  bundleHash: proof.bundleHash,
  imageId: proof.imageId,
  serviceId: proof.serviceId,
  observedDeploymentId: proof.deploymentId,
  target: record.target,
  proof,
  ...(inputs.reuploadRevision === undefined ? {} : { reuploadRevision: inputs.reuploadRevision }),
});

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

        diff: Effect.fn(function* ({ fqn, olds, news, output }) {
          yield* refuseMoved(fqn);
          if (output === undefined) return undefined;
          const record = output as unknown as ServiceRecord;
          yield* (yield* Target).bind(record.target);
          const inputs = news as unknown as ServiceInputs;
          if (!isResolved(inputs.environmentId) || inputs.environmentId !== record.environmentId) {
            return yield* new ServiceReplacementRefused({ applicationId: record.applicationId });
          }
          // A create that did not finish is finished by the next reconcile.
          if (record.applicationId === undefined) return { action: "update" as const };
          if (!(yield* serviceExists(record.target, record.applicationId, record.environmentId))) {
            return { action: "replace" as const };
          }
          const { proof } = record;
          if (proof === undefined || record.pending !== undefined || record.propsUnapplied) {
            return { action: "update" as const };
          }
          // The code is compared on every plan, whatever its path; the
          // deploy then refuses to send other code than the plan built.
          const program = yield* build(inputs.main);
          yield* (yield* Artifacts).set("bundleHash", program.hash);
          const drift = yield* observeDrift({ ...record, proof });
          if (drift.length > 0 && inputs.reuploadRevision === record.reuploadRevision) {
            return yield* new ServiceDrifted({ applicationId: record.applicationId, drift });
          }
          const known = knownInputs(inputs);
          if (known === undefined) return undefined;
          const port = known.port ?? DEFAULT_PORT;
          const previous = olds as unknown as ServiceInputs | undefined;
          const envChanged =
            previous === undefined ||
            Redacted.value(yield* desiredEnv(known, port)) !==
              Redacted.value(yield* desiredEnv(previous, previous.port ?? DEFAULT_PORT));
          const changed =
            drift.length > 0 ||
            program.hash !== proof.bundleHash ||
            port !== record.port ||
            known.reuploadRevision !== record.reuploadRevision ||
            known.main !== previous?.main ||
            envChanged;
          return { action: changed ? ("update" as const) : ("noop" as const) };
        }),

        // A Service never adopts: without state there is nothing to read.
        read: Effect.fn(function* ({ fqn, output }) {
          yield* refuseMoved(fqn);
          if (output === undefined) return undefined;
          const record = output as unknown as ServiceRecord;
          yield* (yield* Target).bind(record.target);
          if (record.applicationId === undefined) return output;
          return (yield* findDetail(record.applicationId)) === undefined ? undefined : output;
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
          const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
          const entries = (yield* Effect.forEach(environments, (environment) =>
            environmentApplications(environment.environmentId),
          )).flat();
          const found = yield* Effect.forEach(entries, (entry) => findDetail(entry.applicationId));
          return found.flatMap((live) => {
            const value = live === undefined ? undefined : markerLabel(live.labelsSwarm);
            const marker = value === undefined ? undefined : decodeServiceMarker(value);
            if (live === undefined || marker?.projectId !== live.applicationId) return [];
            const record: ServiceRecord & { readonly applicationId: string } = {
              applicationId: live.applicationId,
              appName: live.appName,
              environmentId: live.environmentId,
              target: stamp,
              markerValue: value,
            };
            return [record as unknown as ServiceAttributes];
          });
        }),

        // A Service goes before its environment and project, and before a
        // database it may use.
        nuke: { dependsOn: ["Dokploy.Project", "Dokploy.Environment", "Dokploy.Postgres"] },

        reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, ...given }) {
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
          const inputs = yield* checkInputs(news as unknown as ServiceInputs);
          if (record !== undefined && inputs.environmentId !== record.environmentId) {
            return yield* new ServiceReplacementRefused({ applicationId: record.applicationId });
          }
          const env = yield* desiredEnv(news as unknown as ServiceInputs, inputs.port);
          const program = yield* build(inputs.main);
          const planned = yield* (yield* Artifacts).get<string>("bundleHash");
          if (planned !== undefined && planned !== program.hash) {
            return yield* new ServicePlanStale({ planned, built: program.hash });
          }
          const owner = yield* currentOwner(fqn);
          const checkpoint = (attr: ServiceRecord) =>
            checkpointAttempt(fqn, SERVICE_TYPE, instanceId, attr);
          const base = { target: stamp, environmentId: inputs.environmentId };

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
              });
              intent = fresh;
              // The environment must exist, and the key must read
              // containers, or no rollout could be proven.
              yield* EnvironmentApi.one(inputs.environmentId);
              yield* (yield* ServiceRolloutReads).containers(fresh.base);
              yield* target.assertWritable;
              yield* checkpoint({ ...base, intent: fresh });
              made = yield* createApplication(fresh).pipe(
                // Dokploy refused the create, so no row exists to find later.
                Effect.tapError((error) => (createRefused(error) ? checkpoint(base) : Effect.void)),
              );
            }
            const row = made;
            yield* checkpoint({ ...base, intent, ...row, neverDeployed: true });
            yield* markCreated(row, intent!, owner);
            current = { ...base, ...row, neverDeployed: true };
            yield* checkpoint(current);
          }
          const { applicationId, appName } = current;

          const detail = yield* readOwned(applicationId, owner).pipe(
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
          // A rollout of this Service that was not proven explains any change
          // since the last proof; the upload checks for other writers itself.
          const drift =
            proof === undefined || current.pending !== undefined
              ? []
              : yield* observeDrift({ ...current, proof });
          if (drift.length > 0 && inputs.reuploadRevision === current.reuploadRevision) {
            return yield* new ServiceDrifted({ applicationId, drift });
          }
          const configured = yield* checkConfigured(detail, env, owner, "send").pipe(
            Effect.as(true),
            Effect.catchTag("Dokploy.ServiceConfigChanged", () => Effect.succeed(false)),
          );
          if (
            proof !== undefined &&
            current.pending === undefined &&
            current.neverDeployed !== true &&
            drift.length === 0 &&
            configured &&
            program.hash === proof.bundleHash &&
            inputs.reuploadRevision === current.reuploadRevision
          ) {
            return successAttributes(current, proof, inputs);
          }

          const pending = { bundleHash: program.hash, sent: false };
          const prepare = Effect.gen(function* () {
            const live = yield* readOwned(applicationId, owner);
            yield* admit(live);
            yield* configure(live, env);
          });
          const beforeSend = Effect.gen(function* () {
            const live = yield* readOwned(applicationId, owner);
            yield* checkConfigured(live, env, owner, "send");
            const { neverDeployed: _, ...sent } = current;
            yield* checkpoint({ ...sent, pending: { ...pending, sent: true } });
          });
          const beforeSuccess = Effect.flatMap(readOwned(applicationId, owner), (live) =>
            checkConfigured(live, env, owner, "success"),
          );
          type Steps = typeof prepare | typeof beforeSend | typeof beforeSuccess;
          yield* checkpoint({ ...current, pending });
          const verified = yield* uploadRollout<
            DokployReadError,
            DokployOpContext,
            Effect.Error<Steps>,
            Effect.Services<Steps>
          >(yield* ServiceRolloutReads, {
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
          return successAttributes(current, verified, inputs);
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
            owner = { stack: listed.stack, stage: listed.stage, logicalId: listed.logicalId };
          }
          let applicationId = record.applicationId;
          if (applicationId === undefined) {
            if (record.intent === undefined) return;
            applicationId = (yield* findIntent(record.intent))?.applicationId;
            if (applicationId === undefined) return;
          }
          // The stack's own Domains are deleted before the Service, so any
          // domain left would go with the application unasked.
          const domainIds = (yield* DomainApi.byApplicationId(applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed([])),
          )).map((route) => route.domainId);
          if (domainIds.length > 0) {
            return yield* new ServiceHasDomains({ applicationId, domainIds, nuke: force === true });
          }
          yield* deleteApplication({
            applicationId,
            owner,
            target: record.target,
            ...(record.intent === undefined ? {} : { intent: record.intent }),
            ...(record.proof === undefined ? {} : { serviceId: record.proof.serviceId }),
            neverDeployed: record.neverDeployed === true,
            session,
          });
        }),
      };
    }),
  );
