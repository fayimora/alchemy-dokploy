import { randomBytes } from "node:crypto";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect } from "effect";
import * as DockerApi from "./api/docker.ts";
import * as NetworkApi from "./api/network.ts";
import { PROJECT_LABEL } from "./internal/ComposeDeploy.ts";
import { existsNow, ObjectGone } from "./internal/Gone.ts";
import { decodeMarker } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { serverPlacement, WorkloadServerUnusable } from "./internal/ServerPlacement.ts";
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  refuseTypeChange,
  resumedDestroy,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { MARKER_LABEL } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Network";

export interface NetworkProps {
  /**
   * The Docker network name: letters, digits, `_`, `.` and `-`, starting
   * with a letter or digit. `dokploy-network`, `bridge`, `host`, `none`,
   * `ingress` and `docker_gwbridge` are refused. Defaults to a name
   * generated from the stack, logical id and stage, with a random suffix.
   * A resource with a name set is never replaced
   * (`NetworkReplacementRefused`).
   */
  name?: string;
  /** Default `bridge`. `overlay` needs the server's Swarm, which Dokploy runs. */
  driver?: "bridge" | "overlay";
  /** No traffic leaves the network. Default `false`. */
  internal?: boolean;
  /** Containers outside a Swarm service may join it. Default `true`. */
  attachable?: boolean;
  /** Default `false`. Docker needs IPv6 configured to create one. */
  ipv6?: boolean;
  /**
   * The remote server the network is made on, such as `server.serverId`
   * of a `Dokploy.Server`. Left out, it is made on the Dokploy server
   * itself. A server is its own Docker, so only a workload on the same
   * server can use the network. It cannot change
   * (`NetworkReplacementRefused`, reason `server`).
   */
  serverId?: string;
}

export interface NetworkAttributes {
  /** The Dokploy row's id. */
  networkId: string;
  /** The Docker network name. Use it as the `name` of an external network in a Compose file. */
  name: string;
  /** The Docker network's id, read with `network.inspect` after the create. */
  dockerId: string;
  /** The driver, internal, attachable and IPv6 settings Docker reported after the create. */
  driver: string;
  internal: boolean;
  attachable: boolean;
  ipv6: boolean;
  /** Whether the name was generated rather than set in the props. */
  generatedName: boolean;
  /** The remote server the network is on; absent on the Dokploy server. */
  serverId?: string;
  /**
   * The Swarm node of `serverId` checked before the create. Every later
   * read of the Docker network, and its removal, requires that node.
   */
  nodeId?: string;
  /** The Dokploy instance and organization the network lives in. */
  target: TargetStamp;
}

export type Network = Resource<
  "Dokploy.Network",
  NetworkProps,
  NetworkAttributes,
  never,
  Providers
>;

/**
 * A Docker network that Dokploy creates on its own server, or on the
 * remote server `serverId` names, for Compose services on that server to
 * share: declare it in the Compose file as an external network with the
 * network's `name`. The same name on two servers is two networks.
 *
 * Docker cannot change a network, so every change to the props replaces
 * it. With a generated name the new network exists before the old one is
 * removed; with a name set in the props the replacement would collide, so
 * the plan fails with {@link NetworkReplacementRefused}, as it does while
 * containers that are not Compose services of this stack and stage use
 * the network: the replacement would move only this stack's services. A
 * name Docker already has fails with `NetworkNameTaken`, and that network
 * is never taken over. Existing networks cannot be adopted.
 *
 * A network has nowhere to record which stack made it, so the state is
 * the only proof: destroy removes it only while Dokploy's row still has
 * the recorded name and server and Docker the recorded id
 * ({@link NetworkOwnershipChanged} otherwise), and `alchemy unsafe nuke`
 * never lists one. Docker refuses to remove a network that containers
 * still use (`NetworkInUse`).
 *
 * On a remote server, the server is checked before the create, and every
 * later read and the removal require the Swarm node checked then
 * (`WorkloadServerUnusable` otherwise). A server Dokploy cannot reach
 * fails the read; it never makes the network read as gone.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import * as Output from "alchemy/Output";
 *
 * const shared = yield* Dokploy.Network("Shared", {});
 * const api = yield* Dokploy.Compose("Api", {
 *   environmentId: project.defaultEnvironmentId,
 *   composeFile: Output.map(
 *     shared.name,
 *     (name) => `services:
 *   api:
 *     image: traefik/whoami:v1.11
 *     networks: [shared]
 * networks:
 *   shared:
 *     external: true
 *     name: ${name}
 * `,
 *   ),
 * });
 * ```
 */
export const Network = Resource<Network>(TYPE);

