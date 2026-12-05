import { randomUUID } from "node:crypto";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Result } from "effect";
import * as ServerApi from "./api/server.ts";
import * as SshKeyApi from "./api/sshKey.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { ObjectGone } from "./internal/Gone.ts";
import type { Owner } from "./internal/ProjectMarker.ts";
import { requireFullView } from "./internal/References.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  failGone,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Server";

export interface ServerProps {
  /**
   * The address or host name Dokploy connects to over SSH. Fixed once the
   * server is registered: Dokploy would point every workload on it at the
   * new host without moving anything.
   */
  ipAddress: string;
  /**
   * The id of the `Dokploy.SshKey` Dokploy connects with: letters, digits,
   * `_` and `-`. Fixed once the server is registered.
   */
  sshKeyId: string;
  /** The SSH port. Default 22. Fixed once the server is registered. */
  port?: number;
  /**
   * The SSH user: `root`, the default, or one with passwordless sudo.
   * Fixed once the server is registered.
   */
  username?: string;
  /** Display name. Defaults to a generated name. Changes in place. */
  name?: string;
  /**
   * What a create requires of the host. `verify`, the default and only
   * value, requires that Dokploy's check passes, that the host runs one
   * Swarm node and that Traefik's container runs. The provider never runs
   * Dokploy's install script.
   */
  setup?: "verify";
  /**
   * Whether Dokploy prunes unused images, stopped containers and build
   * cache on the host every night. Default `false`, so the disk fills
   * unless something else cleans it. It is turned on only once the host
   * passes verification. Fixed once the server is registered.
   */
  dockerCleanup?: boolean;
}

export interface ServerAttributes {
  serverId: string;
  name: string;
  ipAddress: string;
  port: number;
  username: string;
  sshKeyId: string;
  /**
   * The id of the host's one Swarm node when it last passed verification.
   * Another id means another Swarm, and so maybe another machine.
   */
  nodeId: string;
  /** The declared cleanup flag; Dokploy's value for a lookup. */
  dockerCleanup: boolean;
  /** The Dokploy instance and organization the server is registered in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the row's `description` holds. Every write
   * goes ahead only while it still does. Absent for a lookup.
   */
  markerValue?: string;
  /** The create's random token, which the row's `description` holds until the marker replaces it. */
  attempt?: string;
}

/** Find a server this stack does not manage, by id. */
export type ServerLookup = { readonly serverId: string };

/** The registration fields that cannot change once the row exists. */
const FIXED = ["ipAddress", "port", "username", "sshKeyId", "dockerCleanup"] as const;
type FixedField = (typeof FIXED)[number];
type Fixed = Pick<ServerAttributes, FixedField>;

/**
 * What state holds from right before the create is sent until the host
 * passes verification: the token the create puts in `description`, the
 * declared fields and, once the row is known, its id. A row with no node
 * id recorded has never passed verification. `refused`: Dokploy refused
 * the create with this token and no row holds it, so it may be sent again.
 * Without it, a create may have been sent, and none is sent again until a
 * row holding the token is found.
 */
interface ServerAttempt extends Fixed {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly serverId?: string;
  readonly name?: string;
  readonly nodeId?: undefined;
  readonly markerValue?: undefined;
  readonly refused?: true;
}

/**
 * `cleanupUnconfirmed` is set right before the write that turns nightly
 * cleanup on and cleared once Dokploy answers it. Dokploy writes the row
 * before it schedules the job, so while it is set, the row may say on
 * with no job behind it.
 */
type Recorded = (ServerAttributes | ServerAttempt) & { readonly cleanupUnconfirmed?: true };

/** A registration whose row is known, verified or not. */
type Registered = Recorded & { readonly serverId: string };

export type Server = Resource<
  "Dokploy.Server",
  ServerProps,
  ServerAttributes,
  never,
  Providers,
  ServerLookup
>;

/**
 * A server Dokploy deploys to over SSH, registered in the organization.
 * The host must already run what Dokploy needs: Docker, a Swarm of one
 * node, the `dokploy-network` overlay, `/etc/dokploy` and Traefik. A create
 * checks that with Dokploy's own check, the host's Swarm nodes and its
 * containers, and fails naming what is missing. A registration that fails
 * is kept and checked again on the next deploy, never removed.
 *
 * Ownership is the row's `description`, which holds the marker. Destroy
 * forgets the registration and leaves the row in Dokploy. Not yet tested
 * against a remote server.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const key = yield* Dokploy.SshKey("ServerKey", {});
 * const server = yield* Dokploy.Server("Edge", {
 *   ipAddress: "203.0.113.10",
 *   sshKeyId: key.sshKeyId,
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: an `sshKeyId` known by then that is not a
 * Dokploy id makes it die with `ServerInvalidProps` before the plan can
 * record it. One that is itself known only during the deploy is checked
 * then, after the plan recorded it.
 */
