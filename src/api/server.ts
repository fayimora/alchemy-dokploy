import * as Dokploy from "@distilled.cloud/dokploy";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { Data, Effect, Redacted, Schema, SchemaGetter } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { DeploymentRow } from "./deployment.ts";
import { IdsOf, mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";

// `server.all` nests each server's metrics configuration, whose token is a
// secret (`deps-a/server/server.all.json`), `server.create`,
// `server.update` and `server.remove` answer the row with it
// (`server.create.json`), and `server.one` answers the row with its SSH
// key and deployments (`server.one.json`). Every schema here lists only the
// columns the provider reads, so the token and the nested SSH key are
// dropped, and the setup `command` is kept only as whether it is set.

/** No server with this id exists in the caller's organization. */
export class ServerNotFound extends Data.TaggedError("Dokploy.ServerNotFound")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy has no server ${this.serverId} in this organization.`;
  }
}

/**
 * The API key cannot see this server: Dokploy shows a member of an
 * organization with a license only the servers it was given, and answers
 * the same refusal for a server of another organization (`R/server.ts`
 * `one`, `P/services/server.ts` `getAccessibleServerIds`). The server may
 * still exist.
 */
export class ServerAccessDenied extends Data.TaggedError("Dokploy.ServerAccessDenied")<{
  readonly serverId: string;
}> {
  override get message() {
    return `The API key cannot see Dokploy server ${this.serverId}, so it is not known whether it still exists. Nothing was changed. Use an owner's or an admin's API key, or give this member access to the server.`;
  }
}

/**
 * Dokploy refused the registration's fields before writing anything: a
 * field missing or of the wrong type (`server.create.missing-fields.json`).
 */
export class ServerInputRefused extends Data.TaggedError("Dokploy.ServerInputRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the server's fields, so nothing was written.";
  }
}

/**
 * Dokploy refused the create in one of its checks before the insert: the
 * owner's server limit is reached (`R/server.ts:107-112`), or no SSH key
 * has the id (`R/server.ts:113-116` through `assertSshKeyInOrganization`,
 * `R/server.ts:88-93`, and `P/services/ssh-key.ts:62-66`). Nothing was
 * written.
 */
export class ServerCreateRefused extends Data.TaggedError("Dokploy.ServerCreateRefused")<{
  readonly reason: "limit" | "sshKey";
}> {
  override get message() {
    return this.reason === "limit"
      ? "Dokploy refused the server: the organization's owner cannot register more servers. Nothing was written."
      : "Dokploy refused the server: it has no SSH key with the id sent. Nothing was written.";
  }
}

/**
 * `server.remove` refused: an application, Compose service or database
 * row is still on the server (`server.remove.with-application.json`).
 */
export class ServerHasServices extends Data.TaggedError("Dokploy.ServerHasServices")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy server ${this.serverId} still holds an application, Compose service or database, so it was not removed.`;
  }
}

/**
 * Dokploy could not open SSH to the server: no connection, or the key was
 * refused. `server.validate` answers either with a 400 that carries the
 * SSH error (`R/server.ts` `validate`, `setup/server-validate.ts`), whose
 * text is dropped.
 */
export class ServerUnreachable extends Data.TaggedError("Dokploy.ServerUnreachable")<{
  readonly serverId: string;
  readonly reason: "connection" | "authentication";
}> {
  override get message() {
    return this.reason === "connection"
      ? `Dokploy could not connect to server ${this.serverId} over SSH. Check the address, the port and the firewall between the Dokploy host and the server.`
      : `The server ${this.serverId} refused Dokploy's SSH key. Authorize the key's public half for the server's user.`;
  }
}

/**
 * Whether a custom setup command is saved. Dokploy's setup runs it instead
 * of its own script when it is not empty (`P/setup/server-setup.ts:318`).
 * Its text is not kept.
 */
const CommandSet = Schema.NullOr(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform(
      (value) => value !== null && value !== undefined && value !== "",
    ),
    encode: SchemaGetter.transform((set) => (set ? "set" : "")),
  }),
);

