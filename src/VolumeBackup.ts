import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Clock, Data, Duration, Effect, Redacted, Result } from "effect";
import * as ComposeApi from "./api/compose.ts";
import * as DeploymentApi from "./api/deployment.ts";
import * as DestinationApi from "./api/destination.ts";
import * as DockerApi from "./api/docker.ts";
import { RequestFailed } from "./api/errors.ts";
import * as ProjectApi from "./api/project.ts";
import * as VolumeBackupApi from "./api/volumeBackup.ts";
import { checkDestination, checkFolder, witnessed } from "./internal/BackupChecks.ts";
import { prefixProblem, storageOf, type Storage } from "./internal/BackupFolder.ts";
import type { InventoryRow } from "./internal/BackupInventory.ts";
import {
  claimedPrefixes,
  createPrefixOf,
  stillUnconfirmed,
  withPrefixes,
  type PrefixRecord,
} from "./internal/BackupPrefixes.ts";
import {
  isOwnContainer,
  ONEOFF_LABEL,
  SERVICE_LABEL,
  type ComposeIdentity,
} from "./internal/ComposeDeploy.ts";
import { parseRenderedFile, type ComposeModel } from "./internal/ComposeFile.ts";
import {
  backupRun,
  CRON_REFUSALS,
  nextRun,
  runsBetweenInAnyZone,
  sameCron,
} from "./internal/Cron.ts";
import { AbsenceNotConfirmed, confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { serverPlacement } from "./internal/ServerPlacement.ts";
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  refuseTypeChange,
  resumedDestroy,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.VolumeBackup";

export interface VolumeBackupProps {
  /**
   * A Compose an Alchemy stack manages, on the Dokploy server or on a
   * remote server. The volume backup runs where the Compose runs.
   */
  composeId: string;
  /** The service of the Compose file that mounts the volume. */
  service: string;
  /**
   * The key of a named volume in the Compose file's top-level `volumes`,
   * not external, that `service` mounts, such as `uploads`. The provider
   * works out the Docker name Compose gives it.
   */
  volume: string;
  /**
   * The Compose's `deploymentId`, which changes with each rollout. It is
   * not sent anywhere: it makes the volume backup apply after the Compose
   * rolls out, so that the mount check reads the containers that rollout
   * started. `undefined` for a Compose another stack deploys.
   */
  deploymentId: string | undefined;
  /**
   * The S3 destination the tars go to, for example from
   * `Dokploy.Destination.lookup`. One with extra rclone flags, or with user
   * info, a query or a fragment in its endpoint, is refused. A change is
   * written in place.
   */
  destinationId: string;
  /**
   * When to back up, as a cron expression in the Dokploy server's time
   * zone, UTC in the official image: five fields, or six with a fixed
   * second first, or a macro such as `@daily`.
   */
  schedule: string;
  /** Default `true`. */
  enabled?: boolean;
  /**
   * The folder prefix, such as `production/my-app`: lowercase segments
   * joined by single slashes, at most 200 characters. Dokploy puts it before
   * the `<Compose appName>_<service>` folder from v0.31.8 on, and after it
   * on earlier releases. Left out, the volume backup keeps the prefix state
   * records, and a new one gets a generated one. A change is written in
   * place: later tars go to the new folder, and earlier ones stay where
   * they are.
   */
  prefix?: string;
}

export interface VolumeBackupAttributes {
  volumeBackupId: string;
  /** Dokploy's own name for the volume backup, such as `volumeBackup-hack-solid-state-panel-dvl72r`. */
  appName: string;
  composeId: string;
  /** The Compose's `appName`. */
  composeAppName: string;
  service: string;
  /** The volume's key in the Compose file. */
  volume: string;
  /** The volume's Docker name: `<composeAppName>_<key>`, or the `name` the file gives it. */
  volumeName: string;
  destinationId: string;
  /**
   * The declared `prefix`, or the one generated once per generation while
   * none was declared. Dokploy puts it before the Compose service folder
   * from v0.31.8 on, and after it on earlier releases.
   */
  prefix: string;
  schedule: string;
  enabled: boolean;
  /** The Dokploy instance and organization the volume backup lives in. */
  target: TargetStamp;
  /**
   * The remote server the Compose runs on, which runs the tar and the
   * upload; left out for the Dokploy server.
   */
  serverId?: string;
  /** The Swarm node of `serverId` checked when the volume backup was made. */
  nodeId?: string;
  /**
   * The exact ownership marker the row's `name` holds. Destroy and every
   * write go ahead only while it still does.
   */
  markerValue?: string;
  /**
   * The create's random token. The row's `name` holds it until the marker
   * replaces it; state keeps it after that, to find and delete a row that
   * a create whose answer was lost made late.
   */
  attempt?: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * found: the token the create puts in `name`, which is the only thing a
 * retry claims a volume backup by, and the Compose, service, volume and
 * folder it was sent for.
 */
interface VolumeBackupAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly composeId: string;
  readonly service: string;
  readonly volume: string;
  readonly volumeName: string;
  readonly prefix: string;
  /** The server the Compose ran on, and its node, when the create was sent. */
  readonly serverId?: string;
  readonly nodeId?: string;
  readonly volumeBackupId?: undefined;
  readonly markerValue?: undefined;
  readonly unconfirmedPrefixes?: undefined;
  readonly createPrefix?: undefined;
}

/**
 * The attributes state holds, with the prefixes of writes whose answers
 * were lost and the prefix the create was sent with ({@link PrefixRecord}).
 */
type Settled = VolumeBackupAttributes & Omit<PrefixRecord, "prefix" | "attempt">;

type Recorded = Settled | VolumeBackupAttempt;

export type VolumeBackup = Resource<
  "Dokploy.VolumeBackup",
  VolumeBackupProps,
  VolumeBackupAttributes,
  never,
  Providers
>;

/**
 * A scheduled tar of a named volume of a Compose service, uploaded to an
 * S3 destination by Dokploy's own volume backup job. The service keeps
 * running while the tar is taken, so a file written during a run may be
 * inconsistent in the tar. Retention is never set, so Dokploy deletes no
 * file; the tars stay in the bucket after destroy. Dokploy takes the tar
 * and uploads it on the server the Compose runs on, so the destination
 * must answer from there.
 *
 * Ownership is the row's `name`, which holds the marker. Each generation
 * writes to its own folder, unless a declared `prefix` puts two
 * generations of one service in the same one. A change of `prefix` is
 * written in place, and moves no file. A change of Compose, service or
 * volume replaces the volume backup, the new one made first. Existing
 * volume backups cannot be adopted.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const app = yield* Dokploy.Compose("App", { ... });
 * yield* Dokploy.VolumeBackup("Uploads", {
 *   composeId: app.composeId,
 *   service: "web",
 *   volume: "uploads",
 *   deploymentId: app.deploymentId,
 *   destinationId: Dokploy.Destination.lookup({ destinationId: "Abc123" }).destinationId,
 *   schedule: "0 3 * * *",
 * });
 * ```
 */
export const VolumeBackup = Resource<VolumeBackup>(TYPE);

/** A prop is invalid or not offered. Nothing was sent. */
export class VolumeBackupInvalidProps extends Data.TaggedError("Dokploy.VolumeBackupInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy VolumeBackup ${this.reason} Nothing was written.`;
  }
}

/**
 * The volume backup asks for something this provider does not do. Nothing
 * was written.
 *
 * - `adoption`: a `volumeBackupId` prop; existing volume backups cannot be
 *   adopted.
 * - `cloud`: the target is Dokploy Cloud.
 * - `remote-server`: deprecated, never sent. Earlier versions refused a
 *   Compose on a remote server with it; such volume backups are now made.
 * - `compose-type`: the Compose is a stack, not a `docker-compose` file.
 * - `compose-source`: the Compose takes its file from elsewhere than its
 *   row, so the file Dokploy holds may not be the one it runs.
 * - `unmanaged`: the Compose holds no Alchemy ownership marker for its own id.
 * - `destination-flags`: the destination appends extra rclone flags, such
 *   as `--dry-run`, which could make every upload report success and write
 *   nothing.
 * - `destination-endpoint`: the destination's endpoint has user info, a
 *   query or a fragment, which Dokploy writes to its logs as they are.
 * - `destination-bucket`: the destination's bucket field names no bucket,
 *   so its folder cannot be compared with other backups'.
 * - `move`: the volume backup would move to another Compose, service or
 *   volume in place.
 * - `retained`: an older generation that `RemovalPolicy.retain()` keeps
 *   would go on running beside its replacement.
 */
export class VolumeBackupUnsupported extends Data.TaggedError("Dokploy.VolumeBackupUnsupported")<{
  readonly reason:
    | "adoption"
    | "cloud"
    /** @deprecated Never sent: a Compose on a remote server is backed up. */
    | "remote-server"
    | "compose-type"
    | "compose-source"
    | "unmanaged"
    | "destination-flags"
    | "destination-endpoint"
    | "destination-bucket"
    | "move"
    | "retained";
  /** The volume backup id, or the Compose's or the destination's for the reasons about them. */
  readonly id: string | undefined;
  /** For `move`: the engine resumes this generation after a destroy that did not finish. */
  readonly destroyUnfinished?: boolean;
}> {
  override get message() {
    const id = this.id ?? "";
    switch (this.reason) {
      case "adoption":
        return `Adopting an existing Dokploy volume backup${id === "" ? "" : ` (${id})`} is not supported, so nothing was written. Remove volumeBackupId to create a new one.`;
      case "cloud":
        return "Dokploy Cloud schedules volume backups another way, which this provider does not support, so nothing was written.";
      case "remote-server":
        return `Dokploy Compose ${id} runs on a remote server, which this provider does not support, so no volume backup was written for it.`;
      case "compose-type":
        return `Dokploy Compose ${id} is not a docker-compose file, so no volume backup was written for it.`;
      case "compose-source":
        return `Dokploy Compose ${id} does not take its file from its row (raw), so the volume it mounts cannot be read and no volume backup was written for it.`;
      case "unmanaged":
        return `Dokploy Compose ${id} holds no ownership marker of an Alchemy stack, so no volume backup was written for it. A volume backup reads only a volume of a Compose an Alchemy stack manages.`;
      case "destination-flags":
        return `Dokploy destination ${id} appends extra rclone flags to every upload, which could make a run report success and upload nothing, so nothing was written. Use a destination without extra flags; a volume backup already scheduled on it keeps running until the destination is fixed or the volume backup destroyed.`;
      case "destination-endpoint":
        return `Dokploy destination ${id} has user info, a query or a fragment in its endpoint, which Dokploy writes to its logs as they are, so nothing was written. Use a destination whose endpoint has none; a volume backup already scheduled on it keeps running until the destination is fixed or the volume backup destroyed.`;
      case "destination-bucket":
        return `Dokploy destination ${id} names no bucket in its bucket field, so its folder cannot be checked against other backups' and nothing was written. Set a bucket name on the destination.`;
      case "move":
        return `Dokploy volume backup ${id} would move to another Compose, service or volume in place, which this provider never does, so nothing was written. ${this.destroyUnfinished ? destroyUnfinishedAdvice("volume backup") : "Deploy again: the plan replaces it."}`;
      case "retained":
        return `Dokploy volume backup ${id} is kept by RemovalPolicy.retain(), so no volume backup replacing it was written: both would run. Deploy without retain() so the old one is deleted, then add retain() back.`;
    }
  }
}