export const Server = guardDeclaration(Resource<Server>(TYPE), (props) =>
  isRecord(props) && isResolved(props.sshKeyId) ? checkKeyId(props.sshKeyId) : Effect.void,
);

/** A prop is invalid or not supported. Nothing was sent. */
export class ServerInvalidProps extends Data.TaggedError("Dokploy.ServerInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy Server ${this.reason} Nothing was written.`;
  }
}

/**
 * The `sshKeyId` prop names no SSH key of the organization. Nothing was
 * written. The value is left out, since it may be something other than an
 * id.
 */
export class ServerSshKeyNotFound extends Data.TaggedError("Dokploy.ServerSshKeyNotFound")<
  Record<never, never>
> {
  override get message() {
    return "The sshKeyId prop of a Dokploy Server names no SSH key of this organization. Nothing was written. Pass the sshKeyId attribute of a Dokploy.SshKey.";
  }
}

/**
 * A fixed registration field differs from the one the server was
 * registered with. Nothing was changed.
 */
export class ServerChangeRefused extends Data.TaggedError("Dokploy.ServerChangeRefused")<{
  readonly serverId: string;
  readonly fields: ReadonlyArray<FixedField>;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} cannot change ${this.fields.join(", ")} once registered: Dokploy would point the workloads on it at another host without moving them. Nothing was changed. Restore the declared values, or declare a new server under another logical id.`;
  }
}

/**
 * The row no longer holds what this resource registered: someone changed
 * its address, port, user, key, type or nightly cleanup outside the stack.
 * Nothing was changed.
 */
export class ServerRegistrationChanged extends Data.TaggedError(
  "Dokploy.ServerRegistrationChanged",
)<{
  readonly serverId: string;
  readonly fields: ReadonlyArray<
    "ipAddress" | "port" | "username" | "sshKeyId" | "serverType" | "dockerCleanup"
  >;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} no longer holds the ${this.fields.join(", ")} it was registered with, so nothing was changed. Set them back in the dashboard.`;
  }
}

/**
 * A server a lookup or a deploy names cannot take workloads: Dokploy marks
 * it inactive, it is a build server, or it has no SSH key.
 */
export class ServerUnusable extends Data.TaggedError("Dokploy.ServerUnusable")<{
  readonly serverId: string;
  readonly reason: "inactive" | "build" | "keyless";
}> {
  override get message() {
    const why = {
      inactive: "Dokploy marks it inactive",
      build: "it is a build server, and this provider deploys only to deploy servers",
      keyless: "it has no SSH key, so Dokploy cannot reach it",
    }[this.reason];
    return `Dokploy server ${this.serverId} cannot take workloads: ${why}.`;
  }
}

/** What a deploy server lacks, by the checks a create runs. */
export type ServerRequirement = "docker" | "swarm" | "network" | "directory" | "traefik" | "node";

const REQUIREMENT_NAMES: Record<ServerRequirement, string> = {
  docker: "Docker",
  swarm: "an active Docker Swarm",
  network: "the dokploy-network overlay network",
  directory: "the /etc/dokploy directory",
  traefik: "a running dokploy-traefik container",
  node: "exactly one Swarm node, a ready and active manager",
};

/**
 * The host did not pass verification: Dokploy could not reach it over
 * SSH, the host refused the key, or it lacks what a deploy server needs.
 * The registration is kept, and the next deploy checks the same server.
 */
export class ServerNotVerified extends Data.TaggedError("Dokploy.ServerNotVerified")<{
  readonly serverId: string;
  readonly reason: "connection" | "authentication" | "requirements";
  /** What the host lacks, for `requirements`. */
  readonly missing: ReadonlyArray<ServerRequirement>;
}> {
  override get message() {
    const why = {
      connection:
        "Dokploy could not connect to it over SSH. Check the address, the port and the firewall between the Dokploy host and the server",
      authentication:
        "it refused Dokploy's SSH key. Authorize the key's public half for the server's user",
      requirements: `it lacks ${this.missing.map((item) => REQUIREMENT_NAMES[item]).join(", ")}. Set the host up for Dokploy`,
    }[this.reason];
    return `Dokploy server ${this.serverId} did not pass verification: ${why}. The registration was kept, and the next deploy checks it again.`;
  }
}

