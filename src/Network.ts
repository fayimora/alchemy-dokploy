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
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  refuseTypeChange,
  resumedDestroy,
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
 * A Docker network that Dokploy creates on its own server, for Compose
 * services to share: declare it in the Compose file as an external
 * network with the network's `name`.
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
 * the recorded name and Docker the recorded id
 * ({@link NetworkOwnershipChanged} otherwise), and `alchemy unsafe nuke`
 * never lists one. Docker refuses to remove a network that containers
 * still use (`NetworkInUse`).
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
 */
export class NetworkReplacementRefused extends Data.TaggedError(
  "Dokploy.NetworkReplacementRefused",
)<{
  readonly networkName: string;
  readonly reason: "fixed-name" | "gone" | "attached-elsewhere";
  /** With `attached-elsewhere`, the short ids of those containers. */
  readonly containerIds?: ReadonlyArray<string>;
}> {
  override get message() {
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
      server: "the row is bound to a remote server",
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
 * What state holds while a create of a generated name has not returned:
 * the name it sends, written before the send. It is the only name an
 * interrupted create is recovered by.
 */
interface PendingCreate {
  readonly target: TargetStamp;
  readonly name: string;
  readonly generatedName: true;
  readonly networkId?: undefined;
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
  const { name, driver } = props;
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

/** The physical name with a random suffix, new for every create. */
const generateName = Effect.fn(function* (id: string, instanceId: string) {
  const base = yield* createPhysicalName({ id, instanceId, lowercase: true, maxLength: 48 });
  return `${base}-${randomBytes(4).toString("hex")}`;
});

const findRow = (networkId: string) =>
  NetworkApi.one(networkId).pipe(
    Effect.catchTag("Dokploy.NetworkNotFound", () => Effect.undefined),
  );

/** The attributes of a row, with the Docker network that has its name. */
const inspected = Effect.fn(function* (
  row: NetworkApi.NetworkRow,
  generatedName: boolean,
  target: TargetStamp,
) {
  const docker = yield* NetworkApi.inspect(row.networkId);
  return {
    networkId: row.networkId,
    name: row.name,
    dockerId: docker.Id,
    driver: docker.Driver,
    internal: docker.Internal,
    attachable: docker.Attachable,
    ipv6: docker.EnableIPv6,
    generatedName,
    target,
  } satisfies NetworkAttributes;
});

/**
 * The network an interrupted create of `pending` made: the one row on the
 * Dokploy server with exactly its generated name, or `undefined`.
 */
const recover = Effect.fn(function* (pending: PendingCreate) {
  const rows = (yield* NetworkApi.all()).filter((row) => row.name === pending.name);
  if (rows.length > 1) {
    return yield* new NetworkOwnershipAmbiguous({
      networkName: pending.name,
      networkIds: rows.map((row) => row.networkId),
    });
  }
  const [row] = rows;
  return row === undefined ? undefined : yield* inspected(row, true, pending.target);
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
        yield* (yield* Target).assertDeletable;
        yield* NetworkApi.remove(networkId).pipe(
          Effect.catchTag("Dokploy.NetworkNotFound", () => Effect.void),
        );
        if ((yield* findRow(networkId)) !== undefined) {
          return yield* new NetworkDeleteUnconfirmed({ networkId });
        }
        return undefined;
      }),
    ),
  );
});

/**
 * Docker's network with the row's name, or `undefined` when Docker answers
 * that it has none. Fails unless the row is on the Dokploy server itself
 * and still has the recorded name, and Docker's network the recorded id.
 */
const checkIdentity = Effect.fn(function* (
  recorded: NetworkAttributes,
  row: NetworkApi.NetworkRow,
) {
  const { networkId } = recorded;
  if (row.serverId !== null) {
    return yield* new NetworkOwnershipChanged({ networkId, reason: "server" });
  }
  if (row.name !== recorded.name) {
    return yield* new NetworkOwnershipChanged({ networkId, reason: "name" });
  }
  const docker = yield* NetworkApi.inspect(networkId).pipe(
    Effect.catchTag("Dokploy.DockerNetworkMissing", () => Effect.undefined),
  );
  if (docker !== undefined && docker.Id !== recorded.dockerId) {
    return yield* new NetworkOwnershipChanged({ networkId, reason: "docker-id" });
  }
  return docker;
});

const checkSettings = (recorded: NetworkAttributes, desired: Settings) => {
  const setting = differingSetting(recorded, desired);
  return setting === undefined
    ? Effect.void
    : Effect.fail(new NetworkConfigMismatch({ networkId: recorded.networkId, setting }));
};

/**
 * Docker's network for the recorded row, or `undefined` once the network
 * is shown gone: the row is gone, which `network.all` must confirm, or
 * Docker answers that it has no network by the row's name, as after a
 * cleanup that prunes unused networks. Fails as {@link checkIdentity} does.
 */
const liveNetwork = Effect.fn(function* (recorded: NetworkAttributes) {
  const { networkId } = recorded;
  const row = yield* findRow(networkId);
  if (row === undefined) {
    yield* existsNow(
      "network",
      networkId,
      Effect.succeed(false),
      Effect.map(NetworkApi.all(), (rows) => rows.some((entry) => entry.networkId === networkId)),
    );
    return undefined;
  }
  return yield* checkIdentity(recorded, row);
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
  docker: NetworkApi.DockerNetwork,
) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  const elsewhere: Array<string> = [];
  for (const [containerId, endpoint] of Object.entries(docker.Containers ?? {})) {
    if (containerId === `lb-${docker.Name}` && endpoint.Name === `${docker.Name}-endpoint`) {
      continue;
    }
    // No app name: only the marker and Compose labels are read.
    const labels =
      (yield* DockerApi.projectContainer(containerId, "", DockerApi.LOCAL))?.labels ?? {};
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
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      yield* checkProps(news);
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

      let created: NetworkAttributes | undefined;
      let pending = recorded;
      if (pending !== undefined) {
        // The interrupted create sent a generated name, and the props now set one.
        if (news.name !== undefined) {
          return yield* new NetworkReplacementUnplanned({
            networkId: pending.name,
            field: "name",
            destroyUnfinished: yield* resumed,
          });
        }
        created = yield* recoverOrClear(pending);
      } else if (news.name === undefined) {
        // The generated name is in state before the create is sent, so an
        // interrupted create is found again by it and by nothing else.
        pending = { target: stamp, name: yield* generateName(id, instanceId), generatedName: true };
        yield* checkpoint(pending);
      }
      if (created === undefined) {
        const name = pending?.name ?? news.name!;
        yield* target.assertWritable;
        const row = yield* NetworkApi.create({
          name,
          driver: desired.driver,
          internal: desired.internal,
          attachable: desired.attachable,
          enableIPv6: desired.ipv6,
        });
        created = yield* inspected(row, pending !== undefined, stamp);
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
      if (current === undefined) return;
      const row = yield* findRow(current.networkId);
      if (row === undefined) return;
      // Dokploy removes the Docker network by the row's name, and deletes
      // the row when Docker has no network by that name.
      yield* checkIdentity(current, row);
      yield* target.assertDeletable;
      yield* NetworkApi.remove(current.networkId).pipe(
        Effect.catchTag("Dokploy.NetworkNotFound", () => Effect.void),
      );
      if ((yield* findRow(current.networkId)) !== undefined) {
        return yield* new NetworkDeleteUnconfirmed({ networkId: current.networkId });
      }
    }),
  });
