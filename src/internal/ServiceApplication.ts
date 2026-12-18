import { randomUUID } from "node:crypto";
import { Data, Effect, Redacted } from "effect";
import * as ApplicationApi from "../api/application.ts";
import type { ServiceDetail } from "../api/application.ts";
import { BUNDLE_LABEL } from "../api/docker.ts";
import * as DockerApi from "../api/docker.ts";
import * as PatchApi from "../api/patch.ts";
import * as ProjectApi from "../api/project.ts";
import {
  appNameBase,
  awaitServiceGone,
  awaitTasksGone,
  environmentApplications,
  findService,
} from "../Application.ts";
import { dokployReads, drain, withApplicationLock } from "./Deploy.ts";
import type { Owner } from "./ProjectMarker.ts";
import { serverPlacement, type ServerPlacement } from "./ServerPlacement.ts";
import { Target, type TargetStamp } from "./Target.ts";
import {
  decodeServiceMarker,
  markerLabel,
  matchesBase,
  serviceAttemptName,
  serviceMarker,
  withMarker,
} from "./WorkloadMarker.ts";

// A generated Service owns one Dokploy application directly. This module
// holds what touches that row: the create, which a random token in the
// row's name lets a later run find when its answer was lost, the ownership
// marker, the checks that decide whether the row may run uploaded code,
// the build settings the Service writes, and the delete.

/** The Service's resource type. */
export const SERVICE_TYPE = "Dokploy.Service";

/** The application is not this Service's: its marker is missing, changed or another's. */
export class ServiceOwnershipChanged extends Data.TaggedError("Dokploy.ServiceOwnershipChanged")<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} no longer carries this Service's ownership label, so nothing was changed. A Service never claims an application it did not create.`;
  }
}

/** The application carries the Service marker of another stack, stage or logical id. */
export class ServiceOwnedElsewhere extends Data.TaggedError("Dokploy.ServiceOwnedElsewhere")<{
  readonly applicationId: string;
  readonly owner: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} belongs to the Service ${this.owner}, so nothing was changed.`;
  }
}

/**
 * Where a Service's application must stay: the environment the Service
 * created it in, in the organization of the recorded target, on the
 * server it was created on. Dokploy never moves an environment to another
 * project, so the environment also fixes the project.
 */
export interface ServiceParent {
  readonly environmentId: string;
  readonly organizationId: string;
  /** The remote server, or `null` for the Dokploy host. */
  readonly serverId: string | null;
}

/**
 * The application was moved out of the environment or organization the
 * Service created it in, to another server than the one it was created on,
 * or renamed to another app name than the one recorded.
 */
export class ServiceMoved extends Data.TaggedError("Dokploy.ServiceMoved")<{
  readonly applicationId: string;
  readonly part: "environment" | "organization" | "server" | "appName";
}> {
  override get message() {
    const where =
      this.part === "server"
        ? "now runs on another server than the one this Service created it on"
        : this.part === "appName"
          ? "now has another app name, which names its Swarm service, than the one this Service recorded"
          : `is now in another ${this.part} than the one this Service created it in`;
    return `Dokploy application ${this.applicationId} ${where}, so nothing was changed. A Service never follows a moved application: move it back in the dashboard, then deploy or destroy again.`;
  }
}

/** A setting of the application this Service neither writes nor runs with. */
export type ServiceRefusedField =
  | "environmentId"
  | "organizationId"
  | "name"
  | "appName"
  | "serverId"
  | "buildServerId"
  | "sourceType"
  | "dropBuildPath"
  | "source"
  | "registry"
  | "rollbackActive"
  | "buildArgs"
  | "buildSecrets"
  | "command"
  | "args"
  | "isPreviewDeploymentsActive"
  | "swarm"
  | "labelsSwarm"
  | "network"
  | "mounts"
  | "ports"
  | "patches";

/** The application holds a setting that would change what a Service runs or where. */
export class ServiceUnsupported extends Data.TaggedError("Dokploy.ServiceUnsupported")<{
  readonly applicationId: string;
  readonly field: ServiceRefusedField;
}> {
  override get message() {
    const what = this.field === "patches" ? "an enabled file patch" : `a ${this.field} setting`;
    return `Dokploy application ${this.applicationId} has ${what} that a Service does not run with, so nothing was uploaded. Undo the change in the dashboard, then deploy again.`;
  }
}

/** The application changed between the config write and the upload, or before the upload counted. */
export class ServiceConfigChanged extends Data.TaggedError("Dokploy.ServiceConfigChanged")<{
  readonly applicationId: string;
  /** `send`: nothing was uploaded. `success`: the upload ran, but its result is not this Service's. */
  readonly at: "send" | "success";
}> {
  override get message() {
    return this.at === "send"
      ? `The build settings, file patches or env of Dokploy application ${this.applicationId} changed after this Service wrote them, so nothing was uploaded. Stop the other writer, then deploy again.`
      : `The build settings, file patches or env of Dokploy application ${this.applicationId} changed while the upload ran, so what runs may not be this Service's code or env. Stop the other writer, then deploy again: that uploads it afresh.`;
  }
}