/**
 * The host's Swarm node is not the one recorded when it last passed
 * verification: the Swarm was made again, or the address now reaches
 * another machine. Nothing was changed.
 */
export class ServerNodeChanged extends Data.TaggedError("Dokploy.ServerNodeChanged")<{
  readonly serverId: string;
  readonly recorded: string;
  readonly live: string;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} now runs Swarm node ${this.live}, not ${this.recorded} as recorded, so it may be another machine. Nothing was changed. Check the host. If its Swarm was made again on purpose, the workloads on it are gone too: declare the server again under another logical id.`;
  }
}

/**
 * More than one server holds this resource's create token, so none is
 * claimed, or one besides the server this resource registered does.
 * Nothing was changed.
 */
export class ServerOwnershipAmbiguous extends Data.TaggedError("Dokploy.ServerOwnershipAmbiguous")<{
  readonly serverIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy servers hold this resource's create token: ${this.serverIds.join(", ")}. Nothing was changed. Remove the ones that are not this resource's in the dashboard and deploy again.`;
  }
}

/** The row's `description` no longer holds this resource's marker. Nothing was changed. */
export class ServerOwnershipChanged extends Data.TaggedError("Dokploy.ServerOwnershipChanged")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} is not shown to be this resource's: its description no longer holds this resource's marker. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * A create may have been sent, its answer was lost, and no server holds
 * its token. Nothing is sent again while that is so, since the first
 * create may still insert its row.
 */
export class ServerCreateUnconfirmed extends Data.TaggedError("Dokploy.ServerCreateUnconfirmed")<{
  readonly fqn: string;
  /** The `description` the create sent, which its row holds. */
  readonly description: string;
}> {
  override get message() {
    return `The create of Dokploy server ${this.fqn} may have been sent, and no server's description is ${this.description}. Nothing was sent again. Deploy again later: a server holding it is claimed. If none ever appears, remove the declaration and deploy, which forgets the attempt, then declare the server again.`;
  }
}

/**
 * The write that turned nightly cleanup on failed or its answer was lost,
 * and the row says on: Dokploy writes the row before it schedules the job,
 * so the job may not exist, and no read shows it. Nothing was changed.
 */
export class ServerCleanupUnconfirmed extends Data.TaggedError("Dokploy.ServerCleanupUnconfirmed")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy may not have scheduled the nightly cleanup of server ${this.serverId}: the write that turned it on failed or its answer was lost. Nothing was changed. Turn cleanup off with the server's Docker cleanup switch in the dashboard and deploy once, then turn it on again there and deploy.`;
  }
}

/**
 * The declared name differs while nightly cleanup is on. Dokploy schedules
 * another cleanup job on every server update that sends cleanup on,
 * without cancelling the one before, and turning cleanup off cancels only
 * the last, so the first would keep pruning the host. Nothing was changed.
 */
