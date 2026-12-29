import { posix } from "node:path";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Duration, Effect, Option, Redacted } from "effect";
import * as ComposeApi from "./api/compose.ts";
import * as DockerApi from "./api/docker.ts";
import * as DomainApi from "./api/domain.ts";
import * as EnvironmentApi from "./api/environment.ts";
import * as ProjectApi from "./api/project.ts";
import * as RegistryApi from "./api/registry.ts";
import * as ScheduleApi from "./api/schedule.ts";
import * as VolumeBackupApi from "./api/volumeBackup.ts";
import { desiredDomain } from "./Domain.ts";
import {
  dokployComposeReads,
  drainCompose,
  placedComposeReads,
  projectAbsence,
  projectInventory,
  rolloutCompose,
  withComposeLock,
  type ComposeRoute,
  type ProjectAbsence,
} from "./internal/ComposeDeploy.ts";
import {
  nextRevisions,
  parseComposeFile,
  parseRenderedFile,
  renderComposeFile,
  type ComposeModel,
} from "./internal/ComposeFile.ts";
import {
  checkDuration,
  DEFAULT_QUEUE_TIMEOUT,
  DEFAULT_SETTLE,
  DEFAULT_TIMEOUT,
  outcomeUnknown,
} from "./internal/DeployQueue.ts";
import { prepareEnv, type EnvMap, type PreparedEnv } from "./internal/Env.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { checkNetworkServers, networkReferences } from "./internal/NetworkPlacement.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { hostOf, hostRelative } from "./internal/RemoteDestination.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkServerRow,
  serverPlacement,
  type ServerPlacement,
} from "./internal/ServerPlacement.ts";
import {
  beginReconcile,
  checkpointAttempt,
  createIntent,
  failGone,
  recordCreateIntent,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";
import { mountedVolumeNames } from "./VolumeBackup.ts";

const TYPE = "Dokploy.Compose";

/** Where Dokploy writes the file, and so the `.env` next to it; the default of a new Compose. */
const COMPOSE_PATH = "./docker-compose.yml";

/** Where Dokploy keeps every Compose project's files: `<root>/<appName>/`. */
const PROJECTS_ROOT = "/etc/dokploy/compose";

/** A route Traefik serves to one service of the file. Its key in `domains` names it. */
export interface ComposeDomainProps {
  /** The service of the file the route goes to. */
  service: string;
  host: string;
  /** A path prefix. Default `/`. */
  path?: string;
  /** The port the service listens on in its container. */
  port: number;
  /** Default `false`. */
  https?: boolean;
  /** `letsencrypt` with `https`, else `none`, the default. */
  certificateType?: "none" | "letsencrypt";
}

/** How long a rollout may take. Each is positive; `settle` is at most 5 minutes, the others 1 hour. */
export interface ComposeRolloutProps {
  /** From the start of the wait for earlier deploys until this deploy's row is listed. Default 5 minutes. */
  queueTimeout?: Duration.Input;
  /** From this deploy's row until every service runs this deploy's containers, stable. Default 10 minutes. */
  timeout?: Duration.Input;
  /** How long the containers must stay running and unchanged. Default 10 seconds. */
  settle?: Duration.Input;
}

export interface ComposeProps {
  /**
   * The environment the Compose belongs to. It cannot change: a Compose
   * never moves to another environment (`ComposeReplacementRefused`).
   */
  environmentId: string;
  /** Display name. Defaults to the generated `appName` base. Changing it restarts nothing. */
  name?: string;
  /**
   * The remote server the Compose runs on, such as `server.serverId` of a
   * `Dokploy.Server`. Left out, it runs on the Dokploy server itself. It
   * cannot change: a Compose never moves to or from a server
   * (`ComposeReplacementRefused`). Every deploy
   * attempts to log this server in to all the organization's saved registries,
   * even for public images. Use a server trusted with those credentials.
   */
  serverId?: string;
  /**
   * The Compose file. Every service must keep running: one that exits,
   * such as a migration, fails the rollout. Bind mounts need an absolute
   * host path outside Dokploy's project directories. `build` is refused.
   * The file sits in state as given, like `env`: use a state store
   * approved for secrets.
   */
  composeFile: string | Redacted.Redacted<string>;
  /**
   * The variables Dokploy writes to the project's `.env`, where `${VAR}` in
   * the file reads them. Omitted leaves the live env alone; given, it
   * replaces the whole env. A value holding `${` is refused. Any change
   * recreates every service. The values sit in state as given, `Redacted`
   * ones too: use a state store approved for secrets.
   */
  env?: EnvMap;
  /** Traefik routes to services of the file, by a stable key. */
  domains?: Readonly<Record<string, ComposeDomainProps>>;
  /**
   * Services that run to completion. Not supported: any service given
   * fails with `ComposeInvalidProps` before anything is written.
   */
  runOnce?: ReadonlyArray<string>;
  /** Deadlines of the rollout. They are not part of what is deployed. */
  rollout?: ComposeRolloutProps;
}

/** A domain row this resource made and manages, with the route it holds. */
export interface ComposeDomain extends DomainApi.DomainTuple {
  readonly domainId: string;
  /** Dokploy names the domain's Traefik routers `<appName>-<uniqueConfigKey>-<entrypoint>`. */
  readonly uniqueConfigKey: number;
  readonly service: string;
}

export interface ComposeAttributes {
  composeId: string;
  /** Dokploy's name for the project: the generated base plus six characters. */
  appName: string;
  name: string;
  environmentId: string;
  /** The remote server the Compose runs on; absent on the Dokploy server. */
  serverId?: string;
  /**
   * The Swarm node of `serverId` checked before the create. Every later
   * Docker read, write and delete on the server requires that node.
   */
  nodeId?: string;
  /** The Dokploy instance and organization the Compose lives in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the row's `description` holds. Destroy and
   * every write go ahead only while it still does.
   */
  markerValue?: string;
  /** The services of the file the last successful deploy ran. */
  services: ReadonlyArray<string>;
  /**
   * The named volumes the file declares that Docker Compose makes, by
   * Docker name. Destroy keeps them.
   */
  volumes: ReadonlyArray<string>;
  /**
   * The revision label of each service the last successful rollout
   * verified: a random token, never derived from the file or env.
   */
  revisions: Readonly<Record<string, string>>;
  /**
   * The revisions a rollout that has not succeeded wrote, kept apart from
   * `revisions` so that a retry of the same file expects the same labels.
   */
  pendingRevisions?: Readonly<Record<string, string>>;
  /**
   * The Docker names of named volumes Docker may hold for this Compose that
   * `volumes` does not: ones a deploy was sent for that did not succeed,
   * recorded before the send since a failed deploy may still have made
   * them, and ones an earlier file declared and the current one dropped.
   * Docker keeps both. Destroy keeps them, and with `volumes` they keep a
   * gone Compose from being made again.
   */
  pendingVolumes?: ReadonlyArray<string>;
  /** The domain rows this resource made, by key. */
  domains: Readonly<Record<string, ComposeDomain>>;
  /** The deployment row of the last successful rollout. */
  deploymentId?: string;
  /** The full ids of each service's containers the last successful rollout verified. */
  containers?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Set while a reconcile that deploys is part way through; the next one deploys again. */
  rolloutPending?: boolean;
  /**
   * Set from the create until the first deploy is sent: this resource made
   * the Compose and never deployed it, so it has no containers.
   */
  neverDeployed?: true;
}

/** Find a Compose this stack does not manage, by id. */
export type ComposeLookup = { readonly composeId: string };

export type Compose = Resource<
  "Dokploy.Compose",
  ComposeProps,
  ComposeAttributes,
  never,
  Providers,
  ComposeLookup
>;

/**
 * A Dokploy Compose service that runs a raw `docker-compose` file on the
 * Dokploy server or on a remote server, with the Traefik domains it
 * manages.
 *
 * A deploy writes the file with two labels on every service, the
 * ownership marker and a revision, then the env and the domains, then
 * deploys and waits until every service runs exactly its containers of
 * this deploy, healthy and stable. A failure is a typed
 * `ComposeDeploymentFailed`, `ComposeDeploymentAmbiguous`,
 * `ComposeDeploymentTimedOut` or `ComposeDeploymentLost`, and the next
 * deploy deploys again.
 *
 * Ownership is the row's `description`, which holds the marker. Destroy
 * deletes the Compose, its containers and its project directory, and keeps
 * its named volumes. Existing Compose services cannot be adopted.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const stack = yield* Dokploy.Compose("Web", {
 *   environmentId: project.defaultEnvironmentId,
 *   composeFile: `services:\n  web:\n    image: traefik/whoami:v1.11\n`,
 *   domains: { web: { service: "web", host: "web.example.com", port: 80 } },
 * });
 * ```
 */
export const Compose = Resource<Compose>(TYPE);

/** A saved registry may receive credentials at a different destination on this server. */
export class ComposeRemoteCredentialRefused extends Data.TaggedError(
  "Dokploy.ComposeRemoteCredentialRefused",
)<{
  readonly serverId: string;
  readonly registryId: string;
}> {
  override get message() {
    return `The Compose deploy to server ${this.serverId} was not sent. Dokploy tries to log in to every saved registry from that server. Registry ${this.registryId} has an invalid or local address that may reach a different host there. Use a public registry host or deploy on the Dokploy server.`;
  }
}

/** A prop is invalid or not supported. Nothing was sent. */
export class ComposeInvalidProps extends Data.TaggedError("Dokploy.ComposeInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy Compose ${this.reason} Nothing was written.`;
  }
}

/** The live Compose uses something this provider does not manage, or the props ask for one. Nothing was written or deleted. */
export class ComposeUnsupported extends Data.TaggedError("Dokploy.ComposeUnsupported")<{
  /** `undefined` for a Compose this resource has not created. */
  readonly composeId: string | undefined;
  readonly field:
    | "adoption"
    | "composeType"
    | "sourceType"
    | "command"
    | "randomize"
    | "isolatedDeployment"
    | "serviceNetworks"
    | "mounts"
    | "composePath"
    | "createEnvFile";
}> {
  override get message() {
    if (this.field === "adoption") {
      return `Adopting an existing Dokploy Compose${this.composeId === undefined ? "" : ` (${this.composeId})`} is not supported, so nothing was written. Remove composeId to create a new one.`;
    }
    const what = {
      composeType: "is not a docker-compose project",
      sourceType: "does not take its file from the row (raw)",
      command: "runs a custom docker compose command",
      randomize: "randomizes its service names",
      isolatedDeployment: "deploys in an isolated network",
      serviceNetworks: "changes which networks its services join at deploy",
      mounts: "has file mounts, which Dokploy writes into the project directory",
      composePath: "keeps its file at another path than ./docker-compose.yml",
      createEnvFile: "does not write its env to a .env file, and the props leave the env alone",
    }[this.field];
    return `Dokploy Compose ${this.composeId} ${what}, which this provider does not support, so nothing was written or deleted.`;
  }
}

/**
 * The provider reads the Compose's containers on the panel's own Docker,
 * so it runs Compose only on a Swarm of exactly one node. Nothing was
 * written.
 */
export class ComposeSingleNodeRequired extends Data.TaggedError(
  "Dokploy.ComposeSingleNodeRequired",
)<{
  /** `undefined` before the Compose is created. */
  readonly composeId: string | undefined;
  /** How many nodes Swarm lists, or `undefined` when the list could not be read. */
  readonly nodes: number | undefined;
}> {
  override get message() {
    const found =
      this.nodes === undefined
        ? "the Swarm node list could not be read"
        : `Swarm lists ${this.nodes} nodes`;
    const withheld =
      this.composeId === undefined
        ? "no Compose was created"
        : `nothing was written to Dokploy Compose ${this.composeId}`;
    return `This provider checks a Compose's containers on the Dokploy server's own Docker, so it runs Compose only on a Swarm of exactly one node. Here ${found}, so ${withheld}.`;
  }
}

