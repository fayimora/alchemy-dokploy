import * as DokployServer from "@distilled.cloud/dokploy/server";
import { Data, Effect, Redacted, Schema } from "effect";
import * as DockerApi from "../api/docker.ts";
import * as NetworkApi from "../api/network.ts";
import { onlyDokployDenials, query } from "../api/operation.ts";
import * as ServerApi from "../api/server.ts";
import { NetworkReadUnframed } from "../Network.ts";
import type { ComposeModel } from "./ComposeFile.ts";
import { serverPlacement } from "./ServerPlacement.ts";

// A remote server is its own Docker, so a workload reaches a Docker
// network only on its own server: a name that Dokploy keeps for a network
// on another server either names nothing on the workload's server or
// another network there. A Compose file names the networks it joins as
// external networks and as a service's `network_mode`. Before any write of
// the workload, each name is looked up in the Docker of its server, and
// only one that Docker there is shown to lack is looked up in the rows of
// the other servers.

/**
 * The workload's file joins a network that the Docker of its own server
 * is shown not to have, and that Dokploy has on another server. Nothing
 * was written.
 */
export class NetworkOnOtherServer extends Data.TaggedError("Dokploy.NetworkOnOtherServer")<{
  /** The workload, such as `Compose web-1a2b3c`. */
  readonly workload: string;
  /** The network's name as the file writes it. */
  readonly networkName: string;
  /** The workload's server, `null` for the Dokploy server. */
  readonly serverId: string | null;
  /** The server of the network, `null` for the Dokploy server. */
  readonly networkServerId: string | null;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy server" : `server ${serverId}`;
    return `${this.workload} runs on ${place(this.serverId)}, but the network ${this.networkName} it joins is a Dokploy network on ${place(this.networkServerId)}, and Docker on ${place(this.serverId)} has no network by that name. Each server is its own Docker, so a workload reaches only networks on its own server. Nothing was written. Declare the network with the workload's serverId, or leave serverId out of both for the Dokploy server.`;
  }
}

/** A Docker network a file names: its name, and how the file writes it. */
export interface NetworkReference {
  /** The Docker name. */
  readonly name: string;
  /** The name as the file writes it, `$$` included. */
  readonly written: string;
}

/** The networks Docker Compose keeps for itself or Dokploy's setup makes on every server. */
const EVERYWHERE = new Set(["dokploy-network", "bridge", "host", "none"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A string of the file as Docker Compose reads it when it interpolates
 * nothing, else `undefined`. As in `compose-go` `template/template.go`,
 * `$$` is one `$`, and `${` or a `$` before a letter or `_` starts an
 * interpolation, whose value comes from the `.env` file Dokploy writes,
 * the deploy's shell and the variables Dokploy sets, so it is not known
 * before the deploy. Any other `$`, as in `lan-$5`, is the character
 * itself. Also `undefined` for a value that is not a string.
 */
const literal = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  let text = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    const next = value[index + 1] ?? "";
    if (char !== "$") {
      text += char;
    } else if (next === "$") {
      text += "$";
      index++;
    } else if (next === "{" || /^[A-Za-z_]$/.test(next)) {
      return undefined;
    } else {
      text += "$";
    }
  }
  return text;
};

/**
 * Whether a string in `value`, at any depth of its lists and mappings,
 * interpolates. Only values count, never a mapping's keys.
 */
const interpolates = (value: unknown): boolean => {
  if (typeof value === "string") return literal(value) === undefined;
  if (Array.isArray(value)) return value.some(interpolates);
  if (isRecord(value)) return Object.values(value).some(interpolates);
  return false;
};

/**
 * A network's `external` as Docker Compose reads it, or `undefined` when
 * that is not known before the deploy. Compose casts a string to a
 * boolean: `true`, `y`, `yes` or `on` is true and `false`, `n`, `no` or
 * `off` false, in any case, and anything else fails the deploy
 * (`compose-go` `loader/interpolate.go` `toBoolean`). The legacy
 * `external: { name }` is external. A string that interpolates is not
 * known.
 */
const externalFlag = (value: unknown): boolean | undefined => {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (isRecord(value)) return true;
  const text = literal(value)?.toLowerCase();
  if (text === undefined) return undefined;
  if (["true", "y", "yes", "on"].includes(text)) return true;
  if (["false", "n", "no", "off"].includes(text)) return false;
  return undefined;
};

/** The networks a service joins, as far as the file shows them. */
interface Joins {
  /** The keys of the top-level networks the service is shown to join. */
  readonly keys: ReadonlyArray<string>;
  /** Whether those are all the networks it may join. */
  readonly known: boolean;
}

/**
 * The networks a service joins as the file writes it. One with no `network_mode` key and no
 * networks, or an empty list or mapping of them, joins `default`
 * (`compose-go` `loader/normalize.go` `normalizeNetworks`), and one with
 * a mode joins none. An empty `network_mode: ""` is no mode, so the
 * networks it lists are joined, but the key alone keeps `default` from
 * being joined by default. A literal
 * list entry or a mapping key is a network the service joins. A mode or a
 * list entry that interpolates, or a mapping value with a string at any
 * depth that does, may change which networks the service joins, so they
 * are not all known, and a mode that interpolates shows none joined.
 */
