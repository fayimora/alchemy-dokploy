import { randomUUID } from "node:crypto";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Clock, Context, Data, Duration, Effect, Result } from "effect";
import * as CertificateApi from "./api/certificate.ts";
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
   * What a create requires of the host. `verify`, the default, requires
   * that Dokploy's check passes, that the host runs one Swarm node and that
   * Traefik's container runs. `install` also runs Dokploy's install script,
   * as root or through passwordless sudo, once, when Dokploy's check of a
   * registration that never passed finds something missing and no setup
   * of the server is listed.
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
const FIXED = ["ipAddress", "port", "username", "sshKeyId"] as const;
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
  /**
   * A setup may have run on the host for this create token: the provider
   * sent one, or saw a setup row of the server. None is sent again, to a
   * row registered again under the token too.
   */
  readonly setupSent?: true;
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
 * Ownership is the row's `description`, which holds the marker. Destroy
 * removes the registration once nothing is left on it and leaves the host
 * as it is. Not yet tested against a remote server.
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
 * and the host still fails verification. Dokploy's setup is never sent
 * again for this registration, or for one made again under the same
 * create token. The registration is kept.
 */
export class ServerSetupFailed extends Data.TaggedError("Dokploy.ServerSetupFailed")<{
  readonly serverId: string;
  readonly reason: ServerNotVerified["reason"];
  readonly missing: ReadonlyArray<ServerRequirement>;
  /** The status of the server's newest setup row, when one is listed. */
  readonly setupStatus?: string;
}> {
  override get message() {
    const row =
      this.setupStatus === undefined
        ? "no setup row of it is listed"
        : `its newest setup row reads ${this.setupStatus}`;
    return `Dokploy server ${this.serverId} did not pass verification after a setup (${row}): ${failureText(this.reason, this.missing)}. Dokploy's setup is not sent again for this registration. Read the setup log on the server's page in the dashboard, fix the host, then run Setup Server there or set the host up yourself, and deploy again.`;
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
 * The provider did not send Dokploy's setup: the host already runs a
 * Swarm that is not one ready, active manager, another registration of
 * the organization names the same address, or the row holds a custom
 * setup command. Nothing was sent.
 */
export class ServerSetupRefused extends Data.TaggedError("Dokploy.ServerSetupRefused")<{
  readonly serverId: string;
  readonly reason: "swarm" | "shared" | "command";
  /** For `shared`: the other servers registered at the address. */
  readonly serverIds?: ReadonlyArray<string>;
}> {
  override get message() {
    const why = {
      swarm:
        "the host already runs a Docker Swarm that is not shown to be one node, a ready and active manager, and Dokploy's script would replace the Swarm's Traefik service with a container on this machine",
      shared: `Dokploy servers ${(this.serverIds ?? []).join(", ")} are registered at the same address, and a setup sent for one cannot see a setup run for another`,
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
  /** The `description` the create sent, which its row holds. */
  readonly description: string;
}> {
  override get message() {
    return `The create of Dokploy server ${this.fqn} may have been sent, and no server's description is ${this.description}. Nothing was sent again. Deploy again later: a server holding it is claimed. If none ever appears, remove the declaration and deploy, which forgets the attempt, then declare the server again.`;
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

/** A row on a server that Dokploy's removal of the server would delete with it, or refuses to. */
export interface ServerHolding {
  /** `application`, `compose`, a database engine, `certificate`, `network`, `sandbox` or `schedule`. */
  readonly kind: string;
  readonly id: string;
  readonly name?: string;
}

/**
 * Destroy kept the registration: rows are still on the server, or Docker
 * cleanup is on. Dokploy refuses to remove a server with an application,
 * Compose or database row, deletes its certificate, network, sandbox and
 * schedule rows with it, and leaves its cleanup job running.
 */
export class ServerNotEmpty extends Data.TaggedError("Dokploy.ServerNotEmpty")<{
  readonly serverId: string;
  readonly held: ReadonlyArray<ServerHolding>;
  readonly dockerCleanup: boolean;
}> {
  override get message() {
    const reasons = [
      ...(this.held.length === 0
        ? []
        : [
            `it still holds ${this.held
              .map(({ kind, id, name }) => `${kind} ${name === undefined ? id : `${name} (${id})`}`)
              .join(", ")}`,
          ]),
      ...(this.dockerCleanup
        ? [
            "its Docker cleanup is on, and Dokploy keeps running the cleanup job of a server it removed",
          ]
        : []),
    ];
    return `Dokploy server ${this.serverId} was not removed: ${reasons.join(", and ")}. Nothing was changed. Remove them, and turn Docker cleanup off in the dashboard, then destroy again.`;
  }
}

/** Dokploy answered the removal, and the server is still listed. */
export class ServerRemoveUnconfirmed extends Data.TaggedError("Dokploy.ServerRemoveUnconfirmed")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy answered the removal of server ${this.serverId}, and it is still listed. Destroy again.`;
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
  if (!witnessed(live.description, recorded, expected)) {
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
 * changes a Swarm that exists. `swarm`: the check found a Swarm active.
 */
type Verification =
  | { readonly _tag: "Verified"; readonly nodeId: string }
  | {
      readonly _tag: "Failed";
      readonly reason: ServerNotVerified["reason"];
      readonly missing: ReadonlyArray<ServerRequirement>;
      readonly installable?: true;
      readonly swarm?: boolean;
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
    return {
      _tag: "Failed",
      reason: "requirements",
      missing,
      installable: true,
      swarm: report.isSwarmInstalled,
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
 * Fail unless Dokploy's setup may be sent for the registration now. The
 * host's Swarm, if the check found one, must be one ready, active manager:
 * the script would replace a Swarm's Traefik service with a container on
 * this machine (`P/setup/server-setup.ts:771-792`). No other server of the
 * organization may name the address. The row, read last, must still hold
 * this resource's witness and the registration recorded, be active, and
 * hold no custom setup command, which Dokploy runs instead of its script
 * (`P/setup/server-setup.ts:318`). An edit after that read is not seen.
 */
const refuseSetup = Effect.fn(function* (
  current: Registered,
  verification: Verification,
  expected: string,
) {
  const { serverId } = current;
  if (verification._tag === "Failed" && verification.swarm === true) {
    if ((yield* singleNode(serverId)) === undefined) {
      return yield* new ServerSetupRefused({ serverId, reason: "swarm" });
    }
  }
  const rows = yield* ServerApi.rows();
  const address = current.ipAddress.toLowerCase();
  const shared = rows
    .filter((row) => row.serverId !== serverId && row.ipAddress.toLowerCase() === address)
    .map((row) => row.serverId);
  if (shared.length > 0) {
    return yield* new ServerSetupRefused({ serverId, reason: "shared", serverIds: shared });
  }
  const live = yield* readServer(serverId, rows);
  if (live === undefined) {
    return yield* new ObjectGone({ object: "server", id: serverId, replaceable: true });
  }
  yield* checkRow(live, current, expected);
  if (live.hasCustomCommand) {
    return yield* new ServerSetupRefused({ serverId, reason: "command" });
  }
});

/**
 * Verify the host of a registration that never passed verification, and
 * set it up with Dokploy's install script when Dokploy's check finds
 * something missing. Waits first for the host to answer SSH, then for
 * every setup row of the server to end, and checks the host only after.
 * Answers a verification that passed, or one that failed with nothing the
 * script sets up.
 *
 * The script is sent at most once per create token, recorded in state
 * before it is sent, and never when a setup row of the server is listed,
 * from any writer: Dokploy reports the same whether or not the script
 * finished, so the setup row reads `done` after a script that stopped
 * halfway (`remote/main/deployment.allByServer.nosudo.json`). Only
 * Dokploy's check and the host's reads say whether it worked, and the
 * setup's answer is not read.
 */
const installHost = Effect.fn(function* (
  current: ServerAttempt & { readonly serverId: string },
  record: (attr: Recorded) => ReturnType<typeof checkpointAttributes>,
  fqn: string,
  expected: string,
) {
  const { serverId } = current;
  const reachable = (found: Verification) =>
    !(found._tag === "Failed" && found.reason === "connection");
  let verification = yield* pollUntil(verifyHost(serverId), reachable, "ssh");
  const listed = yield* ServerApi.setupRows(serverId);
  let sent = current.setupSent === true;
  // Recorded before any wait: a setup has run on the host, and none is sent
  // for this create token again, even once the row is made again.
  if (listed.length > 0 && !sent) {
    yield* record({ ...current, setupSent: true });
    sent = true;
  }
  if (listed.length > 0) {
    const ended = yield* endedSetups(serverId);
    verification = yield* verifyHost(serverId);
    if (verification._tag === "Verified") return verification;
    return yield* new ServerSetupFailed({
      serverId,
      reason: verification.reason,
      missing: verification.missing,
      ...(ended[0] === undefined ? {} : { setupStatus: ended[0].status }),
    });
  }
  if (verification._tag === "Verified") return verification;
  if (sent) {
    return yield* new ServerSetupFailed({
      serverId,
      reason: verification.reason,
      missing: verification.missing,
    });
  }
  if (verification.installable !== true) return verification;
  yield* refuseSetup(current, verification, expected);
  if (!(yield* record({ ...current, setupSent: true }))) {
    return yield* new ServerRepairNeedsDeploy({ fqn, step: "setup" });
  }
  // Whatever it answers, a refusal or a lost answer included, it is not
  // sent again: the rows and the host's check say what happened.
  const { setup } = yield* ServerInstallWaits;
  yield* Effect.ignore(ServerApi.setup(serverId).pipe(Effect.timeout(setup)));
  const ended = yield* endedSetups(serverId);
  const after = yield* verifyHost(serverId);
  if (after._tag === "Verified") return after;
  return yield* new ServerSetupFailed({
    serverId,
    reason: after.reason,
    missing: after.missing,
    ...(ended[0] === undefined ? {} : { setupStatus: ended[0].status }),
  });
});

/**
 * The rows on the server that Dokploy's removal of it refuses or deletes
 * with it, or `undefined` once the server is gone. Dokploy refuses while an
 * application, Compose or database row is on it, and its database deletes
 * the server's certificate, network, sandbox and schedule rows with it
 * (`P/db/schema/certificate.ts:26`, `network.ts:43`, `sandbox.ts:62`,
 * `schedule.ts:46`).
 */
const holdings = (serverId: string) =>
  Effect.gen(function* () {
    const services = yield* ServerApi.services(serverId);
    const certificates = yield* CertificateApi.all();
    const networks = yield* ServerApi.networks(serverId);
    const sandboxes = yield* ServerApi.sandboxes(serverId);
    const schedules = yield* ServerApi.schedules(serverId);
    return [
      ...services.map((row) => ({ kind: row.type, id: row.id, name: row.name })),
      ...certificates
        .filter((row) => row.serverId === serverId)
        .map((row) => ({ kind: "certificate", id: row.certificateId, name: row.name })),
      ...networks.map((row) => ({ kind: "network", id: row.networkId, name: row.name })),
      ...sandboxes.map((id) => ({ kind: "sandbox", id })),
      ...schedules.map((id) => ({ kind: "schedule", id })),
    ] satisfies Array<ServerHolding>;
  }).pipe(Effect.catchTag("Dokploy.ServerNotFound", () => Effect.succeed(undefined)));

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
  dockerCleanup: live.enableDockerCleanup,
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
      // Not the live cleanup flag: it is the operator's, and not drift.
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
          ...(setupSent ? { setupSent } : {}),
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

      const verification =
        desired.setup === "install" && current.nodeId === undefined
          ? yield* installHost(current as ServerAttempt & Registered, checkpoint, fqn, expected)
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
      yield* checkRow(fresh, current, expected);
      const commit = fresh.description !== expected;
      live = fresh;
      if (commit || fresh.name !== name) {
        // Every full write with cleanup on schedules another job, so none
        // is sent while the row says on.
        if (fresh.enableDockerCleanup) {
          return yield* commit
            ? new ServerMarkerBlocked({ serverId })
            : new ServerRenameBlocked({ serverId, declaredName: name });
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
          // A full write: the flag goes back as the row just read holds it.
          enableDockerCleanup: fresh.enableDockerCleanup,
        } satisfies ServerApi.Registration;
        yield* ServerApi.update({ serverId, ...registration });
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
     * Removes the registration this resource created, once no row Dokploy's
     * removal would refuse or delete with it is on the server and its Docker
     * cleanup is off. Never uninstalls anything from the host.
     */
    delete: Effect.fn(function* ({ fqn, output }) {
      yield* refuseTypeChange(fqn, TYPE, ServerTypeChanged);
      const recorded = output as Recorded;
      const target = yield* Target;
      yield* target.bind(recorded.target);
      // Only a registration whose create token state holds is this resource's.
      if (recorded.attempt === undefined) return;
      // The search for the token and the holdings need every row listed.
      yield* requireFullView();
      const rows = yield* ServerApi.rows();
      const live =
        recorded.serverId === undefined
          ? yield* findAttempt(rows, recorded.attempt)
          : yield* readServer(recorded.serverId, rows);
      if (live === undefined) return;
      const { serverId } = live;
      const expected = workloadMarker(yield* currentOwner(fqn), "created", serverId);
      if (!witnessed(live.description, recorded, expected)) {
        return yield* new ServerOwnershipChanged({ serverId });
      }
      yield* target.assertWritable;
      const held = yield* holdings(serverId);
      if (held === undefined) return;
      if (held.length > 0 || live.enableDockerCleanup) {
        return yield* new ServerNotEmpty({
          serverId,
          held,
          dockerCleanup: live.enableDockerCleanup,
        });
      }
      // Sent once. Its answer may be lost after the row is gone, or come
      // late, after its SSH attempts on a host that does not answer time
      // out (`remote/main/server.remove.ssh-cut.json`): the list says.
      const removed = yield* Effect.result(ServerApi.remove(serverId));
      if ((yield* readServer(serverId)) === undefined) return;
      if (Result.isFailure(removed) && removed.failure._tag !== "Dokploy.ServerNotFound") {
        return yield* removed.failure;
      }
      return yield* new ServerRemoveUnconfirmed({ serverId });
    }),
  });