/**
 * Docker's listing of every container does not hold the container that
 * shows Docker was read: the Dokploy panel's own on the Dokploy server, or
 * `dokploy-traefik` on a remote server (`serverId`). The provider could not
 * later show a destroyed Compose's containers gone. No Compose was created.
 */
export class ComposePanelContainerMissing extends Data.TaggedError(
  "Dokploy.ComposePanelContainerMissing",
)<{
  /** The remote server, or absent for the Dokploy server. */
  readonly serverId?: string;
}> {
  override get message() {
    if (this.serverId !== undefined) {
      return `This provider shows a destroyed Compose's containers gone only from a container listing that holds the ${DockerApi.TRAEFIK_CONTAINER} container Dokploy's setup starts on a server, which shows the server's Docker was read. The listing of server ${this.serverId} could not be shown to hold it, read between two reads of its Swarm node, so no Compose was created. Check that Dokploy can reach the server and that its setup ran, then deploy again.`;
    }
    return "This provider shows a destroyed Compose's containers gone only from a container listing that holds the Dokploy panel's own Swarm container, which shows Docker was read. Docker lists no such container here, as when the panel runs as a process rather than the Swarm service Dokploy's installer creates, so no Compose was created.";
  }
}

/**
 * The Compose row runs on another server than the one declared or
 * recorded, `null` for the Dokploy server: Dokploy's transfer moves a
 * Compose to another server under the same id. Nothing was changed.
 */
export class ComposeNotOnServer extends Data.TaggedError("Dokploy.ComposeNotOnServer")<{
  readonly composeId: string;
  /** The server declared or recorded. */
  readonly serverId: string | null;
  /** The server the row names. */
  readonly live: string | null;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy server" : `server ${serverId}`;
    return `Dokploy Compose ${this.composeId} runs on ${place(this.live)}, not on ${place(this.serverId)}, so nothing was changed.`;
  }
}

/**
 * A Compose on a server has the name of an interrupted create of this
 * resource, but state records no create sent to that server with the
 * Swarm node checked for it. Nothing was changed.
 */
export class ComposeCreateUnrecorded extends Data.TaggedError("Dokploy.ComposeCreateUnrecorded")<{
  readonly composeId: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy Compose ${this.composeId} on server ${this.serverId} has the name of an interrupted create of this resource, but state records no create sent to that server with the Swarm node checked for it. Nothing was changed. Check the Compose in Dokploy, delete it there if it is this resource's, then run the deploy or destroy again.`;
  }
}

/**
 * Drift repair would create a Compose on a server, but state can record
 * the server and its Swarm node before the create only during a deploy.
 * Nothing was created.
 */
export class ComposeRepairNeedsDeploy extends Data.TaggedError("Dokploy.ComposeRepairNeedsDeploy")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Drift repair does not create a Dokploy Compose on server ${this.serverId}: state cannot record the server and its Swarm node before the create is sent. Nothing was created. Run a deploy, which records them first.`;
  }
}

/**
 * State records the Compose on the server with another Swarm node than the
 * server reports now: the server's address may reach another machine,
 * while the old one may still run the project. It was not created again
 * (`create`), or the plan stopped before taking it as unchanged or making
 * it again (`plan`). Nothing was changed.
 */
export class ComposeNodeChanged extends Data.TaggedError("Dokploy.ComposeNodeChanged")<{
  readonly composeId: string;
  readonly serverId: string;
  readonly recordedNodeId: string;
  readonly nodeId: string;
  /** What was held back. */
  readonly withheld: "create" | "plan";
}> {
  override get message() {
    const found = `State records Dokploy Compose ${this.composeId} on server ${this.serverId} with Swarm node ${this.recordedNodeId}, but the server now reports node ${this.nodeId}`;
    if (this.withheld === "plan") {
      return `${found}, so the plan stopped: the server's address may now reach another machine, and the old one may still run its containers. Nothing was changed. Point the server's address back at the machine that ran node ${this.recordedNodeId}. A Compose never moves to another machine: once that one is gone for good, remove the Compose from state and from Dokploy by hand.`;
    }
    return `${found}, so the Compose was not created again: the server's address may now reach another machine, and the old one may still run its containers. Nothing was created. Check the machine that ran node ${this.recordedNodeId} and remove the project there if it still runs, then run an ordinary deploy, not a drift repair.`;
  }
}

/** More than one Compose could be the one an interrupted create made, so none is claimed. */
export class ComposeOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.ComposeOwnershipAmbiguous",
)<{
  readonly composeIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy Compose services could belong to this resource: ${this.composeIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The row no longer has the description, environment or organization
 * state recorded, or, on a remote server, the project name with the
 * suffix Dokploy generates, so it is not shown to be this resource's.
 * Nothing was changed.
 */
export class ComposeOwnershipChanged extends Data.TaggedError("Dokploy.ComposeOwnershipChanged")<{
  readonly composeId: string;
  readonly reason: "description" | "environment" | "organization" | "appName";
}> {
  override get message() {
    const what = {
      description: "its description no longer holds this resource's marker",
      environment: "it is in another environment",
      organization: "it is in another organization",
      appName:
        "its project name is not the one state recorded, or lacks the six characters Dokploy appends to a new one, and Dokploy's delete of a Compose on a server also removes the directory of that name on the Dokploy server",
    }[this.reason];
    return `Dokploy Compose ${this.composeId} is not shown to be this resource's: ${what}. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * The deploy would replace the Compose, which this resource refuses: its
 * `environmentId` changed or is not known yet (`environment`), its
 * `serverId` changed or is not known yet (`server`), or it is
 * gone and has named volumes, or a deploy that did not finish may have made
 * some, which a replacement would make new and empty under another project
 * name (`gone-with-volumes`), or it is gone and its
 * file is not known yet, so neither is whether it has some
 * (`gone-file-unknown`). Nothing was changed.
 */
export class ComposeReplacementRefused extends Data.TaggedError(
  "Dokploy.ComposeReplacementRefused",
)<{
  readonly composeId: string;
  readonly reason: "environment" | "server" | "gone-with-volumes" | "gone-file-unknown";
}> {
  override get message() {
    if (this.reason === "environment") {
      return `Dokploy Compose ${this.composeId} would move to another environment, and a Compose never moves, so nothing was changed. Set environmentId back. To run it there, declare a new Compose under another logical id, deploy, then remove this one.`;
    }
    if (this.reason === "server") {
      return `Dokploy Compose ${this.composeId} would move to another server, or its server is not known yet, and a Compose never moves, so nothing was changed. Set serverId back. To run it on the other server, declare a new Compose there under another logical id, deploy, then remove this one.`;
    }
    const why =
      this.reason === "gone-with-volumes"
        ? "it has named volumes, or a deploy that did not finish may have made some"
        : "its file is known only once the deploy runs, so it may declare named volumes";
    return `Dokploy Compose ${this.composeId} no longer exists, and ${why}. A new Compose would get a new project name and so new, empty volumes while the old ones stay, so it was not replaced. Remove the resource from the stack, or move the data and declare it under a new logical id.`;
  }
}

/**
 * The Compose has domain rows this resource does not record. A deploy
 * would publish them, so nothing was written.
 */
export class ComposeUnmanagedDomain extends Data.TaggedError("Dokploy.ComposeUnmanagedDomain")<{
  readonly composeId: string;
  readonly domainIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy Compose ${this.composeId} has domains this resource did not make or cannot show it made: ${this.domainIds.join(", ")}. A deploy would publish them, so nothing was written. If a deploy of this resource was interrupted, it may have made them. Delete them in the dashboard and deploy again.`;
  }
}

/**
 * The row or its domains no longer hold what this deploy wrote. Nothing
 * is repaired: the next deploy writes them again and deploys.
 */
export class ComposeConfigChanged extends Data.TaggedError("Dokploy.ComposeConfigChanged")<{
  readonly composeId: string;
  /** `send` when the deploy was not sent, `success` when it ran but may have run something else. */
  readonly at: "send" | "success";
}> {
  override get message() {
    const tail =
      this.at === "send"
        ? "so the deploy was not sent"
        : "while the deploy ran, so what runs may be another writer's";
    return `The file, env, settings or domains of Dokploy Compose ${this.composeId} changed after this deploy wrote them, ${tail}. The next deploy writes them again and deploys.`;
  }
}

/**
 * Deleting the Compose would delete rows that go with it and that this
 * resource does not manage: Dokploy deletes them without stopping their
 * jobs. Under nuke every domain counts: the marker shows which stack made
 * the Compose, not that the stack made its domains. Nothing was deleted.
 */
export class ComposeHasDependents extends Data.TaggedError("Dokploy.ComposeHasDependents")<{
  readonly composeId: string;
  readonly scheduleIds: ReadonlyArray<string>;
  readonly backupIds: ReadonlyArray<string>;
  readonly volumeBackupIds: ReadonlyArray<string>;
  readonly patchIds: ReadonlyArray<string>;
  readonly domainIds: ReadonlyArray<string>;
  /** Whether nuke asked for the delete, with no state of the stack that made the Compose. */
  readonly nuke: boolean;
}> {
  override get message() {
    const parts = [
      ["schedules", this.scheduleIds],
      ["backups", this.backupIds],
      ["volume backups", this.volumeBackupIds],
      ["patches", this.patchIds],
      ["domains", this.domainIds],
    ] as const;
    const listed = parts
      .filter(([, ids]) => ids.length > 0)
      .map(([what, ids]) => `${what} ${ids.join(", ")}`)
      .join("; ");
    return this.nuke
      ? `Dokploy Compose ${this.composeId} has ${listed}, which nuke cannot show the stack that made it also made, so nothing was deleted. Destroy that stack with alchemy destroy, whose state records its domains, or delete or move them in the dashboard first.`
      : `Dokploy Compose ${this.composeId} has ${listed}, which this resource does not manage, so nothing was deleted. Delete or move them in the dashboard first.`;
  }
}

/**
 * The new file no longer gives a volume that an enabled volume backup of
 * the Compose tars the same Docker name, mounted by the volume backup's
 * service, so after the rollout its job would tar a volume the service no
 * longer uses. Nothing was written or deployed.
 */
export class ComposeVolumeBackupsAtRisk extends Data.TaggedError(
  "Dokploy.ComposeVolumeBackupsAtRisk",
)<{
  readonly composeId: string;
  readonly volumeBackupIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `The new file of Dokploy Compose ${this.composeId} no longer declares the Docker volume of enabled volume backups ${this.volumeBackupIds.join(", ")} under the same name, mounted by their service, so nothing was written or deployed: their jobs would tar a volume the service no longer uses. Disable or remove those volume backups first, then deploy again.`;
  }
}

/**
 * A deploy empties the Compose's project files and a delete removes its
 * project directory, and something may keep data there. Nothing was
 * written or deleted.
 */
export class ComposeProjectFilesAtRisk extends Data.TaggedError(
  "Dokploy.ComposeProjectFilesAtRisk",
)<{
  readonly composeId: string;
  /** What was held back. */
  readonly withheld: "deploy" | "delete";
  /**
   * `file`: the live file is not one this provider writes, so its mounts
   * cannot be worked out. `mounts`: the row has file mounts. `bind`: a
   * container binds a path in the project directory. `changed`: the file
   * or file mounts changed while destroy checked them.
   */
  readonly reason: "file" | "mounts" | "bind" | "changed";
  /** Short ids of the containers that bind a path there. */
  readonly containerIds: ReadonlyArray<string>;
}> {
  override get message() {
    const what = {
      file: "its file was changed outside this provider, so what it mounts cannot be worked out",
      mounts: "it has file mounts, which Dokploy keeps there",
      bind: `containers bind paths there: ${this.containerIds.join(", ")}`,
      changed: "its file or file mounts changed while destroy checked them",
    }[this.reason];
    return this.withheld === "deploy"
      ? `A deploy of Dokploy Compose ${this.composeId} empties its project directory under ${PROJECTS_ROOT}, and ${what}. Nothing was written. Move the data out, remove the mount from the file in the dashboard and deploy it there, then deploy again.`
      : `Deleting Dokploy Compose ${this.composeId} removes its project directory under ${PROJECTS_ROOT}, and ${what}. Nothing was deleted. Move the data out and set the file back, then destroy again.`;
  }
}

/** Dokploy answered the delete, but the Compose is still there. */
export class ComposeDeleteUnconfirmed extends Data.TaggedError("Dokploy.ComposeDeleteUnconfirmed")<{
  readonly composeId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of Compose ${this.composeId}, but still lists it. Run the destroy again.`;
  }
}

/**
 * The Compose row is gone, but its containers are still there or cannot be
 * shown gone: Dokploy deletes the row before it takes the project down,
 * and hides any failure of that.
 */
export class ComposeContainersLeft extends Data.TaggedError("Dokploy.ComposeContainersLeft")<{
  readonly composeId: string;
  readonly appName: string;
  /**
   * Full ids of containers still there that are shown to be this
   * Compose's: they carry its project label, Dokploy's owner label with
   * its id and the provider's marker.
   */
  readonly survivors: ReadonlyArray<string>;
  /**
   * Short ids of containers that keep the project from being shown gone but
   * are not shown to be this Compose's: one with the project label but not
   * the other two, one with an id state recorded that left the project, or
   * one listed and then not found. Both lists are empty when Docker could
   * not be shown read.
   */
  readonly ambiguous: ReadonlyArray<string>;
  /** The remote server the Compose ran on, absent for the Dokploy server. */
  readonly serverId?: string;
  /** The Swarm node of `serverId` state records. */
  readonly nodeId?: string;
}> {
  /**
   * @deprecated Use `survivors`, the only containers the message advises
   * removing. Short ids of `survivors` then `ambiguous`, every container
   * that kept the project from being shown gone, for diagnostics only. It
   * conveys no authority to remove any of them: an ambiguous one may be
   * another workload's.
   */
  get containerIds(): ReadonlyArray<string> {
    return [...this.survivors.map((id) => id.slice(0, 12)), ...this.ambiguous];
  }

  override get message() {
    const where =
      this.serverId === undefined
        ? "on the Dokploy server"
        : `on server ${this.serverId}, once docker info --format '{{.Swarm.NodeID}}' there prints ${this.nodeId ?? "the node state records"},`;
    const removed = `Dokploy Compose ${this.composeId} was removed from Dokploy, but`;
    const again =
      "then run the destroy, or the deploy that replaces the Compose, again. Nuke cannot find them, since the row is gone.";
    if (this.survivors.length + this.ambiguous.length === 0) {
      return `${removed} its containers cannot be shown gone: Dokploy's listing of every container could not be shown complete${this.serverId === undefined ? "" : ", or read from the recorded node of the server, as when Dokploy cannot reach it"}. Check ${where} with docker ps -a --filter label=com.docker.compose.project=${this.appName}, ${again}`;
    }
    const parts: Array<string> = [];
    if (this.survivors.length > 0) {
      parts.push(
        `its containers ${this.survivors.map((id) => id.slice(0, 12)).join(", ")} are still there, with its project, owner and marker labels. Remove them ${where} with docker rm -f ${this.survivors.join(" ")}`,
      );
    }
    if (this.ambiguous.length > 0) {
      parts.push(
        `containers ${this.ambiguous.join(", ")} keep its project from being shown gone, but are not shown to be its own: they carry its project label without its owner and marker labels, have an id state recorded for it, or were listed and then not found. Another workload may use them, so do not remove them for this destroy. Check them ${where} with docker inspect, and settle the conflict by hand`,
      );
    }
    return `${removed} ${parts.join("; ")}, ${again}`;
  }
}

