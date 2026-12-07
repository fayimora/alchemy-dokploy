import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Redacted, Schema } from "effect";
import * as DockerApi from "../api/docker.ts";
import * as NetworkApi from "../api/network.ts";
import { onlyDokployDenials, query } from "../api/operation.ts";
import * as ServerApi from "../api/server.ts";
import { NetworkReadUnframed } from "../Network.ts";
import type { ComposeModel } from "./ComposeFile.ts";
import type { EnvMap } from "./Env.ts";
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
  /** The network's name as the file writes it, before any interpolation. */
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
  /** The Docker name, with what the file interpolates filled in. */
  readonly name: string;
  /** The name as the file writes it; it holds no env value. */
  readonly written: string;
}

/** The networks Docker Compose keeps for itself or Dokploy's setup makes on every server. */
const EVERYWHERE = new Set(["dokploy-network", "bridge", "host", "none"]);

// What the deploy supplies beside the env, whose values are not known
// before it: what Dokploy writes into the project's `.env`
// (`P/utils/builders/compose.ts` `getCreateEnvFileCommand`), and `HOME`
// and `PATH`, which it passes to `docker compose` from its shell
// (`env -i PATH="$PATH" HOME="$HOME"`), where they win over the `.env`.
const RUNTIME_VARIABLES = new Set([
  "APP_NAME",
  "COMPOSE_PROJECT_NAME",
  "DOCKER_CONFIG",
  "COMPOSE_PREFIX",
  "HOME",
  "PATH",
]);