/** A prop is invalid or not supported. Nothing was sent. */
export class InvalidNetworkProps extends Data.TaggedError("Dokploy.InvalidNetworkProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy network ${this.reason} Nothing was sent.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class NetworkTypeChanged extends Data.TaggedError("Dokploy.NetworkTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("network", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class NetworkRenameUnsupported extends Data.TaggedError("Dokploy.NetworkRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("network", this.fqn, this.formerFqns);
  }
}

/**
 * The network would be replaced, and that is refused. Nothing was changed.
 *
 * - `fixed-name`: the props changed and set its name. The new network is
 *   created before the old one goes, so the two would have the same name.
 * - `gone`: Dokploy has no row for it, or Docker no network by the row's
 *   name, and the props set its name. Dokploy removes a network by name,
 *   so removing the old row after a new network took the name would remove
 *   the new one.
 * - `attached-elsewhere`: containers that are not Compose services of this
 *   stack and stage use it. The replacement moves only this stack's
 *   services to the new network, so these would lose it.
 * - `server`: its `serverId` changed or is not known yet. A network never
 *   moves to another server.
 */
export class NetworkReplacementRefused extends Data.TaggedError(
  "Dokploy.NetworkReplacementRefused",
)<{
  readonly networkName: string;
  readonly reason: "fixed-name" | "gone" | "attached-elsewhere" | "server";
  /** With `attached-elsewhere`, the short ids of those containers. */
  readonly containerIds?: ReadonlyArray<string>;
}> {
  override get message() {
    if (this.reason === "server") {
      return `Dokploy network ${this.networkName} would move to another server, or its server is not known yet. A network stays on the server it was made on, and only workloads there can use it, so nothing was changed. Set serverId back. To use a network on the other server, declare a second Network there under another logical id, point its users at it, then remove this one.`;
    }
    if (this.reason === "attached-elsewhere") {
      return `Dokploy network ${this.networkName} would be replaced, but containers that are not Compose services of this stack and stage use it: ${(this.containerIds ?? []).join(", ")}. The replacement would move only this stack's services to the new network. Nothing was changed. Move the other containers to a second network first, then deploy again.`;
    }
    const why = {
      "fixed-name":
        "would be replaced, because Docker cannot change a network, and the props set a name, which the new network could not have while the old one exists",
      gone: "is gone: Dokploy has no row for it, or Docker no network by its name, as after a cleanup that prunes unused networks. The props set its name, so it is not made again under that name: Dokploy removes the old row's network by name, which would then be the new one",
    }[this.reason];
    return `Dokploy network ${this.networkName} ${why}. Nothing was changed. Leave name out to have a new name generated, or remove the declaration, deploy, then declare it again.`;
  }
}

/**
 * The row or the Docker network is no longer the one state records.
 * Dokploy removes the Docker network by name, so removing it could remove
 * another one. Nothing was changed.
 */
export class NetworkOwnershipChanged extends Data.TaggedError("Dokploy.NetworkOwnershipChanged")<{
  readonly networkId: string;
  readonly reason: "name" | "server" | "docker-id";
}> {
  override get message() {
    const what = {
      name: "the row has another name than state records",
      server: "the row is on another server than state records",
      "docker-id": "Docker's network with its name has another id than state records",
    }[this.reason];
    return `Dokploy network ${this.networkId} is not shown to be this resource's: ${what}. Nothing was changed. Do not delete the row in the dashboard: Dokploy removes the Docker network by the row's name, which may be another stack's. Check which network is this resource's. If it is not this one, forget the resource with \`alchemy state delete <stack>/<stage>/<logical id>\`, which changes nothing in Dokploy or Docker.`;
  }
}

/** More than one row has the generated name an interrupted create sent, so none is claimed. */
export class NetworkOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.NetworkOwnershipAmbiguous",
)<{
  readonly networkName: string;
  readonly networkIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy networks are named ${this.networkName}: ${this.networkIds.join(", ")}. None was claimed. Do not delete these rows in the dashboard: Dokploy removes the Docker network by name, and they share one. Check which network, if any, is this resource's. To go on without them, forget the resource with \`alchemy state delete <stack>/<stage>/<logical id>\`, which changes nothing in Dokploy or Docker, and deploy again to create a network under a new name.`;
  }
}

/**
 * Docker reports another setting than the props declare. State records
 * the network as Docker reports it, so the next deploy replaces it.
 */
export class NetworkConfigMismatch extends Data.TaggedError("Dokploy.NetworkConfigMismatch")<{
  readonly networkId: string;
  readonly setting: Setting;
}> {
  override get message() {
    return `Docker reports Dokploy network ${this.networkId} with another ${this.setting} setting than declared. State records it as Docker reports it, so the next deploy replaces it.`;
  }
}

/**
 * Props that were not known when the deploy was planned resolved to
 * another value than state records, and Docker cannot change a network.
 * The network was not changed.
 */
export class NetworkReplacementUnplanned extends Data.TaggedError(
  "Dokploy.NetworkReplacementUnplanned",
)<{
  readonly networkId: string;
  readonly field: "name" | Setting;
  /** The engine resumes this generation after a destroy that did not finish. */
  readonly destroyUnfinished?: boolean;
}> {
  override get message() {
    if (this.destroyUnfinished) {
      return `The ${this.field} prop of Dokploy network ${this.networkId} differs from what state records, and Docker cannot change a network, so it was not changed. ${destroyUnfinishedAdvice("network")}`;
    }
    return `The ${this.field} prop of Dokploy network ${this.networkId} was not known when the deploy was planned, and resolved to another value than state records. The network was not changed. Deploy again: the plan then sees the change, and replaces a network with a generated name or refuses one with a name set.`;
  }
}

/** Dokploy accepted the removal, but still has the row. */
export class NetworkDeleteUnconfirmed extends Data.TaggedError("Dokploy.NetworkDeleteUnconfirmed")<{
  readonly networkId: string;
}> {
  override get message() {
    return `Dokploy accepted the removal of network ${this.networkId}, but still has it. Run the deploy or destroy again.`;
  }
}