/**
 * Nuke found a Compose this provider created on a remote server, and
 * leaves it: state records no Swarm node for it, so the provider cannot
 * show its containers gone on the machine that ran them, and Dokploy's
 * delete of a Compose on a server also removes the project directory of
 * that name on the Dokploy server. Nothing was deleted.
 */
export class ComposeNukeRemoteRefused extends Data.TaggedError("Dokploy.ComposeNukeRemoteRefused")<{
  readonly composeId: string;
  readonly appName: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Nuke leaves Dokploy Compose ${this.composeId} on server ${this.serverId}, and deleted nothing: nuke has no record of the Swarm node that ran it, so it cannot show its containers gone on that machine, and Dokploy's delete of a Compose on a server also removes /etc/dokploy/compose/${this.appName} on the Dokploy server. Destroy it from the stack that created it, or check the server and the Dokploy server by hand and delete it in the dashboard.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ComposeTypeChanged extends Data.TaggedError("Dokploy.ComposeTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Compose", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class ComposeRenameUnsupported extends Data.TaggedError("Dokploy.ComposeRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Compose", this.fqn, this.formerFqns);
  }
}

/** A declared domain: its route and the service it goes to. */
export interface DesiredDomain extends DomainApi.DomainTuple {
  readonly service: string;
}

/** The props, checked and in the form Dokploy stores them. */
export interface DesiredCompose {
  readonly model: ComposeModel;
  readonly env: PreparedEnv | undefined;
  readonly domains: Readonly<Record<string, DesiredDomain>>;
  readonly queueTimeout: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (field: string, reason: string) => new ComposeInvalidProps({ field, reason });

const plain = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

/**
 * Check the props before any request: the file by {@link parseComposeFile},
 * the env, the domains and the rollout bounds. Fails with the first
 * refusal, which names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: ComposeProps) {
  if ((props as { readonly composeId?: unknown }).composeId !== undefined) {
    const composeId = (props as { readonly composeId?: unknown }).composeId;
    return yield* new ComposeUnsupported({
      composeId: typeof composeId === "string" ? composeId : undefined,
      field: "adoption",
    });
  }
  if (props.name !== undefined && (typeof props.name !== "string" || props.name.trim() === "")) {
    return yield* invalid("name", "must be a non-empty string.");
  }
  if (
    props.serverId !== undefined &&
    (typeof props.serverId !== "string" || props.serverId.trim() === "")
  ) {
    return yield* invalid("serverId", "must be a server id: a string that is not empty.");
  }
  if (props.runOnce !== undefined && props.runOnce.length > 0) {
    return yield* invalid(
      "runOnce",
      "is not supported: the rollout verifies only services that keep running.",
    );
  }
  const model = yield* parseComposeFile(props.composeFile);
  for (const [key, value] of Object.entries(props.env ?? {})) {
    // Dokploy expands references in the env when it writes `.env`.
    if (plain(value).includes("${")) {
      return yield* invalid(`env.${key}`, "must not hold ${...}: Dokploy expands it.");
    }
  }
  const env = yield* prepareEnv(props.env);
  const services = new Set(model.services.map((service) => service.name));
  const domains: Record<string, DesiredDomain> = {};
  for (const [key, domain] of Object.entries(props.domains ?? {})) {
    const field = `domains.${key}`;
    if (!isRecord(domain) || typeof domain.service !== "string" || !services.has(domain.service)) {
      return yield* invalid(`${field}.service`, "must name a service of the file.");
    }
    const tuple = yield* desiredDomain(domain).pipe(
      Effect.mapError((error) => invalid(`${field}.${error.field}`, error.reason)),
    );
    const other = Object.entries(domains).find(
      ([, taken]) => taken.host === tuple.host && taken.path === tuple.path,
    );
    if (other !== undefined) {
      return yield* invalid(field, `routes the same host and path as domains.${other[0]}.`);
    }
    domains[key] = { ...tuple, service: domain.service };
  }
  const durations = {} as Record<"queueTimeout" | "timeout" | "settle", Duration.Duration>;
  for (const [field, fallback] of [
    ["queueTimeout", DEFAULT_QUEUE_TIMEOUT],
    ["timeout", DEFAULT_TIMEOUT],
    ["settle", DEFAULT_SETTLE],
  ] as const) {
    const duration = checkDuration(field, props.rollout?.[field], fallback);
    if (duration === undefined) {
      return yield* invalid(
        `rollout.${field}`,
        `must be a positive duration of at most ${field === "settle" ? "5 minutes" : "1 hour"}.`,
      );
    }
    durations[field] = duration;
  }
  return { model, env, domains, ...durations } satisfies DesiredCompose;
});

/**
 * The names of `pending` that `confirmed` does not hold, each once, or
 * `undefined` for none.
 */
const unconfirmed = (pending: ReadonlyArray<string>, confirmed: ReadonlyArray<string>) => {
  const left = [...new Set(pending)].filter((name) => !confirmed.includes(name));
  return left.length === 0 ? undefined : left;
};

/** The Docker names of the named volumes the file makes, external ones left out. */
export const volumeNames = (model: ComposeModel, appName: string): ReadonlyArray<string> => {
  const volumes = Redacted.value(model.document).volumes;
  if (!isRecord(volumes)) return [];
  return Object.entries(volumes).flatMap(([key, volume]) => {
    if (isRecord(volume) && volume.external === true) return [];
    return [
      isRecord(volume) && typeof volume.name === "string" ? volume.name : `${appName}_${key}`,
    ];
  });
};

/**
 * Fail unless the row is one this provider can deploy: a raw
 * `docker-compose` project with Dokploy's own command, names, networks and
 * file path, and no file mounts, on the Dokploy server or a remote one
 * alike. Where it runs is checked apart, by {@link onServer}. With
 * `envManaged`, a `.env` that is off is turned on by the env write;
 * otherwise it must be on.
 */
export const checkRow = (
  live: ComposeApi.ComposeDetail,
  envManaged: boolean,
): Effect.Effect<void, ComposeUnsupported> => {
  const field = refusedField(live, envManaged);
  return field === undefined
    ? Effect.void
    : Effect.fail(new ComposeUnsupported({ composeId: live.composeId, field }));
};

const refusedField = (
  live: ComposeApi.ComposeDetail,
  envManaged: boolean,
): ComposeUnsupported["field"] | undefined => {
  if (live.composeType !== "docker-compose") return "composeType";
  if (live.sourceType !== "raw") return "sourceType";
  if (live.command !== "") return "command";
  if (live.randomize) return "randomize";
  if (live.isolatedDeployment) return "isolatedDeployment";
  if (live.serviceNetworkCount > 0) return "serviceNetworks";
  if (live.mountCount > 0) return "mounts";
  if (live.composePath !== COMPOSE_PATH) return "composePath";
  if (!envManaged && !live.createEnvFile) return "createEnvFile";
  return undefined;
};

/** Fail unless the row is in the target's organization and the recorded environment. */
const checkPlacement = (
  live: ComposeApi.ComposeDetail,
  environmentId: string,
  stamp: TargetStamp,
) => {
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return Effect.fail(
      new ComposeOwnershipChanged({ composeId: live.composeId, reason: "organization" }),
    );
  }
  if (live.environmentId !== environmentId) {
    return Effect.fail(
      new ComposeOwnershipChanged({ composeId: live.composeId, reason: "environment" }),
    );
  }
  return Effect.void;
};

/**
 * `live`, or {@link ComposeNotOnServer} unless it runs where `serverId`
 * says, the Dokploy server for `null`. Dokploy's transfer keeps the
 * Compose id and changes the server (`P/services/transfer.ts:104-114`,
 * Dokploy v0.31.4), so every read that a write, a deploy, a delete or
 * state follows is checked.
 */
const onServer = <L extends Pick<ComposeApi.ComposeDetail, "composeId" | "serverId">>(
  live: L,
  serverId: string | null,
): Effect.Effect<L, ComposeNotOnServer> =>
  live.serverId === serverId
    ? Effect.succeed(live)
    : Effect.fail(
        new ComposeNotOnServer({ composeId: live.composeId, serverId, live: live.serverId }),
      );