export class ServerRenameBlocked extends Data.TaggedError("Dokploy.ServerRenameBlocked")<{
  readonly serverId: string;
  readonly declaredName: string;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} has nightly cleanup on, and Dokploy schedules another cleanup job on each update of the server while it is on, without cancelling the one before, so it was not renamed to "${this.declaredName}". Nothing was changed. In the dashboard, rename the server with its Docker cleanup turned off, then turn cleanup on again and deploy.`;
  }
}

/**
 * Dokploy accepted the write, but a read right after it does not hold
 * every declared field. The next deploy writes it again.
 */
export class ServerWriteNotApplied extends Data.TaggedError("Dokploy.ServerWriteNotApplied")<{
  readonly serverId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of server ${this.serverId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * The server would be registered, or have nightly cleanup turned on, where
 * state cannot record that first, as in drift repair, so a write whose
 * answer is lost could not be told apart. Nothing was written.
 */
export class ServerRepairNeedsDeploy extends Data.TaggedError("Dokploy.ServerRepairNeedsDeploy")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy server of ${this.fqn} would be registered again, or have nightly cleanup turned on, where state cannot record the write first, as in drift repair, so nothing was written. Run a deploy, which does it.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ServerTypeChanged extends Data.TaggedError("Dokploy.ServerTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Server", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class ServerRenameUnsupported extends Data.TaggedError("Dokploy.ServerRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Server", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in. */
interface DesiredServer extends Fixed {
  readonly name: string | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const invalid = (field: string, reason: string) => new ServerInvalidProps({ field, reason });

const BLANK = /\s/;

/** What a Dokploy id looks like: a nanoid, `[A-Za-z0-9_-]`, 21 characters by default. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Fail unless `value` is a Dokploy id. The value is never repeated: a wrong wiring could pass key material. */
const checkKeyId = (value: unknown): Effect.Effect<string, ServerInvalidProps> =>
  typeof value === "string" && ID.test(value)
    ? Effect.succeed(value)
    : Effect.fail(
        invalid(
          "sshKeyId",
          "must be a Dokploy SSH key id: 1 to 64 letters, digits, _ or -. Pass the sshKeyId attribute of a Dokploy.SshKey.",
        ),
      );

/** Check the props and fill in the defaults. Nothing is read or written. */
const checkProps = Effect.fn(function* (props: unknown) {
  if (!isRecord(props)) return yield* invalid("props", "must be an object.");
  if ("serverId" in props) {
    return yield* invalid(
      "serverId",
      "cannot be given: an existing server cannot be adopted. Use Dokploy.Server.lookup({ serverId }) to deploy to one.",
    );
  }
  const { ipAddress, sshKeyId, port, username, name, setup, dockerCleanup } = props;
  if (!isText(ipAddress) || BLANK.test(ipAddress) || ipAddress.length > 253) {
    return yield* invalid("ipAddress", "must be an address or host name, without blanks.");
  }
  yield* checkKeyId(sshKeyId);
  if (
    port !== undefined &&
    !(Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65_535)
  ) {
    return yield* invalid("port", "must be a whole number from 1 to 65535.");
  }
  if (username !== undefined && (!isText(username) || BLANK.test(username))) {
    return yield* invalid("username", "must be a user name, without blanks.");
  }
  if (name !== undefined && !isText(name)) {
    return yield* invalid("name", "must be a non-empty string.");
  }
  if (setup !== undefined && setup !== "verify") {
    return yield* invalid(
      "setup",
      'must be "verify": this provider checks a host that is already set up for Dokploy and does not run Dokploy\'s install script.',
    );
  }
  if (dockerCleanup !== undefined && typeof dockerCleanup !== "boolean") {
    return yield* invalid("dockerCleanup", "must be true or false.");
  }
  return {
    ipAddress,
    sshKeyId: sshKeyId as string,
    port: (port as number | undefined) ?? 22,
    username: (username as string | undefined) ?? "root",
    name: name as string | undefined,
    dockerCleanup: dockerCleanup ?? false,
  } satisfies DesiredServer;
});

/** The fixed fields of `declared` that differ from `recorded`. */
const changedFields = (declared: Fixed, recorded: Fixed) =>
  FIXED.filter((field) => declared[field] !== recorded[field]);

/** The description a create sends: a random token only this attempt knows. */
const attemptDescription = (token: string) => `alchemy-create-attempt/v1/${token}`;

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/**
 * The server's row, or `undefined` once Dokploy has no server with the id.
 * `server.all` lists only the servers the API key may see, so a row it
 * leaves out is read with `server.one`, which tells a deleted server from
 * one the key may not see: that fails with `ServerAccessDenied`.
 */
const readServer = Effect.fn(function* (
  serverId: string,
  listed?: ReadonlyArray<ServerApi.ServerRow>,
) {
  const row = (listed ?? (yield* ServerApi.rows())).find((item) => item.serverId === serverId);
  if (row !== undefined) return row;
  return yield* ServerApi.one(serverId).pipe(
    Effect.catchTag("Dokploy.ServerNotFound", () => Effect.succeed(undefined)),
  );
});

/** Whether the server exists, read once per deploy plan and its apply. */
const serverExists = (recorded: Registered) =>
  Effect.map(readServer(recorded.serverId), (row) => row !== undefined).pipe(
    cached(
      JSON.stringify([
        "exists",
        "server",
        recorded.target.origin,
        recorded.target.organizationId,
        recorded.target.instanceId,
        recorded.serverId,
      ]),
    ),
  );

/** The rows of `rows` that hold the create token `attempt`. */
const holdingToken = (rows: ReadonlyArray<ServerApi.ServerRow>, attempt: string) =>
  rows.filter((row) => row.description === attemptDescription(attempt));

/** The server an interrupted create made: the one row of `rows` holding the token. */
const findAttempt = (rows: ReadonlyArray<ServerApi.ServerRow>, attempt: string) => {
  const found = holdingToken(rows, attempt);
  return found.length > 1
    ? Effect.fail(new ServerOwnershipAmbiguous({ serverIds: found.map((row) => row.serverId) }))
    : Effect.succeed(found[0]);
};

/**
 * Fail when a server other than the registered one holds the create token:
 * a create that landed after its row was claimed.
 */
const refuseStrays = (rows: ReadonlyArray<ServerApi.ServerRow>, registered: Registered) => {
  if (registered.attempt === undefined) return Effect.void;
  const others = holdingToken(rows, registered.attempt)
    .map((row) => row.serverId)
    .filter((serverId) => serverId !== registered.serverId);
  return others.length === 0
    ? Effect.void
    : Effect.fail(new ServerOwnershipAmbiguous({ serverIds: [registered.serverId, ...others] }));
};

/**
 * Whether the row's description is this resource's witness: the marker
 * state recorded or, before the marker was recorded, the create's token or
 * the marker a write whose answer was lost left.
 */
const witnessed = (description: string | null, recorded: Recorded, expected: string) =>
  recorded.markerValue !== undefined
    ? recorded.markerValue === expected && description === expected
    : description === expected ||
      (recorded.attempt !== undefined && description === attemptDescription(recorded.attempt));

/**
 * The registration fields the live row no longer holds as recorded. The
 * create sends cleanup off, and only the write that commits the marker
 * sends the declared value, so a row that holds the marker holds that.
 */
const registrationChanges = (
  live: ServerApi.ServerRow,
  recorded: Registered,
  committed: boolean,
) => {
  const fields: Array<ServerRegistrationChanged["fields"][number]> = [];
  if (live.ipAddress !== recorded.ipAddress) fields.push("ipAddress");
  if (live.port !== recorded.port) fields.push("port");
  if (live.username !== recorded.username) fields.push("username");
  if (live.sshKeyId !== recorded.sshKeyId) fields.push("sshKeyId");
  if (live.serverType !== "deploy") fields.push("serverType");
  if (
    recorded.cleanupUnconfirmed !== true &&
    live.enableDockerCleanup !== (committed && recorded.dockerCleanup)
  ) {
    fields.push("dockerCleanup");
  }
  return fields;
};

/** Why a server cannot take workloads, or `undefined`. */
const unusable = (live: ServerApi.ServerRow) =>
  live.serverStatus !== "active"
    ? ("inactive" as const)
    : live.serverType !== "deploy"
      ? ("build" as const)
      : live.sshKeyId === null
        ? ("keyless" as const)
        : undefined;

/**
 * Fail unless the live row still holds this resource's witness, the
 * registration recorded, and is usable. Reads nothing.
 */
const checkRow = (live: ServerApi.ServerRow, recorded: Registered, expected: string) => {
  const { serverId } = live;
  if (!witnessed(live.description, recorded, expected)) {
    return Effect.fail(new ServerOwnershipChanged({ serverId }));
  }
  if (recorded.cleanupUnconfirmed === true && live.enableDockerCleanup) {
    return Effect.fail(new ServerCleanupUnconfirmed({ serverId }));
  }
  const fields = registrationChanges(live, recorded, live.description === expected);
  if (fields.length > 0) return Effect.fail(new ServerRegistrationChanged({ serverId, fields }));
  const reason = unusable(live);
  return reason === undefined ? Effect.void : Effect.fail(new ServerUnusable({ serverId, reason }));
};

/**
 * What the host lacks for deploys, by Dokploy's check. A host without
 * Docker lacks the Swarm and the network as well, and each is named.
 */
const missingFrom = (report: ServerApi.ValidationReport): Array<ServerRequirement> => [
  ...(report.docker.enabled ? [] : (["docker"] as const)),
  ...(report.isSwarmInstalled ? [] : (["swarm"] as const)),
  ...(report.isDokployNetworkInstalled ? [] : (["network"] as const)),
  ...(report.isMainDirectoryInstalled ? [] : (["directory"] as const)),
  ...(report.traefik.enabled ? [] : (["traefik"] as const)),
];

/**
 * The id of the host's one Swarm node, or `undefined` unless the Swarm has
 * exactly one node and it is a ready, active manager. Dokploy deploys a
 * server's workloads to its own Swarm, and the provider's checks assume
 * one node.
 */
const singleNode = Effect.fn(function* (serverId: string) {
  const nodes = yield* ServerApi.nodes(serverId);
  const [node] = nodes;
  return nodes.length === 1 &&
    node !== undefined &&
    node.Spec.Role === "manager" &&
    node.Spec.Availability === "active" &&
    node.Status.State === "ready"
    ? node.ID
    : undefined;
});

/** What a verification found: the host's node id, or why it failed. */
type Verification =
  | { readonly _tag: "Verified"; readonly nodeId: string }
  | {
      readonly _tag: "Failed";
      readonly reason: ServerNotVerified["reason"];
      readonly missing: ReadonlyArray<ServerRequirement>;
    };

/**
 * Check the host with Dokploy's own check, then its Swarm nodes, then that
 * Traefik's container runs: Dokploy's check finds a stopped one too. None
 * of them changes anything on the host.
 */
const verifyHost = Effect.fn(function* (serverId: string) {
  const report = yield* ServerApi.validate(serverId).pipe(
    Effect.catchTag("Dokploy.ServerUnreachable", (error) => Effect.succeed(error)),
  );
  if (report instanceof ServerApi.ServerUnreachable) {
    return { _tag: "Failed", reason: report.reason, missing: [] } satisfies Verification;
  }
  const missing = missingFrom(report);
  if (missing.length > 0) {
    return { _tag: "Failed", reason: "requirements", missing } satisfies Verification;
  }
  const nodeId = yield* singleNode(serverId);
  if (nodeId === undefined) {
    return { _tag: "Failed", reason: "requirements", missing: ["node"] } satisfies Verification;
  }
  if (!(yield* ServerApi.traefikRunning(serverId))) {
    return { _tag: "Failed", reason: "requirements", missing: ["traefik"] } satisfies Verification;
  }
  return { _tag: "Verified", nodeId } satisfies Verification;
});

/** The attributes of a verified server. */
const toAttributes = (
  live: ServerApi.ServerRow,
  fixed: Fixed,
  extra: {
    readonly nodeId: string;
    readonly target: TargetStamp;
    readonly markerValue?: string;
    readonly attempt?: string;
  },
): ServerAttributes => ({
  serverId: live.serverId,
  name: live.name,
  ipAddress: fixed.ipAddress,
  port: fixed.port,
  username: fixed.username,
  sshKeyId: fixed.sshKeyId,
  nodeId: extra.nodeId,
  dockerCleanup: fixed.dockerCleanup,
  target: extra.target,
  ...(extra.markerValue === undefined ? {} : { markerValue: extra.markerValue }),
  ...(extra.attempt === undefined ? {} : { attempt: extra.attempt }),
});

/** The fields of the declared registration the row read back does not hold. */
const unapplied = (after: ServerApi.ServerRow, sent: ServerApi.Registration) =>
  (
    [
      "name",
      "description",
      "ipAddress",
      "port",
      "username",
      "sshKeyId",
      "serverType",
      "enableDockerCleanup",
    ] as const
  ).filter((field) => after[field] !== sent[field]);

/**
 * Whether Dokploy refused the create in a check before its insert, so this
 * request inserted nothing. Any other failure, a refusal of another kind
 * included, may come after the insert.
 */
const refusedBeforeInsert = (error: { readonly _tag: string }) =>
  error._tag === "Dokploy.ServerInputRefused" || error._tag === "Dokploy.ServerCreateRefused";

const UPDATE = { action: "update" } as const;

export const ServerProvider = () =>
  Provider.succeed(Server, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["serverId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new ServerRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ServerTypeChanged);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // A prop not known yet may be a fixed field's change, which reconcile refuses.
      if (!isResolved(news)) return UPDATE;
      const desired = yield* checkProps(news);
      if (recorded.serverId === undefined) return undefined;
      const registered = recorded as Registered;
      const changed = changedFields(desired, registered);
      if (changed.length > 0) {
        return yield* new ServerChangeRefused({ serverId: registered.serverId, fields: changed });
      }
      // Neither "unchanged" nor a replacement holds while another row may
      // hold the create token, so every server is listed and searched.
      yield* requireFullView();
      const rows = yield* ServerApi.rows();
      yield* refuseStrays(rows, registered);
      // A registration that never passed verification is made again by
      // reconcile; a verified one gone is replaced.
      if (!(yield* serverExists(registered))) {
        return registered.nodeId === undefined ? UPDATE : ({ action: "replace" } as const);
      }
      if (registered.nodeId === undefined || registered.markerValue === undefined) return UPDATE;
      const live = yield* readServer(registered.serverId, rows);
      if (live === undefined) return UPDATE;
      // Unchanged props still need the row to be the one registered.
      yield* checkRow(live, registered, registered.markerValue);
      const name = desired.name ?? registered.name;
      return live.name !== name ? UPDATE : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new ServerRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ServerTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded === undefined) {
        // With no state row, the engine admits a fresh declaration before
        // it records its props, so props known now are checked first.
        if (
          previous === undefined &&
          isResolved(olds) &&
          (yield* stateRow(fqn, TYPE)) === undefined
        ) {
          yield* checkProps(olds);
        }
        return undefined;
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no server is claimed by its name.
      if (recorded.serverId === undefined) return output;
      const live = yield* readServer(recorded.serverId);
      if (live === undefined) return undefined;
      const expected = workloadMarker(yield* currentOwner(fqn), "created", live.serverId);
      // So drift sees an address, a key or a status changed in the dashboard.
      yield* checkRow(live, recorded as Registered, expected);
      // The live name, so drift sees a name changed in the dashboard.
      return recorded.nodeId === undefined ? output : { ...recorded, name: live.name };
    }),

    /**
     * A server of the caller's organization by id, for workloads to deploy
     * to. It must be an active deploy server with an SSH key, and its
     * Swarm must have exactly one node, a ready and active manager. Reads
     * only.
     */
    lookup: Effect.fn(function* ({ serverId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* readServer(serverId);
      if (live === undefined) return undefined;
      const reason = unusable(live);
      if (reason !== undefined) return yield* new ServerUnusable({ serverId, reason });
      const nodeId = yield* singleNode(serverId);
      if (nodeId === undefined) {
        return yield* new ServerNotVerified({
          serverId,
          reason: "requirements",
          missing: ["node"],
        });
      }
      const fixed = {
        ipAddress: live.ipAddress,
        port: live.port,
        username: live.username,
        sshKeyId: live.sshKeyId!,
        dockerCleanup: live.enableDockerCleanup,
      };
      return toAttributes(live, fixed, { nodeId, target: stamp });
    }),

    /**
     * Always empty: destroy forgets a registration and never removes it,
     * so an account-wide scan has nothing to delete.
     */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new ServerRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ServerTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      yield* target.assertWritable;
      // A create, a search for its token and a search for rows a late
      // create left all need every server of the organization listed.
      yield* requireFullView();
      const owner = yield* currentOwner(fqn);
      const name = desired.name ?? (yield* createPhysicalName({ id, instanceId }));
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);

      let current: Registered | undefined =
        recorded?.serverId === undefined ? undefined : (recorded as Registered);
      // A row besides the registered one holding the token is a create that
      // landed late; with none registered, the one holding it is claimed.
      const rows = yield* ServerApi.rows();
      if (current !== undefined) {
        yield* refuseStrays(rows, current);
      } else if (recorded !== undefined) {
        const attempt = recorded as ServerAttempt;
        const found = yield* findAttempt(rows, attempt.attempt);
        if (found !== undefined) {
          const { refused: _, ...sent } = attempt;
          current = { ...sent, serverId: found.serverId, name: found.name };
          yield* checkpoint(current);
        } else if (attempt.refused !== true) {
          // The create may have been sent and may still insert its row.
          return yield* new ServerCreateUnconfirmed({
            fqn,
            description: attemptDescription(attempt.attempt),
          });
        }
      }
      let live = current === undefined ? undefined : yield* readServer(current.serverId, rows);
      if (current !== undefined && live === undefined) {
        if (current.nodeId !== undefined) {
          const gone = new ObjectGone({
            object: "server",
            id: current.serverId,
            replaceable: true,
          });
          return yield* failGone(fqn, TYPE, instanceId, gone);
        }
        // Deleted before it ever passed verification, and its create
        // answered: register it again under the same token.
        current = undefined;
      }
      if (current !== undefined) {
        const changed = changedFields(desired, current);
        if (changed.length > 0) {
          return yield* new ServerChangeRefused({ serverId: current.serverId, fields: changed });
        }
      }

      if (current === undefined || live === undefined) {
        if (!(yield* SshKeyApi.all()).some((key) => key.sshKeyId === desired.sshKeyId)) {
          return yield* new ServerSshKeyNotFound();
        }
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name or address.
        const token = recorded?.attempt ?? randomUUID();
        const attempt: ServerAttempt = {
          attempt: token,
          target: stamp,
          ipAddress: desired.ipAddress,
          port: desired.port,
          username: desired.username,
          sshKeyId: desired.sshKeyId,
          dockerCleanup: desired.dockerCleanup,
        };
        if (!(yield* checkpoint(attempt))) return yield* new ServerRepairNeedsDeploy({ fqn });
        const sent = yield* Effect.result(
          ServerApi.create({
            name,
            description: attemptDescription(token),
            ipAddress: desired.ipAddress,
            port: desired.port,
            username: desired.username,
            sshKeyId: desired.sshKeyId,
            serverType: "deploy",
            // Off until the host passes verification. Dokploy schedules
            // the nightly cleanup on create, and turns it on when the flag
            // is left out.
            enableDockerCleanup: false,
          }),
        );
        let made: ServerApi.ServerRow | undefined;
        if (Result.isSuccess(sent)) {
          made = sent.success;
        } else {
          const failure = sent.failure;
          // Recorded before the search, which may fail: this request
          // inserted nothing, and the next deploy searches again first.
          const refused = refusedBeforeInsert(failure);
          if (refused) yield* checkpoint({ ...attempt, refused: true });
          made = yield* findAttempt(yield* ServerApi.rows(), token);
          if (made === undefined) {
            return yield* refused
              ? Effect.fail(failure)
              : new ServerCreateUnconfirmed({ fqn, description: attemptDescription(token) });
          }
        }
        current = { ...attempt, serverId: made.serverId, name: made.name };
        live = made;
        yield* checkpoint(current);
      }

      const { serverId } = current;
      const expected = workloadMarker(owner, "created", serverId);
      yield* checkRow(live, current, expected);

      const verification = yield* verifyHost(serverId);
      if (verification._tag === "Failed") {
        // Kept, whatever failed: Dokploy's removal also removes its Vector
        // and cAdvisor services from the host, which another registration
        // of it may run, and deletes the certificates and schedules on it.
        return yield* new ServerNotVerified({
          serverId,
          reason: verification.reason,
          missing: verification.missing,
        });
      }
      if (current.nodeId !== undefined && verification.nodeId !== current.nodeId) {
        return yield* new ServerNodeChanged({
          serverId,
          recorded: current.nodeId,
          live: verification.nodeId,
        });
      }
      if (current.nodeId === undefined) {
        // The verified identity is in state before the marker is written,
        // so a retry after a lost answer compares the node.
        current = toAttributes(live, current, {
          nodeId: verification.nodeId,
          target: current.target,
          ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
        });
        yield* checkpoint(current);
      }

      // Read again: the host checks take a while, and a full write sends
      // every field back.
      const fresh = yield* readServer(serverId);
      if (fresh === undefined) {
        return yield* new ObjectGone({ object: "server", id: serverId, replaceable: true });
      }
      // Cleanup off after a write that turned it on went unconfirmed: no
      // job remains, and turning it on again in the dashboard schedules one.
      if (current.cleanupUnconfirmed === true && !fresh.enableDockerCleanup) {
        const { cleanupUnconfirmed: _, ...settled } = current;
        current = settled;
        yield* checkpoint(current);
      }
      yield* checkRow(fresh, current, expected);
      // Only the write that commits the verified registration, to a row
      // that still holds the create token, sends the declared cleanup. A
      // later write sends back the flag the row holds, which is the declared one.
      const commit = fresh.description !== expected;
      const cleanup = commit ? desired.dockerCleanup : fresh.enableDockerCleanup;
      live = fresh;
      if (commit || fresh.name !== name) {
        // Every full write with cleanup on schedules another job.
        if (!commit && fresh.enableDockerCleanup) {
          return yield* new ServerRenameBlocked({ serverId, declaredName: name });
        }
        yield* target.assertWritable;
        const registration = {
          name,
          description: expected,
          ipAddress: current.ipAddress,
          port: current.port,
          username: current.username,
          sshKeyId: current.sshKeyId,
          serverType: "deploy",
          enableDockerCleanup: cleanup,
        } satisfies ServerApi.Registration;
        const turnsOn = commit && cleanup;
        if (turnsOn) {
          current = { ...current, cleanupUnconfirmed: true };
          if (!(yield* checkpoint(current))) return yield* new ServerRepairNeedsDeploy({ fqn });
        }
        yield* ServerApi.update({ serverId, ...registration });
        if (turnsOn) {
          const { cleanupUnconfirmed: _, ...answered } = current;
          current = answered;
          yield* checkpoint(current);
        }
        const after = yield* readServer(serverId);
        if (after === undefined) {
          return yield* new ObjectGone({ object: "server", id: serverId, replaceable: true });
        }
        const fields = unapplied(after, registration);
        if (fields.length > 0) return yield* new ServerWriteNotApplied({ serverId, fields });
        yield* checkRow(after, current, expected);
        live = after;
      }
      return toAttributes(live, current, {
        nodeId: verification.nodeId,
        target: current.target,
        markerValue: expected,
        ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
      });
    }),

    /**
     * Forgets the registration: the row stays in Dokploy, and nothing on the
     * host changes. Remove it in the dashboard once nothing is deployed to it.
     */
    delete: Effect.fn(function* ({ fqn, output }) {
      yield* refuseTypeChange(fqn, TYPE, ServerTypeChanged);
      yield* (yield* Target).bind((output as Recorded).target);
    }),
  });
