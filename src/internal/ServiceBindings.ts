import { isResolved } from "alchemy/Diff";
import type { ResourceBinding } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Redacted } from "effect";
import * as DatabaseApi from "../api/database.ts";
import * as DockerApi from "../api/docker.ts";
import { MONGO } from "../Mongo.ts";
import { MYSQL } from "../MySQL.ts";
import { POSTGRES } from "../Postgres.ts";
import { REDIS } from "../Redis.ts";
import {
  ConnectionRefused,
  connectionKey,
  serverSides,
  type ConnectEngine,
  type DatabaseBinding,
} from "./Connect.ts";
import { checkSupport, sameSecret, type AnyEngine } from "./DatabaseChecks.ts";
import type { EnvMap } from "./Env.ts";
import { serverPlacement } from "./ServerPlacement.ts";
import { ServiceEnvRefused } from "./ServiceHost.ts";
import { Target } from "./Target.ts";
import { markerLabel, workloadMarker } from "./WorkloadMarker.ts";

// The database bindings of a Service, as its provider receives them: named
// inputs of each bound database, checked and turned into one connection URL
// per binding. Nothing here keeps or reports a URL or a password.

/** Why a binding cannot reach the Service's process. */
export type ServiceBindingRefusal =
  | "field"
  | "unmanaged"
  | "published"
  | "revision"
  | "placement"
  | "moved"
  | "password"
  | "owner"
  | "unverified";

/** A database binding the Service cannot use. Names the env key and a field, never a value. */
export class ServiceBindingRefused extends Data.TaggedError("Dokploy.ServiceBindingRefused")<{
  readonly key: string;
  readonly reason: ServiceBindingRefusal;
  readonly field?: string;
}> {
  override get message() {
    const why = {
      field: `has no valid ${this.field} input`,
      unmanaged: "names a database this stack did not create, or whose create did not finish",
      published:
        "names a database that publishes a port. A binding connects over Dokploy's internal network only: remove externalPort",
      revision:
        "names a database whose declared password is not applied yet. Deploy the database, then the Service",
      placement:
        "names a database that does not run on the Service's server and Swarm node, on that server's default network only, or is gone. A Service reaches a database by its host name only on its own Swarm",
      owner: "names a database whose ownership label is not the one this stack wrote",
      unverified:
        "names a database whose Swarm service or default network Docker did not show for certain, so neither its ports nor its networks could be checked. Run again",
      moved:
        "names a database that is no longer in the environment and organization it was created in. Move it back, or deploy the database first",
      password:
        "names a database whose password was changed outside this stack, so the declared one would not log in. Deploy the database first, then the Service",
    }[this.reason];
    return `The Service binding ${this.key} ${why}. Nothing was written.`;
  }
}

const ENGINES: Record<ConnectEngine, AnyEngine> = {
  postgres: POSTGRES as unknown as AnyEngine,
  mysql: MYSQL as unknown as AnyEngine,
  mongo: MONGO as unknown as AnyEngine,
  redis: REDIS as unknown as AnyEngine,
};

/** A generated Docker service name, as Dokploy gives one to a database. */
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * The connection URL of one engine. Every part is encoded on its own, so a
 * reserved character in a user, password or database name stays inside it.
 */
export const connectionUrl = (
  engine: ConnectEngine,
  parts: {
    readonly host: string;
    readonly user?: string;
    readonly password: string;
    readonly database?: string;
  },
): Redacted.Redacted<string> => {
  const encode = encodeURIComponent;
  const password = encode(parts.password);
  switch (engine) {
    case "postgres":
      return Redacted.make(
        `postgresql://${encode(parts.user!)}:${password}@${parts.host}:5432/${encode(parts.database!)}`,
      );
    case "mysql":
      return Redacted.make(
        `mysql://${encode(parts.user!)}:${password}@${parts.host}:3306/${encode(parts.database!)}`,
      );
    case "mongo":
      return Redacted.make(
        `mongodb://${encode(parts.user!)}:${password}@${parts.host}:27017/?authSource=admin&directConnection=true`,
      );
    case "redis":
      return Redacted.make(`redis://default:${password}@${parts.host}:6379`);
  }
};