/** A server row with the columns the provider reads, from `server.all`, `server.create` or `server.update`. */
export const ServerRow = Schema.Struct({
  serverId: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  ipAddress: Schema.String,
  port: Schema.Number,
  username: Schema.String,
  sshKeyId: Schema.NullOr(Schema.String),
  serverType: Schema.String,
  serverStatus: Schema.String,
  enableDockerCleanup: Schema.Boolean,
  /** Whether a custom setup command is saved. */
  hasCustomCommand: CommandSet,
}).pipe(Schema.encodeKeys({ hasCustomCommand: "command" }));
export type ServerRow = typeof ServerRow.Type;

/** A server as `server.all` lists it: its id and the SSH key it connects with. */
export const ServerRef = Schema.Struct({
  serverId: Schema.String,
  sshKeyId: Schema.NullOr(Schema.String),
});
export type ServerRef = typeof ServerRef.Type;

/** Every server of the caller's organization, newest first, as ids and keys. */
export const all = () =>
  Dokploy.server.listServers({}).pipe(query("server.all", Schema.Array(ServerRef)));

/**
 * The servers of the caller's organization the API key may see, newest
 * first. `server.all` filters by the active organization and, for a member
 * of an organization with a license, by the servers the member was given
 * (`R/server.ts` `all`, `P/services/server.ts` `getAccessibleServerIds`),
 * so a server missing from it may still exist. A listing has no 404 to
 * misread.
 */
export const rows = () =>
  Dokploy.server.listServers({}).pipe(query("server.all", Schema.Array(ServerRow)));

/**
 * One server by id. Dokploy answers 404 only when no server has the id,
 * in any organization, and 401 when the server is another organization's
 * or the API key may not see it (`R/server.ts` `one`,
 * `P/services/server.ts` `findServerById`, `server.one.after-remove.json`).
 */
export const one = (serverId: string) =>
  Dokploy.server.getServer({ serverId }).pipe(
    query(
      "server.one",
      ServerRow,
      whenNotFound(/^Server not found$/, () => new ServerNotFound({ serverId })),
      (failure) =>
        failure._tag === "Unauthorized" &&
        /^You are not authorized to access this server$/.test(failure.message)
          ? new ServerAccessDenied({ serverId })
          : undefined,
    ),
  );

/** The registration fields `server.create` and `server.update` require. */
export interface Registration {
  readonly name: string;
  readonly description: string;
  readonly ipAddress: string;
  readonly port: number;
  readonly username: string;
  readonly sshKeyId: string;
  readonly serverType: "deploy";
  /** Dokploy stores `true` when it is left out, on create and update alike. */
  readonly enableDockerCleanup: boolean;
}

/**
 * Register a server. Dokploy inserts the row and never contacts the host
 * (`R/server.ts` `create`, `server.create.json`), and answers the row. Sent
 * once, never retried. Only the refusals of the checks before the insert
 * are typed (`R/server.ts:103-116`): the router answers any later error
 * as `Error creating the server`, which may come after the insert.
 */
export const create = (input: Registration) =>
  Dokploy.server.createServer(input).pipe(
    mutation(
      "server.create",
      ServerRow,
      whenBadRequest(/^Input validation failed$/, () => new ServerInputRefused()),
      whenBadRequest(
        /^You cannot create more servers$/,
        () => new ServerCreateRefused({ reason: "limit" }),
      ),
      whenNotFound(/^SSH Key not found$/, () => new ServerCreateRefused({ reason: "sshKey" })),
    ),
  );

/**
 * Write every registration field. A full write: a field left out fails
 * validation, except `enableDockerCleanup`, which becomes `true`
 * (`server.update.cleanup-omitted.json`), and `command`, which is kept and
 * never sent here. Never contacts the host. Sent once.
 */
export const update = (input: Registration & { readonly serverId: string }) =>
  Dokploy.server.updateServer(input).pipe(
    mutation(
      "server.update",
      ServerRow,
      whenNotFound(/^Server not found$/, () => new ServerNotFound({ serverId: input.serverId })),
    ),
  );

/**
 * Delete a registration. Dokploy refuses while a workload row is on the
 * server. Otherwise it removes its `dokploy-vector` and cAdvisor services
 * and its Vector directory from the host over SSH, whichever registration
 * of the host runs them, and reports a failure as a warning; deletes the
 * server's deployment rows; and deletes the row, which deletes the
 * server's certificate, network, sandbox and schedule rows with it
 * (`R/server.ts` `remove`, `P/setup/vector-setup.ts`, `server.remove.json`).
 * With SSH cut it answers once its SSH attempts time out, and the row is
 * gone (`remote/main/server.remove.ssh-cut.json`). Sent once.
 */
