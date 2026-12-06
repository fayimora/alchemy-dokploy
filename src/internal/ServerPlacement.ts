import { Data, Effect } from "effect";
import * as DockerApi from "../api/docker.ts";
import * as ServerApi from "../api/server.ts";

// Where a workload runs: the Dokploy host, or a remote server Dokploy
// reaches over SSH. A server is its own one-node Swarm, so every Docker
// read of a workload on it goes to that server, and the placement carries
// the server's node id, which tells it from another machine that took its
// address.

/**
 * The server a workload is declared on, or runs on, cannot take it: Dokploy
 * marks it inactive, it is a build server, it has no SSH key, its Swarm is
 * not exactly one ready and active manager node, or that node is not the
 * one recorded. Nothing was written.
 */
export class WorkloadServerUnusable extends Data.TaggedError("Dokploy.WorkloadServerUnusable")<{
  readonly serverId: string;
  readonly reason: UnusableReason;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} cannot run this workload: ${UNUSABLE[this.reason]}. Nothing was written.`;
  }
}

/** Why a server cannot take a workload. */
export type UnusableReason = "inactive" | "build" | "keyless" | "nodes" | "node-changed";

/** Why a server cannot take a workload, as a clause. */
export const UNUSABLE: Record<UnusableReason, string> = {
  inactive: "Dokploy marks it inactive",
  build: "it is a build server, and this provider deploys only to deploy servers",
  keyless: "it has no SSH key, so Dokploy cannot reach it",
  nodes: "its Swarm is not exactly one ready and active manager node",
  "node-changed":
    "its Swarm node is not the one recorded, so its address may now reach another machine",
};

/**
 * Fail with {@link WorkloadServerUnusable} unless the API key may see the
 * server, Dokploy marks it active, it is a deploy server and it has an SSH
 * key. `server.one` reads only Dokploy's database, so this answers while
 * Dokploy cannot reach the server.
 */
export const checkServerRow = Effect.fn(function* (serverId: string) {
  const row = yield* ServerApi.one(serverId);
  const reason =
    row.serverStatus !== "active"
      ? ("inactive" as const)
      : row.serverType !== "deploy"
        ? ("build" as const)
        : row.sshKeyId === null
          ? ("keyless" as const)
          : undefined;
  if (reason !== undefined) return yield* new WorkloadServerUnusable({ serverId, reason });
});

/** A placement on a remote server. */
export type ServerPlacement = Extract<DockerApi.Placement, { readonly _tag: "Server" }>;

/**
 * The placement of a workload on the server `serverId`, after checking that
 * the API key may see the server, that it can take workloads, and that its
 * Swarm is one ready and active manager node: `recorded` when a node id
 * was recorded for the workload. `cluster.getNodes` reads the server's
 * Docker over SSH and fails when it cannot reach it
 * (`remote/main/cluster.getNodes.cut-one.json`), so no answer is mistaken
 * for an empty Swarm.
 */
export const serverPlacement = Effect.fn(function* (
  serverId: string,
  recorded: string | undefined,
) {
  yield* checkServerRow(serverId);
  const nodes = yield* ServerApi.nodes(serverId);
  const [node] = nodes;
  if (
    nodes.length !== 1 ||
    node === undefined ||
    node.Spec.Role !== "manager" ||
    node.Spec.Availability !== "active" ||
    node.Status.State !== "ready"
  ) {
    return yield* new WorkloadServerUnusable({ serverId, reason: "nodes" });
  }
  if (recorded !== undefined && node.ID !== recorded) {
    return yield* new WorkloadServerUnusable({ serverId, reason: "node-changed" });
  }
  return DockerApi.onServer(serverId, node.ID) as ServerPlacement;
});