/** The create's answer was lost, or a failure that may come after the insert, and no row holds its token. */
export class ServiceCreateUnconfirmed extends Data.TaggedError("Dokploy.ServiceCreateUnconfirmed")<{
  readonly attemptName: string;
}> {
  override get message() {
    return `The create of the Dokploy application named ${JSON.stringify(this.attemptName)} may have reached Dokploy, but no application has that name. No other application was created. Look for it in the dashboard: if one appears, deploy again to finish it; if none ever does, remove this resource's state for it.`;
  }
}

/** More than one application holds this Service's create token. */
export class ServiceOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.ServiceOwnershipAmbiguous",
)<{
  readonly applicationIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy applications hold this Service's create token: ${this.applicationIds.join(", ")}. None was claimed or changed. Delete the extra ones in the dashboard, then deploy again.`;
  }
}

/** Domains still route to the application, and Dokploy would delete them with it. */
export class ServiceHasDomains extends Data.TaggedError("Dokploy.ServiceHasDomains")<{
  readonly applicationId: string;
  readonly count: number;
}> {
  override get message() {
    const domains = this.count === 1 ? "1 domain" : `${this.count} domains`;
    return `Dokploy application ${this.applicationId} still has ${domains}, which Dokploy would delete with it, so nothing was deleted. Remove the Domain resources that route to it, or the domains in the dashboard, then destroy again.`;
  }
}

/** The application still reads back after its delete. */
export class ServiceDeleteUnconfirmed extends Data.TaggedError("Dokploy.ServiceDeleteUnconfirmed")<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} still exists after its delete. Run destroy again.`;
  }
}

/**
 * The application of a Service generation on a remote server is gone, but
 * its Swarm service was not shown gone from that server on the recorded
 * node, so no replacement was created or uploaded: a second copy would
 * run beside it. Dokploy deletes the row before it removes the service
 * over SSH, and goes on when that fails.
 */
export class ServiceReplacementUnproven extends Data.TaggedError(
  "Dokploy.ServiceReplacementUnproven",
)<{
  readonly applicationId: string;
  readonly appName: string;
  readonly serverId: string;
  /** `undefined` when state recorded no node, so none can be read. */
  readonly nodeId: string | undefined;
}> {
  override get message() {
    const node =
      this.nodeId === undefined
        ? "state recorded no Swarm node for it, so no read there can be tied to the machine that ran it"
        : `its Docker, read on Swarm node ${this.nodeId}, did not show the service ${this.appName} gone within 30 seconds`;
    return `Dokploy application ${this.applicationId} of this Service is gone, but its Swarm service may still run on server ${this.serverId}: ${node}. Dokploy deletes the row before it removes the service over SSH, and goes on when that fails. Nothing was created or uploaded, so no second copy runs beside it. Check that Dokploy can reach the server, then deploy again. If the service still runs there, check \`docker info --format '{{.Swarm.NodeID}}'\` and the service's dokploy.application.id label before you remove it by hand.`;
  }
}