export const remove = (serverId: string) =>
  Dokploy.server.deleteServer({ serverId }).pipe(
    mutation(
      "server.remove",
      Schema.Unknown,
      whenNotFound(/^Server not found$/, () => new ServerNotFound({ serverId })),
      whenBadRequest(
        /^Server has active services, please delete them first$/,
        () => new ServerHasServices({ serverId }),
      ),
    ),
    Effect.asVoid,
  );

/** A workload row on a server, as `server.getServices` lists it. */
export const ServerService = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  name: Schema.String,
});
export type ServerService = typeof ServerService.Type;

// Every read of a server by id looks it up first and answers a missing one
// with a 404 "Server not found" (`P/services/server.ts` `findServerById`).
const serverMissing = (serverId: string) =>
  whenNotFound(/^Server not found$/, () => new ServerNotFound({ serverId }));

/**
 * The application, Compose and database rows on the server, of every
 * engine (`R/server.ts` `getServices`, `P/services/server.ts`
 * `getServicesByServerId`, `deps-a/server/server.getServices.json`).
 * Dokploy lists a member only the services it was given, so only an
 * owner's or an admin's list is complete.
 */
export const services = (serverId: string) =>
  Dokploy.server
    .getServerServices({ serverId })
    .pipe(query("server.getServices", Schema.Array(ServerService), serverMissing(serverId)));

const NetworkName = Schema.Struct({ networkId: Schema.String, name: Schema.String });

/** The ids and names of the network rows on the server (`R/network.ts` `all`). */
export const networks = (serverId: string) =>
  Dokploy.network.listNetworks({ serverId }).pipe(query("network.all", Schema.Array(NetworkName)));

/**
 * The ids of the server's own schedules, the scripts that run on the host.
 * Only an owner or an admin may list them (`R/schedule.ts` `list`).
 */
export const schedules = (serverId: string) =>
  Dokploy.schedule
    .listSchedules({ id: serverId, scheduleType: "server" })
    .pipe(query("schedule.list", IdsOf("scheduleId"), serverMissing(serverId)));

const STATUS_TAGS: Partial<Record<number, string>> = {
  400: "BadRequest",
  401: "Unauthorized",
  403: "Forbidden",
  404: "NotFound",
};

/**
 * The ids of the sandboxes on the server (`R/sandbox.ts` `list`). The SDK
 * has no sandbox operation, so the request is made here, as the SDK makes
 * its reads: a GET with the input as query parameters and the API key in
 * `x-api-key`. An answer other than 200 fails with its status's tag.
 */
export const sandboxes = (serverId: string) =>
  Effect.gen(function* () {
    const { apiKey, url } = yield* yield* Credentials;
    const response = yield* HttpClient.get(`${url}/api/sandbox.list`, {
      urlParams: { serverId },
      headers: { "x-api-key": Redacted.value(apiKey) },
      acceptJson: true,
    });
    if (response.status === 200) return yield* response.json;
    return yield* Effect.fail({
      _tag: STATUS_TAGS[response.status] ?? `Status${response.status}`,
      message: "",
    });
  }).pipe(query("sandbox.list", IdsOf("sandboxId")));

/** Dokploy's title for the deployment row of a setup (`P/setup/server-setup.ts`). */
export const SETUP_TITLE = "Setup Server";

/**
 * The server's setup rows, newest first. Each setup makes one, `running`
 * until the install script's SSH stream closes, then `done`, or `error`
 * when SSH failed; a script that failed halfway still reads `done`
 * (`remote/main/deployment.allByServer.*.json`, `server.setupLog.nosudo.json`).
 * Dokploy keeps a server's newest five rows.
 */
export const setupRows = (serverId: string) =>
  Dokploy.deployment.listDeploymentsByServer({ serverId }).pipe(
    query("deployment.allByServer", Schema.Array(DeploymentRow), serverMissing(serverId)),
    Effect.map((rows) => rows.filter((row) => row.title === SETUP_TITLE)),
  );