/**
 * A Docker read on the network's server could not be shown to come from
 * the recorded Swarm node: the node was not listed both right before and
 * right after it, within ten seconds. Nothing was concluded from it, and
 * state keeps the network, or the create's record.
 */
export class NetworkReadUnframed extends Data.TaggedError("Dokploy.NetworkReadUnframed")<{
  readonly networkName: string;
  readonly serverId: string;
  readonly nodeId: string;
}> {
  override get message() {
    return `A read of Docker network ${this.networkName} on server ${this.serverId} could not be shown to come from its Swarm node ${this.nodeId}, so nothing was concluded from it and state keeps the network. Check that Dokploy reaches the server and that its address still reaches that node, then run the deploy or destroy again.`;
  }
}

/**
 * Dokploy has no row for the network on a remote server, but its Docker
 * network is not shown gone from the recorded node. Dokploy drops the rows
 * of a server it unregisters and leaves the server's Docker networks, so a
 * missing row shows only that the row is gone. Nothing was changed, and
 * state keeps the network.
 *
 * With `lostCreate`, the answer to the create of a name set in the props
 * was lost, so state has no row to remove it by, and a network of that
 * name is never taken as this resource's: state keeps the create's record
 * until Docker on the server shows that no network the create could have
 * made, a bridge or overlay network, has the name.
 *
 * - `present`: the listing shows a network by the name on the server: an
 *   unimported bridge or overlay network, or a row of the name there that
 *   Dokploy does not list missing, whatever driver Docker's network of
 *   that name now has. It is evidence of a network by the name, not of
 *   its driver.
 * - `unproven`: the server's networks could not be listed between two
 *   reads of the recorded node, or the server cannot be read at all:
 *   Dokploy marks it inactive, its Swarm is not the recorded node, or its
 *   Swarm cannot be read, as when Dokploy cannot reach it.
 * - `server-gone`: Dokploy has no server by the recorded id.
 */
export class NetworkRemovalUnconfirmed extends Data.TaggedError(
  "Dokploy.NetworkRemovalUnconfirmed",
)<{
  readonly networkName: string;
  readonly serverId: string;
  readonly nodeId: string | undefined;
  readonly reason: "present" | "unproven" | "server-gone";
  /** The create's answer was lost, so state records no row or Docker id for it. */
  readonly lostCreate?: true;
}> {
  override get message() {
    const node = this.nodeId === undefined ? "" : ` (Swarm node ${this.nodeId})`;
    const why = {
      present: `Docker on server ${this.serverId}${node} still has a network named ${this.networkName}, which may be of any driver`,
      unproven: `the Docker networks of server ${this.serverId}${node} could not be listed between two reads of that node, or Dokploy cannot use or reach the server now, as while it marks it inactive`,
      "server-gone": `Dokploy has no server ${this.serverId} any more, as after the server was removed, so its Docker cannot be read`,
    }[this.reason];
    const lastResort = `as a last resort, \`alchemy state rm <stack>/<stage>/<resource>\` forgets just this network, where <resource> is its path as \`alchemy state ls <stack>/<stage>\` lists it; it changes state only and proves nothing was cleaned up.`;
    if (this.lostCreate === true) {
      return `The answer to the create of network ${this.networkName} on server ${this.serverId} was lost, so state records no Dokploy row or Docker id for it, and Docker there is not shown to have no bridge or overlay network, the kinds the create could have made, by the name: ${why}. Nothing was changed, and state keeps the create's record. The props set the name, which anyone may use, so no network is taken or removed by it. Check whether the network by that name on the server is this resource's. If it is, remove it in Dokploy, then run the destroy again. If it is not, or the machine is gone for good, ${lastResort}`;
    }
    return `Dokploy has no row for network ${this.networkName}, but its Docker network is not shown gone: ${why}. Nothing was changed, and state keeps the network. Removing a server in Dokploy drops its network rows and leaves its Docker networks. If the machine is still there, remove the network on it by hand once its id is the one state records, never by name alone, then run the deploy or destroy again. If the machine is gone for good, ${lastResort}`;
  }
}

type Setting = "driver" | "internal" | "attachable" | "ipv6";

const SETTINGS: ReadonlyArray<Setting> = ["driver", "internal", "attachable", "ipv6"];

type Settings = Pick<NetworkAttributes, Setting>;

const settingsOf = (props: NetworkProps) => ({
  driver: props.driver ?? ("bridge" as const),
  internal: props.internal ?? false,
  attachable: props.attachable ?? true,
  ipv6: props.ipv6 ?? false,
});

const differingSetting = (a: Settings, b: Settings) => SETTINGS.find((key) => a[key] !== b[key]);

/** A network's name, `undefined` when generated, and its settings. */
type Shape = { readonly name: string | undefined } & Settings;

const shapeOf = (recorded: NetworkAttributes): Shape => ({
  ...recorded,
  name: recorded.generatedName ? undefined : recorded.name,
});

/**
 * The first field the props change from `current`, or `undefined`. A prop
 * that is not resolved yet is not compared.
 */