/**
 * Fail with {@link ServiceReplacementUnproven} unless the Swarm service of
 * a generation whose application row is gone is shown gone from its server
 * on the recorded node, waiting up to 30 seconds as {@link awaitServiceGone}
 * does. A generation on the Dokploy host, or one that never recorded an
 * application, has nothing to show.
 */
export const replacedGone = Effect.fn(function* (previous: {
  readonly applicationId?: string;
  readonly appName?: string;
  readonly serverId?: string;
  readonly nodeId?: string;
  readonly serviceId?: string;
}) {
  const { applicationId, appName, serverId, nodeId } = previous;
  if (serverId === undefined || applicationId === undefined || appName === undefined) return;
  const unproven = new ServiceReplacementUnproven({ applicationId, appName, serverId, nodeId });
  if (nodeId === undefined) return yield* unproven;
  yield* awaitServiceGone(
    { applicationId, appName, serviceId: previous.serviceId },
    DockerApi.onServer(serverId, nodeId) as ServerPlacement,
  ).pipe(
    Effect.catchTag("Dokploy.ApplicationServiceRemovalUnconfirmed", () => Effect.fail(unproven)),
  );
});

/**
 * What state holds from right before `application.create` is sent until
 * the row carries the Service's marker: the random token the create puts
 * in the row's name, the environment it was sent to and the name base of
 * the generation.
 */
export interface ServiceCreateIntent {
  readonly token: string;
  readonly environmentId: string;
  /** The `appName` sent; Dokploy appends `-` and six characters. */
  readonly base: string;
  readonly target: TargetStamp;
  /** The remote server the create is sent for; absent for the Dokploy host. */
  readonly serverId?: string;
  /** The Swarm node checked for that server before the create. */
  readonly nodeId?: string;
}

/** A fresh intent for the generation `instanceId` of the Service `id`. */
export const newCreateIntent = Effect.fn(function* (input: {
  readonly id: string;
  readonly instanceId: string;
  readonly environmentId: string;
  readonly target: TargetStamp;
  /** The server and its node, for a create on a remote server. */
  readonly server?: { readonly serverId: string; readonly nodeId: string };
}) {
  return {
    token: randomUUID().replaceAll("-", ""),
    environmentId: input.environmentId,
    base: yield* appNameBase(input.id, input.instanceId),
    target: input.target,
    ...(input.server === undefined
      ? {}
      : { serverId: input.server.serverId, nodeId: input.server.nodeId }),
  } satisfies ServiceCreateIntent;
});

/** The name a create sends: the base, then a token only this attempt knows. */
export const intentName = (intent: ServiceCreateIntent) =>
  serviceAttemptName(intent.base, intent.token);

/** An application as `application.one` answers, or `undefined` when it is gone. */
export const findDetail = (applicationId: string) =>
  ApplicationApi.serviceDetail(applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );

/**
 * Every application a Service created on the bound target, from any stack
 * and stage: those whose label is a Service marker naming the
 * application's own id. Fails, rather than return a partial list, when any
 * read fails.
 */
export const managedServices = Effect.fn(function* () {
  const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
  const entries = (yield* Effect.forEach(environments, (environment) =>
    environmentApplications(environment.environmentId),
  )).flat();
  const found = yield* Effect.forEach(entries, (entry) => findDetail(entry.applicationId));
  return found.flatMap((live) => {
    const value = live === undefined ? undefined : markerLabel(live.labelsSwarm);
    const marker = value === undefined ? undefined : decodeServiceMarker(value);
    if (live === undefined || value === undefined || marker?.projectId !== live.applicationId) {
      return [];
    }
    return [{ live, markerValue: value }];
  });
});