const fileJoins = (service: Record<string, unknown>): Joins => {
  const moded = "network_mode" in service;
  const mode = moded ? literal(service.network_mode) : "";
  if (mode === undefined) return { keys: [], known: false };
  if (mode !== "") return { keys: [], known: true };
  const byDefault = moded ? [] : ["default"];
  const { networks } = service;
  if (networks === undefined || networks === null) return { keys: byDefault, known: true };
  if (Array.isArray(networks)) {
    const keys = networks.map(literal).filter((key): key is string => key !== undefined);
    const known = keys.length === networks.length;
    return { keys: known && keys.length === 0 ? byDefault : keys, known };
  }
  if (isRecord(networks)) {
    const keys = Object.keys(networks);
    return { keys: keys.length === 0 ? byDefault : keys, known: !interpolates(networks) };
  }
  return { keys: [], known: false };
};

/**
 * The networks a service joins once Dokploy has written its domains into
 * the file. To a service a domain routes, Dokploy adds `dokploy-network`
 * and the project's `default` to a list or mapping of networks, or to none
 * (`packages/server/src/utils/docker/domain.ts` `addDomainToCompose` and
 * `addDokployNetworkToService`), even when the service names others.
 */
const serviceJoins = (service: Record<string, unknown>, routed: boolean): Joins => {
  const joins = fileJoins(service);
  const { networks } = service;
  const listed =
    networks === undefined || networks === null || Array.isArray(networks) || isRecord(networks);
  if (!routed || !listed || joins.keys.includes("default")) return joins;
  return { ...joins, keys: [...joins.keys, "default"] };
};

/** A network's name as the file writes it: `name`, else the legacy `external.name`. */
const writtenName = (network: Record<string, unknown>): unknown =>
  network.name ?? (isRecord(network.external) ? network.external.name : undefined);

/**
 * A test for each network the file makes, of whether a name is its name,
 * or `undefined` when one a service may join is not known before the
 * deploy (see {@link networkReferences}).
 */
const madeNetworks = (
  joined: ReadonlySet<string>,
  declared: Record<string, unknown>,
  isProject: (name: string) => boolean,
): ReadonlyArray<(name: string) => boolean> | undefined => {
  const made: Array<(name: string) => boolean> = [];
  for (const key of joined) {
    const network = isRecord(declared[key]) ? declared[key] : {};
    // The name, external or not, is read first: one that interpolates may
    // name a network the file makes, whatever the flag says.
    const written = writtenName(network);
    const own = written === undefined || written === null ? null : literal(written);
    if (own === undefined) return undefined;
    const external = externalFlag(network.external);
    if (external === undefined) return undefined;
    if (external) continue;
    if (own === null) {
      made.push((name) => name.endsWith(`_${key}`) && isProject(name.slice(0, -key.length - 1)));
      continue;
    }
    made.push((name) => name === own);
  }
  return made;
};

/**
 * The Docker networks the file joins that it does not make: the external
 * networks at its top level that a service is shown to join (`name`, else
 * the legacy `external.name`, else the key), and each service's
 * `network_mode` that names a network the file does not make. A name or
 * flag the file interpolates is not known before the deploy, so it is left
 * out: only a literal name is checked. So are the networks every server
 * has and the modes `service:` and `container:`. An external network no
 * service is shown to join is not checked: Compose drops one no service
 * joins, and a service's networks that interpolate show it joins none.
 *
 * Compose makes the file's own networks before its containers, so a mode
 * that names one needs no network beforehand. It makes only the networks a
 * service joins, `default` included when a service joins it by default, and
 * drops the others (`compose-go` `types/project.go`
 * `WithoutUnnecessaryResources`), and none that is external. It names one
 * by its `name`, else `<project>_<key>`, where the project is the
 * Compose's `appName`, a name `isProject` accepts. When a network a
 * service may join is not known, by its name, its `external` or the
 * service's networks, no mode is checked: any of them may be the name of
 * a network the file makes. That holds for the name of an external one
 * too, modern or legacy, since its value is not known before the deploy.
 *
 * `routed` names the services the Compose's domains route, which also
 * join `default` (see {@link serviceJoins}). While they are not known,
 * `undefined`, no mode is checked either.
 */