/**
 * Fail unless the live Compose runs where `serverId` says, then give the
 * placement of its Docker reads: the Dokploy server's for `null`, else the
 * server's after {@link serverPlacement} checked it, with `nodeId` when
 * one was recorded.
 */
const placementOf = Effect.fn(function* (
  live: Pick<ComposeApi.ComposeDetail, "composeId" | "serverId">,
  serverId: string | null,
  nodeId: string | undefined,
) {
  yield* onServer(live, serverId);
  return serverId === null ? DockerApi.LOCAL : yield* serverPlacement(serverId, nodeId);
});

/** The `serverId` and `nodeId` attributes of a placement. */
const placed = (placement: DockerApi.Placement): Pick<ComposeAttributes, "serverId" | "nodeId"> =>
  placement._tag === "Server" ? { serverId: placement.serverId, nodeId: placement.nodeId } : {};

/** What a deploy must find on the row and its domains right before the send and before success. */
export interface Intent {
  readonly marker: string;
  readonly environmentId: string;
  /** The server the Compose runs on, `null` for the Dokploy server. */
  readonly serverId: string | null;
  readonly stamp: TargetStamp;
  readonly file: Redacted.Redacted<string>;
  /**
   * The declared env or, when the props leave it alone, the one the row
   * held once earlier deploys finished. Kept in memory only.
   */
  readonly env: Redacted.Redacted<string> | null;
  readonly domains: Readonly<Record<string, ComposeDomain>>;
}

const sameText = (a: Redacted.Redacted<string> | null, b: Redacted.Redacted<string> | null) =>
  Redacted.value(a ?? Redacted.make("")) === Redacted.value(b ?? Redacted.make(""));

const sameRoute = (a: DesiredDomain, b: DesiredDomain) =>
  a.service === b.service &&
  a.host === b.host &&
  a.path === b.path &&
  a.port === b.port &&
  a.https === b.https &&
  a.certificateType === b.certificateType;

/** Whether a live domain row routes `domain`'s tuple to its service, enabled. */
const holds = (row: DomainApi.ComposeDomainRow, domain: DesiredDomain) =>
  row.enabled &&
  sameRoute(
    {
      service: row.serviceName,
      host: row.host,
      path: row.path ?? "/",
      port: row.port ?? 0,
      https: row.https,
      certificateType: row.certificateType as DesiredDomain["certificateType"],
    },
    domain,
  );

/** Whether the rows are exactly `domains`, each holding its route. */
export const sameDomainRows = (
  rows: ReadonlyArray<DomainApi.ComposeDomainRow>,
  domains: Readonly<Record<string, ComposeDomain>>,
) => {
  const recorded = Object.values(domains);
  return (
    rows.length === recorded.length &&
    recorded.every((domain) =>
      rows.some(
        (row) =>
          row.domainId === domain.domainId &&
          row.uniqueConfigKey === domain.uniqueConfigKey &&
          holds(row, domain),
      ),
    )
  );
};

/**
 * Fail unless the row and its domains hold exactly what this deploy wrote:
 * the marker, environment and organization ({@link ComposeOwnershipChanged}),
 * the server ({@link ComposeNotOnServer}), then the rendered file, the env and its `.env` setting, the settings
 * {@link checkRow} reads, no deploy on push and the domain rows
 * ({@link ComposeConfigChanged}).
 */
export const checkIntent = (
  live: ComposeApi.ComposeDetail,
  rows: ReadonlyArray<DomainApi.ComposeDomainRow>,
  intent: Intent,
  at: ComposeConfigChanged["at"],
) =>
  Effect.gen(function* () {
    if (live.description !== intent.marker) {
      return yield* new ComposeOwnershipChanged({
        composeId: live.composeId,
        reason: "description",
      });
    }
    yield* checkPlacement(live, intent.environmentId, intent.stamp);
    yield* onServer(live, intent.serverId);
    const holdsIntent =
      refusedField(live, false) === undefined &&
      live.autoDeploy === false &&
      sameText(live.composeFile, intent.file) &&
      sameText(live.env, intent.env) &&
      sameDomainRows(rows, intent.domains);
    if (!holdsIntent) return yield* new ComposeConfigChanged({ composeId: live.composeId, at });
  });

/** The domain writes a converge makes, all worked out before the first. */
export interface DomainPlan {
  /** Recorded rows the props drop, which still exist. */
  readonly remove: ReadonlyArray<ComposeDomain>;
  /** Recorded rows that must route another tuple or service, or be enabled again. */
  readonly update: ReadonlyArray<readonly [string, ComposeDomain]>;
  readonly create: ReadonlyArray<readonly [string, DesiredDomain]>;
  /** Recorded rows that already hold their route. */
  readonly keep: Readonly<Record<string, ComposeDomain>>;
}

/** The value under `key`, never one a plain object inherits, as `constructor` is. */
const own = <A>(record: Readonly<Record<string, A>>, key: string): A | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/**
 * Plan the domain writes, or fail with {@link ComposeUnmanagedDomain} when
 * the Compose has a row state does not record: a deploy would publish it.
 * A recorded row that is gone is made again.
 */
export const planDomains = (
  composeId: string,
  declared: Readonly<Record<string, DesiredDomain>>,
  recorded: Readonly<Record<string, ComposeDomain>>,
  rows: ReadonlyArray<DomainApi.ComposeDomainRow>,
): Effect.Effect<DomainPlan, ComposeUnmanagedDomain> => {
  const ids = new Set(Object.values(recorded).map((domain) => domain.domainId));
  const unmanaged = rows.filter((row) => !ids.has(row.domainId)).map((row) => row.domainId);
  if (unmanaged.length > 0) {
    return Effect.fail(new ComposeUnmanagedDomain({ composeId, domainIds: unmanaged }));
  }
  const remove: Array<ComposeDomain> = [];
  const update: Array<readonly [string, ComposeDomain]> = [];
  const create: Array<readonly [string, DesiredDomain]> = [];
  const keep: Record<string, ComposeDomain> = {};
  for (const [key, domain] of Object.entries(recorded)) {
    const row = rows.find((item) => item.domainId === domain.domainId);
    const wanted = own(declared, key);
    if (wanted === undefined) {
      if (row !== undefined) remove.push(domain);
    } else if (row === undefined) {
      create.push([key, wanted]);
    } else {
      const next = { ...wanted, domainId: row.domainId, uniqueConfigKey: row.uniqueConfigKey };
      if (holds(row, wanted)) keep[key] = next;
      else update.push([key, next]);
    }
  }
  for (const [key, wanted] of Object.entries(declared)) {
    if (!Object.hasOwn(recorded, key)) create.push([key, wanted]);
  }
  return Effect.succeed({ remove, update, create, keep });
};

const routesOf = (domains: Readonly<Record<string, ComposeDomain>>): ReadonlyArray<ComposeRoute> =>
  Object.values(domains).map((domain) => ({
    service: domain.service,
    uniqueConfigKey: domain.uniqueConfigKey,
    host: domain.host,
    path: domain.path,
    port: domain.port,
    https: domain.https,
    certificateType: domain.certificateType,
  }));

const sameRecord = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([key, value]) => b[key] === value);

const hasRevisions = (model: ComposeModel, revisions: Readonly<Record<string, string>>) =>
  model.services.every((service) => revisions[service.name] !== undefined);

/** The env text the props last applied differs from the declared one, or there was none. */
const envChanged = Effect.fn(function* (
  env: PreparedEnv | undefined,
  olds: ComposeProps | undefined,
) {
  if (env === undefined) return false;
  const previous = olds?.env === undefined ? undefined : yield* prepareEnv(olds.env);
  return previous === undefined || Redacted.value(previous.text) !== Redacted.value(env.text);
});

/** The model of the file the last successful reconcile applied, if it still parses. */
const previousModel = (olds: ComposeProps | undefined) =>
  olds === undefined
    ? Effect.undefined
    : parseComposeFile(olds.composeFile).pipe(Effect.orElseSucceed(() => undefined));

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/**
 * The `appName` this resource sends to `compose.create`. Dokploy adds `-`
 * and six characters.
 */
const appNameBase = Effect.fn(function* (id: string, instanceId: string) {
  const name = yield* createPhysicalName({ id, instanceId, lowercase: true, maxLength: 48 });
  return name.replaceAll(/[^a-z0-9-]/g, "-");
});

/**
 * The `-` and six characters Dokploy appends to the `appName` of a new
 * Compose (`buildAppName`, `P/db/schema/utils.ts:86-91`, with
 * `generatePassword`, `P/templates/index.ts:59-69`, Dokploy v0.31.4).
 */
const GENERATED_SUFFIX = /-[a-z0-9]{6}$/;

/** Whether `appName` is `base` with the six characters Dokploy appends. */
const matchesBase = (appName: string, base: string) =>
  appName.length === base.length + 7 &&
  appName.startsWith(`${base}-`) &&
  GENERATED_SUFFIX.test(appName);

const findCompose = (composeId: string) =>
  ComposeApi.one(composeId).pipe(
    Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.undefined),
  );

const environmentComposes = (environmentId: string) =>
  EnvironmentApi.composes(environmentId).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
  );

const readLive = (composeId: string) =>
  Effect.flatMap(findCompose(composeId), (live) =>
    live === undefined
      ? Effect.fail(new ObjectGone({ object: "compose", id: composeId, replaceable: true }))
      : Effect.succeed(live),
  );

/**
 * `deployCompose` calls `loginOrganizationRegistries`, even for images that
 * need no login. Check all destinations before writing and again before
 * queueing: Dokploy reads the registry rows when the job runs.
 */
const checkRemoteRegistries = Effect.fn(function* (serverId: string) {
  for (const { registryId, registryUrl } of yield* RegistryApi.all()) {
    if (registryUrl === "") continue; // Docker Hub
    // Dokploy accepts only host[:port]. Do not interpret a legacy URL
    // with a scheme, path or credentials as a public registry host.
    const host = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::\d{1,5})?$/i.test(registryUrl)
      ? hostOf(registryUrl)
      : undefined;
    if (host === undefined || hostRelative(host)) {
      return yield* new ComposeRemoteCredentialRefused({ serverId, registryId });
    }
  }
});

/** Fail unless Swarm lists exactly one node, the one whose Docker the provider reads. */
const checkSingleNode = Effect.fn(function* (
  composeId: string | undefined,
  placement: DockerApi.Placement,
) {
  const nodes = yield* DockerApi.nodes(placement);
  if (nodes?.length !== 1) {
    return yield* new ComposeSingleNodeRequired({ composeId, nodes: nodes?.length });
  }
});

/**
 * Fail unless Docker's listing of every container where the Compose runs
 * shows that Docker was read, as destroy needs to show its containers
 * gone: on the Dokploy server it holds the panel's own container, on a
 * server it holds `dokploy-traefik`, read between two reads of the
 * server's Swarm node ({@link DockerApi.listingWitnessed}).
 */
const checkDockerWitness = Effect.fn(function* (placement: DockerApi.Placement) {
  if (placement._tag === "Local") {
    const everything = yield* DockerApi.serverContainers(DockerApi.LOCAL);
    if (!everything.some(DockerApi.isDokployContainer)) {
      return yield* new ComposePanelContainerMissing({});
    }
    return;
  }
  const everything = yield* DockerApi.bracketed(placement, DockerApi.serverContainers(placement));
  if (everything === undefined || !DockerApi.listingWitnessed(placement, everything)) {
    return yield* new ComposePanelContainerMissing({ serverId: placement.serverId });
  }
});