/**
 * Run Dokploy's install script on the host over SSH. The request stays
 * open until the script ends, about 51 s on a fresh cx23, and answers 200
 * with no body whatever the script did: `serverSetup` catches every error
 * and records it only in the setup row and its log
 * (`remote/main/server.setup.*.json`, `P/setup/server-setup.ts:48-119`).
 * A second run on a set-up host keeps Traefik running. Sent once.
 */
export const setup = (serverId: string) =>
  Dokploy.server
    .setupServer({ serverId })
    .pipe(mutation("server.setup", Schema.Unknown, serverMissing(serverId)), Effect.asVoid);

const Check = Schema.Struct({ enabled: Schema.Boolean });

/**
 * What `server.validate` reports about the host, decoded to the checks a
 * deploy server needs (`setup/server-validate.ts`). The Traefik check only
 * reads the image of a service or container named `dokploy-traefik`, so a
 * stopped one passes. The network check is a substring match on
 * `docker network ls`.
 */
export const ValidationReport = Schema.Struct({
  docker: Check,
  traefik: Check,
  isSwarmInstalled: Schema.Boolean,
  isDokployNetworkInstalled: Schema.Boolean,
  isMainDirectoryInstalled: Schema.Boolean,
});
export type ValidationReport = typeof ValidationReport.Type;

/**
 * Run Dokploy's check script on the host over SSH. A host that cannot be
 * reached or refuses the key answers a 400 with the SSH error; so does a
 * missing server, since the router wraps every error
 * (`server.validate.unreachable.json`, `server.validate.connection-refused.json`,
 * `server.validate.no-ssh-key.json`). It changes nothing on the host.
 */
export const validate = (serverId: string) =>
  Dokploy.server.validateServer({ serverId }).pipe(
    query(
      "server.validate",
      ValidationReport,
      whenBadRequest(
        /^SSH connection error: /,
        () => new ServerUnreachable({ serverId, reason: "connection" }),
      ),
      whenBadRequest(
        /^Authentication failed: /,
        () => new ServerUnreachable({ serverId, reason: "authentication" }),
      ),
      whenBadRequest(/^Server not found$/, () => new ServerNotFound({ serverId })),
    ),
  );

/** Traefik's container, as Dokploy's setup starts it (`P/setup/server-setup.ts`). */
export const TRAEFIK_CONTAINER = "dokploy-traefik";

const ContainerLine = Schema.Struct({ name: Schema.String, state: Schema.String });

/**
 * Whether the server runs a container named exactly `dokploy-traefik`.
 * `docker.getContainersByAppNameMatch` lists the server's `docker ps -a`
 * through `grep '^.*Name: <appName>'` over SSH, with each container's
 * state. It answers `[]` on any error, so `false` may also mean that
 * Docker could not be read (`R/docker.ts` `getContainersByAppNameMatch`,
 * `P/services/docker.ts`).
 */
export const traefikRunning = (serverId: string) =>
  Dokploy.docker.getDockerContainersByAppNameMatch({ appName: TRAEFIK_CONTAINER, serverId }).pipe(
    query("docker.getContainersByAppNameMatch", Schema.Array(ContainerLine)),
    Effect.map((lines) =>
      lines.some((line) => line.name === TRAEFIK_CONTAINER && line.state === "running"),
    ),
  );

/** A Swarm node as `cluster.getNodes` lists it, Docker's `/nodes` shape. */
export const ClusterNode = Schema.Struct({
  ID: Schema.String,
  Spec: Schema.Struct({ Role: Schema.String, Availability: Schema.String }),
  Status: Schema.Struct({ State: Schema.String }),
});
export type ClusterNode = typeof ClusterNode.Type;

/**
 * The nodes of the server's Swarm. Dokploy asks the server's Docker over
 * SSH and does not catch an error, so a failed connection fails the read
 * instead of answering an empty list (`R/cluster.ts` `getNodes`,
 * `utils/servers/remote-docker.ts`).
 */
export const nodes = (serverId: string) =>
  Dokploy.cluster
    .getClusterNodes({ serverId })
    .pipe(query("cluster.getNodes", Schema.Array(ClusterNode)));