/** The rows of the intent's environment that hold its name and a generated `appName` of its base. */
const intentRows = (intent: ServiceCreateIntent) =>
  Effect.map(environmentApplications(intent.environmentId), (entries) =>
    entries.filter(
      (entry) => entry.name === intentName(intent) && matchesBase(entry.appName, intent.base),
    ),
  );

/**
 * The one row an earlier create of `intent` made, or `undefined` when no
 * row holds its token. Several fail with {@link ServiceOwnershipAmbiguous}.
 */
export const findIntent = Effect.fn(function* (intent: ServiceCreateIntent) {
  const rows = yield* intentRows(intent);
  if (rows.length > 1) {
    return yield* new ServiceOwnershipAmbiguous({
      applicationIds: rows.map((row) => row.applicationId),
    });
  }
  return rows[0];
});

/**
 * Send `application.create` once for `intent`, which state must already
 * hold, and return the row. The token is fresh, so a row that already
 * holds it fails closed before anything is sent. `guard` runs right
 * before the send, and its failure sends nothing. A refusal Dokploy sends
 * only before it inserts the row ({@link ApplicationApi.createRefused}) is
 * passed on: no row was made, and the intent may be dropped. On any other
 * failure the row is looked up by its token; none fails with
 * {@link ServiceCreateUnconfirmed}, which keeps the intent, and no second
 * create is ever sent.
 *
 * Other failures may come after the insert. In Dokploy v0.31.4
 * (`apps/dokploy/server/api/routers/application.ts`) `addNewService`
 * (line 132) looks the member up after the insert and fails with the 401
 * `Permission denied` (`packages/server/src/services/permission.ts:521,549-554`)
 * the access check also sends before it, and the router turns every error
 * that is not a tRPC one into a 400 `Error creating the application`
 * (lines 140-149). A 401 or 403 whose body an intermediary replaced, a 2xx
 * answer that does not decode, a 5xx or a lost connection says nothing
 * either. So does a 401 `Unauthorized`: Dokploy sends it before the
 * procedure runs (`apps/dokploy/pages/api/[...trpc].ts:25-28`), but a proxy
 * may send the same text.
 */
export const createApplication = Effect.fn(function* <E, R>(
  intent: ServiceCreateIntent,
  guard: Effect.Effect<void, E, R>,
) {
  const before = yield* intentRows(intent);
  if (before.length > 0) {
    return yield* new ServiceOwnershipAmbiguous({
      applicationIds: before.map((row) => row.applicationId),
    });
  }
  yield* guard;
  const name = intentName(intent);
  return yield* ApplicationApi.create({
    name,
    appName: intent.base,
    environmentId: intent.environmentId,
    ...(intent.serverId === undefined ? {} : { serverId: intent.serverId }),
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        if (ApplicationApi.createRefused(error)) return yield* error;
        const row = yield* findIntent(intent);
        if (row === undefined) return yield* new ServiceCreateUnconfirmed({ attemptName: name });
        return row;
      }),
    ),
  );
});

/** What a row read shows of where an application is and what marks it. */
type PlacedRow = Pick<
  ServiceDetail,
  | "applicationId"
  | "name"
  | "appName"
  | "environmentId"
  | "environment"
  | "serverId"
  | "labelsSwarm"
>;

/** Fail with {@link ServiceMoved} unless `detail` is still in `parent`. */
const checkParent = (detail: PlacedRow, parent: ServiceParent) => {
  const { applicationId } = detail;
  if (detail.environmentId !== parent.environmentId) {
    return Effect.fail(new ServiceMoved({ applicationId, part: "environment" }));
  }
  if (detail.environment.project.organizationId !== parent.organizationId) {
    return Effect.fail(new ServiceMoved({ applicationId, part: "organization" }));
  }
  // Dokploy's transfer changes the server column in place.
  if (detail.serverId !== parent.serverId) {
    return Effect.fail(new ServiceMoved({ applicationId, part: "server" }));
  }
  return Effect.void;
};