// `$$`, `${VAR}` with an optional `:-`, `-`, `:+`, `+`, `:?` or `?` part, and `$VAR`.
const VARIABLE =
  /\$(?:\$|\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+?])([^{}$]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A part of an interpolated text: its value, or a pattern of the values it may take at deploy. */
type Part = string | { readonly pattern: string };

const ANYTHING: Part = { pattern: "[^]*" };

const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `text` as Docker Compose interpolates it from `env`, in parts: a value
 * known before the deploy, or the pattern of the values it may take there.
 * A value is not known when no env is declared, so Dokploy keeps the live
 * one, or when the variable is one the deploy supplies, `env` does not set
 * it, or it must be set and is empty. `undefined` when the text uses a form
 * this does not read. The Compose props refuse an env value that holds
 * `${`.
 */
const interpolatedParts = (
  text: string,
  env: EnvMap | undefined,
): ReadonlyArray<Part> | undefined => {
  if (!text.includes("$")) return [text];
  if (text.replace(VARIABLE, "").includes("$")) return undefined;
  const parts: Array<Part> = [];
  let last = 0;
  for (const match of text.matchAll(VARIABLE)) {
    parts.push(text.slice(last, match.index));
    last = match.index + match[0].length;
    if (match[0] === "$$") {
      parts.push("$");
      continue;
    }
    const [, braced, operator, word = "", bare] = match;
    const name = braced ?? bare ?? "";
    const given = env !== undefined && Object.hasOwn(env, name) ? env[name] : undefined;
    const value =
      given === undefined ? undefined : Redacted.isRedacted(given) ? Redacted.value(given) : given;
    // A variable the env leaves out may come from the deploy's shell.
    if (RUNTIME_VARIABLES.has(name) || value === undefined) {
      // It gives the word or nothing, whatever its value.
      const alternate = operator === ":+" || operator === "+";
      parts.push(alternate ? { pattern: `(?:${escapePattern(word)})?` } : ANYTHING);
      continue;
    }
    switch (operator) {
      case ":-":
        parts.push(value === "" ? word : value);
        break;
      case ":+":
        parts.push(value === "" ? "" : word);
        break;
      case "+":
        parts.push(word);
        break;
      default:
        // `:?` fails the deploy for an empty variable.
        parts.push(operator === ":?" && value === "" ? ANYTHING : value);
    }
  }
  parts.push(text.slice(last));
  return parts;
};

/**
 * `text` as Docker Compose interpolates it from `env`, or `undefined` when
 * that is not known before the deploy (see {@link interpolatedParts}).
 */
const interpolate = (text: string, env: EnvMap | undefined): string | undefined => {
  if (env === undefined && text.includes("$")) return undefined;
  const parts = interpolatedParts(text, env);
  if (parts === undefined) return undefined;
  let result = "";
  for (const part of parts) {
    if (typeof part !== "string") return undefined;
    result += part;
  }
  return result;
};

/** Whether a name may be what `parts` give at deploy: any name for `undefined`. */
const mayBe = (parts: ReadonlyArray<Part> | undefined): ((name: string) => boolean) => {
  if (parts === undefined) return () => true;
  const body = parts
    .map((part) => (typeof part === "string" ? escapePattern(part) : part.pattern))
    .join("");
  const pattern = new RegExp(`^${body}$`);
  return (name) => pattern.test(name);
};

/**
 * A network's `external` as Docker Compose reads it, or `undefined` when that
 * is not known before the deploy. Compose casts a string, once
 * interpolated, to a boolean: `true`, `y`, `yes` or `on` is true and `false`, `n`,
 * `no` or `off` false, in any case, and anything else fails the deploy
 * (`compose-go` `loader/interpolate.go` `toBoolean`). The legacy
 * `external: { name }` is external.
 */
const externalFlag = (value: unknown, env: EnvMap | undefined): boolean | undefined => {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (isRecord(value)) return true;
  if (typeof value !== "string") return undefined;
  const text = interpolate(value, env)?.toLowerCase();
  if (text === undefined) return undefined;
  if (["true", "y", "yes", "on"].includes(text)) return true;
  if (["false", "n", "no", "off"].includes(text)) return false;
  return undefined;
};

/**
 * The keys of the top-level networks a service joins. One with no
 * `network_mode` and no networks, or an empty list of them, joins `default`
 * (`compose-go` `loader/normalize.go` `normalizeNetworks`).
 */
const joinedKeys = (service: Record<string, unknown>): ReadonlyArray<string> => {
  if ("network_mode" in service) return [];
  const { networks } = service;
  const keys = Array.isArray(networks)
    ? networks.filter((key): key is string => typeof key === "string")
    : isRecord(networks)
      ? Object.keys(networks)
      : [];
  return keys.length === 0 ? ["default"] : keys;
};

/**
 * The Docker networks the file joins that it does not make: the external
 * networks it declares at its top level (`name`, else the legacy
 * `external.name`, else the key), and each service's `network_mode` that
 * names a network the file does not make. A name the file interpolates
 * counts when its value is known from `env` (see {@link interpolate}); one
 * known only at deploy is left out, as are the networks every server has
 * and the modes `service:` and `container:`. So is a network whose
 * `external` is not known before the deploy.
 *
 * Compose makes the file's own networks before its containers, so a mode
 * that names one needs no network beforehand. It makes only the networks a
 * service joins, `default` included when a service joins it by default, and
 * drops the others (`compose-go` `types/project.go`
 * `WithoutUnnecessaryResources`), and none whose `external` is or may be
 * true. It names one by its `name`, else `<project>_<key>`, where the project
 * is the Compose's `appName`. A mode is not checked when it may be the name
 * of a network the file makes: each part of that name known only at
 * deploy, the project included, may be any value it can take there, and a
 * name in a form this does not read may be any name.
 */
export const networkReferences = (
  model: ComposeModel,
  env: EnvMap | undefined,
): ReadonlyArray<NetworkReference> => {
  const document = Redacted.value(model.document);
  const services = isRecord(document.services)
    ? Object.values(document.services).filter(isRecord)
    : [];
  const declared = isRecord(document.networks) ? document.networks : {};
  const joined = new Set(services.flatMap(joinedKeys));
  const written: Array<string> = [];
  // Whether a name may be that of a network the file makes, one test each.
  const made: Array<(name: string) => boolean> = [];
  for (const key of new Set([...Object.keys(declared), ...joined])) {
    const network = isRecord(declared[key]) ? declared[key] : {};
    const external = externalFlag(network.external, env);
    if (external === true) {
      const legacy = isRecord(network.external) ? network.external.name : undefined;
      const name = typeof network.name === "string" ? network.name : legacy;
      written.push(typeof name === "string" ? name : key);
    } else if (external === false && joined.has(key)) {
      const name =
        typeof network.name === "string"
          ? interpolatedParts(network.name, env)
          : [{ pattern: "[^]+" }, `_${key}`];
      made.push(mayBe(name));
    }
  }
  const modes: Array<string> = [];
  for (const service of services) {
    if (typeof service.network_mode !== "string") continue;
    const mode = service.network_mode;
    if (mode.startsWith("service:") || mode.startsWith("container:")) continue;
    modes.push(mode);
  }
  const references = new Map<string, NetworkReference>();
  const add = (text: string, skip: (name: string) => boolean) => {
    const name = interpolate(text, env);
    if (name === undefined || name === "" || EVERYWHERE.has(name) || references.has(name)) return;
    if (!skip(name)) references.set(name, { name, written: text });
  };
  for (const text of written) add(text, () => false);
  for (const text of modes) add(text, (name) => made.some((may) => may(name)));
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
const visibleServers = Dokploy.server.listServers({}).pipe(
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