/**
 * The volume is not a named volume that the service mounts and the
 * Compose file Dokploy holds declares, made by Compose. Dokploy would
 * accept any name that starts with the Compose's `appName`, and its run
 * would make an empty volume of a name nothing mounts and upload it as a
 * success. Nothing was written.
 *
 * - `file`: Dokploy holds no file for the Compose, or one that does not
 *   parse.
 * - `service`: the file has no such service.
 * - `volume`: the file's top-level `volumes` has no such key.
 * - `external`: the volume is external, so Compose does not make it.
 * - `outside`: the file names the volume, and its name does not start
 *   with `<compose appName>_`, so another Compose's file can use the same
 *   Docker volume.
 * - `mount`: the service does not mount it.
 */
export class VolumeBackupVolumeUndeclared extends Data.TaggedError(
  "Dokploy.VolumeBackupVolumeUndeclared",
)<{
  readonly composeId: string;
  readonly service: string;
  readonly volume: string;
  readonly reason: "file" | "service" | "volume" | "external" | "outside" | "mount";
}> {
  override get message() {
    const why = {
      file: `Dokploy holds no Compose file for ${this.composeId} that parses; deploy the Compose again`,
      service: `the Compose file of ${this.composeId} has no service ${this.service}`,
      volume: `the Compose file of ${this.composeId} declares no named volume ${this.volume}`,
      external: `volume ${this.volume} is external, so the Compose does not make it`,
      outside: `volume ${this.volume} has a name that does not start with the Compose's appName and an underscore, so another Compose can use the same Docker volume`,
      mount: `service ${this.service} does not mount volume ${this.volume}`,
    }[this.reason];
    return `No Dokploy volume backup was written: ${why}. A volume backup reads only a named volume the service mounts and the file declares. Change the file, or remove the volume backup; one already made can also be set to enabled: false.`;
  }
}

/**
 * No running container of the service, from the Compose's own rollout and
 * not a one-off, mounts the volume's Docker name, or one that does not
 * mount it runs beside one that does. A run would tar a volume the
 * service does not use, or make an empty one. Nothing was written: an
 * enabled volume backup is neither made nor kept as it is.
 */
export class VolumeBackupNotMounted extends Data.TaggedError("Dokploy.VolumeBackupNotMounted")<{
  readonly composeId: string;
  readonly service: string;
  readonly volumeName: string;
}> {
  override get message() {
    return `No running container of service ${this.service} of Dokploy Compose ${this.composeId} mounts Docker volume ${this.volumeName}, so nothing was written: a run would tar a volume the service does not use. Remove the volume backup or set enabled: false, which this check does not block, or deploy the Compose so that the service mounts the volume again.`;
  }
}

/**
 * The containers of the service could not be read from the remote server
 * the Compose runs on between two reads of its Swarm node, as when Dokploy
 * cannot reach the server: Dokploy answers a Docker read it cannot make
 * with nothing, which reads the same as no container. So does a listed
 * container whose inspection came back empty, failed or could not be
 * read, or an empty listing of the
 * project with no listing of the server that shows Docker answered.
 * Nothing was written.
 */
export class VolumeBackupMountUnverifiable extends Data.TaggedError(
  "Dokploy.VolumeBackupMountUnverifiable",
)<{
  readonly composeId: string;
  readonly service: string;
  readonly volumeName: string;
  readonly serverId: string;
  readonly nodeId: string;
}> {
  override get message() {
    return `The containers of service ${this.service} of Dokploy Compose ${this.composeId} could not all be read from server ${this.serverId} between two reads of its Swarm node ${this.nodeId}, as when Dokploy cannot reach the server or a container goes while it is read, so whether they mount Docker volume ${this.volumeName} is not shown and nothing was written. Check that Dokploy reaches the server, then deploy again. Setting enabled: false or removing the volume backup does not need this check.`;
  }
}

/**
 * The Compose runs on another server, or moved to or from the Dokploy
 * server, since the volume backup was made for it: Dokploy moves a Compose
 * to another server under the same id. Nothing was written or run. The
 * provider never follows the Compose, but Dokploy's scheduler does: each
 * run of an enabled job reads the Compose's server again
 * (`utils/volume-backups/utils.ts:69-73,109-129`, v0.31.4), so this
 * refusal does not stop a job already scheduled, which now runs where the
 * Compose runs. A volume backup already made can still be disabled and
 * destroyed. A create that did not finish, with `volumeBackupId`
 * `undefined`, is refused whatever `enabled` says.
 */
export class VolumeBackupServerChanged extends Data.TaggedError(
  "Dokploy.VolumeBackupServerChanged",
)<{
  readonly volumeBackupId: string | undefined;
  readonly composeId: string;
  /** The server state records, `null` for the Dokploy server. */
  readonly recorded: string | null;
  /** The server the Compose's row names now, `null` for the Dokploy server. */
  readonly live: string | null;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy server" : `server ${serverId}`;
    if (this.volumeBackupId === undefined) {
      return `Dokploy Compose ${this.composeId} now runs on ${place(this.live)}, and the create of its volume backup was started for it on ${place(this.recorded)} and did not finish, so nothing was written. Move the Compose back and deploy again, or remove the volume backup from the stack: its destroy deletes any row that create made, which is disabled. Then declare a new one under another logical id.`;
    }
    return `Dokploy Compose ${this.composeId} now runs on ${place(this.live)}, and its volume backup ${this.volumeBackupId} was made for it on ${place(this.recorded)}, so nothing was written or run. This refusal does not stop the scheduled job: Dokploy runs an enabled job on the server the Compose runs on at each run, so it now tars and uploads there. Set enabled: false to stop it, or remove the volume backup, and declare a new one under another logical id. Before moving a Compose, or pointing its server's registration at another machine, disable its volume backups and let any run in progress finish.`;
  }
}

/**
 * A manual run failed: its run row ended in `error`, or Dokploy refused the
 * run before it made one, when nothing was uploaded. A destination the
 * server the Compose runs on cannot reach ends so: Dokploy uploads from
 * that server. A row that ended in `error` does not show that nothing was
 * uploaded: Dokploy removes the local tar after the upload and records the
 * run's status last, and a failure of either ends the row so too
 * (`utils/volume-backups/backup.ts:102-108`, `utils.ts:125-175`, v0.31.4).
 * Dokploy keeps the run's log; its text is not read here.
 */
export class VolumeBackupRunFailed extends Data.TaggedError("Dokploy.VolumeBackupRunFailed")<{
  readonly volumeBackupId: string;
  /** The run row that ended in `error`; `undefined` when Dokploy made none. */
  readonly deploymentId: string | undefined;
}> {
  override get message() {
    const reach =
      "Dokploy takes the tar and uploads it on the server the Compose runs on, so the destination must be reachable from there. Read the run's log in the dashboard.";
    if (this.deploymentId === undefined) {
      return `The manual run of Dokploy volume backup ${this.volumeBackupId} uploaded nothing: Dokploy refused it before it made a run row. ${reach}`;
    }
    return `The manual run of Dokploy volume backup ${this.volumeBackupId} failed: run ${this.deploymentId} ended in error. A step after the upload, such as removing the local tar or recording the run, ends a run so too, so a tar of this run may be in the folder. Check the folder before running it again. ${reach}`;
  }
}

/**
 * A manual run was sent, but whether it uploaded a tar is not shown: its
 * answer was lost, or the run rows do not show exactly one new run that
 * ended and that no scheduled run could have left. It is not retried: a
 * retry tars again.
 */
export class VolumeBackupRunUnconfirmed extends Data.TaggedError(
  "Dokploy.VolumeBackupRunUnconfirmed",
)<{
  readonly volumeBackupId: string;
}> {
  override get message() {
    return `The manual run of Dokploy volume backup ${this.volumeBackupId} was sent, but whether it uploaded a tar is not shown. Dokploy gives no run id, so a run row a scheduled run could have left is not taken as this run's. It was not retried. Check its runs and its folder in the dashboard, and run it while it is disabled for a certain result.`;
  }
}

/**
 * The Compose file now gives the volume another Docker name than the one
 * the volume backup was made for, which it keeps. Nothing was written.
 */
export class VolumeBackupVolumeRenamed extends Data.TaggedError(
  "Dokploy.VolumeBackupVolumeRenamed",
)<{
  readonly composeId: string;
  readonly volume: string;
  /** The Docker name state records. */
  readonly volumeName: string;
  /** The Docker name the file gives the volume now. */
  readonly declaredName: string;
}> {
  override get message() {
    return `No Dokploy volume backup was written: the file of Compose ${this.composeId} now gives volume ${this.volume} the Docker name ${this.declaredName}, and this volume backup was made for ${this.volumeName}, the name it keeps. Set enabled: false or remove it, which this check does not block, and declare a new volume backup, under another logical id, for the new volume.`;
  }
}

/**
 * Another backup the organization holds writes to the same storage, in a
 * folder that equals, contains or sits inside this volume backup's, so its
 * retention, now or once someone turns it on, could delete this volume
 * backup's tars. This volume backup keeps every file, so it deletes none of
 * theirs. Nothing was written.
 */
export class VolumeBackupFolderAtRisk extends Data.TaggedError("Dokploy.VolumeBackupFolderAtRisk")<{
  readonly backupIds: ReadonlyArray<string>;
  readonly volumeBackupIds: ReadonlyArray<string>;
}> {
  override get message() {
    const listed = [
      ["backups", this.backupIds],
      ["volume backups", this.volumeBackupIds],
    ] as const;
    const parts = listed
      .filter(([, ids]) => ids.length > 0)
      .map(([what, ids]) => `${what} ${ids.join(", ")}`)
      .join(" and ");
    return `Dokploy ${parts} write to the same storage in a folder that overlaps this volume backup's, so nothing was written. Point this volume backup at a destination whose bucket, or folder in its bucket field, does not overlap theirs, declare a prefix whose folder does not overlap theirs, or move them to one in the dashboard.`;
  }
}