/**
 * Fail unless the application carries exactly this Service's marker for
 * its id and is still in `parent`. Another Service's marker for the id
 * fails with {@link ServiceOwnedElsewhere}; anything else, an
 * Application's marker included, with {@link ServiceOwnershipChanged}; a
 * move with {@link ServiceMoved}.
 */
export const checkOwned = (
  detail: PlacedRow,
  owner: Owner,
  parent: ServiceParent,
): Effect.Effect<void, ServiceOwnedElsewhere | ServiceOwnershipChanged | ServiceMoved> => {
  const value = markerLabel(detail.labelsSwarm);
  if (value === serviceMarker(owner, detail.applicationId)) return checkParent(detail, parent);
  const other = value === undefined ? undefined : decodeServiceMarker(value);
  return other !== undefined && other.projectId === detail.applicationId
    ? Effect.fail(
        new ServiceOwnedElsewhere({
          applicationId: detail.applicationId,
          owner: `${other.stack}/${other.stage}/${other.logicalId}`,
        }),
      )
    : Effect.fail(new ServiceOwnershipChanged({ applicationId: detail.applicationId }));
};

/**
 * Read the application and fail unless this Service owns it in `parent`.
 * A missing row fails with `ApplicationNotFound`.
 */
export const readOwned = (applicationId: string, owner: Owner, parent: ServiceParent) =>
  ApplicationApi.serviceDetail(applicationId).pipe(
    Effect.tap((detail) => checkOwned(detail, owner, parent)),
  );

/**
 * The first setting of `detail` that a Service may not run with, or
 * `undefined`. A Service builds the uploaded archive's root on the server
 * it runs on, which {@link checkOwned} checks, with no separate build
 * server, no registry, build arguments or secrets, no command
 * of its own, no published port, mount, extra network or Swarm override,
 * and no preview or rollback deploys. Its source is the blank one a new row
 * has, or the upload it sent. Only the bundle label is refused among the
 * labels: it belongs to the image. The settings a Service writes itself
 * (see {@link configure}) are not checked here.
 */
export const refusedField = (detail: ServiceDetail): ServiceRefusedField | undefined => {
  if (detail.buildServerId !== null) return "buildServerId";
  if (detail.sourceType !== "drop" && detail.sourceType !== "github") return "sourceType";
  if (detail.dropBuildPath !== null && detail.dropBuildPath !== "") return "dropBuildPath";
  if (
    detail.hasDockerImage ||
    detail.hasCustomGitUrl ||
    detail.hasRepository ||
    detail.githubId !== null ||
    detail.gitlabId !== null ||
    detail.giteaId !== null ||
    detail.bitbucketId !== null
  ) {
    return "source";
  }
  if (
    detail.registryId !== null ||
    detail.buildRegistryId !== null ||
    detail.rollbackRegistryId !== null
  ) {
    return "registry";
  }
  if (detail.rollbackActive) return "rollbackActive";
  if (detail.hasBuildArgs) return "buildArgs";
  if (detail.hasBuildSecrets) return "buildSecrets";
  if (detail.command !== null && detail.command !== "") return "command";
  if (detail.args !== null && detail.args.length > 0) return "args";
  if (detail.isPreviewDeploymentsActive) return "isPreviewDeploymentsActive";
  if (
    detail.hasHealthCheckSwarm ||
    detail.hasRestartPolicySwarm ||
    detail.hasPlacementSwarm ||
    detail.hasUpdateConfigSwarm ||
    detail.hasRollbackConfigSwarm ||
    detail.hasModeSwarm ||
    detail.hasNetworkSwarm ||
    detail.hasStopGracePeriodSwarm ||
    detail.hasEndpointSpecSwarm ||
    detail.hasUlimitsSwarm ||
    detail.hasLogDriverSwarm === true
  ) {
    return "swarm";
  }
  if (detail.labelsSwarm?.[BUNDLE_LABEL] !== undefined) return "labelsSwarm";
  if (detail.detachDokployNetwork || detail.networkCount > 0) return "network";
  if (detail.mountCount > 0 || detail.hasShmSize === true) return "mounts";
  if (detail.portCount > 0) return "ports";
  return undefined;
};

