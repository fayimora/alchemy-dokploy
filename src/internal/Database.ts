import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Duration, Effect, Redacted } from "effect";
import * as DatabaseApi from "../api/database.ts";
import type { Credentials, DatabaseDetail, Engine } from "../api/database.ts";
import * as DockerApi from "../api/docker.ts";
import * as ProjectApi from "../api/project.ts";
import { appNameBase, matchesBase } from "../Application.ts";
import { keptOnDestroy } from "./Adoption.ts";
import { finalClaim, recordedElsewhere, releaseClaim } from "./Claim.ts";
import {
  databaseReads,
  databaseRollout,
  runsConfig,
  unsupportedService,
  withDatabaseLock,
  DatabaseServiceUnsupported,
  type DatabaseRolloutSucceeded,
  type ExpectedSpec,
} from "./DatabaseDeploy.ts";
import { DEFAULT_SETTLE, DEFAULT_TIMEOUT, MAX_SETTLE, MAX_TIMEOUT } from "./Deploy.ts";
import { envKeys, prepareEnv, sameEnv, swarmEnv, type EnvMap } from "./Env.ts";
import { confirmedExists, existsNow, ObjectGone } from "./Gone.ts";
import { checkNukeOrigin } from "./NukeOrigin.ts";
import { decodeMarker, type Owner } from "./ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./Rename.ts";
import {
  checkpointAttributes,
  duringReplacement,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./StateRow.ts";
import { SWARM } from "./Swarm.ts";
import { Target, type TargetStamp } from "./Target.ts";
import {
  markerLabel,
  readMarker,
  withMarker,
  withoutMarker,
  workloadMarker,
} from "./WorkloadMarker.ts";

// The lifecycle every database engine shares. An engine is a descriptor:
// its props, image rules, the columns fixed when the database is first
// initialized, how its password changes, where its data lives and what its
// container is given. The engine's own resource file names the descriptor
// and its props; everything that talks to Dokploy is here.

/** The props every database engine takes. */
export interface DatabaseProps {
  /** The environment the database belongs to. It cannot change. */
  environmentId: string;
  /** Display name. Defaults to the generated `appName` base. */
  name?: string;
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The engine's official image with a full version tag, such as
   * `postgres:17.5-alpine`. After create it only moves up within the same
   * major version and variant.
   */
  image: string;
  /**
   * The database user's password: 16 to 128 letters, digits, `_` or `-`,
   * starting with a letter or digit. It sits in state as a prop.
   */
  password: Redacted.Redacted<string>;
  /**
   * A port on the Dokploy server to publish the database on; `null` closes
   * it; omitted leaves the live port alone.
   */
  externalPort?: number | null;
  /**
   * More env variables for the database's container. Omitted leaves the
   * live env alone; given, it replaces the whole env. The engine's own keys
   * and `${{...}}` references are refused.
   */
  env?: EnvMap;
  /** How long a deploy may take, from just before it is sent. Default 10 minutes, at most 1 hour. */
  timeout?: Duration.Input;
  /** How long the new task must keep running unchanged. Default 10 seconds, at most 5 minutes. */
  settle?: Duration.Input;
}

/** What the last successful deploy ran, one component per input. */
export interface DatabaseRollout {
  readonly image: string;
  /** An opaque revision of the env, or `unmanaged`. */
  readonly env: string;
  readonly externalPort: number | null;
  /** For an engine whose password only a deploy changes: an opaque revision of it. */
  readonly password?: string;
}

/** The attributes every database engine records, besides its id. */
export interface DatabaseAttributes {
  /** Dokploy's name for the Swarm service: the generated base plus six characters. */
  appName: string;
  name: string;
  description: string | null;
  environmentId: string;
  projectId: string;
  /** The image the database row holds. */
  image: string;
  databaseName?: string;
  databaseUser?: string;
  /** The published port the row holds, or `null`. */
  externalPort: number | null;
  /** The host other services in the Dokploy network reach the database by. */
  host: string;
  /** The database's port inside the Dokploy network. */
  port: number;
  /** The Docker volume holding the data. Destroy keeps it. */
  dataVolume: string;
  /** An opaque, random revision of the env, present while `env` is managed and applied. */
  envRevision?: string;
  /** An opaque, random revision of the password, present while the row holds the declared one. */
  passwordRevision?: string;
  /** What the last successful deploy ran. */
  rollout?: DatabaseRollout;
  /** The full id of the Swarm service the last successful deploy ran on. Only a hint. */
  serviceId?: string;
  /** Set while a reconcile that deploys is part way through. */
  rolloutPending?: boolean;
  /** Set from the create until the first deploy is sent. */
  neverDeployed?: true;
  /** The exact ownership label value. */
  markerValue?: string;
  /** The Dokploy instance and organization the database lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing database rather than creating it. */
  adopted: boolean;
  /** Whether the claim is complete. */
  claimed: boolean;
}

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
  readonly version: ReadonlyArray<number>;
  readonly major: number;
  /** The text after the version's `-`, such as `alpine`, or `undefined`. */
  readonly variant: string | undefined;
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
  /** The port the engine listens on in its container. */
  readonly port: number;
  /** Where the image keeps its data, which the data volume must be mounted on. */
  readonly dataTarget: (image: ParsedImage) => string;
  /** Env keys the engine's image reads to initialize, authenticate or place its data. */
  readonly reservedEnv: RegExp;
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
   * that reads it only at start.
   */
  readonly rotation: "changePassword" | "deploy";
  /**
   * The env string Dokploy builds for the container before it appends the
   * row's env, from the row's columns. Fixtures: `docker.getConfig.<engine>.json`.
   */
  readonly containerEnv: (row: DatabaseDetail) => string;
  /** The entrypoint Dokploy gives the container, or `null` for the image's. */
  readonly command: string | null;
  /** The arguments Dokploy gives the container, from the row's columns. */
  readonly args: (row: DatabaseDetail) => ReadonlyArray<string>;
  /** A live column of the engine this provider does not support, or `undefined`. */
  readonly unsupported?: (row: DatabaseDetail) => string | undefined;
}

type AnyEngine = DatabaseEngine<Engine, string, DatabaseProps>;

/** The props of an engine, with its id field, as the hooks read them. */
type PropsOf<Id extends string, P> = P & { readonly [K in Id]?: string };
/** The attributes of an engine, with its id field. */
export type AttributesOf<Id extends string> = DatabaseAttributes & { readonly [K in Id]: string };

// ---------------------------------------------------------------------------
// Errors. Each carries the engine and, where there is one, the database id,
// never a password, an env value or Dokploy's text.

