import { randomUUID } from "node:crypto";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Clock, Context, Data, Duration, Effect, Result } from "effect";
import * as ServerApi from "./api/server.ts";
import * as SshKeyApi from "./api/sshKey.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { ObjectGone } from "./internal/Gone.ts";
import type { Owner } from "./internal/ProjectMarker.ts";
import { requireFullView } from "./internal/References.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  attemptText,
  holdsToken,
  isWitnessed,
  keepsDescription,
  mayBeUnidentified,
} from "./internal/RowOwnership.ts";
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
   * What a create requires of the host. `verify`, the default, requires
   * that Dokploy's check passes, that the host runs one Swarm node and that
   * Traefik's container runs. `install` also runs Dokploy's install script,
   * as root or through passwordless sudo, once, when Dokploy's check of a
   * registration that never passed finds something missing and no setup
   * of the server is listed. A host with Docker is set up only as root.
   */
  setup?: "verify" | "install";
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
  /**
   * Whether Dokploy prunes unused images, stopped containers and build
   * cache on the host every night, as the row held it at the last deploy
   * that checked the host, or at the lookup. The provider registers
   * servers with it off and never changes it: it is turned on and off in
   * the dashboard, and drift detection does not report it.
   */
  dockerCleanup: boolean;
  /** The Dokploy instance and organization the server is registered in. */
  target: TargetStamp;
  /**
   * The ownership marker. Where the row has a `description`, it holds this
   * marker, and every write goes ahead only while it still does. Dokploy
   * v0.32.0 has no such field, so there `serverId` alone names the row.
   * Absent for a lookup.
   */
  markerValue?: string;
  /** The create's random token, which the row held until its name and the marker replaced it. */
  attempt?: string;
  /** Whether the create sent that token in the row's name, where a late duplicate still holds it. */
  tokenInName?: true;
}

/** Find a server this stack does not manage, by id. */
export type ServerLookup = { readonly serverId: string };

/** The registration fields that cannot change once the row exists. */
const FIXED = ["ipAddress", "port", "username", "sshKeyId"] as const;
type FixedField = (typeof FIXED)[number];
type Fixed = Pick<ServerAttributes, FixedField>;

/**
 * What state holds from right before the create is sent until the host
 * passes verification: the token the create puts in the row, the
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
  /**
   * The create sent the token in `name` too, which every release keeps.
   * Absent in state an older provider version wrote, whose create sent it
   * only in `description`.
   */
  readonly tokenInName?: true;
  /**
   * A setup may have run on the host for this create token: the provider
   * sent one, or saw a setup row of the server. None is sent again, to a
   * row registered again under the token too.
   */
  readonly setupSent?: true;
  /**
   * The provider sent the setup itself, when the server listed no setup
   * row: the server's newest setup row is that setup's, or a later one's.
   */
  readonly setupRequested?: true;
  /**
   * The row of the setup the provider sent, as first listed once every
   * setup row had ended: the oldest row then, since none was listed right
   * before the send. When it ended `error` or `cancelled`, the host is
   * not checked until a setup row created after it ends `done`.
   */
  readonly setupRow?: {
    readonly deploymentId: string;
    readonly status: string;
    readonly createdAt: number;
  };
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
 * The host must run what Dokploy needs: Docker, a Swarm of one node, the
 * `dokploy-network` overlay, `/etc/dokploy` and Traefik. A create checks
 * that with Dokploy's own check, the host's Swarm nodes and its
 * containers, and fails naming what is missing. With `setup: "install"`
 * it first runs Dokploy's install script once when the check finds
 * something missing. A registration that fails is kept and checked again
 * on the next deploy.
 *
 * Ownership is the row's `description`, which holds the marker, and on
 * Dokploy v0.32.0, which has no such field, the id state records. Destroy
 * forgets the registration: the row stays in Dokploy, and nothing on the
 * host changes. Remove it in the dashboard.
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
 * The declaration checks an `sshKeyId` known by then, whether or not
 * other props wait on another resource: one that is not a Dokploy id makes
 * it die with `ServerInvalidProps` before the plan can record it. A
 * `Config` is declared as the string that was checked. One that is itself
 * known only during the deploy is checked then, after the plan recorded it.
 */