/** The attributes of a Compose this resource made and has not deployed or verified yet. */
const fresh = (
  entry: { readonly composeId: string; readonly appName: string; readonly name: string },
  environmentId: string,
  stamp: TargetStamp,
  where: Pick<ComposeAttributes, "serverId" | "nodeId"> = {},
): ComposeAttributes => ({
  composeId: entry.composeId,
  appName: entry.appName,
  name: entry.name,
  environmentId,
  ...where,
  target: stamp,
  services: [],
  volumes: [],
  revisions: {},
  domains: {},
  rolloutPending: true,
});

/**
 * What state records before a create is sent to a remote server: the
 * server and the Swarm node checked for it. A create whose answer is lost
 * is recovered only there, and only while that node runs the server.
 */
interface CreateIntent {
  readonly serverId: string;
  readonly nodeId: string;
}

/** The {@link CreateIntent} state records for the generation `instanceId` at `fqn`, or `undefined`. */
const recordedIntent = Effect.fn(function* (fqn: string, instanceId: string) {
  const intent = (yield* createIntent(fqn, TYPE, instanceId)) as Partial<CreateIntent> | undefined;
  return typeof intent?.serverId === "string" && typeof intent.nodeId === "string"
    ? { serverId: intent.serverId, nodeId: intent.nodeId }
    : undefined;
});

/**
 * The Compose an interrupted create of this resource made: in the
 * environment, with an `appName` that is this resource's base plus
 * Dokploy's six characters, and a description that is empty or exactly
 * this resource's marker. Without a {@link CreateIntent} it must also have
 * the intended name. With one, the name may have changed since, and a row
 * with that `appName` and another description fails with
 * {@link ComposeOwnershipChanged} rather than read as absent. It must run on the server
 * the create was sent for, the Dokploy server when `serverId` is left
 * out: one found elsewhere fails with {@link ComposeNotOnServer}, so it is
 * neither managed nor taken as a reason to create another. One on a
 * server needs the {@link CreateIntent} state recorded before the create,
 * or fails with {@link ComposeCreateUnrecorded}.
 */
const findInterrupted = Effect.fn(function* (input: {
  readonly id: string;
  readonly instanceId: string;
  readonly environmentId: unknown;
  readonly serverId: unknown;
  readonly name: string | undefined;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
  readonly intent: CreateIntent | undefined;
}) {
  if (typeof input.environmentId !== "string") return undefined;
  if (input.serverId !== undefined && typeof input.serverId !== "string") return undefined;
  const base = yield* appNameBase(input.id, input.instanceId);
  const name = input.name ?? base;
  const ours = (entry: { readonly composeId: string; readonly description: string | null }) =>
    entry.description === null ||
    entry.description === "" ||
    entry.description === workloadMarker(input.owner, "created", entry.composeId);
  const generated = (yield* environmentComposes(input.environmentId)).filter((entry) =>
    matchesBase(entry.appName, base),
  );
  // With an intent recorded, the generated `appName`, whose base is this
  // generation's own, finds the create whatever its display name became.
  // One with that name and another description is not taken for absent,
  // which would let destroy drop the intent while the row stays.
  if (input.intent !== undefined) {
    const foreign = generated.find((entry) => !ours(entry));
    if (foreign !== undefined) {
      return yield* new ComposeOwnershipChanged({
        composeId: foreign.composeId,
        reason: "description",
      });
    }
  }
  const owned = generated.filter(
    (entry) => (input.intent !== undefined || entry.name === name) && ours(entry),
  );
  if (owned.length > 1) {
    return yield* new ComposeOwnershipAmbiguous({
      composeIds: owned.map((entry) => entry.composeId),
    });
  }
  const [entry] = owned;
  if (entry === undefined) return undefined;
  // The environment's list does not show where a Compose runs.
  const live = yield* findCompose(entry.composeId);
  if (live === undefined) return undefined;
  const { intent } = input;
  if (intent !== undefined) yield* onServer(live, intent.serverId);
  yield* onServer(live, input.serverId ?? null);
  if (live.serverId !== null && intent === undefined) {
    return yield* new ComposeCreateUnrecorded({
      composeId: live.composeId,
      serverId: live.serverId,
    });
  }
  const marked = entry.description !== null && entry.description !== "";
  return {
    ...fresh(
      entry,
      input.environmentId,
      input.stamp,
      intent === undefined ? {} : { serverId: intent.serverId, nodeId: intent.nodeId },
    ),
    ...(marked ? { markerValue: entry.description! } : {}),
  } satisfies ComposeAttributes;
});

interface Converge {
  readonly fqn: string;
  readonly instanceId: string;
  readonly news: ComposeProps;
  readonly olds: ComposeProps | undefined;
  readonly current: ComposeAttributes;
  readonly desired: DesiredCompose;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
}

/**
 * Bring the Compose to the props under its lock: drain earlier deploys,
 * check the row, plan every write, write the file, env and domains, then
 * deploy and verify.
 */
const converge = Effect.fn(function* (input: Converge) {
  const { current, desired, news, owner, stamp } = input;
  const { composeId } = current;
  const target = yield* Target;
  const checkpoint = (book: ComposeAttributes) =>
    checkpointAttempt(input.fqn, TYPE, input.instanceId, book);

  yield* readLive(composeId);
  // Earlier deploys finish before anything is written, so none of them
  // reads a half-written file or passes for this deploy.
  const drained = yield* drainCompose(dokployComposeReads, {
    composeId,
    queueTimeout: desired.queueTimeout,
  });
  const live = yield* readLive(composeId);
  yield* checkPlacement(live, news.environmentId, stamp);
  const serverId = news.serverId ?? null;
  yield* onServer(live, serverId);
  yield* checkRow(live, desired.env !== undefined);

  // The description is the ownership witness. Only a Compose this resource
  // just created, or found after an interrupted create, has no recorded
  // value; its description is then empty or already this resource's.
  const expected = workloadMarker(owner, "created", composeId);
  const witnessed =
    current.markerValue === undefined
      ? live.description === null || live.description === "" || live.description === expected
      : current.markerValue === expected && live.description === expected;
  if (!witnessed) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
  }

  // Everything is planned before the first write.
  const rows = yield* DomainApi.byComposeId(composeId);
  const plan = yield* planDomains(composeId, desired.domains, current.domains, rows);
  // A recorded row that already holds its declared route, as after an
  // update whose answer or checkpoint was lost, is recorded with that
  // route. The containers serve it only once a deploy has run.
  const recordedDomains = { ...current.domains, ...plan.keep };
  const routesChanged = Object.entries(plan.keep).some(
    ([key, domain]) => !sameRoute(current.domains[key]!, domain),
  );
  const env = desired.env;
  const writesEnv = env !== undefined && (!sameText(live.env, env.text) || !live.createEnvFile);
  const pending = current.pendingRevisions;
  // An unfinished rollout's revisions stand while the row holds exactly the
  // file they were rendered into for this declaration, and the env stays.
  const resumes =
    pending !== undefined &&
    !writesEnv &&
    hasRevisions(desired.model, pending) &&
    sameText(
      live.composeFile,
      renderComposeFile(desired.model, { marker: expected, revisions: pending }),
    );
  // Any env change gives every service a new revision: which services read
  // which variable cannot be told.
  const rotateAll = writesEnv || (yield* envChanged(env, input.olds));
  const revisions = resumes
    ? pending
    : nextRevisions({
        previous: yield* previousModel(input.olds),
        next: desired.model,
        revisions: current.revisions,
        ...(rotateAll ? { rotate: "all" as const } : {}),
      });
  const file = renderComposeFile(desired.model, { marker: expected, revisions });
  const name = news.name ?? current.name;
  const writesFile = !sameText(live.composeFile, file);
  const writesDomains = plan.remove.length + plan.update.length + plan.create.length > 0;
  const deploying =
    current.rolloutPending === true ||
    writesFile ||
    writesEnv ||
    writesDomains ||
    routesChanged ||
    !sameRecord(revisions, current.revisions);
  const update = {
    ...(live.description === expected ? {} : { description: expected }),
    ...(live.name === name ? {} : { name }),
    ...(writesFile ? { composeFile: file } : {}),
    ...(live.autoDeploy === false ? {} : { autoDeploy: false }),
  };
  const writes = Object.keys(update).length > 0 || writesEnv || writesDomains;
  const services = desired.model.services.map((service) => service.name);
  // State records the marker the row holds now; a new one only once the
  // row is seen to hold it.
  let book: ComposeAttributes = {
    ...current,
    domains: recordedDomains,
    name: live.name,
    markerValue: live.description === expected ? expected : undefined,
  };
  if (!writes && !deploying) return book;
  // A volume backup that stays enabled must still find its volume once
  // the file is saved and rolled out.
  if (writesFile || deploying) yield* checkVolumeBackups(composeId, live.appName, desired.model);

  // Every Docker read goes where the Compose runs. On a server that is
  // the machine whose node was checked before the create, and every proof
  // and poll there runs between two reads of that node.
  const placement = yield* placementOf(live, serverId, current.nodeId);
  if (placement._tag === "Local") yield* checkSingleNode(composeId, placement);
  const reads = placedComposeReads(placement);
  book = { ...book, ...placed(placement) };
  yield* target.assertWritable;
  const identity = { composeId, appName: live.appName, marker: expected };
  // Every container in the project must be this Compose's, or shown
  // absent, before anything is written.
  if (deploying) {
    if (placement._tag === "Server") yield* checkRemoteRegistries(placement.serverId);
    const containers = yield* projectInventory(reads, {
      ...identity,
      neverDeployed: current.neverDeployed === true,
      withheld: "deploy",
    });
    // Dokploy empties the project's files at every deploy, so the file as
    // it is and the containers' mounts must keep nothing there.
    yield* checkProjectFiles(live, containers, "deploy");
    // Docker Compose makes the file's named volumes at the deploy, which
    // may then fail, so their names are in state before it is sent.
    const attempted = volumeNames(desired.model, live.appName);
    book = {
      ...book,
      rolloutPending: true,
      pendingRevisions: revisions,
      pendingVolumes: unconfirmed(
        [...(current.pendingVolumes ?? []), ...attempted],
        current.volumes,
      ),
    };
    yield* checkpoint(book);
  }

  // Every write goes out only on a row read right before it that passes
  // every check the first read passed: the witness, the environment and
  // organization, the server, a row this provider supports and, on a
  // server, the recorded node. Dokploy moves a Compose to another
  // environment under the same id (`R/compose.ts:791-808`, Dokploy
  // v0.31.4), and an env written there would land in that project.
  let witness = live.description ?? "";
  const guard = Effect.gen(function* () {
    const row = yield* readLive(composeId);
    if ((row.description ?? "") !== witness) {
      return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
    }
    yield* checkPlacement(row, news.environmentId, stamp);
    yield* onServer(row, serverId);
    yield* checkRow(row, desired.env !== undefined);
    if (placement._tag === "Server") {
      yield* serverPlacement(placement.serverId, placement.nodeId);
    }
    return row;
  });
  if (Object.keys(update).length > 0) {
    yield* guard;
    yield* ComposeApi.update({ composeId, ...update });
    witness = expected;
    yield* guard;
    book = { ...book, name, markerValue: expected };
    yield* checkpoint(book);
  }
  if (writesEnv && env !== undefined) {
    yield* guard;
    yield* ComposeApi.saveEnvironment({ composeId, env: env.text, createEnvFile: true });
  }

  let domains: Record<string, ComposeDomain> = { ...recordedDomains };
  const record = (next: Record<string, ComposeDomain>) => {
    domains = next;
    book = { ...book, domains };
    return checkpoint(book);
  };
  for (const domain of plan.remove) {
    yield* guard;
    yield* DomainApi.remove(domain.domainId).pipe(
      Effect.catchTag("Dokploy.DomainNotFound", () => Effect.void),
    );
    yield* record(
      Object.fromEntries(
        Object.entries(domains).filter(([, item]) => item.domainId !== domain.domainId),
      ),
    );
  }
  for (const [key, domain] of plan.update) {
    yield* guard;
    yield* DomainApi.updateForCompose({ ...domain, serviceName: domain.service });
    yield* record({ ...domains, [key]: domain });
  }
  for (const [key, domain] of plan.create) {
    yield* guard;
    const row = yield* DomainApi.createForCompose({
      ...domain,
      composeId,
      serviceName: domain.service,
    });
    yield* record({
      ...domains,
      [key]: { ...domain, domainId: row.domainId, uniqueConfigKey: row.uniqueConfigKey },
    });
  }
  // Keys the props dropped whose row was already gone.
  yield* record(
    Object.fromEntries(
      Object.entries(domains).filter(([key]) => Object.hasOwn(desired.domains, key)),
    ),
  );

  const volumes = volumeNames(desired.model, live.appName);
  if (!deploying) return { ...book, services, volumes };

  const intent: Intent = {
    marker: expected,
    environmentId: news.environmentId,
    serverId,
    stamp,
    file,
    env: env?.text ?? live.env,
    domains,
  };
  const checkNow = (at: ComposeConfigChanged["at"]) =>
    Effect.gen(function* () {
      if (at === "send" && placement._tag === "Server") {
        yield* checkRemoteRegistries(placement.serverId);
        yield* serverPlacement(placement.serverId, placement.nodeId);
      }
      const row = yield* readLive(composeId);
      const domainRows = yield* DomainApi.byComposeId(composeId);
      yield* checkIntent(row, domainRows, intent, at);
    });
  // Once the deploy is about to be sent, state no longer says there was none.
  const sending =
    book.neverDeployed === true
      ? Effect.suspend(() => {
          book = { ...book, neverDeployed: undefined };
          return checkpoint(book);
        })
      : Effect.void;
  const deployed = yield* rolloutCompose(reads, drained, {
    ...identity,
    logicalId: input.fqn,
    services: desired.model.services.map((service) => ({
      name: service.name,
      replicas: service.replicas,
      revision: revisions[service.name]!,
    })),
    routes: routesOf(domains),
    neverDeployed: book.neverDeployed === true,
    timeout: desired.timeout,
    settle: desired.settle,
    afterBaseline: Effect.andThen(checkNow("send"), sending),
  });
  yield* checkNow("success");
  return {
    ...book,
    services,
    volumes,
    revisions,
    pendingRevisions: undefined,
    // A volume an earlier file declared stays in Docker when this one drops it.
    pendingVolumes: unconfirmed([...(book.pendingVolumes ?? []), ...current.volumes], volumes),
    rolloutPending: undefined,
    neverDeployed: undefined,
    deploymentId: deployed.deploymentId,
    containers: deployed.containers,
  } satisfies ComposeAttributes;
});