/** A prop failed its check. Nothing was sent. */
export class DatabaseInvalidProps extends Data.TaggedError("Dokploy.DatabaseInvalidProps")<{
  readonly engine: Engine;
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.engine} prop ${this.field} ${this.reason}. Nothing was sent to Dokploy.`;
  }
}

export type ImageChangeReason = "major" | "variant" | "downgrade" | "unparsed";

const IMAGE_TAILS: Record<ImageChangeReason, string> = {
  major:
    "it changes the major version, which needs a dump and restore into a new database, and for Postgres a data directory Dokploy fixed at create",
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
  readonly engine: Engine;
  readonly databaseId: string;
  readonly reason: ImageChangeReason;
}> {
  override get message() {
    return `The image of ${this.engine} database ${this.databaseId} cannot change as declared: ${IMAGE_TAILS[this.reason]}. Nothing was changed. To start over, declare a new database under another logical id and move the data by hand.`;
  }
}

export type ReplacementReason = "environment" | "gone" | IdentityField;

/**
 * The deploy would replace the database, which this resource never does:
 * its environment or a column fixed at its first start would change, or
 * it was adopted or is declared by id and no longer exists. Nothing was
 * changed.
 */
export class DatabaseReplacementRefused extends Data.TaggedError(
  "Dokploy.DatabaseReplacementRefused",
)<{
  readonly engine: Engine;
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
    return `The ${this.reason} of ${this.engine} database ${this.databaseId} would change, but the database reads it only when it first starts on an empty volume, so nothing was changed. Set it back, or declare a new database under another logical id and move the data by hand.`;
  }
}

/** The live database uses something this provider does not support. Nothing was written. */
export class DatabaseUnsupported extends Data.TaggedError("Dokploy.DatabaseUnsupported")<{
  readonly engine: Engine;
  readonly databaseId: string;
  readonly field: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} has a ${this.field} this provider does not support, or its Swarm service runs another one than Dokploy would deploy, so nothing was written. Set it back in the dashboard.`;
  }
}

/** The database has no data mount, so a deploy would keep the data in the container. Nothing was deployed. */
export class DatabaseIncomplete extends Data.TaggedError("Dokploy.DatabaseIncomplete")<{
  readonly engine: Engine;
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
  readonly engine: Engine;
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
  readonly engine: Engine;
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
  readonly engine: Engine;
  readonly databaseIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several ${this.engine} databases could belong to this resource: ${this.databaseIds.join(", ")}. Remove the extra ones or adopt one by id.`;
  }
}

/** The database's label names another stack, stage or logical id. */
export class DatabaseOwnedElsewhere extends Data.TaggedError("Dokploy.DatabaseOwnedElsewhere")<{
  readonly engine: Engine;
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
  readonly engine: Engine;
  readonly databaseId: string;
}> {
  override get message() {
    return `The run.alchemy.owner label of ${this.engine} database ${this.databaseId} no longer proves it is this resource's, so nothing more was changed. Check its Swarm labels in the dashboard.`;
  }
}