/** The checked binding, or why it cannot be used. */
const checkBinding = (data: Readonly<Record<string, unknown>>) => {
  const key = typeof data.key === "string" ? data.key : "(unnamed)";
  const refuse = (reason: ServiceBindingRefusal, field?: string) =>
    Effect.fail(
      new ServiceBindingRefused({ key, reason, ...(field === undefined ? {} : { field }) }),
    );
  const engine = data.engine as ConnectEngine;
  if (!Object.hasOwn(ENGINES, String(engine))) return refuse("field", "engine");
  if (!nonEmpty(data.alias) || data.key !== connectionKey(engine, data.alias)) {
    return refuse("field", "alias");
  }
  if (data.adopted !== false || data.claimed !== true) return refuse("unmanaged");
  if (!nonEmpty(data.databaseId)) return refuse("field", "databaseId");
  if (!nonEmpty(data.fqn)) return refuse("field", "fqn");
  if (data.externalPort !== null) return refuse("published");
  if (!nonEmpty(data.passwordRevision)) return refuse("revision");
  if (!Redacted.isRedacted(data.password) || !nonEmpty(Redacted.value(data.password))) {
    return refuse("field", "password");
  }
  if (typeof data.host !== "string" || !HOST.test(data.host)) return refuse("field", "host");
  if (data.port !== ENGINES[engine].port) return refuse("field", "port");
  // A database on the Dokploy server records neither.
  if (data.serverId !== undefined && data.serverId !== null && !nonEmpty(data.serverId)) {
    return refuse("field", "serverId");
  }
  if (data.nodeId !== undefined && !nonEmpty(data.nodeId)) return refuse("field", "nodeId");
  for (const field of ["databaseName", "databaseUser"] as const) {
    const needed = engine === "redis" ? false : field === "databaseUser" || engine !== "mongo";
    if (needed && !nonEmpty(data[field])) return refuse("field", field);
  }
  return Effect.succeed(data as unknown as DatabaseBinding);
};

/**
 * The env entries of the Service's bindings: one connection URL per
 * binding, by its key. Fails before anything is written when a binding is
 * malformed, names a database this stack did not create, publishes a port
 * or lacks an applied password, or when two bindings share a key.
 */
export const bindingEnv = Effect.fn(function* (bindings: ReadonlyArray<ResourceBinding<unknown>>) {
  const env: Record<string, Redacted.Redacted<string>> = {};
  for (const { data } of bindings) {
    const binding = yield* checkBinding((data ?? {}) as Readonly<Record<string, unknown>>);
    if (Object.hasOwn(env, binding.key)) {
      return yield* new ServiceEnvRefused({ key: binding.key, reason: "duplicate" });
    }
    env[binding.key] = connectionUrl(binding.engine, {
      host: binding.host,
      password: Redacted.value(binding.password),
      ...(binding.databaseUser === undefined ? {} : { user: binding.databaseUser }),
      ...(binding.databaseName === undefined ? {} : { database: binding.databaseName }),
    });
  }
  return env as EnvMap;
});

/**
 * Fail the plan when a binding's database runs on another server than the
 * Service, once the plan has resolved both, before any URL is made: a
 * database whose `serverId` is an output when the Service is declared, as
 * one added to a Service already deployed. A binding whose database server
 * the plan has not resolved is left to the deploy's check.
 */