const changedField = (current: Shape, news: Input<NetworkProps>): "name" | Setting | undefined => {
  const { name } = news as { readonly name?: unknown };
  if (isResolved(name) && name !== current.name) return "name";
  const desired = settingsOf(news as NetworkProps);
  return SETTINGS.find((key) => isResolved(desired[key]) && desired[key] !== current[key]);
};

/**
 * What state holds while a create has not returned: the name it sends and
 * where it goes, written before the send. A retry goes to the same server
 * and node, whatever the props say then. A generated name is the only
 * name an interrupted create is recovered by; a name set in the props is
 * never taken for this resource's.
 */
interface PendingCreate {
  readonly target: TargetStamp;
  readonly name: string;
  readonly generatedName: boolean;
  /** The remote server the create goes to, and its node checked before. */
  readonly serverId?: string;
  readonly nodeId?: string;
  readonly networkId?: undefined;
  /** Docker refused the first create of the name, so it made nothing. */
  readonly refused?: true;
  /**
   * The row the create answered, recorded before its Docker network is
   * read. The network is recovered by it, whatever its name.
   */
  readonly rowId?: string;
}

type Recorded = NetworkAttributes | PendingCreate;

const isPending = (recorded: Recorded): recorded is PendingCreate =>
  recorded.networkId === undefined;

// Docker's own networks and the one Dokploy's services run on.
const RESERVED = new Set([
  "dokploy-network",
  "bridge",
  "host",
  "none",
  "ingress",
  "docker_gwbridge",
]);

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

