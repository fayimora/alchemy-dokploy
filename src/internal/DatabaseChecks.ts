import { isResolved } from "alchemy/Diff";
import { Data, Duration, Effect, Redacted } from "effect";
import type {
  Credentials,
  DatabaseDetail,
  DatabaseKind,
  Engine,
  PasswordEngine,
} from "../api/database.ts";
import type * as DockerApi from "../api/docker.ts";
import { DatabaseServiceUnsupported, unsupportedService } from "./DatabaseDeploy.ts";
import { DEFAULT_SETTLE, DEFAULT_TIMEOUT, MAX_SETTLE, MAX_TIMEOUT } from "./Deploy.ts";
import { envKeys, prepareEnv, type EnvMap } from "./Env.ts";
import { renameUnsupportedMessage } from "./Rename.ts";
import { UNUSABLE, type UnusableReason } from "./ServerPlacement.ts";
import { typeChangedMessage } from "./StateRow.ts";
import { DOCKER_STOP_GRACE, explicitMounts, SWARM } from "./Swarm.ts";

// What a database engine is, the typed errors of the database lifecycle,
// and the checks it runs on props, rows and services without sending any
// request. The lifecycle itself is in `Database.ts`.

/** The props every database engine takes. */
export interface DatabaseProps {
  /** The environment the database belongs to. It cannot change. */
  environmentId: string;
  /**
   * The remote server of `Dokploy.Server` the database runs on, such as
   * `server.serverId`; left out, it runs on the Dokploy server. It cannot
   * change.
   */
  serverId?: string;
  /** Display name. Defaults to the generated `appName` base. */
  name?: string;
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The engine's official image with a full version tag, such as
   * `postgres:17.5-alpine`. After create it only moves up within the same
   * release series, such as a Postgres major version, and variant.
   * `Dokploy.Postgres` takes some other images too.
   */
  image: string;
  /**
   * The database user's password: 16 to 128 letters, digits, `_` or `-`,
   * starting with a letter or digit. A plain string is refused, since the
   * plan would print it. It sits in state as a prop.
   */
  password: Redacted.Redacted<string>;
  /**
   * The host port to publish the database on, on the machine it runs on:
   * the Dokploy server, or the server `serverId` names. It forwards to the
   * engine's port in the container. `null` closes it; omitted leaves the
   * live port alone.
   */
  externalPort?: number | null;
  /**
   * More env variables for the database's container. Omitted leaves the
   * live env alone; given, it replaces the whole env. The engine's own keys,
   * shell settings such as `SHELLOPTS` and `${{...}}` references are refused.
   */
  env?: EnvMap;
  /** How long a deploy may take, from just before it is sent. Default 10 minutes, at most 1 hour. */
  timeout?: Duration.Input;
  /** How long the new task must keep running unchanged. Default 10 seconds, at most 5 minutes. */
  settle?: Duration.Input;
}

/** What the last successful deploy ran, one component per input. */

/** The columns fixed when the official image first initializes the data directory. */
export interface DatabaseIdentity {
  readonly databaseName?: string;
  readonly databaseUser?: string;
  /** MySQL and MariaDB. Never recorded; compared with the row in memory. */
  readonly rootPassword?: Redacted.Redacted<string>;
}

export type IdentityField = keyof DatabaseIdentity;

/** An image tag this provider accepts, parsed. */
export interface ParsedImage {
  readonly repository: string;
  /**
   * The version that may only move up: the engine's for its official
   * image, the extension's for an {@link ImageFamily}, or `undefined` for
   * a tag that states none, such as `pg18`. Two versions compare only
   * within one repository.
   */
  readonly version: ReadonlyArray<number> | undefined;
  /** The engine's release series the image runs; the data moves only within it. */
  readonly series: string;
  /** The text after the version's `-`, such as `alpine`, or `undefined`. */
  readonly variant: string | undefined;
}

/** Images of another repository than the official one that run the same engine with an extension. */
export interface ImageFamily {
  /** The repository, written bare. */
  readonly repository: string;
  /**
   * Matches a whole tag, with the groups `major`, the engine's major
   * version, and where the tag states them `version`, the extension's, and
   * `variant`.
   */
  readonly tag: RegExp;
  /** The forms `tag` matches in words, with an example, for the refusal of another tag. */
  readonly tagForms: string;
}

/** A database engine's descriptor. */
export interface DatabaseEngine<E extends Engine, Id extends string, P extends DatabaseProps> {
  readonly engine: E;
  /** The resource type, such as `Dokploy.Postgres`. */
  readonly type: string;
  /** The prop and attribute naming the database's id, such as `postgresId`. */
  readonly idField: Id;
  /** The official image repository, written bare. */
  readonly repository: string;
  /** How many numbers a full version tag has: `17.5` is 2, `8.4.3` is 3. */
  readonly versionParts: 2 | 3;
  /**
   * The release series of a full version, within which the engine's data
   * directory may move up in place, or `undefined` for a version this
   * provider does not support.
   */
  readonly series: (version: ReadonlyArray<number>) => string | undefined;
  /** The other images this provider runs the engine from. Their digest is optional. */
  readonly families?: ReadonlyArray<ImageFamily>;
  /**
   * The only image variants this provider runs, such as `alpine`, when
   * not every variant shuts the engine down cleanly under Dokploy.
   */
  readonly variants?: ReadonlyArray<string>;
  /** The port the engine listens on in its container. */
  readonly port: number;
  /** Where the image keeps its data, which the data volume must be mounted on. */
  readonly dataTarget: (image: ParsedImage) => string;
  /**
   * Whether the engine keeps its data in its working directory, as Redis
   * writes its snapshot there. A running service may then start in the
   * image's own directory or the data target only.
   */
  readonly dataInWorkingDir?: boolean;
  /** Env keys the engine's image reads to initialize, authenticate or place its data. */
  readonly reservedEnv: RegExp;
  /**
   * The env key that moves the image's data directory, such as `PGDATA`.
   * A running service may set it only to the data target.
   */
  readonly dataEnv?: string;
  /**
   * Running env entries (`KEY=value`) that can keep part of the data off
   * the data volume whatever their value, such as Postgres's write-ahead
   * log directory.
   */
  readonly dataEnvOutside?: RegExp;
  /** The longest database user the engine accepts. */
  readonly maxUserLength?: number;
  /** Database users the engine refuses. */
  readonly reservedUsers?: ReadonlyArray<string>;
  /** The identity the props declare; each one is checked and never changes. */
  identity(props: P): DatabaseIdentity;
  /** What `create` takes besides the common fields. */
  credentials(props: P): Credentials[E];
  /**
   * How the password changes: in the running database through
   * `changePassword`, or by writing the row and deploying, for an engine
   * that reads it only at start. Redis has no `changePassword` that lasts.
   */
  readonly rotation: E extends PasswordEngine ? "changePassword" | "deploy" : "deploy";
  /**
   * The env string Dokploy builds for the container before it appends the
   * row's env, from the row's columns. Fixtures: `docker.getConfig.<engine>.json`.
   */
  readonly containerEnv: (row: DatabaseDetail) => string;
  /** The entrypoint Dokploy gives the container, or `null` for the image's. */
  readonly command: string | null;
  /** The arguments Dokploy gives the container, from the row's columns. */
  readonly args: (row: DatabaseDetail) => ReadonlyArray<string>;
  /**
   * Other arguments that run the same program: a service deployed by
   * another Dokploy release keeps the ones it got until its next deploy.
   */
  readonly otherArgs?: (row: DatabaseDetail) => ReadonlyArray<string>;
  /**
   * Whether a running service's arguments are the ones Dokploy gives the
   * container, whatever password they carry. Without it, a running service
   * may have none.
   */
  readonly runningArgs?: (args: ReadonlyArray<string>) => boolean;
  /**
   * The shortest stop grace period, in nanoseconds, the engine needs to
   * save its data when its task is replaced. Without it, any period.
   */
  readonly minStopGrace?: number;
  /** A live column of the engine this provider does not support, or `undefined`. */
  readonly unsupported?: (row: DatabaseDetail) => string | undefined;
}