export const Server = guardDeclaration(
  Resource<Server>(TYPE),
  (props) =>
    isRecord(props) && isResolved(props.sshKeyId) ? checkKeyId(props.sshKeyId) : Effect.void,
  { resolved: true, strings: ["sshKeyId"] },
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
  traefik: "a running dokploy-traefik container",
  node: "exactly one Swarm node, a ready and active manager",
};

/** Why a host failed verification, for an error message. */
const failureText = (
  reason: ServerNotVerified["reason"],
  missing: ReadonlyArray<ServerRequirement>,
) =>
  ({
    connection:
      "Dokploy could not connect to it over SSH. Check the address, the port and the firewall between the Dokploy host and the server",
    authentication:
      "it refused Dokploy's SSH key. Authorize the key's public half for the server's user",
    requirements: `it lacks ${missing.map((item) => REQUIREMENT_NAMES[item]).join(", ")}`,
  })[reason];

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
    return `Dokploy server ${this.serverId} did not pass verification: ${failureText(this.reason, this.missing)}${this.reason === "requirements" ? ". Set the host up for Dokploy" : ""}. The registration was kept, and the next deploy checks it again.`;
  }
}

/**
 * A setup of the server ran, sent by this resource or by another writer,
 * and the host still fails verification, or, after this resource sent
 * one, a setup ended `error` or `cancelled`, and the host was not
 * checked. Dokploy's setup is never sent again for this registration, or
 * for one made again under the same create token. The registration is
 * kept.
 */
export class ServerSetupFailed extends Data.TaggedError("Dokploy.ServerSetupFailed")<{
  readonly serverId: string;
  /** Why the host failed verification. Absent when the host was not checked. */
  readonly reason?: ServerNotVerified["reason"];
  readonly missing?: ReadonlyArray<ServerRequirement>;
  /**
   * The server's newest setup row, when one is listed, or the failed row of
   * the setup this resource sent, as state recorded it.
   */
  readonly deploymentId?: string;
  readonly setupStatus?: string;
  /** The failed setup row is the one of the setup this resource sent. */
  readonly own?: true;
}> {
  override get message() {
    const row = `deployment ${this.deploymentId}`;
    if (this.reason === undefined) {
      const sender = this.own === true ? ", the setup this resource sent," : "";
      return `A setup of Dokploy server ${this.serverId} failed: ${row}${sender} ended ${this.setupStatus}, so the host was not checked. Dokploy's setup is not sent again for this registration. Read the setup log on the server's page in the dashboard, fix the host, then run Setup Server there, and deploy again once that setup reads done.`;
    }
    const newest =
      this.deploymentId === undefined
        ? "no setup row of it is listed"
        : `its newest setup row, ${row}, reads ${this.setupStatus}`;
    return `Dokploy server ${this.serverId} did not pass verification after a setup (${newest}): ${failureText(this.reason, this.missing ?? [])}. Dokploy's setup is not sent again for this registration. Read the setup log on the server's page in the dashboard, fix the host, then run Setup Server there or set the host up yourself, and deploy again.`;
  }
}

/**
 * A setup of the server still reads `running` after the provider waited
 * for it, whatever the host's check says. Nothing more was sent.
 */
export class ServerSetupRunning extends Data.TaggedError("Dokploy.ServerSetupRunning")<{
  readonly serverId: string;
  readonly deploymentId: string;
}> {
  override get message() {
    return `Dokploy's setup of server ${this.serverId} (deployment ${this.deploymentId}) still reads running after the provider waited for it, so the host was not checked and nothing more was sent. Follow its log on the server's page in the dashboard, and deploy again once it has ended.`;
  }
}

/**
 * The provider did not send Dokploy's setup: the host has Docker and the
 * server's user is not root, or its Swarm is not shown to be one ready,
 * active manager, another registration
 * of the organization names the same address, the list of servers read
 * right before the setup does not hold this one, or the row holds a custom
 * setup command. Nothing was sent.
 */