const checkProps = (props: NetworkProps) => {
  const invalid = (field: string, reason: string) =>
    Effect.fail(new InvalidNetworkProps({ field, reason }));
  if ("networkId" in props) {
    return invalid(
      "networkId",
      "is not supported: an existing network cannot be adopted. Remove it to create a new one.",
    );
  }
  const { name, driver, serverId } = props;
  if (serverId !== undefined && (typeof serverId !== "string" || serverId.trim() === "")) {
    return invalid("serverId", "must be a server id: a string that is not empty.");
  }
  if (name !== undefined && (typeof name !== "string" || !NAME.test(name))) {
    return invalid("name", "must be letters, digits, _, . and -, starting with a letter or digit.");
  }
  if (name !== undefined && RESERVED.has(name)) {
    return invalid("name", "names a network Docker or Dokploy keeps for itself.");
  }
  if (driver !== undefined && driver !== "bridge" && driver !== "overlay") {
    return invalid("driver", "must be bridge or overlay.");
  }
  for (const key of ["internal", "attachable", "ipv6"] as const) {
    if (props[key] !== undefined && typeof props[key] !== "boolean") {
      return invalid(key, "must be true or false.");
    }
  }
  return Effect.void;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The earlier generations of the network at `fqn` that state still holds
 * while a replacement of it is unfinished: each recorded network and each
 * interrupted create, with where it is. The engine resumes a replacement
 * with the props of the retry, and collects these once the new network
 * exists.
 */
const replacedGenerations = Effect.fn(function* (fqn: string) {
  const replacing = (state: unknown): state is { readonly old: unknown } =>
    isRecord(state) && (state.status === "replacing" || state.status === "replaced");
  const found: Array<Where & { readonly name: string }> = [];
  const row: unknown = yield* stateRow(fqn, TYPE);
  let old = replacing(row) ? row.old : undefined;
  while (isRecord(old)) {
    const { attr } = old;
    if (isRecord(attr) && typeof attr.name === "string" && attr.refused !== true) {
      found.push(attr as Where & { readonly name: string });
    }
    old = replacing(old) ? old.old : undefined;
  }
  return found;
});

/** The physical name with a random suffix, new for every create. */
const generateName = Effect.fn(function* (id: string, instanceId: string) {
  const base = yield* createPhysicalName({ id, instanceId, lowercase: true, maxLength: 48 });
  return `${base}-${randomBytes(4).toString("hex")}`;
});

const findRow = (networkId: string) =>
  NetworkApi.one(networkId).pipe(
    Effect.catchTag("Dokploy.NetworkNotFound", () => Effect.undefined),
  );

/** Where a network is: the remote server and its node, both absent on the Dokploy server. */
type Where = Pick<NetworkAttributes, "serverId" | "nodeId">;

/** The `serverId` and `nodeId` of a recorded network or interrupted create. */
const whereOf = (recorded: Where): Where => ({
  ...(recorded.serverId === undefined ? {} : { serverId: recorded.serverId }),
  ...(recorded.nodeId === undefined ? {} : { nodeId: recorded.nodeId }),
});

/** The `serverId` and `nodeId` attributes of a placement. */
const placed = (placement: DockerApi.Placement): Where =>
  placement._tag === "Server" ? { serverId: placement.serverId, nodeId: placement.nodeId } : {};

/**
 * The Docker placement of a network recorded at `where`: the Dokploy
 * server, or its remote server once that server is checked again and
 * reports the recorded Swarm node. Dokploy reaches a server's Docker by
 * its address, which may since reach another machine.
 */
const placementOf = (where: Where) =>
  where.serverId === undefined
    ? Effect.succeed(DockerApi.LOCAL)
    : serverPlacement(where.serverId, where.nodeId);

/** The placement a create of `props` goes to, after checking its server. */
const declaredPlacement = (props: NetworkProps) =>
  props.serverId === undefined
    ? Effect.succeed(DockerApi.LOCAL)
    : serverPlacement(props.serverId, undefined);

/**
 * `reads` on the Docker of `placement`. On a remote server they count
 * only between two reads of its recorded node ({@link DockerApi.bracketed}),
 * or fail with {@link NetworkReadUnframed}: Dokploy opens a new connection
 * to the server's address for each read, which may by then reach another
 * machine.
 */
const framed = <A, E, R>(
  networkName: string,
  placement: DockerApi.Placement,
  reads: Effect.Effect<A, E, R>,
) =>
  placement._tag === "Local"
    ? reads
    : Effect.flatMap(
        DockerApi.bracketed(
          placement,
          Effect.map(reads, (value) => ({ value })),
        ),
        (result) =>
          result === undefined
            ? Effect.fail(
                new NetworkReadUnframed({
                  networkName,
                  serverId: placement.serverId,
                  nodeId: placement.nodeId,
                }),
              )
            : Effect.succeed(result.value),
      );

/**
 * Docker's network with the row's name on `placement`, or `undefined`
 * when Docker answers that it has none, read as {@link framed}.
 */
const inspectOn = (row: NetworkApi.NetworkRow, placement: DockerApi.Placement) =>
  framed(
    row.name,
    placement,
    NetworkApi.inspect(row.networkId).pipe(
      Effect.catchTag("Dokploy.DockerNetworkMissing", () => Effect.undefined),
    ),
  );

/**
 * Fail with {@link NetworkRemovalUnconfirmed} unless Docker on the remote
 * server of `where` is shown to have no network named `name` that this
 * provider could have made: the server's bridge and overlay networks,
 * listed between two reads of its recorded node, hold none by it. The
 * listing leaves out networks of other drivers, such as macvlan, so this
 * does not show that no network of any driver has the name; such a
 * network is not this one, and it is neither taken nor removed. Dokploy
 * drops a server's rows when it unregisters the server, so on a server a
 * missing row shows only that the row is gone. On the Dokploy server,
 * Dokploy's own listing of rows is the proof.
 */
const showGone = Effect.fn(function* (name: string, where: Where, lostCreate = false) {
  const { serverId, nodeId } = where;
  if (serverId === undefined) return;
  const unconfirmed = (reason: NetworkRemovalUnconfirmed["reason"]) =>
    new NetworkRemovalUnconfirmed({
      networkName: name,
      serverId,
      nodeId,
      reason,
      ...(lostCreate ? { lostCreate } : {}),
    });
  // Only Dokploy's answer that it has no server by the id shows it gone. A
  // server it marks inactive, whose Swarm is not the recorded node, or that
  // cannot be read, as when Dokploy cannot reach it, cannot show the
  // network gone.
  const placement = yield* serverPlacement(serverId, nodeId).pipe(
    Effect.mapError((error) =>
      unconfirmed(error._tag === "Dokploy.ServerNotFound" ? "server-gone" : "unproven"),
    ),
  );
  // The network is bridge or overlay, which the listing names whenever no
  // row holds it, so a name it does not name is not this network, though
  // a network of another driver may have it. A name it does name shows a
  // network by the name, not its driver: a row there not listed missing
  // counts whatever driver Docker's network of the name has.
  const present = yield* DockerApi.bracketed(
    placement,
    Effect.map(NetworkApi.dockerHas([name], serverId), (has) => has.get(name) === true),
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (present === undefined) return yield* unconfirmed("unproven");
  if (present) return yield* unconfirmed("present");
});

/**
 * Remove the row `networkId` and the Docker network by its name. Dokploy
 * looks the row up before it touches Docker (`R/network.ts` `remove`), so
 * its 404 shows only that the row is gone: on a server, Docker there must
 * then show no bridge or overlay network named `name` ({@link showGone}).
 */
const removeRow = (networkId: string, name: string, where: Where) =>
  NetworkApi.remove(networkId).pipe(
    Effect.catchTag("Dokploy.NetworkNotFound", () => showGone(name, where)),
  );

/**
 * The attributes of a row on `where`, with the Docker network that has
 * its name, read on the recorded node. A row on another server is not the
 * one asked for.
 */
const inspected = Effect.fn(function* (
  row: NetworkApi.NetworkRow,
  generatedName: boolean,
  target: TargetStamp,
  where: Where,
) {
  if (row.serverId !== (where.serverId ?? null)) {
    return yield* new NetworkOwnershipChanged({ networkId: row.networkId, reason: "server" });
  }
  const docker = yield* inspectOn(row, yield* placementOf(where));
  if (docker === undefined) {
    return yield* new NetworkApi.DockerNetworkMissing({ networkId: row.networkId });
  }
  return {
    networkId: row.networkId,
    name: row.name,
    dockerId: docker.Id,
    driver: docker.Driver,
    internal: docker.Internal,
    attachable: docker.Attachable,
    ipv6: docker.EnableIPv6,
    generatedName,
    ...where,
    target,
  } satisfies NetworkAttributes;
});

/**
 * The row an interrupted create of `pending` made, or `undefined`: the
 * row the create answered when state recorded it, else the one row on the
 * server the create went to with exactly its generated name. A name set
 * in the props is anyone's, so no row is taken for one by its name.
 * Dokploy lists the rows of one server at a time, and a row of the same
 * name on another server is another network.
 */
const pendingRow = Effect.fn(function* (pending: PendingCreate) {
  const { rowId } = pending;
  if (rowId !== undefined) {
    const row = yield* findRow(rowId);
    if (row === undefined) {
      yield* existsNow(
        "network",
        rowId,
        Effect.succeed(false),
        Effect.map(NetworkApi.all(pending.serverId), (rows) =>
          rows.some((entry) => entry.networkId === rowId),
        ),
      );
      return undefined;
    }
    if (row.name !== pending.name) {
      return yield* new NetworkOwnershipChanged({ networkId: rowId, reason: "name" });
    }
    return row;
  }
  if (!pending.generatedName) return undefined;
  const server = pending.serverId ?? null;
  const rows = (yield* NetworkApi.all(pending.serverId)).filter(
    (row) => row.name === pending.name && row.serverId === server,
  );
  if (rows.length > 1) {
    return yield* new NetworkOwnershipAmbiguous({
      networkName: pending.name,
      networkIds: rows.map((row) => row.networkId),
    });
  }
  return rows[0];
});

/**
 * The network an interrupted create of `pending` made, read on the
 * recorded node, or `undefined`. With no row for it on a remote server,
 * Docker there must show no bridge or overlay network by its name
 * ({@link showGone}).
 */
const recover = Effect.fn(function* (pending: PendingCreate) {
  if (pending.refused === true) return undefined;
  const row = yield* pendingRow(pending);
  if (row === undefined) {
    if (pending.generatedName || pending.rowId !== undefined) {
      yield* showGone(pending.name, pending);
    }
    return undefined;
  }
  return yield* inspected(row, pending.generatedName, pending.target, whereOf(pending));
});

/**
 * {@link recover}, except that a row Docker has no network for is stale:
 * the create's answer was lost, and the network went before the retry, as
 * after a cleanup that prunes unused networks. Dokploy's removal then
 * finds no Docker network to remove and deletes only the row, after which
 * the generated name can be created again.
 */
const recoverOrClear = Effect.fn(function* (pending: PendingCreate) {
  return yield* recover(pending).pipe(
    Effect.catchTag("Dokploy.DockerNetworkMissing", ({ networkId }) =>
      Effect.gen(function* () {
        // Dokploy removes the Docker network by name on the row's server.
        yield* placementOf(pending);
        yield* (yield* Target).assertDeletable;
        yield* removeRow(networkId, pending.name, pending);
        if ((yield* findRow(networkId)) !== undefined) {
          return yield* new NetworkDeleteUnconfirmed({ networkId });
        }
        return undefined;
      }),
    ),
  );
});

/** The recorded network as read now: Docker's network, and where it was read. */
interface Live {
  readonly docker: NetworkApi.DockerNetwork;
  readonly placement: DockerApi.Placement;
}

/**
 * Docker's network with the row's name, or `undefined` when Docker answers
 * that it has none, with the placement it was read on. Fails unless the
 * row is on the server state records, the Dokploy server for none, that
 * server still reports the recorded node, and the row still has the
 * recorded name and Docker's network the recorded id. A server Dokploy
 * cannot reach fails the read: Docker's answer that it has no such
 * network is the only absence.
 */
const checkIdentity = Effect.fn(function* (
  recorded: NetworkAttributes,
  row: NetworkApi.NetworkRow,
) {
  const { networkId } = recorded;
  if (row.serverId !== (recorded.serverId ?? null)) {
    return yield* new NetworkOwnershipChanged({ networkId, reason: "server" });
  }
  if (row.name !== recorded.name) {
    return yield* new NetworkOwnershipChanged({ networkId, reason: "name" });
  }
  const placement = yield* placementOf(recorded);
  const docker = yield* inspectOn(row, placement);
  if (docker !== undefined && docker.Id !== recorded.dockerId) {
    return yield* new NetworkOwnershipChanged({ networkId, reason: "docker-id" });
  }
  return { docker, placement };
});

const checkSettings = (recorded: NetworkAttributes, desired: Settings) => {
  const setting = differingSetting(recorded, desired);
  return setting === undefined
    ? Effect.void
    : Effect.fail(new NetworkConfigMismatch({ networkId: recorded.networkId, setting }));
};

/**
 * Docker's network for the recorded row, or `undefined` once the network
 * is shown gone: the row is gone, which `network.all` of its server must
 * confirm, or Docker answers that it has no network by the row's name, as
 * after a cleanup that prunes unused networks. Fails as
 * {@link checkIdentity} does.
 */
const liveNetwork = Effect.fn(function* (recorded: NetworkAttributes) {
  const { networkId } = recorded;
  const row = yield* findRow(networkId);
  if (row === undefined) {
    yield* existsNow(
      "network",
      networkId,
      Effect.succeed(false),
      Effect.map(NetworkApi.all(recorded.serverId), (rows) =>
        rows.some((entry) => entry.networkId === networkId),
      ),
    );
    yield* showGone(recorded.name, recorded);
    return undefined;
  }
  const { docker, placement } = yield* checkIdentity(recorded, row);
  return docker === undefined ? undefined : ({ docker, placement } satisfies Live);
});

/**
 * Fail unless every container attached to the network is a Compose service
 * of this stack and stage: its marker label names them, and the Compose
 * whose id Dokploy labels it with. A replacement moves only those to the
 * new network. A container that cannot be read counts as another's.
 * Docker's own load balancer on an overlay network is no container.
 */
const checkAttached = Effect.fn(function* (
  recorded: NetworkAttributes,
  { docker, placement }: Live,
) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  const elsewhere: Array<string> = [];
  const containerIds = Object.entries(docker.Containers ?? {})
    .filter(
      ([containerId, endpoint]) =>
        containerId !== `lb-${docker.Name}` || endpoint.Name !== `${docker.Name}-endpoint`,
    )
    .map(([containerId]) => containerId);
  // No app name: only the marker and Compose labels are read, on the
  // network's own server and node.
  const read = yield* framed(
    recorded.name,
    placement,
    Effect.forEach(containerIds, (containerId) =>
      DockerApi.projectContainer(containerId, "", placement),
    ),
  );
  for (const [index, containerId] of containerIds.entries()) {
    const labels = read[index]?.labels ?? {};
    const marker = decodeMarker(labels[MARKER_LABEL] ?? "");
    const ours =
      marker !== undefined &&
      marker.stack === stack.name &&
      marker.stage === stage &&
      labels[PROJECT_LABEL] !== undefined &&
      labels[DockerApi.OWNER_LABEL] === marker.projectId;
    if (!ours) elsewhere.push(containerId.slice(0, 12));
  }
  if (elsewhere.length > 0) {
    return yield* new NetworkReplacementRefused({
      networkName: recorded.name,
      reason: "attached-elsewhere",
      containerIds: elsewhere,
    });
  }
});

/**
 * {@link liveNetwork}, read once for a deploy plan and its apply: the
 * engine calls `diff` more than once in a plan, and every call must get
 * the same answer.
 */
const plannedNetwork = (recorded: NetworkAttributes) =>
  liveNetwork(recorded).pipe(
    cached(
      JSON.stringify([
        "network",
        recorded.target.origin,
        recorded.target.organizationId,
        recorded.target.instanceId,
        recorded.networkId,
      ]),
    ),
  );

export const NetworkProvider = () =>
  Provider.succeed(Network, {
    stables: ["networkId", "name", "dockerId"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new NetworkRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, NetworkTypeChanged);
      const recorded = output as Recorded | undefined;
      if (recorded === undefined) return undefined;
      yield* (yield* Target).bind(recorded.target);
      // Docker refused the first create of the name, so it made nothing.
      if (isPending(recorded) && recorded.refused === true) return undefined;
      // A network never moves to another server: its users there would lose
      // it. One whose server is not known yet is refused too.
      const serverId = (news as { readonly serverId?: unknown }).serverId;
      if (!isResolved(serverId) || serverId !== recorded.serverId) {
        return yield* new NetworkReplacementRefused({
          networkName: recorded.name,
          reason: "server",
        });
      }
      // There is no update: every change replaces, and a replacement creates
      // the new network before it removes the old one.
      const { name } = news as { readonly name?: unknown };
      // Props not resolved yet are compared in reconcile, once they are. A
      // name among them may turn out generated or set, so nothing that
      // depends on it is decided before.
      const resolved = isResolved(news);
      if (resolved) yield* checkProps(news);
      const keep = resolved ? undefined : { action: "update" as const };
      const replace = () =>
        name === undefined
          ? Effect.succeed({ action: "replace" as const })
          : isResolved(name)
            ? Effect.fail(
                new NetworkReplacementRefused({ networkName: recorded.name, reason: "fixed-name" }),
              )
            : Effect.succeed(keep);
      if (isPending(recorded)) {
        // The create has not returned: it sent the props it was planned with.
        const same =
          olds !== undefined &&
          changedField({ name: olds.name, ...settingsOf(olds) }, news) === undefined;
        return same ? keep : yield* replace();
      }
      const live = yield* plannedNetwork(recorded);
      if (live === undefined) {
        // Dokploy's removal of the old row tolerates Docker's 404.
        return name === undefined || !isResolved(name)
          ? yield* replace()
          : yield* new NetworkReplacementRefused({ networkName: recorded.name, reason: "gone" });
      }
      if (changedField(shapeOf(recorded), news) === undefined) return keep;
      if (name === undefined) yield* checkAttached(recorded, live);
      return yield* replace();
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new NetworkRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, NetworkTypeChanged);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded === undefined) {
        if (olds !== undefined) yield* checkProps(olds);
        // Nothing is adopted, and a name set in the props is never taken
        // for this resource's: anyone may have made that network.
        return undefined;
      }
      // An interrupted create of a name set in the props recovers nothing.
      if (isPending(recorded)) return yield* recover(recorded);
      if ((yield* liveNetwork(recorded)) !== undefined) return recorded;
      // Drift repair makes a network read as gone again, which diff refuses
      // for a name set in the props.
      if (!recorded.generatedName) {
        return yield* new NetworkReplacementRefused({ networkName: recorded.name, reason: "gone" });
      }
      return undefined;
    }),

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new NetworkRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, NetworkTypeChanged);
      const target = yield* Target;
      const given = output as Recorded | undefined;
      const stamp = yield* target.bind(given?.target);
      // Docker refused the first create of the name, so it made nothing.
      const recorded =
        given !== undefined && isPending(given) && given.refused === true ? undefined : given;
      yield* checkProps(news);
      if (recorded !== undefined && news.serverId !== recorded.serverId) {
        return yield* new NetworkReplacementRefused({
          networkName: recorded.name,
          reason: "server",
        });
      }
      const desired = settingsOf(news);
      const checkpoint = (attributes: Recorded) =>
        checkpointAttributes(fqn, TYPE, instanceId, attributes);
      const resumed = Effect.map(resumedDestroy(fqn, TYPE, instanceId), (row) => row !== undefined);

      if (recorded !== undefined && !isPending(recorded)) {
        if ((yield* liveNetwork(recorded)) === undefined) {
          return yield* new ObjectGone({
            object: "network",
            id: recorded.networkId,
            replaceable: recorded.generatedName,
          });
        }
        const field = changedField(shapeOf(recorded), news);
        if (field !== undefined) {
          return yield* new NetworkReplacementUnplanned({
            networkId: recorded.networkId,
            field,
            destroyUnfinished: yield* resumed,
          });
        }
        return recorded;
      }

      // A replacement is made only on the server and node of every earlier
      // generation, which the engine removes once the new network exists.
      const generations = yield* replacedGenerations(fqn);
      for (const old of generations) {
        if (old.serverId !== news.serverId) {
          return yield* new NetworkReplacementRefused({ networkName: old.name, reason: "server" });
        }
      }
      const checkNodes = (where: Where) =>
        Effect.forEach(generations, (old) =>
          where.serverId !== undefined && old.nodeId !== undefined && old.nodeId !== where.nodeId
            ? Effect.fail(
                new WorkloadServerUnusable({ serverId: where.serverId, reason: "node-changed" }),
              )
            : Effect.void,
        );
      let created: NetworkAttributes | undefined;
      let pending = recorded;
      // Where the create goes: the server and node an interrupted create
      // recorded, or the declared server, checked now.
      let where: Where;
      if (pending !== undefined) {
        // The interrupted create sent another name than the props now give.
        if (pending.generatedName ? news.name !== undefined : news.name !== pending.name) {
          return yield* new NetworkReplacementUnplanned({
            networkId: pending.name,
            field: "name",
            destroyUnfinished: yield* resumed,
          });
        }
        where = whereOf(pending);
        yield* checkNodes(where);
        created = yield* recoverOrClear(pending);
      } else {
        where = placed(yield* declaredPlacement(news));
        yield* checkNodes(where);
        // The name is in state before the create is sent, with the server
        // and node it goes to. A retry goes there, and an interrupted
        // create of a generated name is found again by them and by nothing
        // else.
        pending = {
          target: stamp,
          name: news.name ?? (yield* generateName(id, instanceId)),
          generatedName: news.name === undefined,
          ...where,
        };
        yield* checkpoint(pending);
      }
      if (created === undefined) {
        const sent = pending;
        const retry = recorded !== undefined;
        // The server still reports the node checked before.
        yield* placementOf(where);
        yield* target.assertWritable;
        const row = yield* NetworkApi.create({
          name: sent.name,
          driver: desired.driver,
          internal: desired.internal,
          attachable: desired.attachable,
          enableIPv6: desired.ipv6,
          ...(where.serverId === undefined ? {} : { serverId: where.serverId }),
        }).pipe(
          // A first create Docker refused made nothing, so it holds no
          // retry to its server. A retry's refusal may be the network the
          // lost create made, so that record stays.
          Effect.tapErrorTag("Dokploy.NetworkNameTaken", () =>
            retry ? Effect.void : checkpoint({ ...sent, refused: true }),
          ),
        );
        // The network is recovered by the row the create answered, should
        // its read below not be shown to come from the recorded node.
        yield* checkpoint({ ...sent, rowId: row.networkId });
        created = yield* inspected(row, sent.generatedName, stamp, where);
      }
      // Recorded as Docker reports it, so a mismatch is replaced next time.
      yield* checkpoint(created);
      yield* checkSettings(created, desired);
      return created;
    }),

    delete: Effect.fn(function* ({ fqn, output }) {
      yield* refuseTypeChange(fqn, TYPE, NetworkTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const current = isPending(recorded) ? yield* recoverOrClear(recorded) : recorded;
      if (current === undefined) {
        // A lost create of a name set in the props has no row to remove it
        // by, and is never taken by its name. On a server its record stays
        // until Docker there shows no bridge or overlay network by the name.
        if (
          isPending(recorded) &&
          recorded.refused !== true &&
          !recorded.generatedName &&
          recorded.rowId === undefined
        ) {
          yield* showGone(recorded.name, recorded, true);
        }
        return;
      }
      const row = yield* findRow(current.networkId);
      // On a server, the row alone shows nothing about Docker's network.
      if (row === undefined) return yield* showGone(current.name, current);
      // Dokploy removes the Docker network by the row's name, and deletes
      // the row when Docker has no network by that name.
      yield* checkIdentity(current, row);
      yield* target.assertDeletable;
      yield* removeRow(current.networkId, current.name, current);
      if ((yield* findRow(current.networkId)) !== undefined) {
        return yield* new NetworkDeleteUnconfirmed({ networkId: current.networkId });
      }
    }),
  });