export type AnyEngine = DatabaseEngine<Engine, string, DatabaseProps>;

// ---------------------------------------------------------------------------
// Errors. Each carries the engine and, where there is one, the database id,
// never a password, an env value or Dokploy's text.

/** A prop failed its check. Nothing was sent. */
export class DatabaseInvalidProps extends Data.TaggedError("Dokploy.DatabaseInvalidProps")<{
  readonly engine: DatabaseKind;
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.engine} prop ${this.field} ${this.reason}. Nothing was sent to Dokploy.`;
  }
}

export type ImageChangeReason = "repository" | "series" | "variant" | "downgrade" | "unparsed";

const IMAGE_TAILS: Record<ImageChangeReason, string> = {
  repository:
    "it moves to an image of another repository, which may lack an extension the database uses or sort text differently under existing indexes",
  series:
    "it moves to another release series, such as a new Postgres major version, which needs a dump and restore into a new database, and for Postgres a data directory Dokploy fixed at create",
  variant:
    "it changes the variant, such as alpine, whose C library sorts text differently under existing indexes",
  downgrade: "it does not move the version up, and a database cannot be moved down",
  unparsed:
    "the image the database runs is not one this provider can compare, so no change is known to be safe",
};

/** The image may not change this way. Nothing was changed. */
export class DatabaseImageChangeRefused extends Data.TaggedError(
  "Dokploy.DatabaseImageChangeRefused",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly reason: ImageChangeReason;
}> {
  override get message() {
    return `The image of ${this.engine} database ${this.databaseId} cannot change as declared: ${IMAGE_TAILS[this.reason]}. Nothing was changed. To start over, declare a new database under another logical id and move the data by hand.`;
  }
}

export type ReplacementReason = "environment" | "server" | "gone" | IdentityField;

/**
 * The deploy would replace the database, which this resource never does:
 * its environment or a column fixed at its first start would change, or
 * it was adopted or is declared by id and no longer exists. Nothing was
 * changed.
 */
export class DatabaseReplacementRefused extends Data.TaggedError(
  "Dokploy.DatabaseReplacementRefused",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly reason: ReplacementReason;
}> {
  override get message() {
    if (this.reason === "gone") {
      return `The ${this.engine} database ${this.databaseId} no longer exists. It was adopted or is declared by id, so it is never replaced, and nothing was changed.`;
    }
    if (this.reason === "environment") {
      return `The ${this.engine} database ${this.databaseId} would move to another environment, and a database never moves, so nothing was changed. Set environmentId back, or declare a new database under another logical id.`;
    }
    if (this.reason === "server") {
      return `The ${this.engine} database ${this.databaseId} would move to another server, or its server is not known yet. Its data volume stays on the machine it runs on, and a database made on another machine would start empty, so nothing was changed. Set serverId back, or declare a new database under another logical id and move the data by hand.`;
    }
    return `The ${this.reason} of ${this.engine} database ${this.databaseId} would change, but the database reads it only when it first starts on an empty volume, so nothing was changed. Set it back, or declare a new database under another logical id and move the data by hand.`;
  }
}

/**
 * The database runs somewhere other than state or the declaration says:
 * on another remote server, or on the Dokploy host instead of a server, or
 * the other way round. Nothing was changed.
 */
export class DatabaseNotOnServer extends Data.TaggedError("Dokploy.DatabaseNotOnServer")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  /** The server declared or recorded, or `null` for the Dokploy host. */
  readonly serverId: string | null;
  /** The server the row names, or `null` for the Dokploy host. */
  readonly live: string | null;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy host" : `server ${serverId}`;
    return `The ${this.engine} database ${this.databaseId} runs on ${place(this.live)}, not on ${place(this.serverId)}, so nothing was changed.`;
  }
}

/**
 * A database on a remote server has the name of an interrupted create of
 * this resource, but state records no create sent to that server with the
 * Swarm node checked for it, so this provider cannot tell the machine it
 * runs on from another that took the server's address. Nothing was
 * changed.
 */
export class DatabaseCreateUnrecorded extends Data.TaggedError("Dokploy.DatabaseCreateUnrecorded")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly serverId: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} on server ${this.serverId} has the name of an interrupted create of this resource, but state records no create sent to that server with the Swarm node checked for it. Nothing was changed. Check the database in Dokploy, delete it there if it is this resource's, then run the deploy or destroy again.`;
  }
}

/**
 * A write state cannot record first, as in drift repair, whose row is not
 * in flight: a create on a remote server (`create`) or an adoption label
 * on one (`adopt`), before state records the server and the Swarm node
 * checked for it, or a change to what a database runs (`repair`), before
 * state records that a deploy is due. Nothing was written.
 */
export class DatabaseRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.DatabaseRepairNeedsDeploy",
)<{
  readonly engine: DatabaseKind;
  readonly action: "create" | "adopt" | "repair";
  /** The server, when the database runs on one. */
  readonly serverId?: string;
  /** The database, when it exists, or for `create`, the one state records whose row is gone. */
  readonly databaseId?: string;
  /** For `create`: the Swarm service of the database state records, which may remain. */
  readonly appName?: string;
  /** For `create`: the data volume of the database state records, which remains. */
  readonly dataVolume?: string;
  /**
   * For `create`, when the declaration names the database by id: whether
   * it was adopted. No deploy creates such a database again.
   */
  readonly byId?: { readonly adopted: boolean };
}> {
  override get message() {
    if (this.action === "create" && this.appName !== undefined) {
      const where = this.serverId === undefined ? "" : ` on server ${this.serverId}`;
      const head = `Drift repair does not create ${this.engine} database ${this.databaseId} again: its row is gone, but Dokploy deletes the row even when it could not remove the service, so its Swarm service ${this.appName} may still run${where}, and a new database would start with an empty volume beside it. Its data volume ${this.dataVolume} is kept. Nothing was created.`;
      if (this.byId !== undefined) {
        const why = this.byId.adopted
          ? "It was adopted, so an ordinary deploy will not create it again either"
          : "The declaration names it by id, so an ordinary deploy will not create it again either";
        return `${head} ${why}. Check the service and the volume by hand, then remove the declaration or declare another database.`;
      }
      return `${head} Run a deploy, which creates it only once the old service is shown gone.`;
    }
    if (this.action === "create") {
      return `Drift repair does not create a ${this.engine} database on server ${this.serverId}: state cannot record the server and its Swarm node before the create is sent. Nothing was created. Run a deploy, which records them first.`;
    }
    if (this.action === "adopt") {
      return `The ${this.engine} database ${this.databaseId} on server ${this.serverId} was not adopted: state could not record the server and its Swarm node before the label is written. Nothing was written. Run a deploy, which records them first.`;
    }
    return `Drift repair does not change the image, env, password or external port of ${this.engine} database ${this.databaseId}: Dokploy stores such a change before it deploys it, and state cannot record first that a deploy is due, so a repair cut short would leave the change stored but not running. Nothing was sent. Run a deploy, which repairs and verifies it.`;
  }
}

/**
 * State records the database on a remote server with one Swarm node, and
 * the server now reports another, so its address may reach another
 * machine while the database and its data volume are still on the old
 * one. It is not created again there. Nothing was created.
 */
export class DatabaseNodeChanged extends Data.TaggedError("Dokploy.DatabaseNodeChanged")<{
  readonly engine: DatabaseKind;
  /** The database state records. */
  readonly databaseId: string;
  readonly serverId: string;
  /** The node state records for the database. */
  readonly recordedNodeId: string;
  /** The node the server reports now. */
  readonly nodeId: string;
}> {
  override get message() {
    return `State records ${this.engine} database ${this.databaseId} on server ${this.serverId} with Swarm node ${this.recordedNodeId}, but the server now reports node ${this.nodeId}, so the database was not created again: the server's address may now reach another machine, and the old one may still hold its data. Nothing was created. Check the machine that ran node ${this.recordedNodeId}, then run an ordinary deploy, not a drift repair.`;
  }
}