export class ServerSetupRefused extends Data.TaggedError("Dokploy.ServerSetupRefused")<{
  readonly serverId: string;
  readonly reason:
    | "docker-non-root"
    | "swarm"
    | "swarm-unknown"
    | "shared"
    | "unlisted"
    | "command";
  /** For `shared`: the other servers registered at the address. */
  readonly serverIds?: ReadonlyArray<string>;
}> {
  override get message() {
    const why = {
      "docker-non-root":
        "Docker is installed on the host and the server's user is not root. Dokploy's script runs Docker with sudo, while the provider reads the Swarm as the user without sudo, which may reach another Docker daemon, so it cannot tell which Swarm the script would change. Run Setup Server on the server's page in the dashboard, then deploy with setup: \"verify\"",
      swarm:
        "the host runs a Docker Swarm that is not one node, a ready and active manager, and Dokploy's script would replace the Swarm's Traefik service with a container on this machine",
      "swarm-unknown":
        "Docker is installed on the host, but its Swarm could not be read, so the provider cannot tell whether Dokploy's script would replace the Traefik service of a Swarm of several machines. Run Setup Server on the server's page in the dashboard, or initialize the Swarm, then deploy with setup: \"verify\"",
      shared: `Dokploy servers ${(this.serverIds ?? []).join(", ")} are registered at the same address, and a setup sent for one cannot see a setup run for another`,
      unlisted:
        "the list of servers read right before the setup does not hold it, so it does not show whether another server is registered at the same address",
      command:
        "the server holds a custom setup command, which Dokploy runs instead of its own script. Clear it on the server's page in the dashboard",
    }[this.reason];
    return `Dokploy's setup was not sent for server ${this.serverId}: ${why}. Nothing was sent. Set the host up yourself, or fix this, and deploy again.`;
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
  /** The token text the create sent, which its row holds. */
  readonly description: string;
}> {
  override get message() {
    return `The create of Dokploy server ${this.fqn} may have been sent, and no server holds ${this.description} as its name or description. Nothing was sent again. Deploy again later: a server holding it is claimed. If none ever appears, remove the declaration and deploy, which forgets the attempt, then declare the server again.`;
  }
}

/**
 * An older provider version may have sent a create and kept its token only
 * in the row's `description`, and the Dokploy release that runs now has
 * dropped that field, so nothing shows whether one of its servers is that
 * registration. Nothing was sent.
 */
export class ServerAttemptUnidentifiable extends Data.TaggedError(
  "Dokploy.ServerAttemptUnidentifiable",
)<{
  readonly fqn: string;
  /** The address the create registered. */
  readonly ipAddress: string;
}> {
  override get message() {
    return `An older version of this provider may have sent the create of Dokploy server ${this.fqn}, and marked the server only in its description, which Dokploy v0.32.0 removed. So the provider cannot tell whether that create made a server, and nothing was sent. Look in the dashboard for a server at ${this.ipAddress} that this stack registered, and remove it if you find one. Then remove the declaration and deploy, which forgets the attempt, and declare the server again.`;
  }
}

/**
 * Nightly cleanup was turned on in the dashboard before the write that
 * records this resource's marker. That write sends every field, and
 * Dokploy schedules another cleanup job on every server update that sends
 * cleanup on, without cancelling the one before, so it is not sent while
 * cleanup is on. Nothing was changed.
 */
export class ServerMarkerBlocked extends Data.TaggedError("Dokploy.ServerMarkerBlocked")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} has nightly cleanup on, and the write that records this resource's marker would send it on again, which makes Dokploy schedule another cleanup job without cancelling the one before. Nothing was changed. Turn cleanup off with the server's Docker cleanup switch in the dashboard, deploy, then turn it on again there.`;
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
 * The server would be registered where state cannot record the create
 * first, as in drift repair, so a create whose answer is lost could not be
 * told apart. Nothing was written.
 */
export class ServerRepairNeedsDeploy extends Data.TaggedError("Dokploy.ServerRepairNeedsDeploy")<{
  readonly fqn: string;
  /** `setup`: Dokploy's setup would be sent where state cannot record it first. */
  readonly step?: "setup";
}> {
  override get message() {
    const what =
      this.step === "setup"
        ? "would be set up with Dokploy's install script where state cannot record that first"
        : "would be registered again where state cannot record the create first";
    return `The Dokploy server of ${this.fqn} ${what}, as in drift repair, so nothing was sent. Run a deploy, which does it.`;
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
  readonly setup: "verify" | "install";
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
  const { ipAddress, sshKeyId, port, username, name, setup } = props;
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
  if (setup !== undefined && setup !== "verify" && setup !== "install") {
    return yield* invalid("setup", 'must be "verify" or "install".');
  }
  return {
    ipAddress,
    sshKeyId: sshKeyId as string,
    port: (port as number | undefined) ?? 22,
    username: (username as string | undefined) ?? "root",
    name: name as string | undefined,
    setup: setup ?? "verify",
  } satisfies DesiredServer;
});

/** The fixed fields of `declared` that differ from `recorded`. */
const changedFields = (declared: Fixed, recorded: Fixed) =>
  FIXED.filter((field) => declared[field] !== recorded[field]);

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

/** The server an interrupted create made: the one row of `rows` holding the token. */
const findAttempt = (rows: ReadonlyArray<ServerApi.ServerRow>, recorded: ServerAttempt) => {
  const found = rows.filter((row) => holdsToken(row, recorded));
  return found.length > 1
    ? Effect.fail(new ServerOwnershipAmbiguous({ serverIds: found.map((row) => row.serverId) }))
    : Effect.succeed(found[0]);
};

/**
 * Fail when a server other than the registered one holds the create token:
 * a create that landed after its row was claimed.
 */
const refuseStrays = (rows: ReadonlyArray<ServerApi.ServerRow>, registered: Registered) => {
  const others = rows
    .filter((row) => holdsToken(row, registered))
    .map((row) => row.serverId)
    .filter((serverId) => serverId !== registered.serverId);
  return others.length === 0
    ? Effect.void
    : Effect.fail(new ServerOwnershipAmbiguous({ serverIds: [registered.serverId, ...others] }));
};

/**
 * The registration fields the live row no longer holds as recorded. The
 * cleanup flag is not one: it is the operator's to set in the dashboard.
 */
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
 * Fail unless the live row still holds this resource's witness, the
 * registration recorded, and is usable. Reads nothing.
 */
const checkRow = (live: ServerApi.ServerRow, recorded: Registered, expected: string) => {
  const { serverId } = live;
  if (!isWitnessed(live, recorded, expected)) {
    return Effect.fail(new ServerOwnershipChanged({ serverId }));
  }
  const fields = registrationChanges(live, recorded);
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

/**
 * What a verification found: the host's node id, or why it failed.
 * `installable`: Dokploy's own check found something missing, which its
 * install script sets up. The script neither starts a stopped Traefik nor
 * changes a Swarm that exists. `docker`: the check found Docker.
 */
type Verification =
  | { readonly _tag: "Verified"; readonly nodeId: string }
  | {
      readonly _tag: "Failed";
      readonly reason: ServerNotVerified["reason"];
      readonly missing: ReadonlyArray<ServerRequirement>;
      readonly installable?: true;
      readonly docker?: boolean;
    };

/** Dokploy's check of the host, or why it could not open SSH. Changes nothing. */
const validateHost = (serverId: string) =>
  ServerApi.validate(serverId).pipe(
    Effect.catchTag("Dokploy.ServerUnreachable", (error) => Effect.succeed(error)),
  );

/**
 * Verify the host from Dokploy's check: when nothing is missing, its Swarm
 * nodes, then that Traefik's container runs, since Dokploy's check finds a
 * stopped one too. None of them changes anything on the host.
 */
const checkHost = Effect.fn(function* (
  serverId: string,
  report: ServerApi.ValidationReport | ServerApi.ServerUnreachable,
) {
  if (report instanceof ServerApi.ServerUnreachable) {
    return { _tag: "Failed", reason: report.reason, missing: [] } satisfies Verification;
  }
  const missing = missingFrom(report);
  if (missing.length > 0) {
    return {
      _tag: "Failed",
      reason: "requirements",
      missing,
      installable: true,
      docker: report.docker.enabled,
    } satisfies Verification;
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

/** Check the host with Dokploy's own check, then its Swarm nodes and Traefik's container. */
const verifyHost = (serverId: string) =>
  Effect.flatMap(validateHost(serverId), (report) => checkHost(serverId, report));

/** How long an install waits, and how often it reads again. */
export interface ServerInstallWaits {
  /** For the host to answer SSH, as a new machine boots. */
  readonly ssh: Duration.Duration;
  /** For a setup to end. One took 51 s on a fresh machine. */
  readonly setup: Duration.Duration;
  readonly interval: Duration.Duration;
}

/** The waits of an install: these, unless a test replaces them. */
export const ServerInstallWaits = Context.Reference<ServerInstallWaits>(
  "Dokploy/ServerInstallWaits",
  {
    defaultValue: () => ({
      ssh: Duration.minutes(3),
      setup: Duration.minutes(10),
      interval: Duration.seconds(5),
    }),
  },
);

/** Run `check` until `done` holds for what it answers or `limit` has passed, and answer the last. */
const pollUntil = <A, E, R>(
  check: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
  limit: "ssh" | "setup",
) =>
  Effect.gen(function* () {
    const waits = yield* ServerInstallWaits;
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(waits[limit]);
    while (true) {
      const value = yield* check;
      if (done(value) || (yield* Clock.currentTimeMillis) >= deadline) return value;
      yield* Effect.sleep(waits.interval);
    }
  });

/**
 * The server's setup rows once none reads `running`, waiting while one
 * does. Fails with {@link ServerSetupRunning} when one still does at the
 * deadline.
 */
const endedSetups = Effect.fn(function* (serverId: string) {
  const running = (rows: ReadonlyArray<{ readonly status: string }>) =>
    rows.some((row) => row.status === "running");
  const rows = yield* pollUntil(ServerApi.setupRows(serverId), (found) => !running(found), "setup");
  const still = rows.find((row) => row.status === "running");
  if (still !== undefined) {
    return yield* new ServerSetupRunning({ serverId, deploymentId: still.deploymentId });
  }
  return rows;
});

/**
 * Dokploy's check of the host. With `install`, run again while Dokploy
 * cannot connect, as a new machine boots, up to the SSH wait.
 */
const reachHost = (serverId: string, install: boolean) =>
  install
    ? pollUntil(
        validateHost(serverId),
        (found) => !(found instanceof ServerApi.ServerUnreachable && found.reason === "connection"),
        "ssh",
      )
    : validateHost(serverId);

type Unverified = ServerAttempt & { readonly serverId: string };
type Checkpoint = (attr: Recorded) => ReturnType<typeof checkpointAttributes>;

/**
 * List the server's setup rows, and record in state that a setup may have
 * run on the host when one is listed: none is sent for this create token
 * again, even once the row is made again. Answers the attempt as recorded.
 */
const observeSetups = Effect.fn(function* (current: Unverified, record: Checkpoint) {
  const rows = yield* ServerApi.setupRows(current.serverId);
  if (rows.length === 0 || current.setupSent === true) return current;
  const seen: Unverified = { ...current, setupSent: true };
  yield* record(seen);
  return seen;
});

const failed = (status: string) => status === "error" || status === "cancelled";

/**
 * Once a setup may have run: wait for every setup row of the server to
 * end, then check the host, and fail with {@link ServerSetupFailed} unless
 * it passes. When this resource sent the setup, its row is recorded in
 * state the first time it is listed ended. When that row ended `error` or
 * `cancelled`, the host is not checked until a setup row created after it
 * ends `done`, such as one run in the dashboard: a row deleted since
 * repairs nothing, and the recorded row stands in for it. After this
 * resource sent a setup, a newest row that ended `error` or `cancelled`
 * fails the same way, whoever started it. A row that reads `done` proves
 * nothing alone: a script that stopped halfway also ends `done`
 * (`remote/main/deployment.allByServer.nosudo.json`).
 */
const afterSetup = Effect.fn(function* (first: Unverified, install: boolean, record: Checkpoint) {
  const { serverId } = first;
  const rows = yield* endedSetups(serverId);
  let current = first;
  const oldest = rows.at(-1);
  if (current.setupRequested === true && current.setupRow === undefined && oldest !== undefined) {
    const { deploymentId, status, createdAt } = oldest;
    current = { ...current, setupRow: { deploymentId, status, createdAt } };
    yield* record(current);
  }
  const own = current.setupRow;
  const newest =
    own !== undefined && failed(own.status)
      ? (rows.find((row) => row.createdAt > own.createdAt) ?? own)
      : rows[0];
  const row =
    newest === undefined ? {} : { deploymentId: newest.deploymentId, setupStatus: newest.status };
  if (current.setupRequested === true && newest !== undefined && failed(newest.status)) {
    const mine = newest.deploymentId === own?.deploymentId ? { own: true as const } : {};
    return yield* new ServerSetupFailed({ serverId, ...row, ...mine });
  }
  const verification = yield* checkHost(serverId, yield* reachHost(serverId, install));
  if (verification._tag === "Verified") return verification;
  return yield* new ServerSetupFailed({
    serverId,
    reason: verification.reason,
    missing: verification.missing,
    ...row,
  });
});

/**
 * Fail unless Dokploy's setup may be sent for the registration now. On a
 * host with Docker the user must be root: the node read runs the Docker
 * CLI as the registration's user without sudo
 * (`P/utils/servers/remote-docker.ts:12-22`), while the script runs it
 * with sudo for any other user (`P/setup/server-setup.ts:147-155`), so
 * the two may reach different daemons. Its Swarm must be one ready,
 * active manager, read with
 * `cluster.getNodes` whatever Dokploy's check says of the Swarm: the
 * check runs `docker info` without sudo and matches `inactive` too
 * (`P/setup/server-validate.ts:20-25`), and the script, run with sudo,
 * would replace a Swarm's Traefik service with a container on this machine
 * (`P/setup/server-setup.ts:771-792`). A read that fails refuses as well.
 * Then the list of servers, read with an owner's or an admin's API key
 * right then, must hold the row and no other server at the address. The
 * row must still hold this resource's witness and the registration
 * recorded, be active, and hold no custom setup command, which Dokploy
 * runs instead of its script (`P/setup/server-setup.ts:318`). An edit
 * after that read is not seen.
 */
const refuseSetup = Effect.fn(function* (
  current: Registered,
  verification: Verification,
  expected: string,
) {
  const { serverId } = current;
  if (verification._tag === "Failed" && verification.docker === true) {
    if (current.username !== "root") {
      return yield* new ServerSetupRefused({ serverId, reason: "docker-non-root" });
    }
    const read = yield* Effect.result(singleNode(serverId));
    if (Result.isFailure(read)) {
      return yield* new ServerSetupRefused({ serverId, reason: "swarm-unknown" });
    }
    if (read.success === undefined) {
      return yield* new ServerSetupRefused({ serverId, reason: "swarm" });
    }
  }
  yield* requireFullView();
  const rows = yield* ServerApi.rows();
  const live = rows.find((row) => row.serverId === serverId);
  if (live === undefined) {
    return yield* new ServerSetupRefused({ serverId, reason: "unlisted" });
  }
  const address = current.ipAddress.toLowerCase();
  const shared = rows
    .filter((row) => row.serverId !== serverId && row.ipAddress.toLowerCase() === address)
    .map((row) => row.serverId);
  if (shared.length > 0) {
    return yield* new ServerSetupRefused({ serverId, reason: "shared", serverIds: shared });
  }
  yield* checkRow(live, current, expected);
  if (live.hasCustomCommand) {
    return yield* new ServerSetupRefused({ serverId, reason: "command" });
  }
});

/**
 * Verify the host of a registration that never passed verification and,
 * with `install`, set it up with Dokploy's install script when Dokploy's
 * check finds something missing. The server's setup rows are listed
 * first, before any read of the host that can fail. Once a setup may have
 * run, from this resource or any other writer, none is sent: every setup
 * row is waited on until it ends, and the host is checked after. With
 * `install`, the provider waits for the host to answer SSH before it
 * checks it. Answers a verification that passed, or one that failed with
 * nothing the script sets up, or with no setup asked for.
 *
 * The script is sent at most once per create token, recorded in state
 * before it is sent, after the setup rows are listed again and none is.
 * Its answer is not read: Dokploy answers the same whether or not the
 * script finished (`remote/main/server.setup.*.json`).
 */
const verifyFirst = Effect.fn(function* (
  first: Unverified,
  install: boolean,
  record: Checkpoint,
  fqn: string,
  expected: string,
) {
  const { serverId } = first;
  let current = yield* observeSetups(first, record);
  if (current.setupSent === true) return yield* afterSetup(current, install, record);
  const verification = yield* checkHost(serverId, yield* reachHost(serverId, install));
  if (!install || verification._tag === "Verified" || verification.installable !== true) {
    return verification;
  }
  yield* refuseSetup(current, verification, expected);
  // Listed again last: a setup another writer ran while the host was read.
  current = yield* observeSetups(current, record);
  if (current.setupSent === true) return yield* afterSetup(current, install, record);
  current = { ...current, setupSent: true, setupRequested: true };
  if (!(yield* record(current))) {
    return yield* new ServerRepairNeedsDeploy({ fqn, step: "setup" });
  }
  // Whatever it answers, a refusal or a lost answer included, it is not
  // sent again: the rows and the host's check say what happened.
  const { setup } = yield* ServerInstallWaits;
  yield* Effect.ignore(ServerApi.setup(serverId).pipe(Effect.timeout(setup)));
  return yield* afterSetup(current, install, record);
});

/** The create token of a registration, and where its create sent it. */
const tokenOf = ({ attempt, tokenInName }: Registered) => ({
  ...(attempt === undefined ? {} : { attempt }),
  ...(tokenInName === undefined ? {} : { tokenInName }),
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
    readonly tokenInName?: true;
  },
): ServerAttributes => ({
  serverId: live.serverId,
  name: live.name,
  ipAddress: fixed.ipAddress,
  port: fixed.port,
  username: fixed.username,
  sshKeyId: fixed.sshKeyId,
  nodeId: extra.nodeId,
  dockerCleanup: live.enableDockerCleanup,
  target: extra.target,
  ...(extra.markerValue === undefined ? {} : { markerValue: extra.markerValue }),
  ...(extra.attempt === undefined ? {} : { attempt: extra.attempt }),
  ...(extra.tokenInName === undefined ? {} : { tokenInName: extra.tokenInName }),
});

/**
 * The fields of the declared registration the row read back does not hold.
 * A row without a `description` field has nothing to compare it with.
 */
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
  ).filter(
    (field) => (field !== "description" || keepsDescription(after)) && after[field] !== sent[field],
  );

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
      // Not the live cleanup flag: it is the operator's, and not drift.
      // Nor the create's token, which an interrupted deploy leaves there.
      return recorded.nodeId === undefined ||
        (recorded.attempt !== undefined && live.name === attemptText(recorded.attempt))
        ? output
        : { ...recorded, name: live.name };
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
      };
      return toAttributes(live, fixed, { nodeId, target: stamp });
    }),

    /**
     * Always empty: a nuke removes no server, since Dokploy's removal also
     * removes the host's monitoring services, which another registration
     * of the host may run.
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
        const found = yield* findAttempt(rows, attempt);
        if (found !== undefined) {
          const { refused: _, ...sent } = attempt;
          current = { ...sent, serverId: found.serverId, name };
          yield* checkpoint(current);
        } else if (attempt.refused !== true) {
          if (mayBeUnidentified(rows, attempt)) {
            return yield* new ServerAttemptUnidentifiable({ fqn, ipAddress: attempt.ipAddress });
          }
          // The create may have been sent and may still insert its row.
          return yield* new ServerCreateUnconfirmed({
            fqn,
            description: attemptText(attempt.attempt),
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
        // A setup that may have run under this token is never sent again,
        // to the row made again as well.
        const setupSent = (recorded as ServerAttempt | undefined)?.setupSent === true;
        const attempt: ServerAttempt = {
          attempt: token,
          target: stamp,
          ipAddress: desired.ipAddress,
          port: desired.port,
          username: desired.username,
          sshKeyId: desired.sshKeyId,
          tokenInName: true,
          ...(setupSent ? { setupSent } : {}),
        };
        if (!(yield* checkpoint(attempt))) return yield* new ServerRepairNeedsDeploy({ fqn });
        const sent = yield* Effect.result(
          ServerApi.create({
            // Every release keeps the name, so a lost create is found by it.
            name: attemptText(token),
            description: attemptText(token),
            ipAddress: desired.ipAddress,
            port: desired.port,
            username: desired.username,
            sshKeyId: desired.sshKeyId,
            serverType: "deploy",
            // Always off: Dokploy turns cleanup on when the flag is left
            // out, and the provider never turns it on.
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
          made = yield* findAttempt(yield* ServerApi.rows(), attempt);
          if (made === undefined) {
            return yield* refused
              ? Effect.fail(failure)
              : new ServerCreateUnconfirmed({ fqn, description: attemptText(token) });
          }
        }
        current = { ...attempt, serverId: made.serverId, name };
        live = made;
        yield* checkpoint(current);
      }

      const { serverId } = current;
      const expected = workloadMarker(owner, "created", serverId);
      yield* checkRow(live, current, expected);

      /**
       * Give the row the declared name and, where it has a `description`,
       * the marker, unless it holds them, and read it back.
       */
      const settle = Effect.fn(function* (row: ServerApi.ServerRow, registered: Registered) {
        const commit = keepsDescription(row) && row.description !== expected;
        if (!commit && row.name === name) return row;
        // Every full write with cleanup on schedules another job, so none
        // is sent while the row says on.
        if (row.enableDockerCleanup) {
          return yield* commit
            ? new ServerMarkerBlocked({ serverId })
            : new ServerRenameBlocked({ serverId, declaredName: name });
        }
        yield* target.assertWritable;
        const registration = {
          name,
          description: expected,
          ipAddress: registered.ipAddress,
          port: registered.port,
          username: registered.username,
          sshKeyId: registered.sshKeyId,
          serverType: "deploy",
          // A full write: the flag goes back as the row just read holds it.
          enableDockerCleanup: row.enableDockerCleanup,
        } satisfies ServerApi.Registration;
        yield* ServerApi.update({ serverId, ...registration });
        const after = yield* readServer(serverId);
        if (after === undefined) {
          return yield* new ObjectGone({ object: "server", id: serverId, replaceable: true });
        }
        const fields = unapplied(after, registration);
        if (fields.length > 0) return yield* new ServerWriteNotApplied({ serverId, fields });
        yield* checkRow(after, registered, expected);
        return after;
      });

      // The id is in state, so the token has done its work. A host that
      // fails verification keeps its row, which is then found by its name.
      if (live.name === attemptText(current.attempt ?? "") && !live.enableDockerCleanup) {
        live = yield* settle(live, current);
      }

      const verification =
        current.nodeId === undefined
          ? yield* verifyFirst(
              current as Unverified,
              desired.setup === "install",
              checkpoint,
              fqn,
              expected,
            )
          : yield* verifyHost(serverId);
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
        // The verified identity is in state before anything more is
        // written, so a retry after a lost answer compares the node.
        current = {
          ...toAttributes(live, current, {
            nodeId: verification.nodeId,
            target: current.target,
            ...tokenOf(current),
          }),
          name,
        };
        yield* checkpoint(current);
      }

      // Read again: the host checks take a while, and a full write sends
      // every field back.
      const fresh = yield* readServer(serverId);
      if (fresh === undefined) {
        return yield* new ObjectGone({ object: "server", id: serverId, replaceable: true });
      }
      yield* checkRow(fresh, current, expected);
      live = yield* settle(fresh, current);
      return toAttributes(live, current, {
        nodeId: verification.nodeId,
        target: current.target,
        markerValue: expected,
        ...tokenOf(current),
      });
    }),

    /**
     * Forgets the registration: the row stays in Dokploy, and nothing on the
     * host changes. Nothing is sent: Dokploy's removal of a server also
     * removes the host's monitoring services, which another registration of
     * the host may run, and deletes what links to the server.
     */
    delete: Effect.fn(function* ({ fqn, output }) {
      yield* refuseTypeChange(fqn, TYPE, ServerTypeChanged);
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (recorded.serverId !== undefined) {
        yield* Effect.logInfo(
          `Dokploy server ${recorded.serverId} was kept in Dokploy. Remove it in the dashboard if it is no longer needed.`,
        );
      } else if (recorded.attempt !== undefined) {
        // Its create's answer was lost, and the row may have appeared since.
        yield* Effect.logInfo(
          `The Dokploy server of ${fqn} was forgotten before its id was known. A server at ${recorded.ipAddress} whose name or description is ${attemptText(recorded.attempt)} is that registration, kept in Dokploy: remove it in the dashboard if it is no longer needed.`,
        );
      }
    }),
  });