/**
 * Whether the application has an enabled file patch. Dokploy applies
 * enabled patches to an uploaded source before it builds it, so a patch
 * can change what runs while the image keeps the bundle label.
 */
const patched = (applicationId: string) =>
  Effect.map(PatchApi.enabledCount(applicationId), (count) => count > 0);

/**
 * Fail with {@link ServiceUnsupported} on the first setting in
 * {@link refusedField}, or on an enabled file patch.
 */
export const admit = Effect.fn(function* (detail: ServiceDetail) {
  const { applicationId } = detail;
  const field = refusedField(detail);
  if (field !== undefined) return yield* new ServiceUnsupported({ applicationId, field });
  if (yield* patched(applicationId)) {
    return yield* new ServiceUnsupported({ applicationId, field: "patches" });
  }
});

/**
 * The settings a Service writes, as `application.update` takes them: a
 * Dockerfile build of the archive's root, no env file in the build folder,
 * no automatic deploys, one replica, and the env.
 */
const ownedSettings = (env: Redacted.Redacted<string>) =>
  ({
    buildType: "dockerfile",
    dockerfile: "Dockerfile",
    dockerContextPath: null,
    dockerBuildStage: null,
    publishDirectory: null,
    createEnvFile: false,
    autoDeploy: false,
    replicas: 1,
    env,
  }) as const;

/** The owned settings `detail` does not hold yet. The env is compared as the exact string. */
const settingsChange = (detail: ServiceDetail, env: Redacted.Redacted<string>) => {
  const owned = ownedSettings(env);
  const change: Partial<typeof owned> = {};
  for (const key of Object.keys(owned) as Array<keyof typeof owned>) {
    const same =
      key === "env"
        ? Redacted.value(detail.env ?? Redacted.make("")) === Redacted.value(env)
        : detail[key] === owned[key];
    if (!same) Object.assign(change, { [key]: owned[key] });
  }
  return change;
};

/**
 * Write the settings a Service owns that `detail` does not hold, in one
 * `application.update`, and nothing when it holds them all. An enabled
 * file patch fails with {@link ServiceUnsupported} before the write.
 * Turning the env file off cleans nothing already stored; only the upload
 * that follows replaces the build folder.
 */
export const configure = Effect.fn(function* (
  detail: ServiceDetail,
  env: Redacted.Redacted<string>,
) {
  const { applicationId } = detail;
  const change = settingsChange(detail, env);
  if (Object.keys(change).length === 0) return false;
  if (yield* patched(applicationId)) {
    return yield* new ServiceUnsupported({ applicationId, field: "patches" });
  }
  yield* ApplicationApi.update({ applicationId, ...change });
  return true;
});

/**
 * Fail with {@link ServiceConfigChanged} unless `detail` is still this
 * Service's, admitted, with no enabled file patch, and holds every setting
 * {@link configure} writes, the exact env included. Run it on a fresh read
 * right before the upload and again before the upload counts.
 */
export const checkConfigured = (
  detail: ServiceDetail,
  env: Redacted.Redacted<string>,
  owner: Owner,
  parent: ServiceParent,
  at: ServiceConfigChanged["at"],
) =>
  Effect.gen(function* () {
    yield* checkOwned(detail, owner, parent);
    if (
      refusedField(detail) !== undefined ||
      Object.keys(settingsChange(detail, env)).length > 0 ||
      (yield* patched(detail.applicationId))
    ) {
      return yield* new ServiceConfigChanged({ applicationId: detail.applicationId, at });
    }
  });