/**
 * The database's row is gone, but the Docker of its remote server was not
 * shown, within 60 seconds, to no longer run its Swarm service, or runs a
 * service of that name without the database's id in its owner label.
 * Dokploy deletes the row and answers even when it could not remove the
 * service over SSH. State keeps the database, and the next destroy checks
 * again. The data volume is kept either way.
 */
/**
 * The server of a database could not be shown to still run the Swarm node
 * state records: right before a remove, which was then not sent
 * (`remove-not-sent`), or after a deploy that was sent and verified
 * (`deploy-sent`). `reason` is why the server cannot take the database,
 * or `unread` when its row or its Swarm could not be read.
 */
export class DatabaseNodeUnverified extends Data.TaggedError("Dokploy.DatabaseNodeUnverified")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  readonly serverId: string;
  /** The node state records, when it records one. */
  readonly nodeId?: string;
  /** The service's id, when known. */
  readonly serviceId?: string;
  readonly phase: "remove-not-sent" | "deploy-sent";
  readonly reason: UnusableReason | "unread";
}> {
  override get message() {
    const why =
      this.reason === "unread" ? "its row or its Swarm could not be read" : UNUSABLE[this.reason];
    const node = this.nodeId === undefined ? "" : `, on the Swarm node ${this.nodeId},`;
    const service = `service ${this.appName}${this.serviceId === undefined ? "" : ` (${this.serviceId})`}`;
    return this.phase === "remove-not-sent"
      ? `Destroy could not check server ${this.serverId}${node} before removing ${this.engine} database ${this.databaseId} (${service}): ${why}. The remove was not sent, and state keeps the database. Check that Dokploy can reach the server, then run the destroy again.`
      : `The deploy of ${this.engine} database ${this.databaseId} (${service}) was sent and verified, but server ${this.serverId}${node} could not be checked again afterwards: ${why}. The Docker reads that verified the deploy may have come from another machine, so state keeps the deploy as due, and the next deploy checks again.`;
  }
}

export class DatabaseServiceRemovalUnconfirmed extends Data.TaggedError(
  "Dokploy.DatabaseServiceRemovalUnconfirmed",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  readonly serverId: string;
  /** The server's Swarm node the service ran on. */
  readonly nodeId: string;
  /** The service's id, when state records it. */
  readonly serviceId?: string;
  /** The id of a service with the name that is not the database's, when one was found. */
  readonly foreignServiceId?: string;
}> {
  override get message() {
    const foreign =
      this.foreignServiceId === undefined
        ? `could not be shown to no longer run its Swarm service ${this.appName}`
        : `runs a Swarm service ${this.foreignServiceId} named ${this.appName} that does not carry the database's id`;
    const id = this.serviceId === undefined ? "" : `the id ${this.serviceId}, `;
    return `The ${this.engine} database ${this.databaseId} is deleted, but server ${this.serverId} ${foreign}. Dokploy removes the service over SSH and answers the delete even when that failed. Check that Dokploy can reach the server. Remove a service on the server by hand only when all of these hold: \`docker info --format '{{.Swarm.NodeID}}'\` prints ${this.nodeId}, and \`docker service inspect\` of ${this.appName} shows ${id}the name ${this.appName} and ${this.databaseId} in its \`dokploy.application.id\` label. Never remove a service by its name alone, and keep the data volume ${this.appName}-data. Then run the destroy again: it checks again and sends nothing more.`;
  }
}

/** The live database uses something this provider does not support. Nothing was written. */
export class DatabaseUnsupported extends Data.TaggedError("Dokploy.DatabaseUnsupported")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly field: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} has a ${this.field} this provider does not support, or its Swarm service runs another one than Dokploy would deploy, so nothing was written. Set it back in the dashboard.`;
  }
}

/**
 * The running service may keep its data outside the data volume: an env
 * key or an entrypoint or argument override moves it there. A deploy would
 * start the database on the volume, which may hold none of its data.
 */
export class DatabaseDataOutsideVolume extends Data.TaggedError(
  "Dokploy.DatabaseDataOutsideVolume",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  /**
   * The env key, `command`, `args`, or `subpath` when the data mount
   * mounts a subdirectory of the volume.
   */
  readonly field: string;
}> {
  override get message() {
    if (this.field === "subpath") {
      return `The Swarm service of ${this.engine} database ${this.databaseId} mounts only a subdirectory of its data volume, so nothing was written: Dokploy's deploy mounts the whole volume, and the database would start on its root, which may hold none of that data. Move the data to the root of the volume by hand, deploy the database from the dashboard, and run again.`;
    }
    return `The Swarm service of ${this.engine} database ${this.databaseId} runs with a ${this.field} that may keep its data outside its data volume, so nothing was written: a deploy would start the database on the volume, which may hold none of that data. Move the data into the volume by hand, deploy the database from the dashboard, and run again.`;
  }
}

/** The database has no data mount, so a deploy would keep the data in the container. Nothing was deployed. */
export class DatabaseIncomplete extends Data.TaggedError("Dokploy.DatabaseIncomplete")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} has no data volume mount, so nothing was deployed: its data would live in the container. Remove the database in the dashboard and deploy again.`;
  }
}

/** A database's volume stays on the node that holds it, so it needs a Swarm of exactly one node. */
export class DatabaseSingleNodeRequired extends Data.TaggedError(
  "Dokploy.DatabaseSingleNodeRequired",
)<{
  readonly engine: DatabaseKind;
  /** `undefined` before the database is created. */
  readonly databaseId: string | undefined;
  /** How many nodes Swarm lists, or `undefined` when the list could not be read. */
  readonly nodes: number | undefined;
}> {
  override get message() {
    const found =
      this.nodes === undefined
        ? "the Swarm node list could not be read"
        : `Swarm lists ${this.nodes} nodes`;
    const withheld =
      this.databaseId === undefined
        ? `no ${this.engine} database was created`
        : `nothing was written to ${this.engine} database ${this.databaseId}`;
    return `A database's data volume stays on the node that holds it, so this provider runs databases only on a Swarm of exactly one node. Here ${found}, so ${withheld}.`;
  }
}

/** The row's database name, user or root password is not the declared one. Nothing was changed. */
export class DatabaseIdentityMismatch extends Data.TaggedError("Dokploy.DatabaseIdentityMismatch")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly field: IdentityField;
}> {
  override get message() {
    return `The ${this.field} Dokploy holds for ${this.engine} database ${this.databaseId} is not the declared one, so nothing was changed. Declare the value the database was created with, or set the row back in the dashboard.`;
  }
}

/** More than one database could be this resource, so none is claimed. */
export class DatabaseOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.DatabaseOwnershipAmbiguous",
)<{
  readonly engine: DatabaseKind;
  readonly databaseIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several ${this.engine} databases could belong to this resource: ${this.databaseIds.join(", ")}. Remove the extra ones or adopt one by id.`;
  }
}

/** The database's label names another stack, stage or logical id. */
export class DatabaseOwnedElsewhere extends Data.TaggedError("Dokploy.DatabaseOwnedElsewhere")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  /** The other owner, as `<stack>/<stage>/<logical id>`. */
  readonly owner: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} is managed by ${this.owner}, so nothing was changed. Remove it from that stack before declaring it here.`;
  }
}

/** The ownership label no longer has the value state recorded. Nothing more was changed. */
export class DatabaseOwnershipChanged extends Data.TaggedError("Dokploy.DatabaseOwnershipChanged")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `The run.alchemy.owner label of ${this.engine} database ${this.databaseId} no longer proves it is this resource's, so nothing more was changed. Check its Swarm labels in the dashboard.`;
  }
}