/** How long destroy waits for a deleted Compose's containers to be shown gone, reads included. */
const CONTAINERS_GONE_WITHIN = Duration.seconds(30);

/**
 * Wait until the containers of a deleted Compose are shown gone, or fail
 * with {@link ComposeContainersLeft} once {@link CONTAINERS_GONE_WITHIN}
 * has passed on the clock, however long each read takes. Gone needs
 * {@link projectAbsence}: no container carries the project's label, found
 * by inspecting every container when the project's listing is empty, and
 * none has an id state records, from a listing of every container that
 * shows Docker was read ({@link DockerApi.listingWitnessed}). On a server
 * each read runs between two reads of the recorded Swarm node
 * ({@link DockerApi.bracketed}): Dokploy answers every Docker read of a
 * server it cannot reach as empty, and its delete answers even then
 * (`remote/main/compose.delete.ssh-cut.json`), so a read not shown to come
 * from that node never counts.
 */
const awaitContainersGone = Effect.fn(function* (
  output: ComposeAttributes,
  placement: DockerApi.Placement,
) {
  const { composeId, appName } = output;
  const input = {
    composeId,
    appName,
    marker: output.markerValue ?? "",
    recorded: Object.values(output.containers ?? {}).flat(),
  };
  const reads = placedComposeReads(placement);
  let last: ProjectAbsence = { _tag: "Unproven" };
  const poll = Effect.gen(function* () {
    while (true) {
      last = yield* projectAbsence(reads, input);
      if (last._tag === "Gone") return;
      yield* Effect.sleep(Duration.seconds(1));
    }
  });
  if (Option.isSome(yield* Effect.timeoutOption(poll, CONTAINERS_GONE_WITHIN))) return;
  const left = last as ProjectAbsence;
  return yield* new ComposeContainersLeft({
    composeId,
    appName,
    survivors: left._tag === "Left" ? left.survivors : [],
    ambiguous: left._tag === "Left" ? left.ambiguous : [],
    ...placed(placement),
  });
});

/**
 * {@link awaitContainersGone} for a Compose whose row was gone before this
 * destroy could delete it, as after a delete in the dashboard, with a
 * warning first. A deploy job Dokploy was already running for it can still
 * start containers once they are shown gone here: deleting a Compose drops
 * only its waiting jobs (`cleanQueuesByCompose`, `R/compose.ts:265-267` and
 * `apps/dokploy/server/queues/queueSetup.ts:108-115`, Dokploy v0.31.4), and
 * the queue lists no job whose Compose is gone (`R/deployment.ts:136-145`),
 * so nothing shows one still runs.
 */
const awaitMissingRowGone = (output: ComposeAttributes, placement: DockerApi.Placement) => {
  const where =
    placement._tag === "Server"
      ? `server ${placement.serverId}, Swarm node ${placement.nodeId}`
      : "the Dokploy server";
  return Effect.andThen(
    Effect.logWarning(
      `Dokploy Compose ${output.composeId} was gone before destroy deleted it, so its project ${output.appName} is only shown gone on ${where} as it is now. A deploy of it that Dokploy was already running, as one started in the dashboard before the delete there, can still start its containers afterwards: Dokploy v0.31.4 cancels only waiting deploys when it deletes a Compose and lists no deploy of one that is gone. Once such a deploy has ended, check ${where} with docker ps -a --filter label=com.docker.compose.project=${output.appName}.`,
    ),
    awaitContainersGone(output, placement),
  );
};

/**
 * Fail unless Dokploy's delete of the row takes down the project destroy
 * checks: the row runs where state records it, is a `docker-compose`
 * project, and on a server takes its file from the row and keeps the
 * project name state recorded.
 */
const checkDeletable = Effect.fn(function* (
  live: ComposeApi.ComposeDetail,
  output: ComposeAttributes,
  serverId: string | null,
) {
  const { composeId } = live;
  yield* onServer(live, serverId);
  if (live.composeType !== "docker-compose") {
    return yield* new ComposeUnsupported({ composeId, field: "composeType" });
  }
  if (serverId === null) return;
  // A Compose on a server deploys its file from the row only when its
  // source is `raw`: one from Git deploys the file of its checkout
  // (`P/utils/docker/domain.ts:281-291`, Dokploy v0.31.4), which the
  // checks of the row's file say nothing about.
  if (live.sourceType !== "raw") {
    return yield* new ComposeUnsupported({ composeId, field: "sourceType" });
  }
  // Dokploy's delete of a Compose on a server also runs
  // `rm -rf /etc/dokploy/compose/<appName>` on the Dokploy server
  // itself: `R/compose.ts:272` calls `removeComposeDirectory`
  // (`P/utils/filesystem/directory.ts:66-80`) without the server's id,
  // Dokploy v0.31.4. The provider relies on neither that removal nor
  // the one on the server (`P/services/compose.ts:442-470`). Dokploy's
  // create paths give every name a random suffix and `updateCompose`
  // never writes it (`P/services/compose.ts:216`), but the table keeps
  // it neither unique nor clear of `..` (`P/db/schema/compose.ts:51-53`,
  // `APP_NAME_REGEX` in `P/db/schema/utils.ts:39`). So the delete goes
  // out only while the row holds the project name state recorded, with
  // that suffix, and a row made any other way is never sent.
  if (live.appName !== output.appName || !GENERATED_SUFFIX.test(live.appName)) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "appName" });
  }
});

/**
 * Fail unless `final`, the row read right before the delete, still holds
 * what destroy checked on `checked`: the marker, the environment and
 * organization, the server, the project name and type, and the file and
 * file mounts whose safety was shown.
 */
const checkUnchanged = Effect.fn(function* (
  checked: ComposeApi.ComposeDetail,
  final: ComposeApi.ComposeDetail,
  output: ComposeAttributes,
  serverId: string | null,
) {
  const { composeId } = final;
  if (final.description !== checked.description) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
  }
  yield* checkPlacement(final, output.environmentId, output.target);
  yield* checkDeletable(final, output, serverId);
  if (final.appName !== checked.appName) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "appName" });
  }
  if (
    !sameText(final.composeFile, checked.composeFile) ||
    final.mountCount !== checked.mountCount
  ) {
    return yield* new ComposeProjectFilesAtRisk({
      composeId,
      withheld: "delete",
      reason: "changed",
      containerIds: [],
    });
  }
});

/**
 * The attributes of each earlier generation of a Compose on a server that
 * a replacement of the resource at `fqn` still records, newest first:
 * the generations the engine replaces and deletes, or keeps under
 * `RemovalPolicy.retain()`.
 */
const replacedGenerations = Effect.fn(function* (fqn: string) {
  const row = yield* stateRow(fqn, TYPE);
  const found: Array<ComposeAttributes> = [];
  const replacing = (state: unknown) =>
    isRecord(state) && (state.status === "replacing" || state.status === "replaced");
  let old: unknown = replacing(row) ? (row as unknown as { old: unknown }).old : undefined;
  while (isRecord(old)) {
    const attr = old.attr as Partial<ComposeAttributes> | undefined;
    if (
      isRecord(attr) &&
      typeof attr.composeId === "string" &&
      typeof attr.appName === "string" &&
      typeof attr.serverId === "string"
    ) {
      found.push(attr as ComposeAttributes);
    }
    old = replacing(old) ? old.old : undefined;
  }
  return found;
});

/**
 * Where a Compose this stack recorded on a server is shown gone after its
 * delete: the server and node state records. Nothing is deleted there.
 */
const recordedPlacement = Effect.fn(function* (output: ComposeAttributes) {
  if (output.serverId === undefined) return DockerApi.LOCAL;
  return output.nodeId === undefined
    ? yield* serverPlacement(output.serverId, undefined)
    : (DockerApi.onServer(output.serverId, output.nodeId) as ServerPlacement);
});

const isWithin = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/**
 * Whether a bind of `source` reaches into `root`: it lies inside it, or
 * is the root or a directory above it.
 */
const overlaps = (source: string, root: string) => {
  const path = posix.normalize(source).replace(/(.)\/+$/, "$1");
  return isWithin(path, root) || isWithin(root, path);
};

/**
 * Fail unless emptying or deleting the project directory loses nothing
 * this provider did not write there: the live file must be one it could have written
 * (or empty, before the first write), the row must have no file mounts,
 * and no container may bind a path in the directory.
 */
export const checkProjectFiles = Effect.fn(function* (
  live: ComposeApi.ComposeDetail,
  containers: ReadonlyArray<DockerApi.Container>,
  withheld: ComposeProjectFilesAtRisk["withheld"],
) {
  const refuse = (
    reason: ComposeProjectFilesAtRisk["reason"],
    containerIds: ReadonlyArray<string> = [],
  ) => new ComposeProjectFilesAtRisk({ composeId: live.composeId, withheld, reason, containerIds });
  if (live.mountCount > 0) return yield* refuse("mounts");
  if (Redacted.value(live.composeFile) !== "") {
    const parsed = yield* Effect.result(parseRenderedFile(live.composeFile));
    if (parsed._tag === "Failure") return yield* refuse("file");
  }
  const root = `${PROJECTS_ROOT}/${live.appName}`;
  const binding = containers.filter((container) =>
    container.mounts.some(
      (mount) =>
        mount.type === "bind" && mount.source !== undefined && overlaps(mount.source, root),
    ),
  );
  if (binding.length > 0) {
    return yield* refuse(
      "bind",
      binding.map((container) => container.id.slice(0, 12)),
    );
  }
});