/**
 * Put this Service's marker on the row a create of `intent` made, keeping
 * its other labels, once the row is shown to be that create's: in the
 * intent's environment and organization, on its server, with the intent's
 * name, an `appName` of its base, the blank source of a new row and no
 * marker. `guard` runs right before the write. A row that already carries
 * this Service's marker is returned as it is.
 */
export const markCreated = Effect.fn(function* <E, R>(
  row: { readonly applicationId: string; readonly appName: string },
  intent: ServiceCreateIntent,
  owner: Owner,
  guard: Effect.Effect<void, E, R>,
) {
  const { applicationId } = row;
  const detail = yield* ApplicationApi.serviceDetail(applicationId);
  const expected = serviceMarker(owner, applicationId);
  const value = markerLabel(detail.labelsSwarm);
  if (value === expected) return detail;
  const refuse = (field: ServiceRefusedField) =>
    Effect.fail(new ServiceUnsupported({ applicationId, field }));
  if (value !== undefined) return yield* new ServiceOwnershipChanged({ applicationId });
  if (detail.environmentId !== intent.environmentId) return yield* refuse("environmentId");
  if (detail.environment.project.organizationId !== intent.target.organizationId) {
    return yield* refuse("organizationId");
  }
  if (detail.serverId !== (intent.serverId ?? null)) return yield* refuse("serverId");
  if (detail.name !== intentName(intent)) return yield* refuse("name");
  if (detail.appName !== row.appName || !matchesBase(detail.appName, intent.base)) {
    return yield* refuse("appName");
  }
  if (detail.sourceType !== "github") return yield* refuse("sourceType");
  yield* admit(detail);
  yield* guard;
  yield* ApplicationApi.update({
    applicationId,
    labelsSwarm: withMarker(detail.labelsSwarm, expected),
  });
  return yield* readOwned(applicationId, owner, {
    environmentId: intent.environmentId,
    organizationId: intent.target.organizationId,
    serverId: intent.serverId ?? null,
  });
});

/**
 * Delete the Service's application, under its deploy lock. It goes only
 * while it carries this Service's marker, or, for a create interrupted
 * before its marker, no label and the name of `intent`, and while it is
 * still in the environment and organization it was created in, on the
 * server it was created on, under the app name recorded. A deploy still
 * queued or running finishes first, the Swarm service must be the
 * application's own or absent, and the last row read before the delete
 * must show all of that again, with no domain, since Dokploy deletes them
 * with the application and removes the service on the server that read
 * names. The application is removed once, must then read as gone, and its
 * tasks are waited for. On a remote server every Docker read goes there,
 * the server must still run the recorded Swarm node right before the
 * delete, and the service must then be shown gone on that node, since
 * Dokploy removes it over SSH and answers even when that failed. A row
 * found gone at any read, a create never deployed included, is shown gone
 * there the same way before the delete counts. Images, build cache and
 * files Dokploy keeps are left alone.
 */