/** Another resource in this stack records the database, so it was not adopted. */
export class DatabaseManagedElsewhere extends Data.TaggedError("Dokploy.DatabaseManagedElsewhere")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly fqn: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} is already managed by ${this.fqn} in this stack, so it was not adopted and nothing was changed.`;
  }
}

/** The database belongs to another environment than the one declared. */
export class DatabaseNotInEnvironment extends Data.TaggedError("Dokploy.DatabaseNotInEnvironment")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly environmentId: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} does not belong to environment ${this.environmentId}.`;
  }
}

/** The database belongs to another organization than the target's. */
export class DatabaseNotInOrganization extends Data.TaggedError(
  "Dokploy.DatabaseNotInOrganization",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} belongs to another organization.`;
  }
}

/** Adopting with the given env would drop keys the live env has. It names the keys, never the values. */
export class DatabaseAdoptionWouldDropEnvKeys extends Data.TaggedError(
  "Dokploy.DatabaseAdoptionWouldDropEnvKeys",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly keys: ReadonlyArray<string>;
}> {
  override get message() {
    return `The env of ${this.engine} database ${this.databaseId} has keys the props lack: ${this.keys.join(", ")}. Add them to the props or remove them in Dokploy first. Nothing was written.`;
  }
}

/** An adoption by id never completed, and the declaration no longer names the database. */
export class DatabaseAdoptionWithdrawn extends Data.TaggedError(
  "Dokploy.DatabaseAdoptionWithdrawn",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `Adopting ${this.engine} database ${this.databaseId} never completed, and the declaration no longer names it by id, so it was not claimed. Name it again with adopt(true), or remove the resource from the stack.`;
  }
}

/** The id prop changed after the database was deployed. */
export class DatabaseIdChanged extends Data.TaggedError("Dokploy.DatabaseIdChanged")<{
  readonly engine: DatabaseKind;
  readonly from: string;
  readonly to: string;
}> {
  override get message() {
    return `This resource manages ${this.engine} database ${this.from}; it cannot switch to ${this.to}. Declare the other database under a new logical id.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class DatabaseTypeChanged extends Data.TaggedError("Dokploy.DatabaseTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("database", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class DatabaseRenameUnsupported extends Data.TaggedError(
  "Dokploy.DatabaseRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("database", this.fqn, this.formerFqns);
  }
}

/**
 * Dokploy stores an external port its service does not publish. A deploy
 * would publish it without the check that the port is free, so nothing
 * was deployed.
 */
export class DatabasePortUnpublished extends Data.TaggedError("Dokploy.DatabasePortUnpublished")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly port: number;
}> {
  override get message() {
    return `Dokploy stores external port ${this.port} for ${this.engine} database ${this.databaseId}, but its service does not publish it, and a deploy would publish it without checking that the port is free. Nothing was deployed. Clear the external port in the dashboard, then run again.`;
  }
}

/**
 * The declaration closes the external port, and Dokploy stores none, but
 * the database's service still publishes one over TCP. Dokploy's own
 * deploy publishes only the port the row stores, and nothing was sent.
 */
export class DatabasePortStillPublished extends Data.TaggedError(
  "Dokploy.DatabasePortStillPublished",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  /** The host port the service publishes. */
  readonly port: number;
  readonly serverId?: string;
}> {
  override get message() {
    const where = this.serverId === undefined ? "" : ` on server ${this.serverId}`;
    return `The external port of ${this.engine} database ${this.databaseId} is declared closed, and Dokploy stores none, but its Swarm service ${this.appName}${where} still publishes port ${this.port}, so it is not reported closed. Nothing was sent. Redeploy the database in the Dokploy dashboard, which publishes only the port the row stores, then run again.`;
  }
}

/**
 * The database's Swarm service could not be read, or is not the
 * database's own, so the port it publishes is unknown and none is reported.
 */
export class DatabasePortUnknown extends Data.TaggedError("Dokploy.DatabasePortUnknown")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  readonly serverId?: string;
}> {
  override get message() {
    const where = this.serverId === undefined ? "" : ` on server ${this.serverId}`;
    return `The Swarm service ${this.appName} of ${this.engine} database ${this.databaseId}${where} could not be read, or is not the database's own, so the port it publishes is unknown and none was reported. Nothing was changed. Run again; a service of that name that is not the database's must be removed first.`;
  }
}

/**
 * The database's Swarm service is still rolling out: an update of it runs
 * or is paused, and neither it nor its rollback completed. Dokploy publishes
 * the port in host mode and answers once the service is updated, not once
 * its tasks are (`utils/databases/postgres.ts:112-147`, v0.31.4), so a task
 * of the version before may still publish another port than the spec asks
 * for. The adoption wrote nothing and may be run again.
 */
export class DatabaseServiceRollingOut extends Data.TaggedError(
  "Dokploy.DatabaseServiceRollingOut",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  readonly serverId?: string;
}> {
  override get message() {
    const where = this.serverId === undefined ? "" : ` on server ${this.serverId}`;
    return `The Swarm service ${this.appName} of ${this.engine} database ${this.databaseId}${where} is still rolling out: an update of it runs or is paused, so a task of the version before may still publish another port than its spec, and the port it publishes is not known yet. Nothing was written. Run again once the service settles.`;
  }
}

/**
 * The row's `appName` is no longer the one state records, or whose Swarm
 * service this run checked. Dokploy's `update` route takes the field
 * (`routers/postgres.ts:397-407`, v0.31.4), but every engine's update
 * drops it (`services/postgres.ts:126`, `mysql.ts:97`, `mariadb.ts:99`,
 * `mongo.ts:94`, `redis.ts:82`), so only an edit outside Dokploy's API
 * renames a row, and Dokploy cannot set it back. Its deploy and remove go
 * to the service the row names then (`routers/postgres.ts:305-309,326-337`),
 * so the deploy or the remove was not sent, a read or plan reports nothing
 * for the row, and state never records the new name.
 */
export class DatabaseAppNameChanged extends Data.TaggedError("Dokploy.DatabaseAppNameChanged")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  /** The name state records, whose service this run checks. */
  readonly appName: string;
  /** The name the row holds now. */
  readonly live: string;
  /**
   * `read`: a read, a plan or a deploy before its first write, which sends
   * nothing. `record`: the row read after this run's writes, which state
   * does not record.
   */
  readonly withheld: "deploy" | "remove" | "read" | "record";
}> {
  override get message() {
    const head = `The app name of ${this.engine} database ${this.databaseId} is now ${this.live}, not ${this.appName}, whose Swarm service state records and this run checks.`;
    const tail = `Dokploy cannot set an app name back, since its update keeps the stored one. Recreate the database, or adopt the row by its id in a declaration of its own; the data of the recorded service is in the volume ${this.appName}-data.`;
    if (this.withheld === "read") {
      return `${head} Dokploy deploys and removes the service the row names, so the row was not read as the recorded database, state keeps it, and nothing was sent. ${tail}`;
    }
    if (this.withheld === "record") {
      return `${head} Dokploy deploys and removes the service the row names, so state keeps the recorded name and not what this run read after its writes. ${tail}`;
    }
    return `${head} Dokploy ${this.withheld === "deploy" ? "deploys" : "removes"} the service the row names, so the ${this.withheld} was not sent. ${tail}`;
  }
}

/** The row changed between this run's writes and its deploy. Nothing was deployed. */
export class DatabaseConfigChanged extends Data.TaggedError("Dokploy.DatabaseConfigChanged")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `The image, env, external port or update and rollback order of ${this.engine} database ${this.databaseId} changed after this run wrote them, so nothing was deployed. Run again.`;
  }
}

/** The answer to a password change was lost, and the row does not hold the new password. */
export class DatabasePasswordUnconfirmed extends Data.TaggedError(
  "Dokploy.DatabasePasswordUnconfirmed",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  /** `unchanged`: the row holds the password from before; `other`: neither. */
  readonly row: "unchanged" | "other";
}> {
  override get message() {
    if (this.row === "other") {
      return `The password change of ${this.engine} database ${this.databaseId} got no answer, and Dokploy now holds a password that is neither the old nor the new one. Nothing more was sent; check the database by hand.`;
    }
    const head = `The password change of ${this.engine} database ${this.databaseId} got no answer, and Dokploy still holds the password from before.`;
    // Mongo's change logs in with the password Dokploy holds, so it fails
    // once the database took the new one.
    return this.engine === "mongo"
      ? `${head} The database may have taken the new one anyway, and a change logs in with the one Dokploy holds, so check which password the database accepts before running again. If it accepts the new one, store it in Dokploy with mongo.update and databasePassword, then run again.`
      : `${head} Run again to change it.`;
  }
}