/**
 * Fail with {@link ComposeHasDependents} when the Compose has rows that go
 * with its delete and are not `owned`, the ids of domains made with it:
 * schedules, volume backups and patches, read now, and the backups and
 * domains `live`, the row read last, holds, with the domains listed now.
 * Dokploy deletes them with the row without stopping their jobs (the
 * `onDelete: "cascade"` of `P/db/schema/backups.ts:57-62`, Dokploy
 * v0.31.4). A destroy checks before the containers are read and again on
 * the row read right before the delete; a test fixture's cleanup does the
 * same.
 */
export const checkDependents = Effect.fn(function* (
  live: ComposeApi.ComposeDetail,
  owned: ReadonlyArray<string>,
  nuke: boolean,
) {
  const { composeId } = live;
  const mine = new Set(owned);
  const scheduleIds = yield* ScheduleApi.idsOf("compose", composeId);
  const volumeBackupIds = yield* ComposeApi.volumeBackupIds(composeId);
  const patchIds = yield* ComposeApi.patchIds(composeId);
  const listed = (yield* DomainApi.byComposeId(composeId)).map((row) => row.domainId);
  const domainIds = [...new Set([...live.domainIds, ...listed])].filter(
    (domainId) => !mine.has(domainId),
  );
  const dependents = {
    scheduleIds,
    backupIds: live.backupIds,
    volumeBackupIds,
    patchIds,
    domainIds,
  };
  if (Object.values(dependents).some((ids) => ids.length > 0)) {
    return yield* new ComposeHasDependents({ composeId, ...dependents, nuke });
  }
});

/**
 * Fail with {@link ComposeVolumeBackupsAtRisk} unless, in `model`, the
 * service of each enabled volume backup of the Compose, made by this
 * provider or in the dashboard, still mounts the Docker volume it tars,
 * whatever kind of volume that is.
 */
const checkVolumeBackups = Effect.fn(function* (
  composeId: string,
  appName: string,
  model: ComposeModel,
) {
  const kept = (row: VolumeBackupApi.ListedVolumeBackup) =>
    mountedVolumeNames(model, appName, row.serviceName ?? "").includes(row.volumeName);
  const volumeBackupIds = (yield* VolumeBackupApi.list("compose", composeId))
    .filter((row) => row.enabled === true && !kept(row))
    .map((row) => row.volumeBackupId);
  if (volumeBackupIds.length > 0) {
    return yield* new ComposeVolumeBackupsAtRisk({ composeId, volumeBackupIds });
  }
});

/**
 * Whether the Compose exists, with a reported absence confirmed by its
 * environment's list. One that exists must run where `serverId` says, the
 * Dokploy server for `null` ({@link ComposeNotOnServer}).
 */
const composeExists = (
  target: TargetStamp,
  composeId: string,
  environmentId: string,
  serverId: string | null,
) =>
  confirmedExists(
    "compose",
    target,
    composeId,
    Effect.flatMap(findCompose(composeId), (live) =>
      live === undefined ? Effect.succeed(false) : Effect.as(onServer(live, serverId), true),
    ),
    Effect.map(environmentComposes(environmentId), (entries) =>
      entries.some((entry) => entry.composeId === composeId),
    ),
  );

/**
 * Fail unless a gone Compose may be made again. A new one gets a new
 * project name and so new, empty volumes, so it is refused while state
 * records named volumes, or the file declares some or is not known yet.
 */
const checkReplaceable = Effect.fn(function* (output: ComposeAttributes, props: unknown) {
  const refuse = (reason: ComposeReplacementRefused["reason"]) =>
    new ComposeReplacementRefused({ composeId: output.composeId, reason });
  if (output.volumes.length + (output.pendingVolumes?.length ?? 0) > 0) {
    return yield* refuse("gone-with-volumes");
  }
  const file = (props as Partial<ComposeProps> | undefined)?.composeFile;
  if (file === undefined || !isResolved(file)) return yield* refuse("gone-file-unknown");
  const model = yield* parseComposeFile(file);
  if (volumeNames(model, output.appName).length > 0) return yield* refuse("gone-with-volumes");
});

/**
 * Fail with {@link ComposeNodeChanged} unless the server of a Compose that
 * state records on one still reports the recorded Swarm node. A plan that
 * finds nothing to change, or a Compose to make again, would otherwise
 * read only Dokploy's rows, which say nothing of the machine. A Compose on
 * the Dokploy server reads nothing here.
 */
const checkRecordedNode = Effect.fn(function* (output: ComposeAttributes) {
  const { serverId, nodeId } = output;
  if (serverId === undefined || nodeId === undefined) return;
  const placement = yield* serverPlacement(serverId, undefined);
  if (placement.nodeId !== nodeId) {
    return yield* new ComposeNodeChanged({
      composeId: output.composeId,
      serverId,
      recordedNodeId: nodeId,
      nodeId: placement.nodeId,
      withheld: "plan",
    });
  }
});

/** Whether the live row and domains differ from what the props would write. */
const drifted = Effect.fn(function* (
  output: ComposeAttributes,
  olds: ComposeProps | undefined,
  news: ComposeProps,
  desired: DesiredCompose,
) {
  const live = yield* findCompose(output.composeId);
  if (live === undefined || output.markerValue === undefined) return true;
  if (!hasRevisions(desired.model, output.revisions)) return true;
  const file = renderComposeFile(desired.model, {
    marker: output.markerValue,
    revisions: output.revisions,
  });
  const env = desired.env;
  if (
    live.description !== output.markerValue ||
    live.serverId !== (output.serverId ?? null) ||
    live.name !== (news.name ?? output.name) ||
    live.autoDeploy !== false ||
    refusedField(live, false) !== undefined ||
    !sameText(live.composeFile, file) ||
    (env !== undefined && !sameText(live.env, env.text)) ||
    (yield* envChanged(env, olds))
  ) {
    return true;
  }
  const declared = Object.entries(desired.domains);
  const sameKeys =
    declared.length === Object.keys(output.domains).length &&
    declared.every(([key, domain]) => {
      const recorded = own(output.domains, key);
      return recorded !== undefined && sameRoute(recorded, domain);
    });
  if (!sameKeys) return true;
  return !sameDomainRows(yield* DomainApi.byComposeId(output.composeId), output.domains);
});