export const refuseServerMismatch = Effect.fn(function* (
  bindings: unknown,
  serviceServerId: unknown,
) {
  for (const entry of Array.isArray(bindings) ? bindings : []) {
    const { sid, data } = (entry ?? {}) as Partial<ResourceBinding<unknown>>;
    const bound = (data ?? {}) as Readonly<Record<string, unknown>>;
    if (typeof sid !== "string" || !isResolved(bound.serverId)) continue;
    // A database on the Dokploy server records no server.
    const sides = serverSides(bound.serverId ?? undefined, serviceServerId);
    if (sides === undefined) continue;
    return yield* new ConnectionRefused({
      binding: /^Dokploy\.(Connect\w+)\(/.exec(sid)?.[1] ?? "Connect",
      alias: typeof bound.alias === "string" ? bound.alias : "",
      reason: "server",
      sides,
    });
  }
});

/** What a rollout used of one binding, none of it secret. */
export interface BoundRevision {
  readonly key: string;
  readonly databaseId: string;
  readonly passwordRevision: string;
}

/**
 * The database and password revision of each binding, by env key. A
 * rollout records them, so one whose password revision moved rolls out
 * again even when its URL reads the same as before.
 */
export const boundRevisions = (
  bindings: ReadonlyArray<ResourceBinding<unknown>>,
): ReadonlyArray<BoundRevision> =>
  bindings
    .map(({ data }) => {
      const { key, databaseId, passwordRevision } = (data ?? {}) as Record<string, unknown>;
      return {
        key: String(key),
        databaseId: String(databaseId),
        passwordRevision: String(passwordRevision),
      };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

/** Whether a rollout recorded with `recorded` used the same bindings as `bound`. */
export const sameBoundRevisions = (
  recorded: ReadonlyArray<BoundRevision> | undefined,
  bound: ReadonlyArray<BoundRevision>,
) => JSON.stringify(recorded ?? []) === JSON.stringify(bound);

/**
 * Check each bound database against Dokploy now: on the Service's target,
 * still in the environment and organization it was created in, holding
 * the declared password, on the Service's own server (`placement`, the
 * Dokploy server when local) as it recorded and as its row shows, under
 * the bound host name, and labelled as created by this stack; and its
 * running Swarm service publishing no port and joining that server's
 * default network only. On a server the database must record the node
 * the Service runs on, and its Docker reads sit between two reads of that
 * node, so a server that cannot be read fails the check rather than show
 * nothing. The Service checks before any write that Swarm has a single
 * node.
 */
export const checkBoundDatabases = Effect.fn(function* (
  bindings: ReadonlyArray<ResourceBinding<unknown>>,
  placement: DockerApi.Placement,
) {
  const target = yield* Target;
  const stack = (yield* Stack).name;
  const stage = yield* Stage;
  const serverId = placement._tag === "Server" ? placement.serverId : null;
  // On a server, a read of its one node, which must be the Service's.
  const nodeRead =
    placement._tag === "Server"
      ? Effect.asVoid(serverPlacement(placement.serverId, placement.nodeId))
      : Effect.void;
  let network: string | undefined;
  for (const { data } of bindings) {
    const binding = yield* checkBinding((data ?? {}) as Readonly<Record<string, unknown>>);
    yield* target.bind(binding.target);
    const engine = ENGINES[binding.engine];
    const refuse = (reason: ServiceBindingRefusal, field?: string) =>
      new ServiceBindingRefused({
        key: binding.key,
        reason,
        ...(field === undefined ? {} : { field }),
      });
    // A Service reaches a database by its host name only on its own
    // server's Swarm: the database must have recorded the same server and,
    // on a server, the node the Service runs on.
    if ((binding.serverId ?? null) !== serverId) return yield* refuse("placement");
    if (placement._tag === "Server" && binding.nodeId !== placement.nodeId) {
      return yield* refuse("placement");
    }
    const live = yield* DatabaseApi.one(binding.engine, binding.databaseId).pipe(
      Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.fail(refuse("placement"))),
    );
    if (live.serverId !== serverId) return yield* refuse("placement");
    yield* Effect.mapError(
      Effect.suspend(() => checkSupport(engine, live)),
      () => refuse("placement"),
    );
    if (
      live.environmentId !== binding.environmentId ||
      live.environment.project.organizationId !== binding.target.organizationId
    ) {
      return yield* refuse("moved");
    }
    // The declaration is the only source of the URL's password, so Dokploy
    // must hold the same one. Compared in memory, never shown.
    if (!sameSecret(live.databasePassword, binding.password)) return yield* refuse("password");
    if (live.externalPort !== null) return yield* refuse("published");
    if (live.appName !== binding.host) return yield* refuse("field", "host");
    const owner = { stack, stage, logicalId: binding.fqn };
    if (markerLabel(live.labelsSwarm) !== workloadMarker(owner, "created", binding.databaseId)) {
      return yield* refuse("owner");
    }
    // The row is what the next deploy writes, not what runs: a deploy that
    // failed after a row change leaves the old service running. On a
    // server, the node read before and after shows the reads in between
    // came from the Service's own machine, so what they show is judged,
    // failures included, only once the closing read agrees.
    yield* nodeRead;
    const observed = yield* Effect.exit(
      Effect.gen(function* () {
        const resolved = yield* DockerApi.resolveService(
          {
            applicationId: binding.databaseId,
            appName: live.appName,
            workload: binding.engine,
            neverDeployed: false,
          },
          placement,
        );
        if (resolved._tag === "Found" && resolved.service.ports.length === 0) {
          network ??= yield* DockerApi.defaultNetworkId(placement);
        }
        return resolved;
      }),
    );
    yield* nodeRead;
    if (observed._tag === "Failure") return yield* Effect.failCause(observed.cause);
    const resolved = observed.value;
    // Absence is concluded only when Docker proves it; a miss it cannot
    // prove, or a default network it does not show, says nothing either way.
    if (resolved._tag === "Unverifiable") return yield* refuse("unverified");
    if (resolved._tag === "Absent") return yield* refuse("placement");
    if (resolved.service.ports.length > 0) return yield* refuse("published");
    if (network === undefined) return yield* refuse("unverified");
    const { networks } = resolved.service;
    if (networks.length !== 1 || networks[0] !== network) return yield* refuse("placement");
  }
});