/**
 * An earlier password change of a Mongo database may have reached the
 * database while the row kept the password it held, and the change sent
 * again failed: Mongo's change logs in with the password the row holds
 * (`routers/mongo.ts:441-467`, v0.31.4), so the two may disagree. Nothing
 * more was sent, and the change stays pending.
 */
export class DatabasePasswordUnsettled extends Data.TaggedError(
  "Dokploy.DatabasePasswordUnsettled",
)<{
  readonly engine: PasswordEngine;
  readonly databaseId: string;
}> {
  override get message() {
    return `An earlier password change of ${this.engine} database ${this.databaseId} may have reached the database while Dokploy kept the password it held, so the database's login and the password Dokploy holds may disagree. The change was sent again and failed: it logs in with the password Dokploy holds. Nothing more was sent. Find which password the database accepts, the one Dokploy holds or the one the earlier change sent, store that one in Dokploy with ${this.engine}.update and databasePassword, then run again: the change is sent again, logs in with it, and sets the declared password.`;
  }
}

/**
 * Backups, volume backups or schedules still reference the database, and
 * Dokploy would delete them with it, leaving a volume backup's job
 * registered. Nothing was deleted.
 */
export class DatabaseHasDependents extends Data.TaggedError("Dokploy.DatabaseHasDependents")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly backupIds: ReadonlyArray<string>;
  readonly volumeBackupIds: ReadonlyArray<string>;
  readonly scheduleIds: ReadonlyArray<string>;
  /** Whether nuke asked for the delete. It finds no schedule, so it deletes none first. */
  readonly nuke: boolean;
}> {
  override get message() {
    const listed = [
      ["backups", this.backupIds],
      ["volume backups", this.volumeBackupIds],
      ["schedules", this.scheduleIds],
    ] as const;
    const parts = listed
      .filter(([, ids]) => ids.length > 0)
      .map(([what, ids]) => `${ids.length} ${what} (${ids.join(", ")})`)
      .join(" and ");
    const advice =
      this.nuke && this.scheduleIds.length > 0
        ? "Nuke cannot find schedules, because Dokploy has no field to mark them with. Destroy the stack that made them with alchemy destroy, or delete them in the dashboard, first."
        : "Destroy them, or delete them in the dashboard, first.";
    return `The ${this.engine} database ${this.databaseId} still has ${parts}, which Dokploy would delete with it, so nothing was deleted. ${advice}`;
  }
}

/**
 * Nuke would remove a database while a Service may still use it. Nuke may
 * not order a Service it failed to list before the database, so a database
 * goes only once no Service remains on the target.
 */
export class DatabaseServicesRemain extends Data.TaggedError("Dokploy.DatabaseServicesRemain")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly applicationIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} was not deleted: the target still has ${this.applicationIds.length} Service application(s) (${this.applicationIds.join(", ")}) that may use it. Destroy or nuke the Services first, then run again.`;
  }
}

/** Dokploy answered the delete, but still lists the database. */
export class DatabaseDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.DatabaseDeleteUnconfirmed",
)<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `Dokploy did not confirm the delete of ${this.engine} database ${this.databaseId}: it still lists it. Run the destroy again.`;
  }
}

/**
 * The database's row is gone, but its old service was not shown gone where
 * state records it: it still runs (`found`), a service of its name does
 * not carry its id (`foreign`), the server reports another Swarm node
 * (`node-changed`) or none is recorded (`node-unknown`), or the reads
 * could not tell (`unverifiable`). A replacement would start empty beside
 * it, so none was made. Nothing was changed.
 */
export class DatabaseServiceRemains extends Data.TaggedError("Dokploy.DatabaseServiceRemains")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  /** The old data volume, which holds the data. */
  readonly dataVolume: string;
  /** The server state records, or none for the Dokploy server. */
  readonly serverId?: string;
  /** The Swarm node state records on that server. */
  readonly nodeId?: string;
  /** The old service's id, when known. */
  readonly serviceId?: string;
  readonly reason: "found" | "foreign" | "node-changed" | "node-unknown" | "unverifiable";
}> {
  override get message() {
    const where =
      this.serverId === undefined
        ? "on the Dokploy server"
        : `on server ${this.serverId}${this.nodeId === undefined ? "" : ` (Swarm node ${this.nodeId})`}`;
    const id = this.serviceId === undefined ? "" : ` (${this.serviceId})`;
    const why = {
      found: `its Swarm service ${this.appName}${id} still runs ${where}`,
      foreign: `a Swarm service named ${this.appName} ${where} does not carry its id, so the old service cannot be shown gone`,
      "node-changed": `server ${this.serverId} now reports another Swarm node than the one state records, so its old service cannot be shown gone there`,
      "node-unknown": `state records no Swarm node of server ${this.serverId} to show its old service gone on`,
      unverifiable: `its old Swarm service ${this.appName}${id} could not be shown gone ${where}`,
    }[this.reason];
    return `The ${this.engine} database ${this.databaseId} no longer exists in Dokploy, but ${why}. A database made again would start empty beside it, so none was made and nothing was changed. Its data is in the volume ${this.dataVolume} ${where}. Once the data is safe, remove the old service by hand, keeping the volume, then deploy again.`;
  }
}

/**
 * Nuke found a database this provider created on a remote server and left
 * it: no state records the server's Swarm node, on which alone the service
 * could be shown gone (`node-unrecorded`).
 */
export class DatabaseNukeRefused extends Data.TaggedError("Dokploy.DatabaseNukeRefused")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  readonly serverId: string;
  readonly reason: "node-unrecorded";
}> {
  override get message() {
    return `Nuke left ${this.engine} database ${this.databaseId} (service ${this.appName}) on server ${this.serverId}: no state records the server's Swarm node, and only on that node could its service be shown gone, not on another machine that took the server's address. Nothing was sent, and its environment and project were left too. Destroy it from the stack that created it, or remove it in Dokploy by hand.`;
  }
}

/**
 * The Swarm service of a database that may hold data is gone, and the
 * Docker it ran on does not list its data volume, so nothing was deployed:
 * Docker creates a named volume a new service mounts when it is missing,
 * and the database would start empty. Only a database this stack created
 * and never sent a deploy may start on a new volume; an adopted one, or
 * one with no deploy this stack verified, may have run before. Dokploy's transfer removes the source service and
 * volume before its last write, and a failure there restores the row's
 * source placement (`services/transfer.ts:499-518,545-581`, v0.31.4).
 */
export class DatabaseVolumeMissing extends Data.TaggedError("Dokploy.DatabaseVolumeMissing")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  readonly dataVolume: string;
  /** The server it ran on; absent on the Dokploy server. */
  readonly serverId?: string;
  readonly nodeId?: string;
}> {
  override get message() {
    const where =
      this.serverId === undefined
        ? "the Dokploy server"
        : `server ${this.serverId}${this.nodeId === undefined ? "" : ` (Swarm node ${this.nodeId})`}`;
    return `The Swarm service ${this.appName} of ${this.engine} database ${this.databaseId} is gone, and its data volume ${this.dataVolume} could not be found on ${where}, so nothing was deployed: Docker would create the volume empty, and the database would start with no data. An empty volume listing, or one that could not be read, does not show it. Find where the data is, for example on the server a transfer in the dashboard moved it to, and restore the volume on ${where}, then run again. Only if the database never held data, as after a first deploy that never ran, create the volume empty there by hand with \`docker volume create ${this.dataVolume}\`, then run again.`;
  }
}