/** Another resource in this stack records the database, so it was not adopted. */
export class DatabaseManagedElsewhere extends Data.TaggedError("Dokploy.DatabaseManagedElsewhere")<{
  readonly engine: Engine;
  readonly databaseId: string;
  readonly fqn: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} is already managed by ${this.fqn} in this stack, so it was not adopted and nothing was changed.`;
  }
}

/** The database belongs to another environment than the one declared. */
export class DatabaseNotInEnvironment extends Data.TaggedError("Dokploy.DatabaseNotInEnvironment")<{
  readonly engine: Engine;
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
  readonly engine: Engine;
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
  readonly engine: Engine;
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
  readonly engine: Engine;
  readonly databaseId: string;
}> {
  override get message() {
    return `Adopting ${this.engine} database ${this.databaseId} never completed, and the declaration no longer names it by id, so it was not claimed. Name it again with adopt(true), or remove the resource from the stack.`;
  }
}

/** The id prop changed after the database was deployed. */
export class DatabaseIdChanged extends Data.TaggedError("Dokploy.DatabaseIdChanged")<{
  readonly engine: Engine;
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
  readonly engine: Engine;
  readonly databaseId: string;
  readonly port: number;
}> {
  override get message() {
    return `Dokploy stores external port ${this.port} for ${this.engine} database ${this.databaseId}, but its service does not publish it, and a deploy would publish it without checking that the port is free. Nothing was deployed. Clear the external port in the dashboard, then run again.`;
  }
}

/** The row changed between this run's writes and its deploy. Nothing was deployed. */
export class DatabaseConfigChanged extends Data.TaggedError("Dokploy.DatabaseConfigChanged")<{
  readonly engine: Engine;
  readonly databaseId: string;
}> {
  override get message() {
    return `The image, env or update and rollback order of ${this.engine} database ${this.databaseId} changed after this run wrote them, so nothing was deployed. Run again.`;
  }
}

/** The answer to a password change was lost, and the row does not hold the new password. */
export class DatabasePasswordUnconfirmed extends Data.TaggedError(
  "Dokploy.DatabasePasswordUnconfirmed",
)<{
  readonly engine: Engine;
  readonly databaseId: string;
  /** `unchanged`: the row holds the password from before; `other`: neither. */
  readonly row: "unchanged" | "other";
}> {
  override get message() {
    return this.row === "unchanged"
      ? `The password change of ${this.engine} database ${this.databaseId} got no answer, and Dokploy still holds the password from before. Run again to change it.`
      : `The password change of ${this.engine} database ${this.databaseId} got no answer, and Dokploy now holds a password that is neither the old nor the new one. Nothing more was sent; check the database by hand.`;
  }
}

/** Dokploy answered the delete, but still lists the database. */
export class DatabaseDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.DatabaseDeleteUnconfirmed",
)<{
  readonly engine: Engine;
  readonly databaseId: string;
}> {
  override get message() {
    return `Dokploy did not confirm the delete of ${this.engine} database ${this.databaseId}: it still lists it. Run the destroy again.`;
  }
}

/** The database row is gone, but its Swarm service is still there or cannot be shown gone. */
export class DatabaseServiceLeft extends Data.TaggedError("Dokploy.DatabaseServiceLeft")<{
  readonly engine: Engine;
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

const plain = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const PASSWORD = /^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/;
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Parse `image` as `<repository>:<version>[-<variant>]`, the version with
 * exactly the engine's number of parts, or `undefined`.
 */
export const parseImage = (engine: AnyEngine, image: string): ParsedImage | undefined => {
  const match = /^([a-z0-9]+):(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9.]*))?$/.exec(image);
  if (match === null || match[1] !== engine.repository) return undefined;
  const version = match[2]!.split(".").map(Number);
  if (version.length !== engine.versionParts || version.some((n) => !Number.isSafeInteger(n))) {
    return undefined;
  }
  return { version, major: version[0]!, variant: match[3] };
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
 * image, or the same major version and variant at a higher version. With
 * `majorOnly`, for a database that never ran, only the major version
 * counts: it fixed where the data volume is mounted.
 */
export const imageChange = (
  engine: AnyEngine,
  from: string,
  to: string,
  majorOnly = false,
): ImageChangeReason | undefined => {
  if (from === to) return undefined;
  const old = parseImage(engine, from);
  const next = parseImage(engine, to);
  if (old === undefined || next === undefined) return "unparsed";
  if (old.major !== next.major) return "major";
  if (majorOnly) return undefined;
  if (old.variant !== next.variant) return "variant";
  return compareVersions(next.version, old.version) > 0 ? undefined : "downgrade";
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

/** Check the props without any request. Fails with {@link DatabaseInvalidProps} naming the field. */
export const checkProps = Effect.fn(function* <
  E extends Engine,
  Id extends string,
  P extends DatabaseProps,
>(engine: DatabaseEngine<E, Id, P>, props: P) {
  const invalid = (field: string, reason: string) =>
    Effect.fail(new DatabaseInvalidProps({ engine: engine.engine, field, reason }));
  const parts = engine.versionParts === 2 ? "major.minor" : "major.minor.patch";
  const parsed = typeof props.image === "string" ? parseImage(engine, props.image) : undefined;
  if (parsed === undefined) {
    return yield* invalid(
      "image",
      `must be ${engine.repository}:<${parts}>, optionally with a -<variant> suffix, such as ${engine.repository}:${engine.versionParts === 2 ? "17.5" : "8.4.3"}`,
    );
  }
  if (props.name !== undefined && (typeof props.name !== "string" || props.name.trim() === "")) {
    return yield* invalid("name", "must not be empty");
  }
  const password = props.password as unknown;
  if (
    !(typeof password === "string" || Redacted.isRedacted(password)) ||
    !PASSWORD.test(plain(password as string | Redacted.Redacted<string>))
  ) {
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
      identity.rootPassword !== undefined &&
      PASSWORD.test(plain(identity.rootPassword as string | Redacted.Redacted<string>))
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
    if (plain(value).includes("${{")) {
      return yield* invalid(`env.${key}`, "must not hold a ${{...}} reference");
    }
  }
  yield* prepareEnv(props.env);
  return {
    image: props.image,
    parsed,
    password: Redacted.isRedacted(password)
      ? (password as Redacted.Redacted<string>)
      : Redacted.make(password as string),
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

const sameSecret = (
  a: Redacted.Redacted<string> | null | undefined,
  b: Redacted.Redacted<string> | null | undefined,
) => a !== undefined && a !== null && b !== undefined && b !== null && plain(a) === plain(b);

const isStopFirst = (column: Readonly<Record<string, unknown>> | null) =>
  column?.Order === "stop-first";

/**
 * The rollback config written before a deploy. For a `null` column Dokploy
 * writes its own, which is start-first and would run two copies on one
 * volume. A `null` update column is fine: Dokploy writes stop-first for a
 * database.
 */
const STOP_FIRST_ROLLBACK = { Parallelism: 1, Order: "stop-first" } as const;

/**
 * Fail unless this provider supports the live row: on the Dokploy server
 * itself, one replica in the mode Dokploy derives, no endpoint, network,
 * entrypoint or argument override, stop-first update and rollback order
 * where set, and nothing the engine refuses.
 */
const checkSupport = (engine: AnyEngine, live: DatabaseDetail) => {
  const field =
    live.serverId !== null
      ? "serverId"
      : live.modeSwarm !== null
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
                    : live.args !== null && Redacted.value(live.args).length > 0
                      ? "args"
                      : live.updateConfigSwarm !== null && !isStopFirst(live.updateConfigSwarm)
                        ? "updateConfigSwarm"
                        : live.rollbackConfigSwarm !== null &&
                            !isStopFirst(live.rollbackConfigSwarm)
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
const checkRow = Effect.fn(function* (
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
      envKeys(Redacted.make(text)).some((key) => engine.reservedEnv.test(key))
    ) {
      return yield* new DatabaseUnsupported({ engine: engine.engine, databaseId, field: "env" });
    }
  }
});

/** Fail unless Swarm lists exactly one node, which holds the data volume. */
const checkSingleNode = Effect.fn(function* (engine: Engine, databaseId: string | undefined) {
  const nodes = yield* DockerApi.nodes();
  if (nodes?.length !== 1) {
    return yield* new DatabaseSingleNodeRequired({ engine, databaseId, nodes: nodes?.length });
  }
});

/**
 * Fail unless the existing service is one this provider deploys over: one
 * replica, updating stop-first, with only the data volume mounted where
 * the declared image keeps its data, and the placement the row will apply.
 */
const checkService = (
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
  const [mount] = service.mounts;
  if (
    service.mounts.length !== 1 ||
    mount!.type !== "volume" ||
    mount!.source !== `${live.appName}-data` ||
    mount!.target !== engine.dataTarget(desired.parsed)
  ) {
    return Effect.fail(
      new DatabaseUnsupported({ engine: engine.engine, databaseId, field: "mounts" }),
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
 * The service of the database, or `undefined` when it has none. One that
 * can be neither found nor shown absent fails before `withheld` is done.
 */
const findService = Effect.fn(function* (
  engine: Engine,
  query: Omit<DockerApi.ServiceQuery, "workload">,
  withheld: DockerApi.ServiceUnverifiable["withheld"],
) {
  const resolved = yield* DockerApi.resolveService({ ...query, workload: engine });
  if (resolved._tag === "Unverifiable") {
    return yield* new DockerApi.ServiceUnverifiable({
      applicationId: query.applicationId,
      appName: query.appName,
      workload: engine,
      reason: resolved.reason,
      withheld,
    });
  }
  return resolved._tag === "Found" ? resolved.service : undefined;
});

/** The image a declared one is compared with, and whether only its major version counts. */
const imageBaseline = (
  current: DatabaseAttributes,
  service: DockerApi.Service | undefined,
): { readonly image: string; readonly majorOnly: boolean } => {
  if (service !== undefined) return { image: service.image, majorOnly: false };
  if (current.rollout !== undefined) return { image: current.rollout.image, majorOnly: false };
  // A database this resource made that never ran has no data yet; its
  // first image only fixed where the volume is mounted.
  return { image: current.image, majorOnly: !current.adopted };
};

// ---------------------------------------------------------------------------
// Attributes.

type Bookkeeping = Pick<
  DatabaseAttributes,
  | "envRevision"
  | "passwordRevision"
  | "rollout"
  | "serviceId"
  | "rolloutPending"
  | "neverDeployed"
  | "markerValue"
  | "target"
  | "adopted"
  | "claimed"
>;

const bookkeeping = (attributes: DatabaseAttributes): Bookkeeping => ({
  envRevision: attributes.envRevision,
  passwordRevision: attributes.passwordRevision,
  rollout: attributes.rollout,
  serviceId: attributes.serviceId,
  rolloutPending: attributes.rolloutPending,
  neverDeployed: attributes.neverDeployed,
  markerValue: attributes.markerValue,
  target: attributes.target,
  adopted: attributes.adopted,
  claimed: attributes.claimed,
});

/** A candidate, adopted or looked up: nothing is managed yet. */
const unmanaged = (target: TargetStamp, adopted: boolean): Bookkeeping => ({
  target,
  adopted,
  claimed: false,
});

/** The attributes of `live`: no password, env value or label but the marker reaches them. */
const toAttributes = <Id extends string>(
  engine: { readonly idField: Id; readonly port: number },
  live: DatabaseDetail,
  book: Bookkeeping,
): AttributesOf<Id> =>
  ({
    [engine.idField]: live.databaseId,
    appName: live.appName,
    name: live.name,
    description: live.description,
    environmentId: live.environmentId,
    projectId: live.environment.projectId,
    image: live.dockerImage,
    ...(live.databaseName === undefined ? {} : { databaseName: live.databaseName }),
    ...(live.databaseUser === undefined ? {} : { databaseUser: live.databaseUser }),
    externalPort: live.externalPort,
    host: live.appName,
    port: engine.port,
    dataVolume: `${live.appName}-data`,
    ...book,
  }) as AttributesOf<Id>;

const sameRollout = (a: DatabaseRollout, b: DatabaseRollout | undefined) =>
  b !== undefined &&
  a.image === b.image &&
  a.env === b.env &&
  a.externalPort === b.externalPort &&
  a.password === b.password;

/** A fresh opaque revision, unrelated to any value. */
const randomRevision = Effect.sync(() =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join(""),
);

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/** The id the props name, a string once resolved, or `undefined`. */
const propId = (engine: AnyEngine, props: object | undefined): unknown =>
  props === undefined ? undefined : (props as Record<string, unknown>)[engine.idField];

const idOf = (engine: AnyEngine, attributes: DatabaseAttributes) =>
  (attributes as unknown as Record<string, string>)[engine.idField]!;

// ---------------------------------------------------------------------------
// Reads.

const findDatabase = (engine: Engine, databaseId: string) =>
  DatabaseApi.one(engine, databaseId).pipe(
    Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.undefined),
  );

const environmentDatabases = (environmentId: string, engine: Engine) =>
  DatabaseApi.inEnvironment(environmentId, engine).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
  );

/** Whether the database exists, with a reported absence confirmed by its environment's list. */
const databaseExistsNow = (engine: Engine, databaseId: string, environmentId: string) =>
  existsNow(
    engine,
    databaseId,
    Effect.map(findDatabase(engine, databaseId), (live) => live !== undefined),
    Effect.map(environmentDatabases(environmentId, engine), (entries) =>
      entries.some((entry) => entry.databaseId === databaseId),
    ),
  );

const readLive = (engine: AnyEngine, current: DatabaseAttributes, news: object) => {
  const databaseId = idOf(engine, current);
  return Effect.flatMap(findDatabase(engine.engine, databaseId), (live) =>
    live === undefined
      ? Effect.fail(
          new ObjectGone({
            object: engine.engine,
            id: databaseId,
            replaceable: !current.adopted && propId(engine, news) === undefined,
          }),
        )
      : Effect.succeed(live),
  );
};

/**
 * Read the database again and fail, before anything more is sent, unless
 * its label is exactly `witness`, or still absent when that is `undefined`.
 */
const guardWitness = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  witness: string | undefined,
) {
  const live = yield* DatabaseApi.one(engine, databaseId);
  if (markerLabel(live.labelsSwarm) !== witness) {
    return yield* new DatabaseOwnershipChanged({ engine, databaseId });
  }
  return live;
});

/** Fail unless the organization and environment are the target's and the declared one. */
const checkPlacement = (
  engine: Engine,
  live: DatabaseDetail,
  environmentId: string,
  stamp: TargetStamp,
) => {
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return Effect.fail(new DatabaseNotInOrganization({ engine, databaseId: live.databaseId }));
  }
  if (live.environmentId !== environmentId) {
    return Effect.fail(
      new DatabaseNotInEnvironment({ engine, databaseId: live.databaseId, environmentId }),
    );
  }
  return Effect.void;
};

/**
 * What the database's service must run after a deploy of `live` that
 * publishes `port`: the container env and arguments Dokploy builds from
 * the row, the data volume on the declared image's data directory, and
 * the owner label.
 */
const expectedSpec = (
  engine: AnyEngine,
  live: DatabaseDetail,
  desired: DesiredDatabase,
  port: number | null,
  marker: string,
): ExpectedSpec => {
  const env = live.env === null ? "" : Redacted.value(live.env);
  return {
    image: live.dockerImage,
    env: swarmEnv(Redacted.make(`${engine.containerEnv(live)}${env === "" ? "" : `\n${env}`}`)),
    command: engine.command,
    args: Redacted.make(engine.args(live)),
    ports:
      port === null
        ? []
        : [{ published: port, target: engine.port, protocol: "tcp", publishMode: "host" }],
    mount: { source: `${live.appName}-data`, target: engine.dataTarget(desired.parsed) },
    marker,
  };
};

/**
 * The database an interrupted create of this resource made: in the
 * environment, with the intended name, an `appName` that is this
 * resource's base plus Dokploy's six characters, and no label but this
 * resource's own `created` marker.
 */
const findInterrupted = Effect.fn(function* <Id extends string>(
  engine: DatabaseEngine<Engine, Id, DatabaseProps>,
  input: {
    readonly id: string;
    readonly instanceId: string;
    readonly environmentId: unknown;
    readonly name: string | undefined;
    readonly owner: Owner;
    readonly stamp: TargetStamp;
  },
) {
  if (typeof input.environmentId !== "string") return undefined;
  const base = yield* appNameBase(input.id, input.instanceId);
  const name = input.name ?? base;
  const entries = (yield* environmentDatabases(input.environmentId, engine.engine)).filter(
    (entry) => entry.name === name && matchesBase(entry.appName, base),
  );
  const found = yield* Effect.forEach(entries, (entry) =>
    findDatabase(engine.engine, entry.databaseId),
  );
  const owned = found.filter((live): live is DatabaseDetail => {
    if (live === undefined) return false;
    const value = markerLabel(live.labelsSwarm);
    return value === undefined || value === workloadMarker(input.owner, "created", live.databaseId);
  });
  if (owned.length > 1) {
    return yield* new DatabaseOwnershipAmbiguous({
      engine: engine.engine,
      databaseIds: owned.map((live) => live.databaseId),
    });
  }
  const [live] = owned;
  if (live === undefined) return undefined;
  return toAttributes(engine, live, {
    markerValue: markerLabel(live.labelsSwarm),
    target: input.stamp,
    adopted: false,
    claimed: true,
  });
});

/** The revision to record for a prop: the last one while its value is the same as last time, else a new one. */
const nextRevision = Effect.fn(function* (
  value: string | undefined,
  previous: string | undefined,
  recorded: string | undefined,
) {
  if (value === undefined) return undefined;
  return recorded !== undefined && previous === value ? recorded : yield* randomRevision;
});

const envText = Effect.fn(function* (env: EnvMap | undefined) {
  const prepared = yield* prepareEnv(env);
  return prepared === undefined ? undefined : Redacted.value(prepared.text);
});

const passwordText = (props: DatabaseProps | undefined) =>
  props?.password === undefined ? undefined : plain(props.password);

// A failure that is Dokploy's answer: nothing was done.
const REFUSED = new Set(["BadRequest", "NotFound", "Unauthorized", "Forbidden", "Conflict"]);

interface Converge<Id extends string, P extends DatabaseProps> {
  readonly engine: DatabaseEngine<Engine, Id, P>;
  readonly fqn: string;
  readonly instanceId: string;
  readonly news: PropsOf<Id, P>;
  readonly olds: PropsOf<Id, P> | undefined;
  readonly current: AttributesOf<Id>;
  readonly desired: DesiredDatabase;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
  readonly session: { readonly note: (note: string) => Effect.Effect<void> };
}

/** The first reconcile of an adoption: checks, then the label and nothing else. */
const claim = Effect.fn(function* <Id extends string, P extends DatabaseProps>(
  input: Converge<Id, P>,
) {
  const { engine, current, news, desired, owner, stamp } = input;
  const live = yield* readLive(engine, current, news);
  const databaseId = live.databaseId;
  yield* checkPlacement(engine.engine, live, news.environmentId, stamp);
  yield* checkRow(engine, live, desired, news.env);
  const reading = readMarker(markerLabel(live.labelsSwarm), databaseId, owner);
  if (reading.kind === "foreign") {
    return yield* new DatabaseOwnedElsewhere({
      engine: engine.engine,
      databaseId,
      owner: reading.owner,
    });
  }
  if (news.env !== undefined) {
    const keys = envKeys(live.env ?? Redacted.make("")).filter(
      (key) => !Object.hasOwn(news.env!, key),
    );
    if (keys.length > 0) {
      return yield* new DatabaseAdoptionWouldDropEnvKeys({
        engine: engine.engine,
        databaseId,
        keys,
      });
    }
  }
  // The service must be the database's own, or shown absent, and one this
  // provider deploys over, before anything is reserved or written.
  yield* checkSingleNode(engine.engine, databaseId);
  const service = yield* findService(
    engine.engine,
    { applicationId: databaseId, appName: live.appName, neverDeployed: false },
    "writes",
  );
  if (service !== undefined) yield* checkService(engine, live, service, desired);
  const refused = imageChange(engine, service?.image ?? live.dockerImage, desired.image);
  if (refused !== undefined) {
    return yield* new DatabaseImageChangeRefused({
      engine: engine.engine,
      databaseId,
      reason: refused,
    });
  }
  // Another declaration may have claimed the same database in this deploy
  // since the plan offered it to both.
  const holder = yield* finalClaim<AttributesOf<Id>>(
    engine.type,
    input.fqn,
    stamp,
    databaseId,
    (attr) => idOf(engine, attr),
  );
  if (holder !== undefined) {
    return yield* new DatabaseManagedElsewhere({ engine: engine.engine, databaseId, fqn: holder });
  }

  const value = workloadMarker(owner, "adopted", databaseId);
  const marker = markerLabel(live.labelsSwarm);
  if (marker !== value) {
    yield* (yield* Target).assertWritable;
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guardWitness(engine.engine, databaseId, marker);
    yield* DatabaseApi.update(engine.engine, databaseId, {
      labelsSwarm: withMarker(fresh.labelsSwarm, value),
    });
  }
  // The claim deploys nothing and changes no password. A revision stands
  // for a value only when the row holds it; what runs counts as deployed
  // only when the service runs what a deploy of the row would.
  const envRevision =
    news.env !== undefined && sameEnv(live.env ?? Redacted.make(""), news.env)
      ? yield* randomRevision
      : undefined;
  const passwordRevision = sameSecret(live.databasePassword, desired.password)
    ? yield* randomRevision
    : undefined;
  const runs =
    service !== undefined &&
    runsConfig(service, expectedSpec(engine, live, desired, live.externalPort, value));
  return toAttributes(engine, live, {
    envRevision,
    passwordRevision,
    rollout: runs
      ? {
          image: live.dockerImage,
          env: envRevision ?? "unmanaged",
          externalPort: live.externalPort,
          ...(engine.rotation === "deploy" ? { password: passwordRevision ?? "unmanaged" } : {}),
        }
      : undefined,
    serviceId: service?.id,
    markerValue: value,
    target: stamp,
    adopted: current.adopted,
    claimed: true,
  });
});

/** Every later reconcile: config, then the deploy, then the password, under the database's lock. */
const converge = Effect.fn(function* <Id extends string, P extends DatabaseProps>(
  input: Converge<Id, P>,
) {
  const { engine, current, desired, news, olds, owner, stamp, session } = input;
  const databaseId = idOf(engine, current);
  const kind = engine.engine;
  const target = yield* Target;
  const live = yield* readLive(engine, current, news);
  yield* checkPlacement(kind, live, news.environmentId, stamp);
  yield* checkRow(engine, live, desired, news.env);

  // The label is the ownership witness, checked again on every write.
  const liveMarker = markerLabel(live.labelsSwarm);
  const reading = readMarker(liveMarker, databaseId, owner);
  if (reading.kind === "foreign") {
    return yield* new DatabaseOwnedElsewhere({ engine: kind, databaseId, owner: reading.owner });
  }
  // A database this resource just created, or found after an interrupted
  // create or an interrupted label write, has no recorded value; its label
  // is then absent or exactly the one this resource writes.
  const expected = workloadMarker(owner, current.adopted ? "adopted" : "created", databaseId);
  const witnessed =
    current.markerValue === undefined
      ? liveMarker === undefined || liveMarker === expected
      : current.markerValue === expected && liveMarker === expected;
  if (!witnessed) return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });

  // Everything is planned before the first write.
  const env = yield* prepareEnv(news.env);
  const envRevision = yield* nextRevision(
    env === undefined ? undefined : Redacted.value(env.text),
    yield* envText(olds?.env),
    current.envRevision,
  );
  const passwordRevision = yield* nextRevision(
    plain(desired.password),
    passwordText(olds),
    current.passwordRevision,
  );
  const passwordDiffers = !sameSecret(live.databasePassword, desired.password);
  const name = news.name ?? current.name;
  const inputs = {
    ...(live.dockerImage === desired.image ? {} : { dockerImage: desired.image }),
    // Compared by value: a rewrite of the same env would only restart the database.
    ...(env === undefined || sameEnv(live.env ?? Redacted.make(""), news.env!)
      ? {}
      : { env: env.text }),
    ...(engine.rotation === "deploy" && passwordDiffers ? { password: desired.password } : {}),
  };
  const port = desired.externalPort === undefined ? live.externalPort : desired.externalPort;
  const writesPort = port !== live.externalPort;
  const rollout: DatabaseRollout = {
    image: desired.image,
    env: envRevision ?? current.rollout?.env ?? "unmanaged",
    externalPort: port,
    ...(engine.rotation === "deploy" ? { password: passwordRevision } : {}),
  };
  // Whether something besides the port needs a deploy.
  const deploysOther =
    current.rolloutPending === true ||
    Object.keys(inputs).length > 0 ||
    !sameRollout(
      { ...rollout, externalPort: current.rollout?.externalPort ?? null },
      current.rollout,
    );
  const deploying = deploysOther || writesPort || !sameRollout(rollout, current.rollout);
  const rotating = engine.rotation === "changePassword" && passwordDiffers;
  const config = {
    ...(live.name === name ? {} : { name }),
    ...(news.description === undefined || news.description === live.description
      ? {}
      : { description: news.description }),
    ...inputs,
    ...(deploying && live.rollbackConfigSwarm === null
      ? { rollbackConfigSwarm: STOP_FIRST_ROLLBACK }
      : {}),
  };
  const relabel = liveMarker !== expected;
  const writes = relabel || Object.keys(config).length > 0;

  // The service is found, or shown absent, before anything is written: it
  // must be the database's own, and one this provider deploys over.
  const service =
    writes || deploying || rotating
      ? yield* findService(
          kind,
          {
            applicationId: databaseId,
            appName: live.appName,
            serviceId: current.serviceId,
            neverDeployed: current.neverDeployed === true,
          },
          "writes",
        )
      : undefined;
  if (service !== undefined) yield* checkService(engine, live, service, desired);
  if (writes || deploying) yield* checkSingleNode(kind, databaseId);
  const baseline = imageBaseline(current, service);
  const refused = imageChange(engine, baseline.image, desired.image, baseline.majorOnly);
  if (refused !== undefined) {
    return yield* new DatabaseImageChangeRefused({ engine: kind, databaseId, reason: refused });
  }
  // A plain deploy publishes the stored port without Dokploy's check that
  // it is free, so it never goes out while the service does not publish it.
  const serving = service?.ports.find((item) => item.target === engine.port)?.published ?? null;
  if (deploying && !writesPort && live.externalPort !== null && serving !== live.externalPort) {
    return yield* new DatabasePortUnpublished({
      engine: kind,
      databaseId,
      port: live.externalPort,
    });
  }
  // An adopted env is written whole, so a key added in Dokploy after the
  // claim, which neither these props nor the last ones name, is not dropped.
  if (current.adopted && env !== undefined && inputs.env !== undefined) {
    const named = (key: string) =>
      Object.hasOwn(news.env ?? {}, key) || Object.hasOwn(olds?.env ?? {}, key);
    const keys = envKeys(live.env ?? Redacted.make("")).filter((key) => !named(key));
    if (keys.length > 0) {
      return yield* new DatabaseAdoptionWouldDropEnvKeys({ engine: kind, databaseId, keys });
    }
  }

  // State records the marker the row carries now; the new one only once
  // the row is seen to carry it.
  let book: Bookkeeping = { ...bookkeeping(current), markerValue: liveMarker };
  let witness = liveMarker;
  const guard = Effect.suspend(() => guardWitness(kind, databaseId, witness));
  const checkpoint = (row: DatabaseDetail) =>
    checkpointAttributes(input.fqn, engine.type, input.instanceId, toAttributes(engine, row, book));
  if (writes || deploying || rotating) {
    yield* target.assertWritable;
    // Until this reconcile returns, the state row records the marker and,
    // when it deploys, that a deploy is due, so a run that stops part way
    // deploys again next time.
    if (deploying) book = { ...book, rolloutPending: true };
    yield* checkpoint(live);
  }
  if (relabel) {
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guard;
    yield* DatabaseApi.update(kind, databaseId, {
      labelsSwarm: withMarker(fresh.labelsSwarm, expected),
    });
    witness = expected;
    const labeled = yield* guard;
    book = { ...book, markerValue: expected };
    yield* checkpoint(labeled);
  }
  if (Object.keys(config).length > 0) {
    yield* guard;
    yield* DatabaseApi.update(kind, databaseId, config);
  }

  let deployed: DatabaseRolloutSucceeded | undefined;
  if (deploying) {
    // Right before the send, the row must still be one this provider
    // deploys and hold what this run wrote.
    const fresh = yield* guard;
    yield* checkRow(engine, fresh, desired, news.env);
    if (
      fresh.dockerImage !== desired.image ||
      (news.env !== undefined && !sameEnv(fresh.env ?? Redacted.make(""), news.env)) ||
      (engine.rotation === "deploy" && !sameSecret(fresh.databasePassword, desired.password)) ||
      !isStopFirst(fresh.rollbackConfigSwarm)
    ) {
      return yield* new DatabaseConfigChanged({ engine: kind, databaseId });
    }
    // Once the deploy is sent, state no longer says there was none.
    const sent =
      book.neverDeployed === true
        ? Effect.suspend(() => {
            book = { ...book, neverDeployed: undefined };
            return checkpoint(fresh);
          })
        : Effect.void;
    deployed = yield* databaseRollout(databaseReads, {
      engine: kind,
      databaseId,
      appName: fresh.appName,
      serviceId: service?.id ?? current.serviceId,
      neverDeployed: book.neverDeployed === true,
      send: Effect.andThen(
        sent,
        writesPort
          ? DatabaseApi.saveExternalPort(kind, databaseId, port)
          : DatabaseApi.deploy(kind, databaseId),
      ),
      expected: expectedSpec(engine, fresh, desired, port, expected),
      timeout: desired.timeout,
      settle: desired.settle,
    }).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          // A refusal before Dokploy wrote the port leaves nothing to
          // deploy when the port was all that changed.
          if (error._tag === "Dokploy.DatabaseExternalPortInUse" && !deploysOther) {
            book = { ...book, rolloutPending: current.rolloutPending };
            yield* checkpoint(fresh);
          } else if (writesPort) {
            yield* portReport(engine, databaseId, fresh.appName, port, session);
          }
        }),
      ),
    );
    book = { ...book, serviceId: deployed.serviceId };
  }

  if (rotating) yield* rotate(engine, databaseId, desired, guard, news.env);

  const after = writes || deploying || rotating ? yield* DatabaseApi.one(kind, databaseId) : live;
  return toAttributes(engine, after, {
    ...book,
    envRevision,
    passwordRevision: sameSecret(after.databasePassword, desired.password)
      ? passwordRevision
      : undefined,
    rollout: deployed === undefined ? current.rollout : rollout,
    rolloutPending: undefined,
  });
});

/** Note where a port that failed to deploy stands: stored on the row, published by the service, or unknown. */
const portReport = (
  engine: AnyEngine,
  databaseId: string,
  appName: string,
  port: number | null,
  session: { readonly note: (note: string) => Effect.Effect<void> },
) =>
  Effect.gen(function* () {
    const row = yield* Effect.option(DatabaseApi.one(engine.engine, databaseId));
    const service = yield* Effect.option(
      DockerApi.resolveService({
        applicationId: databaseId,
        appName,
        workload: engine.engine,
        neverDeployed: false,
      }),
    );
    const stored = row._tag === "None" ? "unknown" : row.value.externalPort === port ? "yes" : "no";
    const published =
      service._tag === "None" || service.value._tag === "Unverifiable"
        ? "unknown"
        : service.value._tag === "Absent"
          ? port === null
            ? "yes"
            : "no"
          : (service.value.service.ports.find((item) => item.target === engine.port)?.published ??
                null) === port
            ? "yes"
            : "no";
    const what = port === null ? "closing the external port" : `external port ${port}`;
    yield* session.note(
      `${engine.engine} database ${databaseId}, ${what}: stored by Dokploy: ${stored}; published by the service: ${published}.`,
    );
  });

/**
 * Change the database user's password in the running database. The
 * row's identity must still be the declared one, since Dokploy changes
 * the account the row names. The row, which Dokploy writes in the same
 * request, decides the outcome, also when the answer is lost.
 */
const rotate = Effect.fn(function* <E, R>(
  engine: AnyEngine,
  databaseId: string,
  desired: DesiredDatabase,
  guard: Effect.Effect<DatabaseDetail, E, R>,
  env: EnvMap | undefined,
) {
  const kind = engine.engine as Exclude<Engine, "redis">;
  const fresh = yield* guard;
  yield* checkRow(engine, fresh, desired, env);
  if (sameSecret(fresh.databasePassword, desired.password)) return;
  const lost = yield* DatabaseApi.changePassword(kind, databaseId, desired.password).pipe(
    Effect.as(false),
    Effect.catchTag("Dokploy.RequestFailed", (error) =>
      REFUSED.has(error.reason) ? Effect.fail(error) : Effect.succeed(true),
    ),
  );
  const after = yield* DatabaseApi.one(kind, databaseId);
  if (sameSecret(after.databasePassword, desired.password)) return;
  return yield* new DatabasePasswordUnconfirmed({
    engine: kind,
    databaseId,
    row: lost && sameSecret(after.databasePassword, fresh.databasePassword) ? "unchanged" : "other",
  });
});

/** Fail unless `labels` still carry exactly `value`. */
const checkWitness = (engine: Engine, live: DatabaseDetail, value: string | undefined) =>
  value !== undefined && markerLabel(live.labelsSwarm) === value
    ? Effect.void
    : Effect.fail(new DatabaseOwnershipChanged({ engine, databaseId: live.databaseId }));

/** How long destroy waits for a removed database's service to be shown gone. */
const SERVICE_GONE_WITHIN = 60;

/** Wait until the service of a removed database is shown gone, or fail naming it. */
const awaitServiceGone = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  appName: string,
  serviceId: string | undefined,
) {
  for (let second = 0; second < SERVICE_GONE_WITHIN; second++) {
    const resolved = yield* DockerApi.resolveService({
      applicationId: databaseId,
      appName,
      workload: engine,
      serviceId,
      neverDeployed: false,
    });
    if (resolved._tag === "Absent") return;
    if (resolved._tag === "Found") serviceId = resolved.service.id;
    yield* Effect.sleep(Duration.seconds(1));
  }
  return yield* new DatabaseServiceLeft({ engine, databaseId, appName, serviceId });
});

type Session = { readonly note: (note: string) => Effect.Effect<void> };

/**
 * The provider of one database engine. The engine's resource file passes
 * it to `Provider.succeed` with its resource.
 */
export const databaseProvider = <Id extends string, P extends DatabaseProps>(
  engine: DatabaseEngine<Engine, Id, P>,
) => {
  const kind = engine.engine;
  const managedElsewhere = (fqn: string, databaseId: string, stamp: TargetStamp) =>
    recordedElsewhere<AttributesOf<Id>>(
      engine.type,
      fqn,
      stamp,
      (attr) => idOf(engine, attr) === databaseId,
    );
  const refusals = (fqn: string) =>
    Effect.andThen(
      refuseRename(fqn, (formerFqns) => new DatabaseRenameUnsupported({ fqn, formerFqns })),
      refuseTypeChange(fqn, engine.type, DatabaseTypeChanged),
    );

  return {
    // Physical ids only, as for every resource here.
    stables: [engine.idField, "appName"] as Array<Extract<keyof AttributesOf<Id>, string>>,

    diff: Effect.fn(function* (input: {
      readonly fqn: string;
      readonly olds: PropsOf<Id, P> | undefined;
      readonly news: unknown;
      readonly output: AttributesOf<Id> | undefined;
    }) {
      const { fqn, olds, output } = input;
      yield* refusals(fqn);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const databaseId = idOf(engine, output);
      const news = input.news as PropsOf<Id, P>;
      const id = propId(engine, news);
      if (typeof id === "string" && id !== databaseId) {
        return yield* new DatabaseIdChanged({ engine: kind, from: databaseId, to: id });
      }
      const refuse = (reason: ReplacementReason) =>
        new DatabaseReplacementRefused({ engine: kind, databaseId, reason });
      const environmentId = (news as { readonly environmentId?: unknown }).environmentId;
      if (!isResolved(environmentId) || environmentId !== output.environmentId) {
        if (output.claimed !== true && typeof environmentId === "string") {
          return yield* new DatabaseNotInEnvironment({ engine: kind, databaseId, environmentId });
        }
        return yield* refuse("environment");
      }
      const exists = yield* confirmedExists(
        kind,
        output.target,
        databaseId,
        Effect.map(findDatabase(kind, databaseId), (live) => live !== undefined),
        Effect.map(environmentDatabases(output.environmentId, kind), (entries) =>
          entries.some((entry) => entry.databaseId === databaseId),
        ),
      );
      if (!exists) {
        if (output.adopted || id !== undefined) return yield* refuse("gone");
        return { action: "replace" as const };
      }
      // The refusals come first: a pending deploy does not skip them.
      if (!isResolved(news)) {
        return output.rolloutPending === true ? { action: "update" as const } : undefined;
      }
      const desired = yield* checkProps(engine, news);
      if (output.claimed === true) {
        for (const field of ["databaseName", "databaseUser"] as const) {
          if (field in desired.identity && desired.identity[field] !== output[field]) {
            return yield* refuse(field);
          }
        }
        const previous = olds === undefined ? undefined : engine.identity(olds).rootPassword;
        if (
          "rootPassword" in desired.identity &&
          previous !== undefined &&
          plain(previous) !== plain(desired.identity.rootPassword!)
        ) {
          return yield* refuse("rootPassword");
        }
        const baseline = imageBaseline(output, undefined);
        const reason = imageChange(engine, baseline.image, desired.image, baseline.majorOnly);
        if (reason !== undefined) {
          return yield* new DatabaseImageChangeRefused({ engine: kind, databaseId, reason });
        }
      }
      const env = yield* envText(news.env);
      const changed =
        output.rolloutPending === true ||
        output.rollout === undefined ||
        (news.name !== undefined && news.name !== output.name) ||
        (news.description !== undefined && news.description !== output.description) ||
        desired.image !== output.image ||
        desired.image !== output.rollout.image ||
        (env !== undefined &&
          (output.envRevision === undefined || env !== (yield* envText(olds?.env)))) ||
        output.passwordRevision === undefined ||
        plain(desired.password) !== passwordText(olds) ||
        (desired.externalPort !== undefined && desired.externalPort !== output.externalPort);
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly olds: PropsOf<Id, P> | undefined;
      readonly output: AttributesOf<Id> | undefined;
      readonly previous?: AttributesOf<Id>;
    }) {
      const { id, fqn, instanceId, olds, output, previous } = input;
      yield* refusals(fqn);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findDatabase(kind, idOf(engine, output));
        return live === undefined ? undefined : toAttributes(engine, live, bookkeeping(output));
      }
      if (olds === undefined) return undefined;
      const owner = yield* currentOwner(fqn);
      const named = propId(engine, olds);
      if (typeof named === "string") {
        // A replacement never takes over an existing database.
        if (yield* duringReplacement(fqn, engine.type, previous)) return undefined;
        const elsewhere = yield* managedElsewhere(fqn, named, stamp);
        if (elsewhere !== undefined) {
          return yield* new DatabaseManagedElsewhere({
            engine: kind,
            databaseId: named,
            fqn: elsewhere,
          });
        }
        const live = yield* findDatabase(kind, named);
        // A fresh declaration cannot create a database it names by id.
        if (live === undefined) {
          if ((yield* stateRow(fqn, engine.type)) !== undefined) return undefined;
          return yield* new DatabaseApi.DatabaseNotFound({ engine: kind, databaseId: named });
        }
        // The declaration names the database, so this resource's own marker
        // proves it is this resource's, as after lost state.
        const reading = readMarker(markerLabel(live.labelsSwarm), live.databaseId, owner);
        if (
          reading.kind === "own" &&
          live.environment.project.organizationId === stamp.organizationId &&
          live.environmentId === olds.environmentId
        ) {
          return toAttributes(engine, live, {
            markerValue: reading.value,
            target: stamp,
            adopted: reading.origin === "adopted",
            claimed: true,
          });
        }
        yield* checkSupport(engine, live);
        return Unowned(toAttributes(engine, live, unmanaged(stamp, true)));
      }
      return yield* findInterrupted(engine, {
        id,
        instanceId,
        environmentId: olds.environmentId,
        name: olds.name,
        owner,
        stamp,
      });
    }),

    lookup: Effect.fn(function* (lookup: { readonly [K in Id]: string }) {
      const databaseId = lookup[engine.idField];
      const stamp = yield* (yield* Target).bind();
      const live = yield* findDatabase(kind, databaseId);
      if (live === undefined) return undefined;
      if (live.environment.project.organizationId !== stamp.organizationId) {
        return yield* new DatabaseNotInOrganization({ engine: kind, databaseId });
      }
      return toAttributes(engine, live, unmanaged(stamp, false));
    }),

    /**
     * Every database of the engine an Alchemy stack created on the target:
     * those whose label is a `created` marker naming the database's own id.
     * Refuses unless `DOKPLOY_NUKE_ORIGIN` is the origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
      const entries = (yield* Effect.forEach(environments, (environment) =>
        environmentDatabases(environment.environmentId, kind),
      )).flat();
      const found = yield* Effect.forEach(entries, (entry) => findDatabase(kind, entry.databaseId));
      return found.flatMap((live) => {
        if (live === undefined) return [];
        const value = markerLabel(live.labelsSwarm);
        const marker = value === undefined ? undefined : decodeMarker(value);
        if (marker?.origin !== "created" || marker.projectId !== live.databaseId) return [];
        return [
          toAttributes(engine, live, {
            markerValue: value,
            target: stamp,
            adopted: false,
            claimed: true,
          }),
        ];
      });
    }),

    // Databases go before the environments and projects that hold them.
    nuke: { dependsOn: ["Dokploy.Project", "Dokploy.Environment"] },

    reconcile: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly news: PropsOf<Id, P>;
      readonly olds: PropsOf<Id, P> | undefined;
      readonly output: AttributesOf<Id> | undefined;
      readonly session: Session;
    }) {
      const { id, fqn, instanceId, news, olds, output, session } = input;
      yield* refusals(fqn);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* checkProps(engine, news);
      const named = propId(engine, news) as string | undefined;
      // The ids and the identity cannot change in place. Checked against the
      // resolved props before anything is written.
      if (output !== undefined) {
        const databaseId = idOf(engine, output);
        if (named !== undefined && named !== databaseId) {
          return yield* new DatabaseIdChanged({ engine: kind, from: databaseId, to: named });
        }
        if (news.environmentId !== output.environmentId) {
          return yield* new DatabaseReplacementRefused({
            engine: kind,
            databaseId,
            reason: "environment",
          });
        }
        if (output.claimed === true) {
          for (const field of ["databaseName", "databaseUser"] as const) {
            if (field in desired.identity && desired.identity[field] !== output[field]) {
              return yield* new DatabaseReplacementRefused({
                engine: kind,
                databaseId,
                reason: field,
              });
            }
          }
        }
        if (output.claimed !== true && output.adopted && named === undefined) {
          return yield* new DatabaseAdoptionWithdrawn({ engine: kind, databaseId });
        }
      }
      const owner = yield* currentOwner(fqn);

      let current = output;
      if (current === undefined) {
        if (named !== undefined) {
          return yield* new DatabaseApi.DatabaseNotFound({ engine: kind, databaseId: named });
        }
        // Props that were unresolved during the plan skip `read`, so the
        // lookup for an interrupted create runs here too.
        current = yield* findInterrupted(engine, {
          id,
          instanceId,
          environmentId: news.environmentId,
          name: news.name,
          owner,
          stamp,
        });
      }
      if (current === undefined) {
        yield* checkSingleNode(kind, undefined);
        const base = yield* appNameBase(id, instanceId);
        yield* target.assertWritable;
        const created = yield* DatabaseApi.create(kind, {
          name: news.name ?? base,
          appName: base,
          environmentId: news.environmentId,
          dockerImage: desired.image,
          description: news.description,
          password: desired.password,
          ...engine.credentials(news),
        });
        const live = yield* DatabaseApi.one(kind, created.databaseId);
        current = toAttributes(engine, live, {
          target: stamp,
          adopted: false,
          claimed: true,
          neverDeployed: true,
        });
        yield* checkpointAttributes(fqn, engine.type, instanceId, {
          ...current,
          rolloutPending: true,
        });
      }
      const converging: Converge<Id, P> = {
        engine,
        fqn,
        instanceId,
        news,
        olds,
        current,
        desired,
        owner,
        stamp,
        session,
      };
      const claimed = current.claimed === true;
      return yield* Effect.gen(function* () {
        return claimed ? yield* converge(converging) : yield* claim(converging);
      }).pipe(withDatabaseLock(stamp.origin, kind, idOf(engine, current)));
    }),

    delete: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly output: AttributesOf<Id>;
      readonly session: Session;
      readonly force?: boolean;
    }) {
      const { id, fqn, instanceId, output, session, force } = input;
      yield* refuseTypeChange(fqn, engine.type, DatabaseTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const databaseId = idOf(engine, output);
      yield* releaseClaim(engine.type, fqn, output.target, databaseId);
      const kept = keptOnDestroy(output);
      yield* Effect.gen(function* () {
        const live = yield* findDatabase(kind, databaseId);
        if (live === undefined) {
          // A delete that removed the row may have left the service, which
          // only its stored name and id still lead to.
          if (kept === undefined) {
            yield* awaitServiceGone(kind, databaseId, output.appName, output.serviceId);
          }
          return;
        }
        if (kept === "unclaimed") {
          // An adoption interrupted after its label write leaves the label
          // with no state to prove it. Only that exact label goes.
          const owner = yield* currentOwner(fqn);
          if (markerLabel(live.labelsSwarm) === workloadMarker(owner, "adopted", databaseId)) {
            yield* target.assertDeletable;
            yield* DatabaseApi.update(kind, databaseId, {
              labelsSwarm: withoutMarker(live.labelsSwarm),
            });
          }
          yield* session.note(
            `Left ${kind} database ${output.name} alone: its adoption never completed.`,
          );
          return;
        }
        if (kept === "adopted") {
          if (markerLabel(live.labelsSwarm) === undefined) return;
          yield* checkWitness(kind, live, output.markerValue);
          yield* target.assertDeletable;
          yield* DatabaseApi.update(kind, databaseId, {
            labelsSwarm: withoutMarker(live.labelsSwarm),
          });
          yield* session.note(
            `Kept adopted ${kind} database ${output.name} and removed its label.`,
          );
          return;
        }
        // The label this resource must find on the row, or `undefined` for
        // a create interrupted before its label.
        let witness: string | undefined;
        if (force === true) {
          // Nuke passes what `list` saw: a created marker naming this id.
          const listed =
            output.markerValue === undefined ? undefined : decodeMarker(output.markerValue);
          if (listed?.origin !== "created" || listed.projectId !== databaseId) {
            return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });
          }
          yield* checkWitness(kind, live, output.markerValue);
          witness = output.markerValue;
        } else if (
          output.markerValue !== undefined ||
          markerLabel(live.labelsSwarm) !== undefined
        ) {
          const owner = yield* currentOwner(fqn);
          const expected = workloadMarker(owner, "created", databaseId);
          if (output.markerValue !== undefined && output.markerValue !== expected) {
            return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });
          }
          yield* checkWitness(kind, live, expected);
          witness = expected;
        } else if (!matchesBase(live.appName, yield* appNameBase(id, instanceId))) {
          // A create interrupted before its label leaves no witness but the
          // generated name.
          return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });
        }
        // Absence of the service on this Docker host proves something only
        // for a database on Dokploy's own server.
        if (live.serverId !== null) {
          return yield* new DatabaseUnsupported({ engine: kind, databaseId, field: "serverId" });
        }
        yield* target.assertDeletable;
        // Dokploy removes the service by name, so the delete goes ahead only
        // when a service of that name is the database's own, or none is.
        const service = yield* findService(
          kind,
          {
            applicationId: databaseId,
            appName: live.appName,
            serviceId: output.serviceId,
            neverDeployed: output.neverDeployed === true,
          },
          "delete",
        );
        yield* guardWitness(kind, databaseId, witness);
        // Dokploy swallows the errors of every step of a remove, and its
        // answer may be lost, so a fresh read decides.
        yield* DatabaseApi.remove(kind, databaseId).pipe(
          Effect.catchTags({
            "Dokploy.DatabaseNotFound": () => Effect.void,
            "Dokploy.RequestFailed": (error) =>
              REFUSED.has(error.reason) ? Effect.fail(error) : Effect.void,
          }),
        );
        if (yield* databaseExistsNow(kind, databaseId, live.environmentId)) {
          return yield* new DatabaseDeleteUnconfirmed({ engine: kind, databaseId });
        }
        yield* awaitServiceGone(kind, databaseId, live.appName, service?.id ?? output.serviceId);
        yield* session.note(
          `Kept the data volume ${live.appName}-data of ${kind} database ${output.name}. Remove it by hand when the data is no longer needed.`,
        );
      }).pipe(withDatabaseLock(output.target.origin, kind, databaseId));
    }),
  };
};
