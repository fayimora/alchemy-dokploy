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
import { ObjectGone } from "./internal/Gone.ts";
import type { Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  failGone,
  refuseTypeChange,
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
  /** The `Dokploy.SshKey` Dokploy connects with. Fixed once the server is registered. */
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
   * value, requires that Dokploy's check passes and that the host runs one
   * Swarm node. The provider never runs Dokploy's install script.
   */
  setup?: "verify";
  /**
   * Whether Dokploy prunes unused images, stopped containers and build
   * cache on the host every night. Default `false`, so the disk fills
   * unless something else cleans it. Fixed once the server is registered.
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
  /** The cleanup flag the registration was created with; Dokploy's value for a lookup. */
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
 * fields it was sent with and, once the row is found, its id. A row with
 * no node id recorded has never passed verification.
 */
interface ServerAttempt extends Fixed {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly serverId?: string;
  readonly name?: string;
  readonly nodeId?: undefined;
  readonly markerValue?: undefined;
}

type Recorded = ServerAttributes | ServerAttempt;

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
 * checks that with Dokploy's own check and the host's Swarm nodes, and
 * fails naming what is missing.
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
 */
export const Server = Resource<Server>(TYPE);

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
 * its address, port, user, key or type outside the stack. Nothing was
 * changed.
 */
export class ServerRegistrationChanged extends Data.TaggedError(
  "Dokploy.ServerRegistrationChanged",
)<{
  readonly serverId: string;
  readonly fields: ReadonlyArray<"ipAddress" | "port" | "username" | "sshKeyId" | "serverType">;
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
  traefik: "Traefik, as an image named dokploy-traefik",
  node: "exactly one Swarm node, a ready and active manager",
};

/**
 * The host did not pass verification: Dokploy could not reach it over
 * SSH, the host refused the key, or it lacks what a deploy server needs.
 * A registration that never passed is removed, unless Dokploy refused.
 */
export class ServerNotVerified extends Data.TaggedError("Dokploy.ServerNotVerified")<{
  readonly serverId: string;
  readonly reason: "connection" | "authentication" | "requirements";
  /** What the host lacks, for `requirements`. */
  readonly missing: ReadonlyArray<ServerRequirement>;
  /** Whether the registration is still in Dokploy. */
  readonly registration: "removed" | "kept";
}> {
  override get message() {
    const why = {
      connection:
        "Dokploy could not connect to it over SSH. Check the address, the port and the firewall between the Dokploy host and the server",
      authentication:
        "it refused Dokploy's SSH key. Authorize the key's public half for the server's user",
      requirements: `it lacks ${this.missing.map((item) => REQUIREMENT_NAMES[item]).join(", ")}. Set the host up for Dokploy`,
    }[this.reason];
    const after =
      this.registration === "removed"
        ? "Its registration never passed verification, so it was removed. Deploy again once the host is ready."
        : "The registration was kept, and the next deploy checks it again.";
    return `Dokploy server ${this.serverId} did not pass verification: ${why}. ${after}`;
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

/** More than one server holds this resource's create token, so none is claimed. */
export class ServerOwnershipAmbiguous extends Data.TaggedError("Dokploy.ServerOwnershipAmbiguous")<{
  readonly serverIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy servers hold this resource's create token: ${this.serverIds.join(", ")}. Remove the extra ones in the dashboard and deploy again.`;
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

/** The create was sent, and no server holds its token. */
export class ServerCreateUnconfirmed extends Data.TaggedError("Dokploy.ServerCreateUnconfirmed")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The answer to the create of Dokploy server ${this.fqn} was lost, and no server holds its token yet. Deploy again: it looks for the token before it creates another.`;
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
 * The server would be registered where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost could
 * not be found again. Nothing was written.
 */
export class ServerRepairNeedsDeploy extends Data.TaggedError("Dokploy.ServerRepairNeedsDeploy")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy server of ${this.fqn} would be registered again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which registers it again.`;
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
  if (!isText(sshKeyId)) return yield* invalid("sshKeyId", "must be a Dokploy SSH key id.");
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
    sshKeyId,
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

/** The server's row from `server.all`, or `undefined`. */
const findServer = (serverId: string) =>
  Effect.map(ServerApi.rows(), (rows) => rows.find((row) => row.serverId === serverId));

/** Whether the server exists, read once per deploy plan and its apply. */
const serverExists = (recorded: Registered) =>
  Effect.map(findServer(recorded.serverId), (row) => row !== undefined).pipe(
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

/** The server an interrupted create made: the one row holding the token. */
const findAttempt = Effect.fn(function* (attempt: string | undefined) {
  if (attempt === undefined) return undefined;
  const description = attemptDescription(attempt);
  const found = (yield* ServerApi.rows()).filter((row) => row.description === description);
  if (found.length > 1) {
    return yield* new ServerOwnershipAmbiguous({ serverIds: found.map((row) => row.serverId) });
  }
  return found[0];
});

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

/** The registration fields the live row no longer holds as recorded. */
const registrationChanges = (live: ServerApi.ServerRow, recorded: Registered) => {
  const fields: Array<ServerRegistrationChanged["fields"][number]> = [];
  if (live.ipAddress !== recorded.ipAddress) fields.push("ipAddress");
  if (live.port !== recorded.port) fields.push("port");
  if (live.username !== recorded.username) fields.push("username");
  if (live.sshKeyId !== recorded.sshKeyId) fields.push("sshKeyId");
  if (live.serverType !== "deploy") fields.push("serverType");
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
 * Check the host with Dokploy's own check, then its Swarm nodes. Neither
 * changes anything on the host. Dokploy's Traefik check finds an image,
 * not a running container.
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
  return nodeId === undefined
    ? ({ _tag: "Failed", reason: "requirements", missing: ["node"] } satisfies Verification)
    : ({ _tag: "Verified", nodeId } satisfies Verification);
});

/**
 * Remove a registration that never passed verification, and read it gone.
 * Dokploy's removal also removes its Vector and cAdvisor services and the
 * Vector directory from the host over SSH, and goes on when it cannot.
 * Dokploy refuses while a workload row is on it. Returns whether it is
 * gone; a refusal or a failed request keeps it for the next deploy.
 */
const unregisterUnverified = Effect.fn(function* (serverId: string) {
  yield* (yield* Target).assertDeletable;
  const sent = yield* Effect.result(
    ServerApi.remove(serverId).pipe(Effect.catchTag("Dokploy.ServerNotFound", () => Effect.void)),
  );
  if (Result.isFailure(sent)) return false;
  return (yield* findServer(serverId)) === undefined;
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
      // A registration that never passed verification is made again by
      // reconcile; a verified one gone is replaced.
      if (!(yield* serverExists(registered))) {
        return registered.nodeId === undefined ? UPDATE : ({ action: "replace" } as const);
      }
      if (registered.nodeId === undefined || registered.markerValue === undefined) return UPDATE;
      const live = yield* findServer(registered.serverId);
      const name = desired.name ?? registered.name;
      return live === undefined || live.name !== name || live.description !== registered.markerValue
        ? UPDATE
        : undefined;
    }),

    read: Effect.fn(function* ({ fqn, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new ServerRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ServerTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no server is claimed by its name.
      if (recorded?.serverId === undefined) return output;
      const live = yield* findServer(recorded.serverId);
      if (live === undefined) return undefined;
      const expected = workloadMarker(yield* currentOwner(fqn), "created", live.serverId);
      if (!witnessed(live.description, recorded, expected)) {
        return yield* new ServerOwnershipChanged({ serverId: live.serverId });
      }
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
      const live = yield* findServer(serverId);
      if (live === undefined) return undefined;
      const reason = unusable(live);
      if (reason !== undefined) return yield* new ServerUnusable({ serverId, reason });
      const nodeId = yield* singleNode(serverId);
      if (nodeId === undefined) {
        return yield* new ServerNotVerified({
          serverId,
          reason: "requirements",
          missing: ["node"],
          registration: "kept",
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
      const owner = yield* currentOwner(fqn);
      const name = desired.name ?? (yield* createPhysicalName({ id, instanceId }));
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);

      let current: Registered | undefined =
        recorded?.serverId === undefined ? undefined : (recorded as Registered);
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded.attempt);
        if (found !== undefined) {
          current = { ...(recorded as ServerAttempt), serverId: found.serverId, name: found.name };
        }
      }
      let live = current === undefined ? undefined : yield* findServer(current.serverId);
      if (current !== undefined && live === undefined) {
        if (current.nodeId !== undefined) {
          const gone = new ObjectGone({
            object: "server",
            id: current.serverId,
            replaceable: true,
          });
          return yield* failGone(fqn, TYPE, instanceId, gone);
        }
        // Removed before it ever passed verification: register it again.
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
          return yield* new SshKeyApi.SshKeyNotFound({ sshKeyId: desired.sshKeyId });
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
            // Dokploy turns nightly cleanup on when the flag is left out.
            enableDockerCleanup: desired.dockerCleanup,
          }),
        );
        const refused = Result.isFailure(sent) ? sent.failure : undefined;
        // The one refusal that proves no row was inserted.
        if (refused?._tag === "Dokploy.ServerInputRefused") return yield* refused;
        // Its handler has finished once an answer arrives, so then the
        // lookup by token is final.
        const made = yield* findAttempt(token);
        if (made === undefined) {
          if (
            refused?._tag === "Dokploy.RequestFailed" &&
            (refused.reason === "BadRequest" || refused.reason === "NotFound")
          ) {
            return yield* refused;
          }
          return yield* new ServerCreateUnconfirmed({ fqn });
        }
        current = { ...attempt, serverId: made.serverId, name: made.name };
        live = made;
        yield* checkpoint(current);
      }

      const { serverId } = current;
      const expected = workloadMarker(owner, "created", serverId);
      if (!witnessed(live.description, current, expected)) {
        return yield* new ServerOwnershipChanged({ serverId });
      }
      const changes = registrationChanges(live, current);
      if (changes.length > 0) {
        return yield* new ServerRegistrationChanged({ serverId, fields: changes });
      }
      const reason = unusable(live);
      if (reason !== undefined) return yield* new ServerUnusable({ serverId, reason });

      const verification = yield* verifyHost(serverId);
      if (verification._tag === "Failed") {
        // A registration that never passed helps nobody, so it is removed
        // when Dokploy cannot reach the host. A host it reaches keeps it:
        // the removal also removes Dokploy's Vector and cAdvisor services
        // from the host, which another registration of it may run.
        let registration: ServerNotVerified["registration"] = "kept";
        if (
          current.nodeId === undefined &&
          verification.reason !== "requirements" &&
          (yield* unregisterUnverified(serverId))
        ) {
          registration = "removed";
          const { serverId: _id, name: _name, ...unregistered } = current as ServerAttempt;
          yield* checkpoint(unregistered);
        }
        return yield* new ServerNotVerified({
          serverId,
          reason: verification.reason,
          missing: verification.missing,
          registration,
        });
      }
      if (current.nodeId !== undefined && verification.nodeId !== current.nodeId) {
        return yield* new ServerNodeChanged({
          serverId,
          recorded: current.nodeId,
          live: verification.nodeId,
        });
      }

      if (live.name !== name || live.description !== expected) {
        yield* target.assertWritable;
        // A full write: the cleanup flag goes back as Dokploy holds it.
        yield* ServerApi.update({
          serverId,
          name,
          description: expected,
          ipAddress: current.ipAddress,
          port: current.port,
          username: current.username,
          sshKeyId: current.sshKeyId,
          serverType: "deploy",
          enableDockerCleanup: live.enableDockerCleanup,
        });
        const after = yield* findServer(serverId);
        if (after === undefined) {
          return yield* new ObjectGone({ object: "server", id: serverId, replaceable: true });
        }
        const fields = [
          ...(after.name === name ? [] : ["name"]),
          ...(after.description === expected ? [] : ["description"]),
        ];
        if (fields.length > 0) return yield* new ServerWriteNotApplied({ serverId, fields });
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