export const deleteApplication = Effect.fn(function* (input: {
  readonly applicationId: string;
  /** The generated name, when state recorded it. */
  readonly appName?: string;
  readonly owner: Owner;
  readonly target: TargetStamp;
  /** The environment the application was created in. */
  readonly environmentId: string;
  /** The remote server it was created on; absent for the Dokploy host. */
  readonly serverId?: string;
  /** The Swarm node of that server when state recorded one. */
  readonly nodeId?: string;
  readonly intent?: ServiceCreateIntent;
  readonly serviceId?: string;
  readonly neverDeployed?: boolean;
  readonly session: { readonly note: (note: string) => Effect.Effect<void> };
}) {
  const { applicationId, owner, intent, serverId } = input;
  const parent: ServiceParent = {
    environmentId: input.environmentId,
    organizationId: input.target.organizationId,
    serverId: serverId ?? null,
  };
  // The server's placement: its recorded node, or, for a row `list`
  // found, the node it runs now. Read again right before the delete.
  let recorded = input.nodeId;
  const placed = Effect.suspend(() =>
    serverId === undefined
      ? Effect.succeed(DockerApi.LOCAL)
      : Effect.tap(serverPlacement(serverId, recorded), (placement) =>
          Effect.sync(() => {
            recorded = (placement as ServerPlacement).nodeId;
          }),
        ),
  );
  // Shown gone where it ran, for a row that is gone. Dokploy deletes the
  // row before it removes the service, and goes on when that fails, so a
  // missing row on a server proves nothing there. Never having deployed
  // proves nothing either: the dashboard may have. Nothing is deleted.
  const goneThere = (appName: string | undefined) =>
    Effect.gen(function* () {
      if (serverId === undefined || appName === undefined) return;
      const placement = (
        recorded === undefined ? yield* placed : DockerApi.onServer(serverId, recorded)
      ) as ServerPlacement;
      yield* awaitServiceGone({ applicationId, appName, serviceId: input.serviceId }, placement);
    });
  const witnessed = (detail: PlacedRow, appName: string | undefined) => {
    if (appName !== undefined && detail.appName !== appName) {
      return Effect.fail(new ServiceMoved({ applicationId, part: "appName" }));
    }
    const value = markerLabel(detail.labelsSwarm);
    if (value === undefined && intent !== undefined) {
      return detail.name === intentName(intent) && matchesBase(detail.appName, intent.base)
        ? checkParent(detail, parent)
        : Effect.fail(new ServiceOwnershipChanged({ applicationId }));
    }
    return checkOwned(detail, owner, parent);
  };
  yield* Effect.gen(function* () {
    const live = yield* findDetail(applicationId);
    if (live === undefined) return yield* goneThere(input.appName);
    yield* witnessed(live, input.appName);
    const placement = yield* placed;
    yield* (yield* Target).assertDeletable;
    // A deploy still queued or running would recreate the service after
    // the delete, so it finishes first.
    yield* drain(dokployReads, { applicationId });
    const drained = yield* findDetail(applicationId);
    if (drained === undefined) return yield* goneThere(input.appName ?? live.appName);
    yield* witnessed(drained, live.appName);
    // Dokploy removes the service by name, so the delete goes ahead only
    // when a service of that name is the application's own, or none is.
    yield* findService(
      {
        applicationId,
        appName: drained.appName,
        ...(input.serviceId === undefined ? {} : { serviceId: input.serviceId }),
        neverDeployed: input.neverDeployed === true,
      },
      "delete",
      placement,
    );
    // The last read before the delete. Dokploy removes the service on the
    // server this row names, and deletes the application's domains with
    // it, also those another stack or an operator manages, so the row must
    // still be this Service's, where it was made, under the name read
    // above, with no domain. A transfer to another server is refused here,
    // and nothing is deleted on either machine.
    const last = yield* ApplicationApi.serviceDeleteDetail(applicationId).pipe(
      Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
    );
    if (last === undefined) return yield* goneThere(drained.appName);
    yield* witnessed(last, drained.appName);
    if (last.domains.length > 0) {
      return yield* new ServiceHasDomains({ applicationId, count: last.domains.length });
    }
    // That server must still run the recorded node.
    yield* placed;
    yield* ApplicationApi.remove(applicationId).pipe(
      Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
    );
    if ((yield* findDetail(applicationId)) !== undefined) {
      return yield* new ServiceDeleteUnconfirmed({ applicationId });
    }
    if (placement._tag === "Server") {
      yield* awaitServiceGone(
        { applicationId, appName: drained.appName, serviceId: input.serviceId },
        placement,
      );
    } else {
      yield* awaitTasksGone(drained.appName, input.session);
    }
  }).pipe(withApplicationLock(input.target.origin, applicationId));
});