export const ComposeProvider = () =>
  Provider.succeed(Compose, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["composeId", "appName"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new ComposeRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ComposeTypeChanged);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      // A Compose never moves to another environment: a replacement would
      // delete the running one before the new one could be checked.
      const environmentId = (news as { readonly environmentId?: unknown }).environmentId;
      if (!isResolved(environmentId) || environmentId !== output.environmentId) {
        return yield* new ComposeReplacementRefused({
          composeId: output.composeId,
          reason: "environment",
        });
      }
      // Nor to or from a server, whose project a replacement would leave
      // running on the old machine. One whose server is not known yet is
      // refused too.
      const serverId = (news as { readonly serverId?: unknown }).serverId;
      if (!isResolved(serverId) || serverId !== output.serverId) {
        return yield* new ComposeReplacementRefused({
          composeId: output.composeId,
          reason: "server",
        });
      }
      // A file Dokploy would deploy otherwise than written fails before any
      // read of the Compose or its server.
      const desired = isResolved(news) ? yield* checkProps(news) : undefined;
      const file = (news as Partial<ComposeProps>).composeFile;
      const model =
        desired?.model ??
        (file !== undefined && isResolved(file) ? yield* parseComposeFile(file) : undefined);
      const exists = yield* composeExists(
        output.target,
        output.composeId,
        output.environmentId,
        output.serverId ?? null,
      );
      yield* checkRecordedNode(output);
      if (!exists) {
        yield* checkReplaceable(output, news);
        // Dokploy's delete of a Compose on a server can drop the row and
        // leave the project running when it cannot reach the server
        // (`remote/main/compose.delete.ssh-cut.json`). So a new one is made
        // only after the old generation's delete shows the old project gone
        // on the recorded node, never beside it.
        return output.serverId === undefined
          ? { action: "replace" as const }
          : { action: "replace" as const, deleteFirst: true };
      }
      // A rollout the volume backups refuse fails here, before the engine
      // records the Compose as updating, and again right before the write.
      if (desired !== undefined && isResolved(news)) {
        if (output.rolloutPending !== true && !(yield* drifted(output, olds, news, desired))) {
          return undefined;
        }
        yield* checkVolumeBackups(output.composeId, output.appName, desired.model);
        return { action: "update" as const };
      }
      if (model !== undefined) {
        yield* checkVolumeBackups(output.composeId, output.appName, model);
      }
      return output.rolloutPending === true ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ id, fqn, instanceId, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new ComposeRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ComposeTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        // Drift repair makes a resource read as gone again from its stored
        // props, without a diff, so the diff's refusals hold here too.
        const exists = yield* composeExists(
          output.target,
          output.composeId,
          output.environmentId,
          output.serverId ?? null,
        );
        yield* checkRecordedNode(output);
        if (!exists) {
          yield* checkReplaceable(output, olds);
          return undefined;
        }
        // A Compose moved in the dashboard is not recorded on its new server.
        const live = yield* onServer(yield* readLive(output.composeId), output.serverId ?? null);
        return { ...output, name: live.name };
      }
      if (olds === undefined) return undefined;
      const composeId = (olds as { readonly composeId?: unknown }).composeId;
      if (composeId !== undefined) {
        return yield* new ComposeUnsupported({
          composeId: typeof composeId === "string" ? composeId : undefined,
          field: "adoption",
        });
      }
      return yield* findInterrupted({
        id,
        instanceId,
        environmentId: olds.environmentId,
        serverId: olds.serverId,
        name: olds.name,
        owner: yield* currentOwner(fqn),
        stamp,
        intent: yield* recordedIntent(fqn, instanceId),
      });
    }),

    lookup: Effect.fn(function* ({ composeId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* findCompose(composeId);
      if (live === undefined) return undefined;
      if (live.environment.project.organizationId !== stamp.organizationId) {
        return yield* new ComposeOwnershipChanged({ composeId, reason: "organization" });
      }
      return {
        ...fresh(
          live,
          live.environmentId,
          stamp,
          live.serverId === null ? {} : { serverId: live.serverId },
        ),
        rolloutPending: undefined,
      };
    }),

    /**
     * Every Compose an Alchemy stack created on the target, from any stack
     * and stage: those whose description is a `created` marker naming the
     * Compose's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the origin
     * of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
      const listed = yield* Effect.forEach(environments, (environment) =>
        Effect.map(environmentComposes(environment.environmentId), (entries) =>
          entries.map((entry) => ({ entry, environmentId: environment.environmentId })),
        ),
      );
      const created = listed.flat().filter(({ entry }) => {
        const marker = entry.description === null ? undefined : decodeMarker(entry.description);
        return marker?.origin === "created" && marker.projectId === entry.composeId;
      });
      // The environment's list does not show where a Compose runs, and
      // delete reads a Compose on a server only there.
      const found = yield* Effect.forEach(created, ({ entry, environmentId }) =>
        Effect.map(findCompose(entry.composeId), (live) =>
          live === undefined
            ? []
            : [
                {
                  ...fresh(
                    entry,
                    environmentId,
                    stamp,
                    live.serverId === null ? {} : { serverId: live.serverId },
                  ),
                  rolloutPending: undefined,
                  markerValue: entry.description!,
                },
              ],
        ),
      );
      return found.flat();
    }),

    // Compose services go before the environments and projects that hold them.
    nuke: {
      dependsOn: [
        "Dokploy.Project",
        "Dokploy.Environment",
        "Dokploy.SshKey",
        "Dokploy.Certificate",
      ],
    },

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, session, ...given }) {
      const { olds, output } = yield* beginReconcile(
        fqn,
        TYPE,
        instanceId,
        given.olds,
        given.output,
      );
      yield* refuseRename(fqn, (formerFqns) => new ComposeRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ComposeTypeChanged);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* checkProps(news);
      if (output !== undefined && news.environmentId !== output.environmentId) {
        return yield* new ComposeReplacementRefused({
          composeId: output.composeId,
          reason: "environment",
        });
      }
      if (output !== undefined && news.serverId !== output.serverId) {
        return yield* new ComposeReplacementRefused({
          composeId: output.composeId,
          reason: "server",
        });
      }
      // The file joins networks on the Compose's own server only. Compose
      // names a network it makes after the project, `compose -p <appName>`:
      // the recorded one on an update, the generated base and Dokploy's
      // six characters on a create. Dokploy adds the project's default
      // network to each service a domain routes, and the deploy leaves
      // the Compose exactly the declared domains.
      const base = yield* appNameBase(id, instanceId);
      const isProject = (name: string) =>
        output === undefined ? matchesBase(name, base) : name === output.appName;
      yield* checkNetworkServers(
        `Compose ${fqn}`,
        networkReferences(
          desired.model,
          isProject,
          Object.values(desired.domains).map((domain) => domain.service),
        ),
        news.serverId ?? null,
      );
      const owner = yield* currentOwner(fqn);
      // Props that were unresolved during the plan skip `read`, so the
      // lookup for an interrupted create runs here too.
      let current =
        output ??
        (yield* findInterrupted({
          id,
          instanceId,
          environmentId: news.environmentId,
          serverId: news.serverId,
          name: news.name,
          owner,
          stamp,
          intent: yield* recordedIntent(fqn, instanceId),
        }));
      if (current === undefined) {
        // An earlier generation that ran on a server is replaced only on
        // that server. The engine resumes a replacement with the props of
        // the retry, so one declared without `serverId`, or with another,
        // after a refusal below would otherwise be made elsewhere while the
        // old project may still run (`remote/main/compose.delete.ssh-cut.json`).
        const generations = yield* replacedGenerations(fqn);
        for (const old of generations) {
          if (news.serverId !== old.serverId) {
            return yield* new ComposeReplacementRefused({
              composeId: old.composeId,
              reason: "server",
            });
          }
        }
        const placement =
          news.serverId === undefined
            ? DockerApi.LOCAL
            : yield* serverPlacement(news.serverId, undefined);
        if (placement._tag === "Local") yield* checkSingleNode(undefined, placement);
        yield* checkDockerWitness(placement);
        const base = yield* appNameBase(id, instanceId);
        // A create whose answer is lost may still have made the Compose.
        // State records the server and node checked above before the
        // create is sent, and a later process recovers it only there.
        const intent =
          placement._tag === "Server"
            ? { serverId: placement.serverId, nodeId: placement.nodeId }
            : undefined;
        if (intent !== undefined) {
          // Drift repair hands reconcile no output, but its row still
          // records the node the Compose ran on, which a create on another
          // machine would replace.
          const recorded = (yield* stateRow(fqn, TYPE))?.attr as
            | Partial<ComposeAttributes>
            | undefined;
          if (
            recorded?.serverId === intent.serverId &&
            typeof recorded.composeId === "string" &&
            typeof recorded.nodeId === "string" &&
            recorded.nodeId !== intent.nodeId
          ) {
            return yield* new ComposeNodeChanged({
              composeId: recorded.composeId,
              serverId: intent.serverId,
              recordedNodeId: recorded.nodeId,
              nodeId: intent.nodeId,
              withheld: "create",
            });
          }
        }
        // A replacement is made only once each earlier generation's project
        // is shown gone where state recorded it. The old generation's
        // delete shows that too, but the engine skips it for a retained
        // resource, and Dokploy may have dropped the row and left the
        // project running (`remote/main/compose.delete.ssh-cut.json`).
        for (const old of generations) {
          if (
            placement._tag === "Server" &&
            old.nodeId !== undefined &&
            old.nodeId !== placement.nodeId
          ) {
            return yield* new ComposeNodeChanged({
              composeId: old.composeId,
              serverId: placement.serverId,
              recordedNodeId: old.nodeId,
              nodeId: placement.nodeId,
              withheld: "create",
            });
          }
          yield* awaitContainersGone(old, yield* recordedPlacement(old));
        }
        yield* target.assertWritable;
        if (intent !== undefined) {
          yield* checkRemoteRegistries(intent.serverId);
          // An earlier attempt whose create found no row made nothing, so
          // its intent gives way to this one, on the machine the server
          // names now.
          const earlier = yield* recordedIntent(fqn, instanceId);
          if (!(yield* recordCreateIntent(fqn, TYPE, instanceId, intent))) {
            return yield* new ComposeRepairNeedsDeploy({ serverId: intent.serverId });
          }
          if (
            earlier !== undefined &&
            (earlier.serverId !== intent.serverId || earlier.nodeId !== intent.nodeId)
          ) {
            yield* session.note(
              `Replaced an earlier create intent for server ${earlier.serverId} with node ${earlier.nodeId}: no Compose of it was found, so the create goes to server ${intent.serverId} with node ${intent.nodeId}.`,
            );
          }
        }
        const createdId = yield* ComposeApi.create({
          name: news.name ?? base,
          appName: base,
          environmentId: news.environmentId,
          ...(news.serverId === undefined ? {} : { serverId: news.serverId }),
        }).pipe(
          Effect.map((created) => created.composeId),
          Effect.catchIf(
            (error) => intent !== undefined && outcomeUnknown(error),
            (lost) =>
              Effect.flatMap(
                findInterrupted({
                  id,
                  instanceId,
                  environmentId: news.environmentId,
                  serverId: news.serverId,
                  name: news.name,
                  owner,
                  stamp,
                  intent,
                }),
                (found) =>
                  found === undefined ? Effect.fail(lost) : Effect.succeed(found.composeId),
              ),
          ),
        );
        // State records the row only once it is where the create was sent.
        const live = yield* readLive(createdId);
        yield* checkPlacement(live, news.environmentId, stamp);
        yield* onServer(live, news.serverId ?? null);
        current = {
          ...fresh(live, news.environmentId, stamp, placed(placement)),
          name: news.name ?? base,
          neverDeployed: true,
        };
        yield* checkpointAttempt(fqn, TYPE, instanceId, current);
      }
      const input: Converge = {
        fqn,
        instanceId,
        news,
        olds,
        current,
        desired,
        owner,
        stamp,
      };
      return yield* converge(input).pipe(
        withComposeLock(stamp.origin, current.composeId),
        Effect.catchTag("Dokploy.ObjectGone", (gone) => failGone(fqn, TYPE, instanceId, gone)),
      );
    }),

    delete: Effect.fn(function* ({ id, fqn, instanceId, output, session, force }) {
      yield* refuseTypeChange(fqn, TYPE, ComposeTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const { composeId } = output;
      if (force === true && output.serverId !== undefined) {
        // Nuke reads where a Compose runs from the row, with no node state
        // recorded, so it cannot show the project gone on the machine that
        // ran it; and Dokploy's delete of a Compose on a server also removes
        // the project directory of that name on the Dokploy server.
        return yield* new ComposeNukeRemoteRefused({
          composeId,
          appName: output.appName,
          serverId: output.serverId,
        });
      }
      yield* Effect.gen(function* () {
        const live = yield* findCompose(composeId);
        if (live === undefined) {
          // Dokploy deletes the row before it takes the project down, so a
          // delete that stopped part way may have left containers. On a
          // server they are shown gone where state recorded them.
          return yield* awaitMissingRowGone(output, yield* recordedPlacement(output));
        }
        if (force === true) {
          // Nuke passes what `list` saw: a created marker naming this id.
          const listed =
            output.markerValue === undefined ? undefined : decodeMarker(output.markerValue);
          if (
            listed?.origin !== "created" ||
            listed.projectId !== composeId ||
            live.description !== output.markerValue
          ) {
            return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
          }
        } else if (output.markerValue !== undefined || (live.description ?? "") !== "") {
          const expected = workloadMarker(yield* currentOwner(fqn), "created", composeId);
          if (
            (output.markerValue !== undefined && output.markerValue !== expected) ||
            live.description !== expected
          ) {
            return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
          }
        } else if (!matchesBase(live.appName, yield* appNameBase(id, instanceId))) {
          // A create interrupted before its marker leaves no witness but the
          // generated name.
          return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
        }
        // Its Docker reads go where it runs. On a server with a recorded
        // node, the node is not read here: every proof below runs between
        // two reads of it, and one that cannot reach the server fails as
        // unverifiable before anything is deleted.
        const serverId = output.serverId ?? null;
        yield* onServer(live, serverId);
        let placement: DockerApi.Placement = DockerApi.LOCAL;
        if (serverId === null) {
          yield* checkSingleNode(composeId, placement);
        } else if (output.nodeId === undefined) {
          placement = yield* serverPlacement(serverId, undefined);
        } else {
          yield* checkServerRow(serverId);
          placement = DockerApi.onServer(serverId, output.nodeId);
        }
        yield* target.assertDeletable;
        // A deploy still queued or running would bring the project up again
        // after the delete, so it finishes first.
        yield* drainCompose(dokployComposeReads, { composeId });
        const fresher = yield* findCompose(composeId);
        if (fresher === undefined) return yield* awaitMissingRowGone(output, placement);
        if (fresher.description !== live.description) {
          return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
        }
        // Dokploy takes down what the row describes: a stack, or a project
        // on another server, is not the one whose containers are read here.
        yield* checkPlacement(fresher, output.environmentId, output.target);
        yield* checkDeletable(fresher, output, serverId);
        const owned = Object.values(output.domains).map((domain) => domain.domainId);
        yield* checkDependents(fresher, owned, force === true);
        // `docker compose down` acts on every container in the project, so
        // each must be this Compose's, or the project shown empty. On a
        // server this is the last read before the delete, run between two
        // reads of the recorded node.
        const containers = yield* projectInventory(placedComposeReads(placement), {
          composeId,
          appName: fresher.appName,
          marker: fresher.description ?? "",
          neverDeployed: output.neverDeployed === true,
          withheld: "delete",
        });
        yield* checkProjectFiles(fresher, containers, "delete");
        // Dokploy's delete takes down what the row holds when it runs
        // (`R/compose.ts:247-277`, Dokploy v0.31.4), so the row is read
        // once more after every check and must still hold what they
        // checked: a transfer or an edit while the containers were read
        // would otherwise have the delete act on a project no check saw.
        const final = yield* findCompose(composeId);
        if (final === undefined) return yield* awaitMissingRowGone(output, placement);
        yield* checkUnchanged(fresher, final, output, serverId);
        // A backup, schedule or other row made while the containers were
        // read would go with the delete, so the final row's are checked too.
        yield* checkDependents(final, owned, force === true);
        yield* ComposeApi.remove(composeId).pipe(
          Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.void),
        );
        if ((yield* findCompose(composeId)) !== undefined) {
          return yield* new ComposeDeleteUnconfirmed({ composeId });
        }
        const where = serverId === null ? "" : ` on server ${serverId}`;
        if (output.volumes.length > 0) {
          yield* session.note(
            `Kept the volumes of Compose ${output.name}${where}: ${output.volumes.join(", ")}. Remove them by hand when the data is no longer needed.`,
          );
        }
        const pending = output.pendingVolumes ?? [];
        if (pending.length > 0) {
          yield* session.note(
            `A deploy of Compose ${output.name} that did not finish may have made the volumes ${pending.join(", ")}${where}, which were kept too. Check them with docker volume inspect, and remove them by hand when the data is no longer needed.`,
          );
        }
        yield* awaitContainersGone(output, placement);
      }).pipe(withComposeLock(output.target.origin, composeId));
    }),
  });