/** A deploy of the database is still running, so destroy removed nothing. */
export class DatabaseStillDeploying extends Data.TaggedError("Dokploy.DatabaseStillDeploying")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `A deploy of ${this.engine} database ${this.databaseId} is still running in Dokploy, and it may create the database's service after the database is removed. Nothing was removed and state was kept. Wait for the deploy to end, then run the destroy again.`;
  }
}

/** The database row is gone, but its Swarm service is still there or cannot be shown gone. */
export class DatabaseServiceLeft extends Data.TaggedError("Dokploy.DatabaseServiceLeft")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly appName: string;
  readonly serviceId: string | undefined;
}> {
  override get message() {
    const id = this.serviceId === undefined ? "" : ` (${this.serviceId})`;
    return `The ${this.engine} database ${this.databaseId} was removed from Dokploy, but its Swarm service ${this.appName}${id} is still there or cannot be shown gone. No Dokploy call can remove it now: remove it by hand with docker service rm ${this.appName}. A later destroy or nuke may not find it again.`;
  }
}

// ---------------------------------------------------------------------------
// Checks without any request.

/** The props, checked, in the form the lifecycle uses. */
export interface DesiredDatabase {
  readonly image: string;
  readonly parsed: ParsedImage;
  readonly password: Redacted.Redacted<string>;
  /** `undefined` when the props leave the port alone. */
  readonly externalPort: number | null | undefined;
  readonly identity: DatabaseIdentity;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

export const plain = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const PASSWORD = /^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/;
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Env keys that set shell options, or name a file the shell runs, when a
 * shell starts. Each image's entrypoint is a shell script that assigns the
 * passwords, so tracing turned on this way prints them to the container log.
 */
const SHELL_ENV = /^(SHELLOPTS|BASHOPTS|BASH_ENV|ENV)$/;

/** The family of `engine` whose repository `image` names, whatever its tag, or `undefined`. */
const familyOf = (engine: AnyEngine, image: string) =>
  engine.families?.find(({ repository }) => image.split(/[:@]/, 1)[0] === repository);

/**
 * Parse `image` as `<repository>:<tag>[@sha256:<digest>]` of `family`, or
 * `undefined`. Dokploy reads the major version from the tag, so a digest
 * alone does not do.
 */
const parseFamilyTag = (family: ImageFamily, image: string) => {
  const tag = /^:([^@]+)(?:@sha256:[0-9a-f]{64})?$/.exec(image.slice(family.repository.length));
  const groups = tag === null ? undefined : family.tag.exec(tag[1]!)?.groups;
  if (groups === undefined) return undefined;
  const major = Number(groups.major);
  const version = groups.version?.split(".").map(Number);
  if ([major, ...(version ?? [])].some((n) => !Number.isSafeInteger(n))) return undefined;
  return {
    repository: family.repository,
    engineVersion: [major],
    version,
    variant: groups.variant,
  };
};

/**
 * Parse `image` as a tag of one of the engine's families, or as
 * `<repository>:<version>[-<variant>]` of its official image, the version
 * with exactly the engine's number of parts, or `undefined`.
 */
const parseTag = (engine: AnyEngine, image: string) => {
  const family = familyOf(engine, image);
  if (family !== undefined) return parseFamilyTag(family, image);
  const match = /^([a-z0-9]+):(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9.]*))?$/.exec(image);
  if (match === null || match[1] !== engine.repository) return undefined;
  const version = match[2]!.split(".").map(Number);
  if (version.length !== engine.versionParts || version.some((n) => !Number.isSafeInteger(n))) {
    return undefined;
  }
  return { repository: engine.repository, engineVersion: version, version, variant: match[3] };
};

/** Parse `image` as {@link parseTag} does, or `undefined` for a version of no series the engine supports. */
export const parseImage = (engine: AnyEngine, image: string): ParsedImage | undefined => {
  const tag = parseTag(engine, image);
  if (tag === undefined) return undefined;
  const { engineVersion, ...parsed } = tag;
  const series = engine.series(engineVersion);
  return series === undefined ? undefined : { ...parsed, series };
};

const compareVersions = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/**
 * Why `to` may not replace `from`, or `undefined` when it may: the same
 * image, or one of the same repository, release series and variant at a
 * higher version. An {@link ImageFamily} may also keep its version: a tag
 * that states none cannot be compared, nor can a digest, so either may
 * come, change or go.
 */
export const imageChange = (
  engine: AnyEngine,
  from: string,
  to: string,
): ImageChangeReason | undefined => {
  if (from === to) return undefined;
  const old = parseImage(engine, from);
  const next = parseImage(engine, to);
  if (old === undefined || next === undefined) return "unparsed";
  if (old.repository !== next.repository) return "repository";
  if (old.series !== next.series) return "series";
  if (old.variant !== next.variant) return "variant";
  if (old.version === undefined || next.version === undefined) return undefined;
  const moved = compareVersions(next.version, old.version);
  return moved > 0 || (moved === 0 && next.repository !== engine.repository)
    ? undefined
    : "downgrade";
};

const checkDuration = (
  engine: Engine,
  field: string,
  input: Duration.Input | undefined,
  fallback: Duration.Duration,
  max: Duration.Duration,
) => {
  if (input === undefined) return Effect.succeed(fallback);
  const duration = Duration.fromInput(input);
  return duration._tag === "Some" &&
    Duration.isPositive(duration.value) &&
    Duration.isLessThanOrEqualTo(duration.value, max)
    ? Effect.succeed(duration.value)
    : Effect.fail(
        new DatabaseInvalidProps({
          engine,
          field,
          reason: `must be positive and at most ${Duration.format(max)}`,
        }),
      );
};

/**
 * Fails when a password prop of `engine` that `props` already know is a
 * plain string, which the plan would print and state would record. A value
 * still waiting on another resource is left for the later checks.
 */
export const checkSecrets = <E extends Engine, Id extends string, P extends DatabaseProps>(
  engine: DatabaseEngine<E, Id, P>,
  props: unknown,
) => {
  if (typeof props !== "object" || props === null) return Effect.void;
  const declared = props as Readonly<Record<string, unknown>>;
  const fields =
    "rootPassword" in engine.identity(props as P) ? ["password", "rootPassword"] : ["password"];
  const plainField = fields.find((field) => typeof declared[field] === "string");
  return plainField === undefined
    ? Effect.void
    : Effect.fail(
        new DatabaseInvalidProps({
          engine: engine.engine,
          field: plainField,
          reason:
            "must be Redacted, such as Redacted.make(process.env.DB_PASSWORD!), so it never shows in plans or logs",
        }),
      );
};

/**
 * The checks a declaration gets while some of its props wait on another
 * resource, and the plan before it checks the rest: {@link checkSecrets}.
 */
export const checkDeclared = <E extends Engine, Id extends string, P extends DatabaseProps>(
  engine: DatabaseEngine<E, Id, P>,
  props: unknown,
) => checkSecrets(engine, props);

/** `image` parsed, or {@link DatabaseInvalidProps} unless this provider runs the engine from it. */
export const checkImage = Effect.fn(function* (engine: AnyEngine, image: unknown) {
  const invalid = (reason: string) =>
    Effect.fail(new DatabaseInvalidProps({ engine: engine.engine, field: "image", reason }));
  const text = typeof image === "string" ? image : "";
  const family = familyOf(engine, text);
  if (parseTag(engine, text) === undefined) {
    if (family !== undefined) {
      return yield* invalid(
        `must have a tag that names the ${engine.engine} major version, which decides where the data is kept: ${family.repository}:${family.tagForms}. A digest, @sha256: and 64 lowercase hex digits, may follow the tag but not replace it`,
      );
    }
    const parts = engine.versionParts === 2 ? "major.minor" : "major.minor.patch";
    const others =
      engine.families === undefined
        ? ""
        : `, or an image of ${engine.families.map(({ repository }) => repository).join(", ")} whose tag names the major version`;
    return yield* invalid(
      `must be ${engine.repository}:<${parts}>, optionally with a -<variant> suffix, such as ${engine.repository}:${engine.versionParts === 2 ? "17.5" : "8.4.3"}${others}`,
    );
  }
  const parsed = parseImage(engine, text);
  if (parsed === undefined) {
    return yield* invalid(`names a ${engine.repository} version this provider does not support`);
  }
  if (engine.variants !== undefined && !engine.variants.includes(parsed.variant ?? "")) {
    return yield* invalid(
      `must end in ${engine.variants.map((variant) => `-${variant}`).join(" or ")}: on other variants a redeploy may lose the latest writes`,
    );
  }
  return parsed;
});

