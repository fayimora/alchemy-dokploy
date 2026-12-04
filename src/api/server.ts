import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Schema } from "effect";
import { mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";

// `server.all` nests each server's metrics configuration, whose token is a
// secret (`deps-a/server/server.all.json`), and `server.create`,
// `server.update` and `server.remove` answer the row with it
// (`server.create.json`). Every schema here lists only the columns the
// provider reads, so the token, the setup `command` and the nested SSH key
// are dropped. `server.one` is never called.

/** No server with this id exists in the caller's organization. */
export class ServerNotFound extends Data.TaggedError("Dokploy.ServerNotFound")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy has no server ${this.serverId} in this organization.`;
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
});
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
 * Every server of the caller's organization, newest first. `server.all`
 * filters by the active organization (`R/server.ts` `all`), so a server of
 * another organization is never listed. A listing has no 404 to misread.
 */
export const rows = () =>
  Dokploy.server.listServers({}).pipe(query("server.all", Schema.Array(ServerRow)));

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
 * once, never retried.
 */
export const create = (input: Registration) =>
  Dokploy.server.createServer(input).pipe(
    mutation(
      "server.create",
      ServerRow,
      whenBadRequest(/^Input validation failed$/, () => new ServerInputRefused()),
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
 * server, then tries to remove its Vector agent over SSH and reports a
 * failure as a warning, deletes the server's deployment rows, and deletes the
 * row (`R/server.ts` `remove`, `server.remove.json`). Nothing else on the
 * host is removed. Sent once.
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

const Check = Schema.Struct({ enabled: Schema.Boolean });

/**
 * What `server.validate` reports about the host, decoded to the checks a
 * deploy server needs (`setup/server-validate.ts`). The Traefik check only
 * finds an image under the name `dokploy-traefik`; it does not show that a
 * container runs.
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
