import * as DokployNetwork from "@distilled.cloud/dokploy/network";
import { Data, Effect, Schema } from "effect";
import { mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";

/** No network row with this id exists in the caller's organization. */
export class NetworkNotFound extends Data.TaggedError("Dokploy.NetworkNotFound")<{
  readonly networkId: string;
}> {
  override get message() {
    return `Dokploy has no network ${this.networkId}.`;
  }
}

/** Docker on the network's server already has a network with this name. Nothing was created. */
export class NetworkNameTaken extends Data.TaggedError("Dokploy.NetworkNameTaken")<{
  readonly networkName: string;
  /** The remote server the create was sent to; absent for the Dokploy server. */
  readonly serverId?: string;
}> {
  override get message() {
    const where = this.serverId === undefined ? "the Dokploy server" : `server ${this.serverId}`;
    return `Docker on ${where} already has a network named ${this.networkName}, so none was created. Choose another name, or leave name out to have one generated.`;
  }
}

/** Containers are still attached to the network, so Docker refused to remove it. The row stays. */
export class NetworkInUse extends Data.TaggedError("Dokploy.NetworkInUse")<{
  readonly networkId: string;
}> {
  override get message() {
    return `Docker refused to remove Dokploy network ${this.networkId}: containers are still attached to it. Remove or detach them, such as the Compose services that use it, then destroy again.`;
  }
}

/** The row exists, but Docker on the row's server has no network with its name. */
export class DockerNetworkMissing extends Data.TaggedError("Dokploy.DockerNetworkMissing")<{
  readonly networkId: string;
}> {
  override get message() {
    return `Docker on the server of Dokploy network ${this.networkId} has no network by its name.`;
  }
}

/**
 * A network row: `network.create`, `network.one` and `network.all` answer
 * it (`docker/network.create.bridge.json`, `docker/network.one.bridge.json`,
 * `docker/network.all.json`). `dockerId` stays `null` after a create.
 */
export const NetworkRow = Schema.Struct({
  networkId: Schema.String,
  name: Schema.String,
  dockerId: Schema.NullOr(Schema.String),
  serverId: Schema.NullOr(Schema.String),
});
export type NetworkRow = typeof NetworkRow.Type;

/**
 * The Docker network, from `docker network inspect`
 * (`docker/network.inspect.bridge.json`). `Containers` holds the attached
 * containers by full id; their names are never shown. On an overlay
 * network it also holds Docker's own load balancer, keyed `lb-<network>`
 * and named `<network>-endpoint`
 * (`docker/network.inspect.overlay-compose.json`), and it is `null` while
 * no container on the server uses the network
 * (`docker/network.inspect.overlay.json`).
 */
export const DockerNetwork = Schema.Struct({
  Id: Schema.String,
  Name: Schema.String,
  Driver: Schema.String,
  Internal: Schema.Boolean,
  Attachable: Schema.Boolean,
  EnableIPv6: Schema.Boolean,
  Containers: Schema.NullOr(Schema.Record(Schema.String, Schema.Struct({ Name: Schema.String }))),
});
export type DockerNetwork = typeof DockerNetwork.Type;

// `network.one` and `network.inspect` answer a missing id, or one in
// another organization, with a 404 "Network not found"
// (`docker/network.one.after-remove.json`); `network.remove` throws the same
// from its lookup.
const missing = (networkId: string) =>
  whenNotFound(/^Network not found$/, () => new NetworkNotFound({ networkId }));

/**
 * Create the row and the Docker network on the Dokploy server, or with
 * `serverId` on that server, whose Docker Dokploy reaches over SSH
 * (`P/services/network.ts` `createDockerNetworkFromRow`). A name Docker
 * already has is a 400 that quotes Docker's 409, and no row is left
 * (`docker/network.create.duplicate.json`, `docker/network.create.reserved.json`).
 */
export const create = (input: {
  readonly name: string;
  readonly driver: "bridge" | "overlay";
  readonly internal: boolean;
  readonly attachable: boolean;
  readonly enableIPv6: boolean;
  readonly serverId?: string;
}) =>
  DokployNetwork.createNetwork(input).pipe(
    mutation(
      "network.create",
      NetworkRow,
      whenBadRequest(
        /^\(HTTP code 409\) .* already exists\b/,
        () =>
          new NetworkNameTaken({
            networkName: input.name,
            ...(input.serverId === undefined ? {} : { serverId: input.serverId }),
          }),
      ),
    ),
  );

export const one = (networkId: string) =>
  DokployNetwork.getNetwork({ networkId }).pipe(
    query("network.one", NetworkRow, missing(networkId)),
  );

/**
 * The organization's rows on the Dokploy server itself, with no remote
 * server, or with `serverId` the rows on that server. Dokploy lists the
 * rows of one placement at a time (`R/network.ts` `all`). It reads only
 * its database, so it answers while it cannot reach the server.
 */
export const all = (serverId?: string) =>
  DokployNetwork.listNetworks(serverId === undefined ? {} : { serverId }).pipe(
    query("network.all", Schema.Array(NetworkRow)),
  );

const ToSync = Schema.Struct({
  importable: Schema.Array(Schema.Struct({ name: Schema.String })),
  missing: Schema.Array(Schema.Struct({ networkId: Schema.String, name: Schema.String })),
});

/**
 * What Docker on `serverId`, or on the Dokploy server without one, has,
 * set against the rows there
 * (`docker/network.networksToSync.json`): `importable` names the bridge and
 * overlay networks that have no row, past the reserved names, and
 * `missing` the rows whose name Docker has no network by. Dokploy lists
 * the server's Docker networks over SSH and fails when it cannot, so an
 * answer is never an empty listing read as one (`P/services/network.ts`
 * `findNetworksToSync`). A Docker network by a name is listed in neither
 * only when a row there has that name.
 */
export const toSync = (serverId?: string) =>
  DokployNetwork.getNetworksToSync(serverId === undefined ? {} : { serverId }).pipe(
    query("network.networksToSync", ToSync),
  );

/**
 * Whether Docker on `serverId`, or on the Dokploy server without one, has
 * a network by each name of `names`, from {@link toSync} and the rows
 * there. `true`: a network with no row is importable, or a row there has
 * the name and is not listed missing. `false`: a row there has the name
 * and is listed missing, which Dokploy decides against every Docker
 * network there. `undefined`: neither, so Docker there has no bridge or
 * overlay network by the name, and may have one of another driver, such
 * as macvlan, that the listing never names.
 */
export const dockerHas = (names: ReadonlyArray<string>, serverId?: string) =>
  Effect.gen(function* () {
    const docker = yield* toSync(serverId);
    const rows = yield* all(serverId);
    const gone = new Set(docker.missing.map((entry) => entry.networkId));
    const present = new Set([
      ...docker.importable.map((entry) => entry.name),
      ...rows.filter((row) => !gone.has(row.networkId)).map((row) => row.name),
    ]);
    const absent = new Set(rows.filter((row) => gone.has(row.networkId)).map((row) => row.name));
    return new Map(
      names.map((name): [string, boolean | undefined] => [
        name,
        present.has(name) ? true : absent.has(name) ? false : undefined,
      ]),
    );
  });

/**
 * Inspect the Docker network that has the row's name. Docker's own 404
 * comes back as a 400 quoting it, in the form of the create's 409.
 */
export const inspect = (networkId: string) =>
  DokployNetwork.inspectNetwork({ networkId }).pipe(
    query(
      "network.inspect",
      DockerNetwork,
      missing(networkId),
      whenBadRequest(/^\(HTTP code 404\) /, () => new DockerNetworkMissing({ networkId })),
    ),
  );

/**
 * Remove the Docker network by the row's name, then the row
 * (`docker/network.remove.unused.json`). A network with containers attached
 * is a 400 and the row stays (`docker/network.remove.in-use.json`).
 */
export const remove = (networkId: string) =>
  DokployNetwork.deleteNetwork({ networkId }).pipe(
    mutation(
      "network.remove",
      Schema.Struct({ networkId: Schema.String }),
      missing(networkId),
      whenBadRequest(/ has active endpoints\b/, () => new NetworkInUse({ networkId })),
    ),
  );