/**
 * {@link checkDeclared}, and {@link checkImage} unless the image waits on
 * another resource. A plan reads no resource whose props wait on another one,
 * which may exist by the time the deploy would refuse the image.
 */
export const checkDeclaredImage = <E extends Engine, Id extends string, P extends DatabaseProps>(
  engine: DatabaseEngine<E, Id, P>,
  props: unknown,
) => {
  const known = typeof props === "object" && props !== null;
  const image = known ? (props as Readonly<Record<string, unknown>>).image : undefined;
  return Effect.andThen(
    checkDeclared(engine, props),
    known && isResolved(image) ? checkImage(engine, image) : Effect.void,
  );
};

/** Check the props without any request. Fails with {@link DatabaseInvalidProps} naming the field. */
export const checkProps = Effect.fn(function* <
  E extends Engine,
  Id extends string,
  P extends DatabaseProps,
>(engine: DatabaseEngine<E, Id, P>, props: P) {
  const invalid = (field: string, reason: string) =>
    Effect.fail(new DatabaseInvalidProps({ engine: engine.engine, field, reason }));
  const parsed = yield* checkImage(engine, props.image);
  if (props.name !== undefined && (typeof props.name !== "string" || props.name.trim() === "")) {
    return yield* invalid("name", "must not be empty");
  }
  yield* checkDeclared(engine, props);
  const serverId = props.serverId as unknown;
  if (serverId !== undefined && (typeof serverId !== "string" || serverId.trim() === "")) {
    return yield* invalid("serverId", "must be a server id: a string that is not empty");
  }
  const password = props.password as unknown;
  if (!Redacted.isRedacted(password) || !PASSWORD.test(String(Redacted.value(password)))) {
    return yield* invalid(
      "password",
      "must be 16 to 128 letters, digits, _ or -, starting with a letter or digit",
    );
  }
  const identity = engine.identity(props);
  for (const field of ["databaseName", "databaseUser"] as const) {
    if (!(field in identity)) continue;
    const value = identity[field];
    if (typeof value !== "string" || !NAME.test(value)) {
      return yield* invalid(
        field,
        "must be a lowercase letter or _, then up to 62 lowercase letters, digits or _",
      );
    }
  }
  const user = identity.databaseUser;
  if (user !== undefined) {
    if (engine.maxUserLength !== undefined && user.length > engine.maxUserLength) {
      return yield* invalid("databaseUser", `must be at most ${engine.maxUserLength} characters`);
    }
    if (engine.reservedUsers?.includes(user) === true) {
      return yield* invalid("databaseUser", `must not be ${user}`);
    }
  }
  if (
    "rootPassword" in identity &&
    !(
      Redacted.isRedacted(identity.rootPassword) &&
      PASSWORD.test(String(Redacted.value(identity.rootPassword)))
    )
  ) {
    return yield* invalid(
      "rootPassword",
      "must be 16 to 128 letters, digits, _ or -, starting with a letter or digit",
    );
  }
  const port = props.externalPort;
  if (
    port !== undefined &&
    port !== null &&
    !(typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535)
  ) {
    return yield* invalid("externalPort", "must be a whole port number from 1 to 65535, or null");
  }
  for (const [key, value] of Object.entries(props.env ?? {})) {
    if (engine.reservedEnv.test(key)) {
      return yield* invalid(`env.${key}`, "is a key the engine's image reads, which is refused");
    }
    if (SHELL_ENV.test(key)) {
      return yield* invalid(
        `env.${key}`,
        "is a shell setting the image's entrypoint reads, which could print the passwords to the container log",
      );
    }
    if (plain(value).includes("${{")) {
      return yield* invalid(`env.${key}`, "must not hold a ${{...}} reference");
    }
  }
  yield* prepareEnv(props.env);
  return {
    image: props.image,
    parsed,
    password: password as Redacted.Redacted<string>,
    externalPort: port,
    identity,
    timeout: yield* checkDuration(
      engine.engine,
      "timeout",
      props.timeout,
      DEFAULT_TIMEOUT,
      MAX_TIMEOUT,
    ),
    settle: yield* checkDuration(engine.engine, "settle", props.settle, DEFAULT_SETTLE, MAX_SETTLE),
  } satisfies DesiredDatabase;
});

// ---------------------------------------------------------------------------
// Live checks.

export const sameSecret = (
  a: Redacted.Redacted<string> | null | undefined,
  b: Redacted.Redacted<string> | null | undefined,
) => a !== undefined && a !== null && b !== undefined && b !== null && plain(a) === plain(b);

export const isStopFirst = (column: Readonly<Record<string, unknown>> | null) =>
  column?.Order === "stop-first";

/**
 * Fail unless this provider supports the live row: one replica in the
 * mode Dokploy derives, no endpoint, network,
 * entrypoint or argument override, stop-first update and rollback order
 * where set, and nothing the engine refuses. For an engine whose container
 * Dokploy gives arguments of its own, any stored arguments, even none,
 * replace them (`command || args` in Dokploy's Redis builder).
 */
export const checkSupport = (engine: AnyEngine, live: DatabaseDetail) => {
  const field =
    live.modeSwarm !== null
      ? "modeSwarm"
      : live.replicas !== 1
        ? "replicas"
        : live.hasEndpointSpec
          ? "endpointSpecSwarm"
          : live.hasNetworkSwarm
            ? "networkSwarm"
            : (live.networkIds?.length ?? 0) > 0
              ? "networkIds"
              : live.detachDokployNetwork
                ? "detachDokployNetwork"
                : (live.command ?? "") !== ""
                  ? "command"
                  : live.args !== null &&
                      (Redacted.value(live.args).length > 0 || engine.args(live).length > 0)
                    ? "args"
                    : live.updateConfigSwarm !== null && !isStopFirst(live.updateConfigSwarm)
                      ? "updateConfigSwarm"
                      : live.rollbackConfigSwarm !== null && !isStopFirst(live.rollbackConfigSwarm)
                        ? "rollbackConfigSwarm"
                        : engine.unsupported?.(live);
  return field === undefined
    ? Effect.void
    : Effect.fail(
        new DatabaseUnsupported({ engine: engine.engine, databaseId: live.databaseId, field }),
      );
};

/**
 * Fail unless the live row is one this provider deploys for `desired`:
 * supported, with the declared identity, one volume mount `<appName>-data`
 * on the engine's data directory for the declared image, and an env, the
 * declared one or else the live one, with no key the engine reserves and
 * no reference.
 */
