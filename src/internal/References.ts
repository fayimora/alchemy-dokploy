import { Data, Effect } from "effect";
import * as ApplicationApi from "../api/application.ts";
import * as ComposeApi from "../api/compose.ts";
import type { GitProviderType } from "../api/gitProvider.ts";
import * as ProjectApi from "../api/project.ts";
import * as ServerApi from "../api/server.ts";
import * as UserApi from "../api/user.ts";

/**
 * What uses the organization's rows could not be read, so nothing was
 * written. `role`: the API key is not an owner's or an admin's, and
 * Dokploy shows a member only the projects and services it was given.
 */
export class ReferenceInventoryIncomplete extends Data.TaggedError(
  "Dokploy.ReferenceInventoryIncomplete",
)<{
  readonly reason: "role";
}> {
  override get message() {
    return "Reading what uses this row needs an owner's or an admin's API key; Dokploy shows a member only what it was given. Nothing was written.";
  }
}

/** A row that uses another: an application, a Compose service or a server. */
export interface User {
  readonly kind: "application" | "compose" | "server";
  readonly id: string;
}

/** A domain of a service, with the service it routes to. */
export interface DomainUse extends ApplicationApi.DomainRef {
  readonly service: User;
}

/** The columns of every application, Compose service and server that name other rows. */
export interface Inventory {
  readonly applications: ReadonlyArray<ApplicationApi.ApplicationReferences>;
  readonly compose: ReadonlyArray<ComposeApi.ComposeReferences>;
  readonly servers: ReadonlyArray<ServerApi.ServerRef>;
}

// A service deleted after `project.all` listed it uses nothing.
const none = () => Effect.succeed(undefined);

/**
 * Fail with {@link ReferenceInventoryIncomplete} unless `user.get`, read
 * fresh, gives the API key an owner's or an admin's role: only then is a
 * list Dokploy answers every row of the organization.
 */
export const requireFullView = Effect.fn("Dokploy.References.role")(function* () {
  const membership = yield* UserApi.get();
  if (membership.role !== "owner" && membership.role !== "admin") {
    return yield* new ReferenceInventoryIncomplete({ reason: "role" });
  }
});

/**
 * Read what every application, Compose service and server of the
 * organization uses, fresh: {@link requireFullView}, then `project.all`, `application.one` and `compose.one` per
 * service, and `server.all`. One request per service.
 *
 * A reference a dashboard user adds after this read and before the caller
 * acts on it is not seen.
 */
export const readInventory = Effect.fn("Dokploy.References")(function* () {
  yield* requireFullView();
  const applications: Array<ApplicationApi.ApplicationReferences> = [];
  const compose: Array<ComposeApi.ComposeReferences> = [];
  for (const environment of yield* ProjectApi.serviceIds()) {
    for (const applicationId of environment.applications) {
      const row = yield* ApplicationApi.referencesOf(applicationId).pipe(
        Effect.catchTag("Dokploy.ApplicationNotFound", none),
      );
      if (row !== undefined) applications.push(row);
    }
    for (const composeId of environment.compose) {
      const row = yield* ComposeApi.referencesOf(composeId).pipe(
        Effect.catchTag("Dokploy.ComposeNotFound", none),
      );
      if (row !== undefined) compose.push(row);
    }
  }
  const servers = yield* ServerApi.all();
  return { applications, compose, servers } satisfies Inventory;
});

const services = (inventory: Inventory) => [
  ...inventory.applications.map((row) => ({
    row,
    user: { kind: "application" as const, id: row.applicationId },
  })),
  ...inventory.compose.map((row) => ({
    row,
    user: { kind: "compose" as const, id: row.composeId },
  })),
];

/** The services that clone with SSH key `sshKeyId`, and the servers that connect with it. */
export const sshKeyUsers = (inventory: Inventory, sshKeyId: string): ReadonlyArray<User> => [
  ...services(inventory)
    .filter(({ row }) => row.customGitSSHKeyId === sshKeyId)
    .map(({ user }) => user),
  ...inventory.servers
    .filter((server) => server.sshKeyId === sshKeyId)
    .map((server) => ({ kind: "server" as const, id: server.serverId })),
];

/** The applications that push to, build with or roll back from registry `registryId`. */
export const registryUsers = (inventory: Inventory, registryId: string): ReadonlyArray<User> =>
  inventory.applications
    .filter((row) =>
      [row.registryId, row.buildRegistryId, row.rollbackRegistryId].includes(registryId),
    )
    .map((row) => ({ kind: "application", id: row.applicationId }));

/** The services whose source is the `provider` connection with typed id `id`. */
export const gitConnectionUsers = (
  inventory: Inventory,
  provider: GitProviderType,
  id: string,
): ReadonlyArray<User> =>
  services(inventory)
    .filter(({ row }) => row[`${provider}Id`] === id)
    .map(({ user }) => user);

/** Every domain of every application and Compose service, with its service. */
export const domains = (inventory: Inventory): ReadonlyArray<DomainUse> =>
  services(inventory).flatMap(({ row, user }) =>
    row.domains.map((domain) => ({ ...domain, service: user })),
  );
