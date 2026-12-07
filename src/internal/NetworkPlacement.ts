import { Data, Effect, Redacted } from "effect";
import * as NetworkApi from "../api/network.ts";
import * as ServerApi from "../api/server.ts";
import type { ComposeModel } from "./ComposeFile.ts";

// A remote server is its own Docker, so a workload reaches a Docker
// network only on its own server: a name that Dokploy keeps for a network
// on another server either names nothing on the workload's server or
// another network there. A Compose file names the networks it joins as
// external networks. The rows of each server are compared before any
// write of the workload.

/**
 * The workload's file joins a network that Dokploy has on another server
 * and not on the workload's own. Nothing was written.
 */
export class NetworkOnOtherServer extends Data.TaggedError("Dokploy.NetworkOnOtherServer")<{
  /** The workload, such as `Compose web-1a2b3c`. */
  readonly workload: string;
  readonly networkName: string;
  /** The workload's server, `null` for the Dokploy server. */
  readonly serverId: string | null;
  /** The server of the network, `null` for the Dokploy server. */
  readonly networkServerId: string | null;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy server" : `server ${serverId}`;
    return `${this.workload} runs on ${place(this.serverId)}, but the Dokploy network ${this.networkName} it joins is on ${place(this.networkServerId)}. Each server is its own Docker, so a workload reaches only networks on its own server. Nothing was written. Declare the network with the workload's serverId, or leave serverId out of both for the Dokploy server.`;
  }
}

/** The networks Docker Compose keeps for itself or Dokploy's setup makes on every server. */
const EVERYWHERE = new Set(["dokploy-network", "bridge", "host", "none"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The Docker names of the external networks the file declares at its top
 * level: `name`, else the legacy `external.name`, else the key. Names
 * Docker Compose interpolates are known only at deploy and left out, as
 * are the networks every server has.
 */
export const externalNetworks = (model: ComposeModel): ReadonlyArray<string> => {
  const networks = Redacted.value(model.document).networks;
  if (!isRecord(networks)) return [];
  const names = new Set<string>();
  for (const [key, network] of Object.entries(networks)) {
    if (!isRecord(network)) continue;
    const { external } = network;
    if (external !== true && !isRecord(external)) continue;
    const named =
      isRecord(external) && typeof external.name === "string" ? external.name : undefined;
    const name = typeof network.name === "string" ? network.name : (named ?? key);
    if (name.includes("$") || EVERYWHERE.has(name)) continue;
    names.add(name);
  }
  return [...names];
};

/**
 * Fail with {@link NetworkOnOtherServer} when a network in `names` is no
 * Dokploy network on `serverId`, the Dokploy server for `null`, and is one
 * on another server: the Dokploy server, or a server `server.all` lists.
 * A name Dokploy has on no server is left to Docker, which fails the
 * deploy when the workload's server has no network by it. Every listing
 * reads only Dokploy's database.
 */
export const checkNetworkServers = Effect.fn(function* (
  workload: string,
  names: ReadonlyArray<string>,
  serverId: string | null,
) {
  if (names.length === 0) return;
  const own = new Set((yield* NetworkApi.all(serverId ?? undefined)).map((row) => row.name));
  const missing = names.filter((name) => !own.has(name));
  if (missing.length === 0) return;
  const others: Array<string | null> = serverId === null ? [] : [null];
  for (const server of yield* ServerApi.all()) {
    if (server.serverId !== serverId) others.push(server.serverId);
  }
  for (const other of others) {
    const rows = yield* NetworkApi.all(other ?? undefined);
    const found = rows.find((row) => missing.includes(row.name) && row.serverId === other);
    if (found !== undefined) {
      return yield* new NetworkOnOtherServer({
        workload,
        networkName: found.name,
        serverId,
        networkServerId: other,
      });
    }
  }
});