export const networkReferences = (
  model: ComposeModel,
  isProject: (name: string) => boolean,
  routed: ReadonlyArray<string> | undefined,
): ReadonlyArray<NetworkReference> => {
  const document = Redacted.value(model.document);
  const entries = isRecord(document.services) ? Object.entries(document.services) : [];
  const named = entries.filter((entry): entry is [string, Record<string, unknown>] =>
    isRecord(entry[1]),
  );
  const services = named.map(([, service]) => service);
  const declared = isRecord(document.networks) ? document.networks : {};
  const joins = named.map(([key, service]) =>
    serviceJoins(service, routed?.includes(key) ?? false),
  );
  const joined = new Set(joins.flatMap((join) => join.keys));
  const references = new Map<string, NetworkReference>();
  const add = (written: unknown) => {
    const name = literal(written);
    if (name === undefined || name === "" || EVERYWHERE.has(name) || references.has(name)) return;
    references.set(name, { name, written: written as string });
  };
  for (const [key, network] of Object.entries(declared)) {
    // Dokploy replaces the declaration of `dokploy-network` with its own,
    // external and of that name, once a service joins it
    // (`domain.ts` `declareUsedNetworksInRoot`), so what the file writes
    // for it is not what Docker reads.
    if (key === "dokploy-network") continue;
    if (!joined.has(key) || !isRecord(network) || externalFlag(network.external) !== true) {
      continue;
    }
    add(writtenName(network) ?? key);
  }
  if (routed === undefined || joins.some((join) => !join.known)) return [...references.values()];
  const made = madeNetworks(joined, declared, isProject);
  if (made === undefined) return [...references.values()];
  for (const service of services) {
    const mode = literal(service.network_mode);
    if (mode === undefined || mode.startsWith("service:") || mode.startsWith("container:")) {
      continue;
    }
    if (!made.some((may) => may(mode))) add(service.network_mode);
  }
  return [...references.values()];
};

/** The API key may not list servers. */
class ServerInventoryDenied extends Data.TaggedError("Dokploy.ServerInventoryDenied")<
  Record<never, never>
> {}

/**
 * The servers `server.all` lists, or `undefined` when Dokploy refuses the
 * API key the `server.read` permission it asks (`R/server.ts` `all`).
 * Only Dokploy's own JSON denial of this procedure counts as one.
 */
const visibleServers = DokployServer.listServers({}).pipe(
  onlyDokployDenials("server.all"),
  query("server.all", Schema.Array(ServerApi.ServerRef), (failure) =>
    failure._tag === "Unauthorized" || failure._tag === "Forbidden"
      ? new ServerInventoryDenied()
      : undefined,
  ),
  Effect.map((servers): ReadonlyArray<ServerApi.ServerRef> | undefined => servers),
  Effect.catchTag("Dokploy.ServerInventoryDenied", () => Effect.undefined),
);

/**
 * Whether the Docker of `serverId`, the Dokploy server for `null`, has a
 * network by each name, as {@link NetworkApi.dockerHas} answers it. On a
 * remote server the listing counts only between two reads of its Swarm
 * node, else it fails with {@link NetworkReadUnframed}.
 */
const destinationHas = Effect.fn(function* (
  references: ReadonlyArray<NetworkReference>,
  serverId: string | null,
) {
  const names = references.map((reference) => reference.name);
  if (serverId === null) return yield* NetworkApi.dockerHas(names);
  const placement = yield* serverPlacement(serverId, undefined);
  const has = yield* DockerApi.bracketed(placement, NetworkApi.dockerHas(names, serverId));
  if (has === undefined) {
    return yield* new NetworkReadUnframed({
      networkName: references.map((reference) => reference.written).join(", "),
      serverId,
      nodeId: placement.nodeId,
    });
  }
  return has;
});

/**
 * Fail with {@link NetworkOnOtherServer} when a network in `references`
 * is shown absent from the Docker of `serverId`, the Dokploy server for
 * `null`, and is a Dokploy network on another server: the Dokploy server,
 * or a server `server.all` lists. Only a row there of the name whose
 * network Dokploy lists missing shows it absent. A name the destination's
 * Docker has passes, imported into Dokploy or not. So does a name the
 * listing does not name, which may be a network of a driver it never
 * lists, such as macvlan: it is left to Docker, which fails the deploy
 * when the workload's server has no network by it, as is a name Dokploy
 * has on no other server. `server.all` is read only when its answer can
 * refuse the workload. For a workload on the Dokploy server, Dokploy
 * refusing the API key that listing leaves the other servers unchecked.
 */
export const checkNetworkServers = Effect.fn(function* (
  workload: string,
  references: ReadonlyArray<NetworkReference>,
  serverId: string | null,
) {
  if (references.length === 0) return;
  const has = yield* destinationHas(references, serverId);
  const missing = references.filter((reference) => has.get(reference.name) === false);
  if (missing.length === 0) return;
  const refuseOn = Effect.fn(function* (other: string | null) {
    const rows = yield* NetworkApi.all(other ?? undefined);
    const found = missing.find((reference) =>
      rows.some((row) => row.name === reference.name && row.serverId === other),
    );
    if (found !== undefined) {
      return yield* new NetworkOnOtherServer({
        workload,
        networkName: found.written,
        serverId,
        networkServerId: other,
      });
    }
  });
  if (serverId !== null) yield* refuseOn(null);
  const servers = serverId === null ? yield* visibleServers : yield* ServerApi.all();
  for (const server of servers ?? []) {
    if (server.serverId !== serverId) yield* refuseOn(server.serverId);
  }
});