/** More than one volume backup holds this resource's create token, so none is claimed. */
export class VolumeBackupOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.VolumeBackupOwnershipAmbiguous",
)<{
  readonly volumeBackupIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy volume backups hold this resource's create token: ${this.volumeBackupIds.join(", ")}. They are disabled. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The row no longer holds the `name`, the Compose, service and volume, or
 * the folder state recorded, so it is not shown to be this resource's.
 * Nothing was changed.
 */
export class VolumeBackupOwnershipChanged extends Data.TaggedError(
  "Dokploy.VolumeBackupOwnershipChanged",
)<{
  readonly volumeBackupId: string;
  readonly reason: "marker" | "target" | "prefix";
}> {
  override get message() {
    const what = {
      marker: "its name no longer holds this resource's marker",
      target: "it reads another Compose, service or volume than the one recorded",
      prefix: "it writes to another folder than the one recorded",
    }[this.reason];
    return `Dokploy volume backup ${this.volumeBackupId} is not shown to be this resource's: ${what}. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * No volume backup holds the create's token: its answer was lost, or the
 * row it answered no longer holds the token. Dokploy may still insert it,
 * disabled. Nothing is created again in this run; the next deploy looks
 * for the token again first.
 */
export class VolumeBackupCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.VolumeBackupCreateUnconfirmed",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The create of Dokploy volume backup ${this.fqn} is not confirmed: no volume backup holds its token yet. Deploy again: it looks for the token before it creates another.`;
  }
}

/**
 * Dokploy accepted the write, but a read right after it does not hold
 * every declared field. The next deploy writes it again.
 */
export class VolumeBackupWriteNotApplied extends Data.TaggedError(
  "Dokploy.VolumeBackupWriteNotApplied",
)<{
  readonly volumeBackupId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of volume backup ${this.volumeBackupId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * Dokploy answered the write that disables the volume backup, but it is
 * still enabled, so it was not deleted: a delete would leave its job
 * running.
 */
export class VolumeBackupDisableUnconfirmed extends Data.TaggedError(
  "Dokploy.VolumeBackupDisableUnconfirmed",
)<{
  readonly volumeBackupId: string;
}> {
  override get message() {
    return `Dokploy accepted the disable of volume backup ${this.volumeBackupId}, but it is still enabled, so it was not deleted. Run the destroy again.`;
  }
}

/**
 * Drift repair read a volume backup whose live row no longer holds what
 * every write fixes, or reads another target: its runs could stop the
 * service, delete tars, or read another volume. Nothing was changed, and
 * state keeps what it recorded.
 */
export class VolumeBackupDrifted extends Data.TaggedError("Dokploy.VolumeBackupDrifted")<{
  readonly volumeBackupId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy volume backup ${this.volumeBackupId} no longer holds the ${this.fields.join(", ")} this stack wrote, so its runs may not be safe. Nothing was changed. Run a deploy: it writes them back, or refuses a volume backup that is no longer this resource's.`;
  }
}

/** Dokploy answered the delete, but the volume backup is still there. */
export class VolumeBackupDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.VolumeBackupDeleteUnconfirmed",
)<{
  readonly volumeBackupId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of volume backup ${this.volumeBackupId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The volume backup would be created, or with `change: "prefix"` written
 * to another folder, where state cannot record the create token or the new
 * prefix first, as in drift repair, so a write whose answer is lost could
 * leave a row state does not claim. Nothing was written.
 */
export class VolumeBackupRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.VolumeBackupRepairNeedsDeploy",
)<{
  readonly fqn: string;
  readonly change?: "prefix";
}> {
  override get message() {
    if (this.change === "prefix") {
      return `The Dokploy volume backup of ${this.fqn} would get a new prefix where state cannot record it first, as in drift repair, so nothing was written. Run a deploy, which changes it.`;
    }
    return `The Dokploy volume backup of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class VolumeBackupTypeChanged extends Data.TaggedError("Dokploy.VolumeBackupTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("VolumeBackup", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class VolumeBackupRenameUnsupported extends Data.TaggedError(
  "Dokploy.VolumeBackupRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("VolumeBackup", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in. */
interface DesiredVolumeBackup {
  readonly composeId: string;
  readonly service: string;
  readonly volume: string;
  readonly destinationId: string;
  readonly schedule: string;
  readonly enabled: boolean;
  /** The declared prefix; `undefined` keeps the recorded or a generated one. */
  readonly prefix: string | undefined;
}

/** What a volume backup reads: a Compose, one of its services and one of its volumes. */
interface VolumeTarget {
  readonly composeId: string;
  readonly service: string;
  readonly volume: string;
}

const PROPS = new Set([
  "composeId",
  "service",
  "volume",
  "deploymentId",
  "destinationId",
  "schedule",
  "enabled",
  "prefix",
]);

// Dokploy's patterns for `serviceName` and `volumeName`.
const SERVICE_NAME = /^[a-zA-Z0-9._-]+$/;
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

const sameTarget = (a: VolumeTarget, b: VolumeTarget) =>
  a.composeId === b.composeId && a.service === b.service && a.volume === b.volume;

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (field: string, reason: string) => new VolumeBackupInvalidProps({ field, reason });

/** Fail unless `props` names a Compose, a service and a volume, each in Dokploy's format. */
const checkTarget = Effect.fn(function* (props: {
  readonly composeId?: unknown;
  readonly service?: unknown;
  readonly volume?: unknown;
}) {
  if (!isText(props.composeId)) return yield* invalid("composeId", "must be a non-empty string.");
  if (typeof props.service !== "string" || !SERVICE_NAME.test(props.service)) {
    return yield* invalid("service", "must be a Compose service name.");
  }
  if (typeof props.volume !== "string" || !VOLUME_NAME.test(props.volume)) {
    return yield* invalid("volume", "must be a key of the Compose file's volumes.");
  }
  return {
    composeId: props.composeId,
    service: props.service,
    volume: props.volume,
  } satisfies VolumeTarget;
});

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field.
 */
export const checkProps = Effect.fn(function* (props: VolumeBackupProps) {
  for (const key of Object.keys(props)) {
    if (key === "volumeBackupId") {
      const volumeBackupId = (props as { readonly volumeBackupId?: unknown }).volumeBackupId;
      return yield* new VolumeBackupUnsupported({
        reason: "adoption",
        id: typeof volumeBackupId === "string" ? volumeBackupId : undefined,
      });
    }
    if (!PROPS.has(key)) return yield* invalid(key, "is not offered.");
  }
  const target = yield* checkTarget(props);
  if (props.deploymentId !== undefined && !isText(props.deploymentId)) {
    return yield* invalid("deploymentId", "must be the Compose's deploymentId.");
  }
  if (!isText(props.destinationId)) {
    return yield* invalid("destinationId", "must be a non-empty string.");
  }
  if (!isText(props.schedule)) return yield* invalid("schedule", "must be a non-empty string.");
  const run = backupRun(props.schedule);
  if (!run.ok) return yield* invalid("schedule", CRON_REFUSALS[run.reason]);
  if (props.enabled !== undefined && typeof props.enabled !== "boolean") {
    return yield* invalid("enabled", "must be a boolean.");
  }
  const problem = props.prefix === undefined ? undefined : prefixProblem(props.prefix);
  if (problem !== undefined) return yield* invalid("prefix", problem);
  return {
    ...target,
    destinationId: props.destinationId,
    // Dokploy v0.32.0 stores it without blanks around it.
    schedule: props.schedule.trim(),
    enabled: props.enabled ?? true,
    prefix: props.prefix,
  } satisfies DesiredVolumeBackup;
});

/** The `name` a create sends: a random token only this attempt knows. */
const attemptName = (token: string) => `alchemy-create-attempt/v1/${token}`;

/** Whether `name` is one a create sends ({@link attemptName}), with a random UUID token. */
export const isAttemptName = (name: string) =>
  /^alchemy-create-attempt\/v1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    name,
  );

/** The full write that gives the row the declared settings and `name`. */
const writeOf = (
  desired: DesiredVolumeBackup,
  volumeName: string,
  prefix: string,
  name: string,
): VolumeBackupApi.VolumeBackupWrite => ({
  name,
  volumeName,
  prefix,
  serviceName: desired.service,
  cronExpression: desired.schedule,
  destinationId: desired.destinationId,
  enabled: desired.enabled,
});

/**
 * The fields of `write`, and of what every write fixes, that the row does
 * not hold: it reads the volume as a Compose's, never stops the service,
 * and keeps every file.
 */
const unapplied = (
  row: VolumeBackupApi.VolumeBackupRow,
  write: VolumeBackupApi.VolumeBackupWrite,
) => {
  const fields: Array<string> = [];
  if (row.name !== write.name) fields.push("name");
  if (!sameCron(row.cronExpression, write.cronExpression)) fields.push("schedule");
  if (row.enabled !== write.enabled) fields.push("enabled");
  if (row.prefix !== write.prefix) fields.push("prefix");
  if (row.destinationId !== write.destinationId) fields.push("destinationId");
  if (row.serviceType !== "compose") fields.push("serviceType");
  if (row.turnOff) fields.push("turnOff");
  if (row.keepLatestCount !== null) fields.push("keepLatestCount");
  return fields;
};

const SERVICE_IDS = [
  "applicationId",
  "postgresId",
  "mysqlId",
  "mariadbId",
  "mongoId",
  "redisId",
  "libsqlId",
] as const;

/**
 * Why the row is not the one state recorded: another target, or a prefix
 * outside `prefixes`, by default the recorded prefix and those of writes
 * whose answers were lost.
 */
const targetChange = (
  row: VolumeBackupApi.VolumeBackupRow,
  recorded: Recorded,
  prefixes: ReadonlyArray<string> = claimedPrefixes(recorded),
) => {
  if (
    row.composeId !== recorded.composeId ||
    SERVICE_IDS.some((field) => row[field] !== null) ||
    row.serviceName !== recorded.service ||
    row.volumeName !== recorded.volumeName
  ) {
    return "target" as const;
  }
  return prefixes.includes(row.prefix) ? undefined : ("prefix" as const);
};

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

const findVolumeBackup = (volumeBackupId: string) =>
  VolumeBackupApi.one(volumeBackupId).pipe(
    Effect.catchTag("Dokploy.VolumeBackupNotFound", () => Effect.undefined),
  );

/** The Compose's volume backups; none once the Compose is gone, which takes them with it. */
const composeVolumeBackups = (composeId: string) =>
  VolumeBackupApi.list("compose", composeId).pipe(
    Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.succeed([])),
  );

/** The volume backup an interrupted create made: the one row of the Compose whose `name` is the token. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return undefined;
  const name = attemptName(recorded.attempt);
  const found = (yield* composeVolumeBackups(recorded.composeId)).filter(
    (row) => row.name === name,
  );
  if (found.length > 1) {
    return yield* new VolumeBackupOwnershipAmbiguous({
      volumeBackupIds: found.map((row) => row.volumeBackupId),
    });
  }
  return found[0];
});

/**
 * The Docker name Compose gives the file's top-level volume `key`: its
 * `name`, else `key` itself when it is external, else scoped to the project.
 */
const dockerName = (appName: string, key: string, volume: unknown) => {
  if (!isRecord(volume)) return `${appName}_${key}`;
  if (typeof volume.name === "string") return volume.name;
  if (!volume.external) return `${appName}_${key}`;
  const legacy = isRecord(volume.external) ? volume.external.name : undefined;
  return typeof legacy === "string" ? legacy : key;
};

/** Where a service's `volumes` entry mounts the file's named volume `key`, if it does. */
const mountPoint = (entry: unknown, key: string) => {
  const [source, point] =
    typeof entry === "string"
      ? entry.split(":")
      : isRecord(entry) && entry.type === "volume"
        ? [entry.source, entry.target]
        : [];
  return source === key && typeof point === "string"
    ? posix.normalize(point).replace(/(.)\/+$/, "$1")
    : undefined;
};

/**
 * The Docker name of the named volume `target.volume` that `service`
 * mounts and the file declares, made by Compose, with the paths the
 * service mounts it at, or why there is none.
 */
export const declaredVolume = (
  model: ComposeModel,
  appName: string,
  target: VolumeTarget,
):
  | { readonly volumeName: string; readonly mountPoints: ReadonlyArray<string> }
  | { readonly reason: VolumeBackupVolumeUndeclared["reason"] } => {
  const file = Redacted.value(model.document);
  const service = isRecord(file.services) ? file.services[target.service] : undefined;
  if (!isRecord(service)) return { reason: "service" };
  const volumes = isRecord(file.volumes) ? file.volumes : {};
  if (!Object.hasOwn(volumes, target.volume)) return { reason: "volume" };
  const volume = volumes[target.volume];
  if (isRecord(volume) && volume.external) return { reason: "external" };
  const entries: Array<unknown> = Array.isArray(service.volumes) ? service.volumes : [];
  const mountPoints = entries
    .map((entry) => mountPoint(entry, target.volume))
    .filter((point) => point !== undefined);
  if (mountPoints.length === 0) return { reason: "mount" };
  const volumeName = dockerName(appName, target.volume, volume);
  // A name of the file's own is not scoped to the project: two Compose
  // files that give the same one share the volume.
  if (!volumeName.startsWith(`${appName}_`)) return { reason: "outside" };
  return { volumeName, mountPoints };
};

/**
 * The Docker names of the file's top-level volumes, external ones
 * included, that `service` mounts.
 */
export const mountedVolumeNames = (
  model: ComposeModel,
  appName: string,
  service: string,
): ReadonlyArray<string> => {
  const file = Redacted.value(model.document);
  const node = isRecord(file.services) ? file.services[service] : undefined;
  const entries: Array<unknown> = isRecord(node) && Array.isArray(node.volumes) ? node.volumes : [];
  const volumes = isRecord(file.volumes) ? file.volumes : {};
  return Object.entries(volumes)
    .filter(([key]) => entries.some((entry) => mountPoint(entry, key) !== undefined))
    .map(([key, volume]) => dockerName(appName, key, volume));
};

/**
 * Fail unless a running container of `service` that the Compose's own
 * rollout started, not a one-off, mounts the Docker volume `volumeName` at
 * each of `mountPoints`, the paths the file mounts it at, and every such
 * container does. The project's containers are listed with
 * `docker.getContainersByAppNameMatch` and each is read with
 * `docker.getConfig`, Docker's inspection of it, both on the Docker of
 * `placement`, where the Compose runs and where Dokploy takes the tar. A
 * container of the Dokploy server never counts for a Compose on a remote
 * server, whatever volume it mounts. On a server the reads count only
 * between two reads of its recorded Swarm node ({@link DockerApi.bracketed}),
 * since Dokploy answers them with nothing when it cannot reach the server.
 * There, too, every listed container must inspect as itself before any is
 * left out by its service, owner or state: Dokploy answers an inspection
 * that fails with nothing (`services/docker.ts:77-104`, v0.31.4), and the
 * container it hides could be a replica that does not mount the volume. An
 * inspection request that fails, or whose answer cannot be read, counts
 * the same.
 * An empty project listing counts as no container only beside a listing
 * of the whole server that shows Docker was read
 * ({@link DockerApi.listingWitnessed}) and names no container of the
 * project: Dokploy answers `[]` when `docker ps` fails
 * (`services/docker.ts:119-131`). Otherwise the check fails with
 * {@link VolumeBackupMountUnverifiable}.
 */
const checkMount = Effect.fn(function* (
  identity: ComposeIdentity,
  service: string,
  volumeName: string,
  mountPoints: ReadonlyArray<string>,
  placement: DockerApi.Placement,
) {
  const reads = Effect.gen(function* () {
    const listed = yield* DockerApi.projectContainers(identity.appName, placement);
    const inspect = (containerId: string) =>
      DockerApi.projectContainer(containerId, identity.appName, placement);
    if (placement._tag === "Local") {
      return yield* Effect.forEach(listed, (line) => inspect(line.containerId));
    }
    // On a server, an inspection that fails, in transport or in its answer,
    // shows no more than one that came back empty.
    const inspected = yield* Effect.forEach(listed, (line) =>
      inspect(line.containerId).pipe(
        Effect.catchTags({
          "Dokploy.RequestFailed": () => Effect.undefined,
          "Dokploy.UnexpectedResponse": () => Effect.undefined,
        }),
      ),
    );
    if (inspected.some((container) => container === undefined)) return undefined;
    if (listed.length > 0) return inspected;
    const everything = yield* DockerApi.serverContainers(placement);
    const empty =
      DockerApi.listingWitnessed(placement, everything) &&
      !everything.some((container) => container.name.startsWith(`${identity.appName}-`));
    return empty ? inspected : undefined;
  });
  const inspected =
    placement._tag === "Local" ? yield* reads : yield* DockerApi.bracketed(placement, reads);
  if (inspected === undefined) {
    return yield* new VolumeBackupMountUnverifiable({
      composeId: identity.composeId,
      service,
      volumeName,
      serverId: placement._tag === "Server" ? placement.serverId : "",
      nodeId: placement._tag === "Server" ? placement.nodeId : "",
    });
  }
  const serving = inspected.filter(
    (container): container is DockerApi.Container =>
      container !== undefined &&
      isOwnContainer(identity, container) &&
      container.status === "running" &&
      container.labels[SERVICE_LABEL] === service &&
      container.labels[ONEOFF_LABEL] !== "True",
  );
  const mounted = (container: DockerApi.Container) =>
    mountPoints.every((point) =>
      container.mounts.some(
        (mount) =>
          mount.destination === point && mount.type === "volume" && mount.name === volumeName,
      ),
    );
  if (serving.length === 0 || !serving.every(mounted)) {
    return yield* new VolumeBackupNotMounted({
      composeId: identity.composeId,
      service,
      volumeName,
    });
  }
});

/** Who the Compose's containers belong to, as its row says now. */
const composeIdentity = (compose: ComposeApi.ComposeDetail): ComposeIdentity => ({
  composeId: compose.composeId,
  appName: compose.appName,
  marker: compose.description ?? "",
});

/**
 * What the volume backup reads and writes to, read before any write: the
 * Compose, the volume's Docker name and the destination.
 */
interface Admitted {
  readonly composeAppName: string;
  readonly volumeName: string;
  readonly storage: Storage;
  /**
   * The remote server the volume backup runs on, with the Swarm node
   * checked for it; `undefined` for the Dokploy server.
   */
  readonly server: ServerRef | undefined;
}

/** A remote server and the Swarm node checked for it. */
interface ServerRef {
  readonly serverId: string;
  readonly nodeId: string;
}

/** The server state records, with its node: `undefined` for the Dokploy server. */
const recordedServer = (recorded: Recorded): ServerRef | undefined =>
  recorded.serverId === undefined || recorded.nodeId === undefined
    ? undefined
    : { serverId: recorded.serverId, nodeId: recorded.nodeId };

/** The `serverId` and `nodeId` attributes of a server. */
const placed = (server: ServerRef | undefined): Pick<Recorded, "serverId" | "nodeId"> =>
  server === undefined ? {} : { serverId: server.serverId, nodeId: server.nodeId };

/**
 * Fail unless the target is self-hosted, the Compose is a `docker-compose`
 * file that holds the ownership marker of an Alchemy stack, any stack, for
 * its own id, and the destination passes {@link checkDestination}. The
 * Compose must run where state records it, on the Dokploy server when
 * state records no server (`VolumeBackupServerChanged`): Dokploy takes the
 * tar and uploads it on the Compose's server (`backupVolume` in
 * `utils/volume-backups/backup.ts:74-76` and `runVolumeBackup` in
 * `utils/volume-backups/utils.ts:109-132`, Dokploy v0.31.4). On a remote
 * server, before a create and before each deploy that enables the volume
 * backup, the server must take workloads and its Swarm must be one ready
 * manager node, the one state records if any ({@link serverPlacement}). To
 * enable the volume backup, or to make it, the Compose must take its file
 * from its row, the file must declare the volume and the service mount it,
 * under the Docker name state records, if any
 * ({@link VolumeBackupVolumeRenamed}), and the service's running containers
 * must mount that Docker volume where the file says, on the Compose's
 * server ({@link checkMount}). A recorded volume backup can be disabled
 * whatever the Compose now holds and wherever it now runs, with the server
 * unreachable too.
 */
const admit = Effect.fn(function* (
  desired: DesiredVolumeBackup,
  stamp: TargetStamp,
  recorded: Recorded | undefined,
) {
  if (stamp.instanceId === undefined) {
    return yield* new VolumeBackupUnsupported({ reason: "cloud", id: undefined });
  }
  const { composeId } = desired;
  const compose = yield* ComposeApi.one(composeId);
  const creates = recorded?.volumeBackupId === undefined;
  // State without a server counts as the Dokploy server only while the
  // Compose's row says so too.
  const recordedOn = recorded === undefined ? undefined : (recorded.serverId ?? null);
  const moved = recordedOn !== undefined && compose.serverId !== recordedOn;
  if (moved && (desired.enabled || creates)) {
    return yield* new VolumeBackupServerChanged({
      volumeBackupId: recorded?.volumeBackupId,
      composeId,
      recorded: recordedOn,
      live: compose.serverId,
    });
  }
  if (compose.composeType !== "docker-compose") {
    return yield* new VolumeBackupUnsupported({ reason: "compose-type", id: composeId });
  }
  const marker = compose.description === null ? undefined : decodeMarker(compose.description);
  if (marker?.projectId !== composeId) {
    return yield* new VolumeBackupUnsupported({ reason: "unmanaged", id: composeId });
  }
  // A disable of a volume backup already made reads no server: it stops a
  // job, which Dokploy runs from its own process.
  const recordedNode = recorded === undefined ? undefined : recordedServer(recorded);
  let placement: DockerApi.Placement = DockerApi.LOCAL;
  let server = compose.serverId === null && !moved ? undefined : recordedNode;
  if (!moved && compose.serverId !== null && (desired.enabled || creates || server === undefined)) {
    placement = yield* serverPlacement(compose.serverId, recorded?.nodeId);
    server = { serverId: placement.serverId, nodeId: placement.nodeId };
  }
  let volumeName = recorded?.volumeName;
  if (desired.enabled || volumeName === undefined) {
    if (compose.sourceType !== "raw") {
      return yield* new VolumeBackupUnsupported({ reason: "compose-source", id: composeId });
    }
    const model = yield* parseRenderedFile(compose.composeFile).pipe(
      Effect.catchTag("Dokploy.ComposeFileInvalid", () => Effect.undefined),
    );
    const declared =
      model === undefined
        ? ({ reason: "file" } as const)
        : declaredVolume(model, compose.appName, desired);
    if ("reason" in declared) {
      return yield* new VolumeBackupVolumeUndeclared({
        composeId,
        service: desired.service,
        volume: desired.volume,
        reason: declared.reason,
      });
    }
    if (volumeName !== undefined && declared.volumeName !== volumeName) {
      return yield* new VolumeBackupVolumeRenamed({
        composeId,
        volume: desired.volume,
        volumeName,
        declaredName: declared.volumeName,
      });
    }
    volumeName = declared.volumeName;
    if (desired.enabled) {
      yield* checkMount(
        composeIdentity(compose),
        desired.service,
        volumeName,
        declared.mountPoints,
        placement,
      );
    }
  }
  const destination = yield* DestinationApi.one(desired.destinationId);
  yield* checkDestination(destination, VolumeBackupUnsupported);
  return {
    composeAppName: compose.appName,
    volumeName,
    storage: storageOf(destination),
    server,
  } satisfies Admitted;
});

/**
 * Right before a write that makes or enables the volume backup, once every
 * other read, the version check and the state checkpoint are done: on a
 * remote server, the server must still take workloads with the Swarm node
 * checked for it ({@link serverPlacement}), and then the Compose, read
 * last, must still run where `admitted` found it
 * (`VolumeBackupServerChanged`). The Compose is read after the node, so a
 * transfer while the node is read shows in it.
 */
const recheckServer = Effect.fn(function* (
  composeId: string,
  admitted: Admitted,
  volumeBackupId: string | undefined,
) {
  if (admitted.server !== undefined) {
    yield* serverPlacement(admitted.server.serverId, admitted.server.nodeId);
  }
  const expected = admitted.server?.serverId ?? null;
  const live = (yield* ComposeApi.one(composeId)).serverId;
  if (live !== expected) {
    return yield* new VolumeBackupServerChanged({
      volumeBackupId,
      composeId,
      recorded: expected,
      live,
    });
  }
});

/**
 * The id of a volume backup of an older generation of this resource that
 * is still there under `RemovalPolicy.retain()`, while a replacement is in
 * flight or its delete of the old one has not finished: the engine would
 * keep it, and it would run beside the new one.
 */
const retainedGeneration = Effect.fn(function* (fqn: string) {
  if ((yield* Stack).resources[fqn]?.RemovalPolicy !== "retain") return undefined;
  const row = yield* stateRow(fqn, TYPE);
  let old = row?.status === "replacing" || row?.status === "replaced" ? row.old : undefined;
  while (old !== undefined) {
    const attr = old.attr as Recorded | undefined;
    if (attr !== undefined) {
      const volumeBackupId = attr.volumeBackupId ?? (yield* findAttempt(attr))?.volumeBackupId;
      if (volumeBackupId !== undefined && (yield* findVolumeBackup(volumeBackupId)) !== undefined) {
        return volumeBackupId;
      }
    }
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  return undefined;
});

/**
 * The attributes state records for older generations of this resource
 * that a replacement has not finished deleting, once their rows were made.
 */
const olderGenerations = Effect.fn(function* (fqn: string) {
  const row = yield* stateRow(fqn, TYPE);
  const found: Array<Settled> = [];
  let old = row?.status === "replacing" || row?.status === "replaced" ? row.old : undefined;
  while (old !== undefined) {
    const attr = old.attr as Recorded | undefined;
    if (attr?.volumeBackupId !== undefined) found.push(attr);
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  return found;
});

/** What a generation writes: the folder's parts, the volume and the destination. */
interface Placement {
  readonly composeId: string;
  readonly service: string;
  readonly volumeName: string;
  readonly destinationId: string;
  readonly prefix: string;
  readonly target: TargetStamp;
}

/** Whether tars named `<a>-<time>.tar` and `<b>-<time>.tar` can never share a name or a pattern. */
const tarsApart = (a: string, b: string) => {
  const left = `${a.toLowerCase()}-`;
  const right = `${b.toLowerCase()}-`;
  return !left.startsWith(right) && !right.startsWith(left);
};

/**
 * The exemption {@link checkFolder} takes for a generation placed at
 * `next`: an inventory row in exactly its folder counts as safe only when
 * it is an older generation of this resource, in `older`, that was
 * replaced for another volume alone. Its state and a fresh read of its
 * row must show the same instance, Compose, service, destination and
 * prefix as `next`, its own marker in `name`, a volume whose tars never
 * share a name with this one's, no retention and no `turnOff`. Two such
 * generations add tars to one folder and delete none. Anything else, a
 * row changed in the dashboard included, still counts.
 */
const replacedGeneration =
  (older: ReadonlyArray<Settled>, next: Placement) => (row: InventoryRow) =>
    Effect.gen(function* () {
      if (row.kind !== "volume-backup") return false;
      const recorded = older.find((attr) => attr.volumeBackupId === row.id);
      if (
        recorded?.markerValue === undefined ||
        recorded.target.origin !== next.target.origin ||
        recorded.target.organizationId !== next.target.organizationId ||
        recorded.target.instanceId !== next.target.instanceId ||
        recorded.composeId !== next.composeId ||
        recorded.service !== next.service ||
        recorded.destinationId !== next.destinationId ||
        recorded.prefix !== next.prefix ||
        row.volumeName !== recorded.volumeName ||
        !tarsApart(recorded.volumeName, next.volumeName)
      ) {
        return false;
      }
      const live = yield* findVolumeBackup(row.id);
      return (
        live !== undefined &&
        live.name === recorded.markerValue &&
        live.composeId === recorded.composeId &&
        SERVICE_IDS.every((field) => live[field] === null) &&
        live.serviceName === recorded.service &&
        live.serviceType === "compose" &&
        live.volumeName === recorded.volumeName &&
        live.destinationId === recorded.destinationId &&
        live.prefix === recorded.prefix &&
        live.keepLatestCount === null &&
        !live.turnOff
      );
    });

/** The attributes of a listed row, as `list` reports it. */
const listedAttributes = (
  row: VolumeBackupApi.ListedVolumeBackup,
  target: TargetStamp,
): VolumeBackupAttributes => {
  const composeAppName = row.compose?.appName ?? "";
  const scope = `${composeAppName}_`;
  return {
    volumeBackupId: row.volumeBackupId,
    appName: row.appName,
    composeId: row.composeId ?? "",
    composeAppName,
    service: row.serviceName ?? "",
    volume: row.volumeName.startsWith(scope) ? row.volumeName.slice(scope.length) : row.volumeName,
    volumeName: row.volumeName,
    destinationId: row.destinationId,
    prefix: row.prefix,
    schedule: row.cronExpression,
    enabled: row.enabled === true,
    target,
    // No node: nuke only disables and deletes the row, which reads no server.
    ...(row.compose?.serverId == null ? {} : { serverId: row.compose.serverId }),
    markerValue: row.name,
  };
};

/** Whether the volume backup exists, with a reported absence confirmed by its Compose's list. */
const volumeBackupExists = (output: VolumeBackupAttributes) =>
  confirmedExists(
    "volume-backup",
    output.target,
    output.volumeBackupId,
    Effect.map(findVolumeBackup(output.volumeBackupId), (live) => live !== undefined),
    Effect.map(composeVolumeBackups(output.composeId), (rows) =>
      rows.some((row) => row.volumeBackupId === output.volumeBackupId),
    ),
  );

/**
 * Bring the volume backup to the props: read it, check the witness, the
 * target and the folder, then write the whole volume backup with the
 * marker in `name`, and read it back. Every reconcile writes, also when the
 * row already holds every field: Dokploy saves the row before it
 * schedules the job, so a matching row does not show that an interrupted
 * write scheduled it.
 *
 * A declared prefix the row does not hold is written in place, to the
 * folder checked right before. Any write whose answer is lost can land
 * later, after writes that succeeded, so state first records the prefix
 * it sends among the unconfirmed ones, through `checkpoint`, and keeps it
 * there unless the write is confirmed.
 */
const converge = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly current: Settled;
  readonly desired: DesiredVolumeBackup;
  readonly admitted: Admitted;
  readonly owner: Owner;
  readonly older: ReadonlyArray<Settled>;
  readonly checkpoint: (attr: Recorded) => ReturnType<typeof checkpointAttributes>;
}) {
  const { current, desired, admitted } = input;
  const { volumeBackupId } = current;
  const target = yield* Target;
  const expected = workloadMarker(input.owner, "created", volumeBackupId);
  const readLive = Effect.flatMap(findVolumeBackup(volumeBackupId), (live) =>
    live === undefined
      ? Effect.fail(
          new ObjectGone({ object: "volume-backup", id: volumeBackupId, replaceable: true }),
        )
      : Effect.succeed(live),
  );
  const live = yield* readLive;
  if (!witnessed(live.name, current, expected, attemptName)) {
    return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: "marker" });
  }
  const changed = targetChange(live, current);
  if (changed !== undefined) {
    return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: changed });
  }
  const prefix = desired.prefix ?? current.prefix;
  const write = writeOf(desired, current.volumeName, prefix, expected);
  // Read again right before the write that enables the job: a backup made
  // since the last read could share the folder. The folder is the one the
  // write gives the row.
  yield* checkFolder(
    admitted.storage,
    `${admitted.composeAppName}_${current.service}`,
    prefix,
    volumeBackupId,
    VolumeBackupFolderAtRisk,
    replacedGeneration(input.older, {
      composeId: current.composeId,
      service: current.service,
      volumeName: current.volumeName,
      destinationId: desired.destinationId,
      prefix,
      target: current.target,
    }),
  );
  yield* target.assertWritable;
  // The prefix this write sends goes into state first, beside the one the
  // row was read with.
  const lost = stillUnconfirmed(current, live.prefix);
  const origin = createPrefixOf(current);
  const witness = withPrefixes(current, live.prefix, [...lost, prefix], origin);
  // Drift repair records nothing; it writes only the folder the row has.
  if (!(yield* input.checkpoint(witness)) && prefix !== live.prefix) {
    return yield* new VolumeBackupRepairNeedsDeploy({ fqn: input.fqn, change: "prefix" });
  }
  // A write that leaves the job enabled runs it on the Compose's server
  // from then on, so the server's node, then the Compose, are read again
  // right before.
  if (desired.enabled) yield* recheckServer(current.composeId, admitted, volumeBackupId);
  yield* VolumeBackupApi.update(volumeBackupId, write);
  // Dokploy keeps its jobs in its own process, so this verifies the
  // configuration, not a registered job.
  const written = yield* readLive;
  const moved = targetChange(written, witness);
  if (moved !== undefined) {
    return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: moved });
  }
  const fields = unapplied(written, write);
  if (fields.length > 0) return yield* new VolumeBackupWriteNotApplied({ volumeBackupId, fields });
  // This write is confirmed; earlier lost ones may still land.
  return withPrefixes<Settled>(
    {
      volumeBackupId,
      appName: live.appName,
      composeId: current.composeId,
      composeAppName: admitted.composeAppName,
      service: current.service,
      volume: current.volume,
      volumeName: current.volumeName,
      destinationId: desired.destinationId,
      prefix,
      schedule: desired.schedule,
      enabled: desired.enabled,
      target: current.target,
      ...placed(admitted.server),
      markerValue: expected,
      ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
    } satisfies VolumeBackupAttributes,
    prefix,
    lost,
    origin,
  );
});

/**
 * Write the volume backup disabled and read it back, then delete it and
 * read it gone. Dokploy's delete never cancels the job, which would then
 * fail at each tick until Dokploy restarts; a write that disables the row
 * does. It is sent also to a row that reads disabled: a disable that saved
 * the row and lost its answer may not have reached the cancel. The tars
 * stay in the bucket.
 */
const disableAndDelete = Effect.fn(function* (
  live: VolumeBackupApi.VolumeBackupRow,
  service: string,
) {
  const { volumeBackupId } = live;
  yield* VolumeBackupApi.update(volumeBackupId, {
    name: live.name,
    volumeName: live.volumeName,
    prefix: live.prefix,
    serviceName: service,
    // Dokploy v0.32.0 refuses to save some expressions earlier releases
    // stored, a disabled row's too. Disabled, `@daily` is not scheduled, but
    // a Dokploy that starts at that moment may still schedule it, until its
    // next start.
    cronExpression: nextRun(live.cronExpression, undefined).ok ? live.cronExpression : "@daily",
    destinationId: live.destinationId,
    enabled: false,
  });
  const disabled = yield* findVolumeBackup(volumeBackupId);
  if (disabled !== undefined && disabled.enabled !== false) {
    return yield* new VolumeBackupDisableUnconfirmed({ volumeBackupId });
  }
  yield* VolumeBackupApi.remove(volumeBackupId).pipe(
    Effect.catchTag("Dokploy.VolumeBackupNotFound", () => Effect.void),
  );
  if ((yield* findVolumeBackup(volumeBackupId)) !== undefined) {
    return yield* new VolumeBackupDeleteUnconfirmed({ volumeBackupId });
  }
});

/**
 * The rows other than `own` that a create of this resource whose answer
 * was lost made after its retry claimed its own: disabled, holding its
 * token in `name`, and on the Compose, service, volume and folder state
 * records.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string) {
  if (recorded.attempt === undefined) return [];
  const name = attemptName(recorded.attempt);
  return (yield* composeVolumeBackups(recorded.composeId)).filter(
    (row) =>
      row.volumeBackupId !== own &&
      row.name === name &&
      row.enabled !== true &&
      // A create is sent with one prefix, which later writes do not change.
      targetChange(row, recorded, [createPrefixOf(recorded)]) === undefined,
  );
});

/** Disable and delete each of {@link strays}. */
const removeStrays = Effect.fn(function* (recorded: Recorded, own: string) {
  const rows = yield* strays(recorded, own);
  if (rows.length > 0) yield* (yield* Target).assertDeletable;
  for (const row of rows) yield* disableAndDelete(row, recorded.service);
});

/**
 * The row `recorded` names, with its Compose's server, or `undefined`
 * once a read reports it gone and the Compose's list agrees. A list that
 * still shows it fails with {@link AbsenceNotConfirmed}.
 */
const placedRow = Effect.fn(function* (recorded: VolumeBackupAttributes) {
  const { volumeBackupId } = recorded;
  const live = yield* VolumeBackupApi.placed(volumeBackupId).pipe(
    Effect.catchTag("Dokploy.VolumeBackupNotFound", () => Effect.undefined),
  );
  if (live !== undefined) return live;
  const listed = yield* composeVolumeBackups(recorded.composeId);
  if (listed.some((row) => row.volumeBackupId === volumeBackupId)) {
    return yield* new AbsenceNotConfirmed({ object: "volume-backup", id: volumeBackupId });
  }
  return undefined;
});

/**
 * Fail unless a row drift read still holds what every write fixes, the
 * target and folder state records and, while enabled, the Compose on the
 * server state records. Drift detection compares the read's answer with
 * state, and would report a job that now runs on another server as
 * unchanged: each run resolves the Compose's server again. State keeps its
 * server and node.
 */
const checkDriftRead = Effect.fn(function* (
  live: VolumeBackupApi.PlacedVolumeBackupRow,
  recorded: VolumeBackupAttributes,
) {
  const { volumeBackupId } = recorded;
  const fields = [
    ...(live.turnOff ? ["turnOff"] : []),
    ...(live.keepLatestCount === null ? [] : ["keepLatestCount"]),
    ...(live.serviceType === "compose" ? [] : ["serviceType"]),
    ...(targetChange(live, recorded) === undefined ? [] : ["target"]),
  ];
  if (fields.length > 0) return yield* new VolumeBackupDrifted({ volumeBackupId, fields });
  if (live.enabled !== true) return;
  const recordedOn = recorded.serverId ?? null;
  const now = live.compose?.serverId ?? null;
  if (now !== recordedOn) {
    return yield* new VolumeBackupServerChanged({
      volumeBackupId,
      composeId: recorded.composeId,
      recorded: recordedOn,
      live: now,
    });
  }
});

/** Whether the live row differs from what the props would write. */
const drifted = Effect.fn(function* (output: VolumeBackupAttributes, desired: DesiredVolumeBackup) {
  const live = yield* findVolumeBackup(output.volumeBackupId);
  if (live === undefined || output.markerValue === undefined) return true;
  const write = writeOf(
    desired,
    output.volumeName,
    desired.prefix ?? output.prefix,
    output.markerValue,
  );
  return (
    targetChange(live, output) !== undefined ||
    // A row a lost write moved is written again, and its prefix confirmed.
    live.prefix !== output.prefix ||
    unapplied(live, write).length > 0
  );
});

/** A manual run that uploaded a tar, and the run row that shows it. */
export interface VolumeBackupRun {
  readonly deploymentId: string;
  /** When the run row says it finished, in milliseconds since the epoch. */
  readonly finishedAt: number | null;
}

/**
 * How long a manual run may take, all of it: the checks, the request, and
 * after a request that failed, the reads of its run row. Once it is over,
 * a run that was sent is reported unconfirmed.
 */
const RUN_WITHIN = Duration.minutes(10);

/** How often the run rows are read while a run's row is not final. */
const RUN_POLL = Duration.seconds(3);

/**
 * How long before the run rows are first read a tick of the job counts as
 * able to leave a new row. A run inserts its row only after it removed the
 * logs of old runs and made its own log file, on a remote server two SSH
 * commands, each allowed 99999 ms to connect
 * (`createDeploymentVolumeBackup` in `services/deployment.ts:537-591`,
 * `utils/process/execAsync.ts`, v0.31.4). A row inserted later still is
 * not told apart.
 */
const ROW_DELAY = Duration.minutes(5);

/**
 * How far this machine's clock and the Dokploy server's are assumed to be
 * apart at most. A tick is the panel's time, and the window it is looked
 * for in is this machine's, so the window is widened by this much at both
 * ends. Clocks further apart can let a scheduled run's row count as the
 * manual run's.
 */
const CLOCK_SKEW = Duration.minutes(2);

/**
 * Fail unless the live row is the one `volumeBackup` describes: its marker,
 * target, folder and destination, never stopping the service and keeping
 * every file, and, when `enabled` is given, enabled as it was then. The
 * folder is the attributes' prefix alone, never a pending one.
 */
const checkRunRow = Effect.fn(function* (
  live: VolumeBackupApi.VolumeBackupRow,
  volumeBackup: VolumeBackupAttributes,
  enabled?: boolean,
) {
  const { volumeBackupId, markerValue } = volumeBackup;
  if (markerValue === undefined || live.name !== markerValue) {
    return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: "marker" });
  }
  const changed = targetChange(live, volumeBackup, [volumeBackup.prefix]);
  if (changed !== undefined) {
    return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: changed });
  }
  const fields = unapplied(
    live,
    writeOf(
      {
        composeId: volumeBackup.composeId,
        service: volumeBackup.service,
        volume: volumeBackup.volume,
        destinationId: volumeBackup.destinationId,
        schedule: live.cronExpression,
        enabled: enabled ?? live.enabled ?? false,
        prefix: live.prefix,
      },
      live.volumeName,
      live.prefix,
      markerValue,
    ),
  );
  if (fields.length > 0) return yield* new VolumeBackupDrifted({ volumeBackupId, fields });
});

/**
 * Right before a manual run is sent, once every other read and the
 * version check are done: on a remote server, the server's node, then the
 * row read again with the Compose it belongs to. The row must still pass
 * {@link checkRunRow}, enabled as before, and the Compose must still run
 * where `admitted` found it. Dokploy reads the destination and the
 * Compose's server from the row when the run starts
 * (`utils/volume-backups/utils.ts:109-132`, `backup.ts:72-84`, v0.31.4),
 * so a change while the mount, the folder or the run rows were read, or a
 * transfer while the node was read, shows here.
 */
const authorizeRun = Effect.fn(function* (
  volumeBackup: VolumeBackupAttributes,
  admitted: Admitted,
  enabled: boolean,
) {
  if (admitted.server !== undefined) {
    yield* serverPlacement(admitted.server.serverId, admitted.server.nodeId);
  }
  const live = yield* VolumeBackupApi.placed(volumeBackup.volumeBackupId);
  yield* checkRunRow(live, volumeBackup, enabled);
  const expected = admitted.server?.serverId ?? null;
  const now = live.compose?.serverId ?? null;
  if (now !== expected) {
    return yield* new VolumeBackupServerChanged({
      volumeBackupId: volumeBackup.volumeBackupId,
      composeId: volumeBackup.composeId,
      recorded: expected,
      live: now,
    });
  }
  return live;
});

/**
 * After a run request that failed, the new run row that shows the run,
 * once it is no longer `running`; `undefined` when no row can be tied to
 * it. `fresh` reads the rows the first read did not show, every
 * {@link RUN_POLL} until the action's deadline ends it; a read that fails
 * is read again. The first row seen alone is the only one this follows,
 * and it is never traded for another. It is no one's once another new row
 * shows beside it, once it is gone, or when it shows while a tick of the
 * job could have made it (`scheduled`, given when it was seen), since a
 * scheduled run leaves a row just like it.
 */
const followRun = Effect.fn(function* <E, R>(
  fresh: Effect.Effect<ReadonlyArray<DeploymentApi.DeploymentRow>, E, R>,
  scheduled: (seenAt: number) => boolean,
) {
  let pinned: string | undefined;
  for (;;) {
    const rows = yield* fresh.pipe(Effect.orElseSucceed(() => undefined));
    if (rows !== undefined) {
      if (pinned === undefined && rows.length > 0) {
        // Read once the answer arrived, after anything sent again below
        // the SDK: the end of the window a tick is looked for in.
        if (rows.length > 1 || scheduled(yield* Clock.currentTimeMillis)) return undefined;
        pinned = rows[0]!.deploymentId;
      }
      if (pinned !== undefined) {
        const row = rows.find((item) => item.deploymentId === pinned);
        if (row === undefined || rows.length > 1) return undefined;
        if (row.status !== "running") return row;
      }
    }
    yield* Effect.sleep(RUN_POLL);
  }
});

/**
 * Tar the volume and upload it now, once, as the volume backup's job does,
 * enabled or not. Deploy never runs it.
 *
 * First the live row must be the one `volumeBackup` describes, with its
 * marker, target, folder and destination, never stopping the service and
 * keeping every file, and everything a deploy that enables it checks must
 * hold: the Compose runs where state records it, on a server that takes
 * workloads with the recorded Swarm node, and the service's containers
 * there mount the volume. Then the release must be one this provider was
 * tested on, and right before the run is sent the server's node, then the
 * row with the Compose's server, are read again ({@link authorizeRun}).
 *
 * Dokploy takes the tar and uploads it on the server the Compose runs on
 * (`runVolumeBackup` in `utils/volume-backups/utils.ts:109-171`, Dokploy
 * v0.31.4), so the destination must be reachable from there; the panel's
 * connection test reads it from the panel. Dokploy answers the request
 * once the run is over (`routers/volume-backups.ts:309-339`). Its empty
 * answer comes after the run made its row, which Dokploy keeps while
 * it is among the newest ten, so after it the run rows are read once, by
 * one request never sent again, and exactly one new row, final, is the
 * run's, whatever the schedule. `done` succeeds and `error`, as when the
 * server cannot reach the destination, fails with
 * {@link VolumeBackupRunFailed}; more than one new row is unconfirmed. An
 * answer of `false` means the run threw, before or after it made its row,
 * as when a failed run's cleanup also failed and left its row running:
 * with no new row it fails so too, with no row, and with one new `error`
 * row that counts as the run's, as when Dokploy could not make the run's
 * log file, with that row; anything else then is unconfirmed. Nothing
 * waits for a later run to stand in for a missing row. The request can
 * fail while the run goes on, as when it outlasts the client's timeout;
 * then the rows are read until one new row is final ({@link followRun}),
 * and only an `error` row that counts as the run's fails with
 * {@link VolumeBackupRunFailed}: a failed request never succeeds. Anything
 * else fails with {@link VolumeBackupRunUnconfirmed}.
 *
 * Dokploy gives no run id, so after an answer of `false` or a failed
 * request a new run row counts as the run's only while no scheduled run
 * could have left it: the job disabled, or its schedule with no run in any
 * time zone from {@link ROW_DELAY} before the first read of the run rows
 * until the answer to the read that showed the row arrived, both as the
 * row read right before the send shows them. The window is
 * {@link CLOCK_SKEW} wider at each end, on the assumption that this
 * machine's clock and the Dokploy server's are no further apart. A manual
 * run of an enabled job is so confirmed whenever Dokploy answers anything
 * but `false`. The whole action,
 * checks and request included, ends within ten minutes: one still going
 * then fails with {@link VolumeBackupRunUnconfirmed} once the run was
 * sent, and with `RequestFailed` (reason `Timeout`) before. Never
 * retried.
 *
 * Without a run id, some cases are not told apart: the run's own row
 * removed from the dashboard while another manual run or a scheduled run
 * leaves one; and after an answer of `false` or a request that never
 * reached Dokploy, a scheduled run that inserts its row later than
 * {@link ROW_DELAY} after its tick, or someone running the job from the
 * dashboard. The schedule checked is the one the row holds at the send,
 * and Dokploy cancels later ticks of an old schedule but not one already
 * running (`utils/volume-backups/utils.ts:69-79`), so a tick that started
 * just before the job was disabled or rescheduled can still insert its row
 * afterwards: after an answer of `false` or a lost request within five
 * minutes of a schedule change, the row may be that tick's. After changing
 * a job's schedule or disabling it, wait five minutes before a manual run
 * whose result you rely on. For a certain result, run it while the volume backup
 * is disabled and no one else runs it, or check its run history.
 *
 * @example
 * ```typescript
 * const run = yield* Dokploy.runVolumeBackup(uploads);
 * ```
 */
export const runVolumeBackup = Effect.fn("Dokploy.runVolumeBackup")(function* (
  volumeBackup: VolumeBackupAttributes,
) {
  const { volumeBackupId } = volumeBackup;
  let sent = false;
  return yield* runOnce(volumeBackup, () => {
    sent = true;
  }).pipe(
    Effect.timeoutOrElse({
      duration: RUN_WITHIN,
      orElse: () =>
        Effect.fail<VolumeBackupRunUnconfirmed | RequestFailed>(
          sent
            ? new VolumeBackupRunUnconfirmed({ volumeBackupId })
            : new RequestFailed({
                operation: "runVolumeBackup",
                reason: "Timeout",
                description: "its checks did not finish within ten minutes, so no run was sent",
              }),
        ),
    }),
  );
});

/** {@link runVolumeBackup} without its deadline; `sending` is called right before the run is sent. */
const runOnce = Effect.fn(function* (volumeBackup: VolumeBackupAttributes, sending: () => void) {
  const target = yield* Target;
  const stamp = yield* target.bind(volumeBackup.target);
  const { volumeBackupId } = volumeBackup;
  const first = yield* VolumeBackupApi.one(volumeBackupId);
  yield* checkRunRow(first, volumeBackup);
  const desired: DesiredVolumeBackup = {
    composeId: volumeBackup.composeId,
    service: volumeBackup.service,
    volume: volumeBackup.volume,
    destinationId: volumeBackup.destinationId,
    schedule: first.cronExpression,
    enabled: true,
    prefix: volumeBackup.prefix,
  };
  const admitted = yield* admit(desired, stamp, volumeBackup);
  yield* checkFolder(
    admitted.storage,
    `${admitted.composeAppName}_${volumeBackup.service}`,
    volumeBackup.prefix,
    volumeBackupId,
    VolumeBackupFolderAtRisk,
  );
  const runs = DeploymentApi.allByType("volumeBackup", volumeBackupId);
  const from = yield* Clock.currentTimeMillis;
  const before = new Set((yield* runs).map((row) => row.deploymentId));
  const fresh = Effect.map(runs, (rows) => rows.filter((row) => !before.has(row.deploymentId)));
  const enabled = first.enabled ?? false;
  yield* target.assertWritable;
  const authorized = yield* authorizeRun(volumeBackup, admitted, enabled);
  // Whether a tick of the job could have left a row seen at `seenAt`, from
  // the row as the run was sent: its schedule may have changed since the
  // first read, the Dokploy process's time zone is not shown, a scheduled
  // run inserts its row some time after its tick, and the two clocks may
  // be apart.
  const skew = Duration.toMillis(CLOCK_SKEW);
  const scheduled = (seenAt: number) =>
    (authorized.enabled ?? false) &&
    runsBetweenInAnyZone(
      authorized.cronExpression,
      from - Duration.toMillis(ROW_DELAY) - skew,
      seenAt + skew,
    );
  const unconfirmed = new VolumeBackupRunUnconfirmed({ volumeBackupId });
  sending();
  const sent = yield* Effect.result(VolumeBackupApi.runManually(volumeBackupId));
  if (Result.isSuccess(sent)) {
    // Dokploy answered, so the run is over and its row final. The rows are
    // read by one request: a retry would read later, when a scheduled run
    // may have left a row.
    const after = yield* Effect.result(fresh.pipe(Retry.none));
    // When the answer to the read arrived, after anything sent again below
    // the SDK: the end of the window a tick is looked for in.
    const seenAt = yield* Clock.currentTimeMillis;
    const rows = Result.isSuccess(after) ? after.success : undefined;
    const [run] = rows ?? [];
    // Dokploy answers `false` when the run threw, which does not tell
    // whether it made its row: with no row, with an `error` row when it
    // could not make the run's log file (`services/deployment.ts:598-618`),
    // or with a row left running when a failed run's cleanup failed too
    // (`utils/volume-backups/utils.ts:162-174`). Any row may be a
    // scheduled run's.
    if (sent.success === false) {
      if (rows?.length === 0) {
        return yield* new VolumeBackupRunFailed({ volumeBackupId, deploymentId: undefined });
      }
      if (rows?.length !== 1 || run?.status !== "error" || scheduled(seenAt)) {
        return yield* unconfirmed;
      }
      return yield* new VolumeBackupRunFailed({ volumeBackupId, deploymentId: run.deploymentId });
    }
    // The empty answer comes after the run made its row, and Dokploy prunes
    // only rows beyond its newest ten
    // (`runVolumeBackup` in `utils/volume-backups/utils.ts:109-199`,
    // `removeLastTenDeployments` in `services/deployment.ts:697-711`), so one new
    // final row is this run's whatever the schedule. More than one is not
    // told apart.
    if (rows?.length !== 1 || run === undefined) return yield* unconfirmed;
    if (run.status === "error") {
      return yield* new VolumeBackupRunFailed({ volumeBackupId, deploymentId: run.deploymentId });
    }
    if (run.status !== "done") return yield* unconfirmed;
    return { deploymentId: run.deploymentId, finishedAt: run.finishedAt } satisfies VolumeBackupRun;
  }
  // The request failed, and the run may go on. A row seen while a tick of
  // the enabled job could have made it may be the scheduled run's.
  const run = yield* followRun(fresh, scheduled);
  if (run?.status === "error") {
    return yield* new VolumeBackupRunFailed({ volumeBackupId, deploymentId: run.deploymentId });
  }
  return yield* unconfirmed;
});

export const VolumeBackupProvider = () =>
  Provider.succeed(VolumeBackup, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["volumeBackupId", "appName"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new VolumeBackupRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, VolumeBackupTypeChanged);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // A volume backup never moves to another Compose, service or volume:
      // the new one is made, in its own folder, before the old one is
      // deleted.
      const replace = { action: "replace" } as const;
      const { composeId, service, volume } = news as Partial<VolumeBackupProps>;
      const declared =
        isResolved(composeId) && isResolved(service) && isResolved(volume)
          ? yield* checkTarget({ composeId, service, volume })
          : undefined;
      if (declared === undefined || !sameTarget(declared, recorded)) {
        // The engine would keep a retained old volume backup running beside
        // the new one, so a replacement that might happen is refused before
        // any write.
        if ((yield* Stack).resources[fqn]?.RemovalPolicy === "retain") {
          return yield* new VolumeBackupUnsupported({
            reason: "retained",
            id: recorded.volumeBackupId,
          });
        }
        return replace;
      }
      // An older generation still there, now under retain(), would be
      // dropped from state still running once this one settles, even
      // when nothing else changed.
      const retained = yield* retainedGeneration(fqn);
      if (retained !== undefined) {
        return yield* new VolumeBackupUnsupported({ reason: "retained", id: retained });
      }
      if (recorded.volumeBackupId === undefined) return undefined;
      if (!(yield* volumeBackupExists(recorded))) return replace;
      if (!isResolved(news)) return undefined;
      const desired = yield* checkProps(news as VolumeBackupProps);
      if (yield* drifted(recorded, desired)) return { action: "update" as const };
      if ((yield* strays(recorded, recorded.volumeBackupId)).length > 0) {
        return { action: "update" as const };
      }
      // Nothing to write, but the Compose may have rolled out and the
      // destination changed since the last deploy, and a backup made since
      // then could share the folder.
      const admitted = yield* admit(desired, recorded.target, recorded);
      yield* checkFolder(
        admitted.storage,
        `${recorded.composeAppName}_${recorded.service}`,
        recorded.prefix,
        recorded.volumeBackupId,
        VolumeBackupFolderAtRisk,
        replacedGeneration(yield* olderGenerations(fqn), {
          ...recorded,
          destinationId: desired.destinationId,
        }),
      );
      return undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new VolumeBackupRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, VolumeBackupTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.volumeBackupId === undefined) return output;
        // One read of the row, with its Compose's server, shows whether it
        // exists and where it runs; a miss counts only once the Compose's
        // list agrees.
        const live = yield* placedRow(recorded);
        if (live === undefined) return undefined;
        // Drift repair leaves a row it reads as unchanged alone, so a
        // dashboard change that makes the runs unsafe fails here. Only once
        // the marker is recorded: before that, the deploy that resumes the
        // create writes every field anyway.
        if (recorded.markerValue === undefined) return recorded;
        yield* checkDriftRead(live, recorded);
        // An enabled job on a server must also run on the recorded node.
        // The row is read again after the node, so a transfer, or a
        // delete, while the node is read shows in it. A volume backup on
        // the Dokploy server, or disabled, reads no node; a deploy with
        // `enabled: false` and destroy do not come here.
        if (live.enabled === true && recorded.serverId !== undefined) {
          yield* serverPlacement(recorded.serverId, recorded.nodeId);
          const final = yield* placedRow(recorded);
          if (final === undefined) return undefined;
          yield* checkDriftRead(final, recorded);
        }
        return recorded;
      }
      const volumeBackupId = (olds as { readonly volumeBackupId?: unknown } | undefined)
        ?.volumeBackupId;
      if (volumeBackupId !== undefined) {
        return yield* new VolumeBackupUnsupported({
          reason: "adoption",
          id: typeof volumeBackupId === "string" ? volumeBackupId : undefined,
        });
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no volume backup is claimed by its name.
      return undefined;
    }),

    /**
     * Every volume backup an Alchemy stack created on the target, from any
     * stack and stage: those whose `name` is a `created` marker naming the
     * volume backup's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the
     * origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const listed: Array<VolumeBackupAttributes> = [];
      for (const environment of yield* ProjectApi.serviceIds()) {
        for (const composeId of environment.compose) {
          for (const row of yield* composeVolumeBackups(composeId)) {
            const marker = decodeMarker(row.name);
            if (marker?.origin !== "created" || marker.projectId !== row.volumeBackupId) continue;
            listed.push(listedAttributes(row, stamp));
          }
        }
      }
      return listed;
    }),

    // Volume backups go before the Compose services, environments and
    // projects that hold them.
    nuke: { dependsOn: ["Dokploy.Compose", "Dokploy.Environment", "Dokploy.Project"] },

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new VolumeBackupRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, VolumeBackupTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      if (recorded !== undefined && !sameTarget(recorded, desired)) {
        return yield* new VolumeBackupUnsupported({
          reason: "move",
          id: recorded.volumeBackupId,
          destroyUnfinished: (yield* resumedDestroy(fqn, TYPE, instanceId)) !== undefined,
        });
      }
      const owner = yield* currentOwner(fqn);
      const retained = yield* retainedGeneration(fqn);
      if (retained !== undefined) {
        return yield* new VolumeBackupUnsupported({ reason: "retained", id: retained });
      }
      const admitted = yield* admit(desired, stamp, recorded);
      const attributesOf = (
        volumeBackupId: string,
        appName: string,
        prefix: string,
        attempt: string | undefined,
      ) =>
        ({
          volumeBackupId,
          appName,
          composeId: desired.composeId,
          composeAppName: admitted.composeAppName,
          service: desired.service,
          volume: desired.volume,
          volumeName: admitted.volumeName,
          destinationId: desired.destinationId,
          prefix,
          schedule: desired.schedule,
          enabled: false,
          target: stamp,
          ...placed(admitted.server),
          ...(attempt === undefined ? {} : { attempt }),
        }) satisfies VolumeBackupAttributes;
      let current = recorded?.volumeBackupId === undefined ? undefined : recorded;
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          current = attributesOf(
            found.volumeBackupId,
            found.appName,
            recorded.prefix,
            recorded.attempt,
          );
        }
      }
      // A retry reuses the folder its token was sent with, and the write
      // after the create moves the row to a prefix declared since. Without
      // a declared one, the generated folder is fixed per generation.
      const prefix =
        current?.prefix ??
        recorded?.prefix ??
        desired.prefix ??
        (yield* createPhysicalName({ id, instanceId }));
      const older = yield* olderGenerations(fqn);
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      if (current === undefined) {
        yield* checkFolder(
          admitted.storage,
          `${admitted.composeAppName}_${desired.service}`,
          prefix,
          undefined,
          VolumeBackupFolderAtRisk,
          replacedGeneration(older, {
            composeId: desired.composeId,
            service: desired.service,
            volumeName: admitted.volumeName,
            destinationId: desired.destinationId,
            prefix,
            target: stamp,
          }),
        );
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID();
        const attempt = {
          attempt: token,
          target: stamp,
          composeId: desired.composeId,
          service: desired.service,
          volume: desired.volume,
          volumeName: admitted.volumeName,
          prefix,
          ...placed(admitted.server),
        };
        yield* target.assertWritable;
        if (!(yield* checkpoint(attempt))) return yield* new VolumeBackupRepairNeedsDeploy({ fqn });
        yield* recheckServer(desired.composeId, admitted, undefined);
        // Disabled until the full write, so a create that lands while its
        // answer is lost leaves no job running.
        const sent = yield* Effect.result(
          VolumeBackupApi.create(desired.composeId, {
            ...writeOf(desired, admitted.volumeName, prefix, attemptName(token)),
            enabled: false,
          }),
        );
        const refused = Result.isFailure(sent) ? sent.failure : undefined;
        // Refusals Dokploy answers before it inserts anything.
        if (
          refused?._tag === "Dokploy.VolumeBackupInputRefused" ||
          refused?._tag === "Dokploy.VolumeBackupTargetRefused" ||
          refused?._tag === "Dokploy.VolumeNotOwnedByService"
        ) {
          return yield* refused;
        }
        // Found by its token even when the create answered: a create whose
        // answer an earlier run lost can land late and hold the same one.
        const made = yield* findAttempt(attempt);
        if (made === undefined) {
          // A 400 is an answer: Dokploy refused, and inserted nothing.
          if (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
            return yield* refused;
          }
          return yield* new VolumeBackupCreateUnconfirmed({ fqn });
        }
        if (Result.isSuccess(sent) && sent.success.volumeBackupId !== made.volumeBackupId) {
          return yield* new VolumeBackupOwnershipAmbiguous({
            volumeBackupIds: [sent.success.volumeBackupId, made.volumeBackupId],
          });
        }
        current = attributesOf(made.volumeBackupId, made.appName, prefix, token);
        yield* checkpoint(current);
      }
      // Before the folder check, which such a row, in the same folder,
      // would fail.
      yield* removeStrays(current, current.volumeBackupId);
      return yield* converge({ fqn, current, desired, admitted, owner, older, checkpoint });
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, VolumeBackupTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const volumeBackupId =
        recorded.volumeBackupId ?? (yield* findAttempt(recorded))?.volumeBackupId;
      if (volumeBackupId === undefined) return;
      yield* removeStrays(recorded, volumeBackupId);
      const live = yield* findVolumeBackup(volumeBackupId);
      if (live === undefined) return;
      if (force === true) {
        // Nuke passes what `list` saw: a created marker naming this id.
        const listed =
          recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
        if (
          listed?.origin !== "created" ||
          listed.projectId !== volumeBackupId ||
          live.name !== recorded.markerValue
        ) {
          return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: "marker" });
        }
      } else {
        const expected = workloadMarker(yield* currentOwner(fqn), "created", volumeBackupId);
        if (!witnessed(live.name, recorded, expected, attemptName)) {
          return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: "marker" });
        }
      }
      const changed = targetChange(live, recorded);
      if (changed !== undefined) {
        return yield* new VolumeBackupOwnershipChanged({ volumeBackupId, reason: changed });
      }
      yield* target.assertDeletable;
      yield* disableAndDelete(live, recorded.service);
    }),
  });