export const checkRow = Effect.fn(function* (
  engine: AnyEngine,
  live: DatabaseDetail,
  desired: DesiredDatabase,
  env: EnvMap | undefined,
) {
  const { databaseId } = live;
  yield* checkSupport(engine, live);
  const identity = desired.identity;
  for (const field of ["databaseName", "databaseUser"] as const) {
    if (field in identity && live[field] !== identity[field]) {
      return yield* new DatabaseIdentityMismatch({ engine: engine.engine, databaseId, field });
    }
  }
  if ("rootPassword" in identity && !sameSecret(live.databaseRootPassword, identity.rootPassword)) {
    return yield* new DatabaseIdentityMismatch({
      engine: engine.engine,
      databaseId,
      field: "rootPassword",
    });
  }
  if (live.mounts.length === 0) {
    return yield* new DatabaseIncomplete({ engine: engine.engine, databaseId });
  }
  if (shortStopGrace(engine, live.stopGracePeriodSwarm ?? undefined)) {
    return yield* new DatabaseUnsupported({
      engine: engine.engine,
      databaseId,
      field: "stopGracePeriodSwarm",
    });
  }
  const [mount] = live.mounts;
  if (
    live.mounts.length !== 1 ||
    mount!.type !== "volume" ||
    mount!.volumeName !== `${live.appName}-data` ||
    mount!.mountPath !== engine.dataTarget(desired.parsed)
  ) {
    return yield* new DatabaseUnsupported({ engine: engine.engine, databaseId, field: "mounts" });
  }
  if (env === undefined) {
    const text = live.env === null ? "" : Redacted.value(live.env);
    if (
      text.includes("${{") ||
      envKeys(Redacted.make(text)).some(
        (key) => engine.reservedEnv.test(key) || SHELL_ENV.test(key),
      )
    ) {
      return yield* new DatabaseUnsupported({ engine: engine.engine, databaseId, field: "env" });
    }
  }
});

/**
 * Whether a service may start in `dir`, `undefined` or empty for the
 * image's own: any directory, unless the engine keeps its data in its
 * working directory, which must then be the image's or `target`. Dokploy
 * sets none (`utils/databases/redis.ts:70-95`, v0.31.4), so a deploy would
 * start such an engine in the image's directory, away from data it saved
 * in another one.
 */
const workingDirAllowed = (
  engine: Pick<AnyEngine, "dataInWorkingDir">,
  dir: string | undefined,
  target: string,
) => engine.dataInWorkingDir !== true || dir === undefined || dir === "" || dir === target;

/** Whether `period` (nanoseconds, absent for Docker's default) is too short for `engine`. */
const shortStopGrace = (engine: AnyEngine, period: number | undefined) =>
  engine.minStopGrace !== undefined && (period ?? DOCKER_STOP_GRACE) < engine.minStopGrace;

/**
 * What in the running service can move its data off `target`: another
 * entrypoint, arguments other than the ones Dokploy gives the container,
 * another working directory for an engine that keeps its data there, or
 * the engine's data env key set elsewhere.
 */
const dataOverride = (engine: AnyEngine, service: DockerApi.Service, target: string) => {
  if (service.command !== engine.command) return "command";
  if (!workingDirAllowed(engine, service.workingDir, target)) return "workingDir";
  const args = Redacted.value(service.args);
  if (engine.runningArgs === undefined ? args.length > 0 : !engine.runningArgs(args)) {
    return "args";
  }
  const env = Redacted.value(service.env);
  const outside = engine.dataEnvOutside;
  const elsewhere = outside === undefined ? undefined : env.find((entry) => outside.test(entry));
  if (elsewhere !== undefined) return elsewhere.slice(0, elsewhere.indexOf("="));
  const key = engine.dataEnv;
  if (key === undefined) return undefined;
  return env.some((entry) => entry.startsWith(`${key}=`) && entry !== `${key}=${target}`)
    ? key
    : undefined;
};

/**
 * Fail unless the existing service is one this provider deploys over: one
 * replica, updating stop-first, with the data volume as its only explicit
 * mount, whole, where the declared image keeps its data, no
 * shell setting in its env, and the placement the row will apply. Dokploy
 * mounts the whole volume (`utils/docker/utils.ts:604-616`, v0.31.4), so a
 * service that mounts a subdirectory of it would start on the volume's
 * root after a deploy.
 */
export const checkService = (
  engine: AnyEngine,
  live: DatabaseDetail,
  service: DockerApi.Service,
  desired: DesiredDatabase,
) => {
  const databaseId = live.databaseId;
  const reason = unsupportedService(service);
  if (reason !== undefined) {
    return Effect.fail(
      new DatabaseServiceUnsupported({ engine: engine.engine, databaseId, reason }),
    );
  }
  const target = engine.dataTarget(desired.parsed);
  const mounts = explicitMounts(service.mounts, live.shmSize);
  const [mount] = mounts;
  if (
    mounts.length !== 1 ||
    mount!.type !== "volume" ||
    mount!.source !== `${live.appName}-data` ||
    mount!.target !== target
  ) {
    return Effect.fail(
      new DatabaseUnsupported({ engine: engine.engine, databaseId, field: "mounts" }),
    );
  }
  if (mount!.subpath !== undefined && mount!.subpath !== "") {
    return Effect.fail(
      new DatabaseDataOutsideVolume({ engine: engine.engine, databaseId, field: "subpath" }),
    );
  }
  const moved = dataOverride(engine, service, target);
  if (moved !== undefined) {
    return Effect.fail(
      new DatabaseDataOutsideVolume({ engine: engine.engine, databaseId, field: moved }),
    );
  }
  const shell = Redacted.value(service.env)
    .map((entry) => entry.split("=", 1)[0]!)
    .find((key) => SHELL_ENV.test(key));
  if (shell !== undefined) {
    return Effect.fail(
      new DatabaseUnsupported({ engine: engine.engine, databaseId, field: shell }),
    );
  }
  if (shortStopGrace(engine, service.settings.stopGracePeriod)) {
    return Effect.fail(
      new DatabaseUnsupported({
        engine: engine.engine,
        databaseId,
        field: "stopGracePeriodSwarm",
      }),
    );
  }
  if (!SWARM.placement.runs(live.placementSwarm, service.settings.placement, 1)) {
    return Effect.fail(
      new DatabaseUnsupported({ engine: engine.engine, databaseId, field: "placementSwarm" }),
    );
  }
  return Effect.void;
};

/**
 * Fail unless a claim or a deploy of `row` may go ahead over `service`, or
 * over none: the declared image may replace the one the service runs, or
 * else `recorded`, and both are ones this provider deploys. The image
 * comes first: the data directory follows from it. The claim runs it, and
 * every reconcile before its first write and right before its send, on
 * fresh reads.
 */
export const checkAdmission = Effect.fn(function* (
  engine: AnyEngine,
  row: DatabaseDetail,
  service: DockerApi.Service | undefined,
  desired: DesiredDatabase,
  env: EnvMap | undefined,
  recorded: string,
) {
  const reason = imageChange(engine, service?.image ?? recorded, desired.image);
  if (reason !== undefined) {
    return yield* new DatabaseImageChangeRefused({
      engine: engine.engine,
      databaseId: row.databaseId,
      reason,
    });
  }
  yield* checkRow(engine, row, desired, env);
  if (service !== undefined) yield* checkService(engine, row, service, desired);
});

/**
 * Fail, naming them, when the env of `row` has keys none of `named`
 * declares: a write of the whole env would drop them.
 */
export const checkEnvKeysNamed = (
  engine: Engine,
  row: DatabaseDetail,
  named: ReadonlyArray<EnvMap | undefined>,
) => {
  const keys = envKeys(row.env ?? Redacted.make("")).filter(
    (key) => !named.some((env) => env !== undefined && Object.hasOwn(env, key)),
  );
  return keys.length === 0
    ? Effect.void
    : Effect.fail(
        new DatabaseAdoptionWouldDropEnvKeys({ engine, databaseId: row.databaseId, keys }),
      );
};

/**
 * The column fixed at the first start that the declaration would change,
 * or `undefined`: the database name and user against what the database
 * has, and the root password, which is never recorded, against the last
 * props applied.
 */
export const identityChange = (
  engine: AnyEngine,
  desired: DesiredDatabase,
  recorded: { readonly databaseName?: string; readonly databaseUser?: string },
  olds: DatabaseProps | undefined,
): IdentityField | undefined => {
  for (const field of ["databaseName", "databaseUser"] as const) {
    if (field in desired.identity && desired.identity[field] !== recorded[field]) return field;
  }
  const previous = olds === undefined ? undefined : engine.identity(olds).rootPassword;
  return "rootPassword" in desired.identity &&
    previous !== undefined &&
    plain(previous) !== plain(desired.identity.rootPassword!)
    ? "rootPassword"
    : undefined;
};
