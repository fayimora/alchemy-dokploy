import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect } from "effect";
import * as RegistryApi from "./api/registry.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** A Dokploy registry, as a lookup reads it: where images are pushed, without the password. */
export interface RegistryAttributes {
  registryId: string;
  /** The name the dashboard shows. */
  name: string;
  /** Dokploy's registry type; `cloud` is the only one it accepts. */
  type: string;
  /** The registry's host or `host:port`, without a scheme. */
  url: string;
  username: string;
  /** Where pushes go under the host; `null` pushes under the lowercased username. */
  imagePrefix: string | null;
  /** The Dokploy instance and organization the registry lives in. */
  target: TargetStamp;
}

/** Find a registry by id. */
export type RegistryLookup = { readonly registryId: string };

export type Registry = Resource<
  "Dokploy.Registry",
  never,
  RegistryAttributes,
  never,
  Providers,
  RegistryLookup
>;

/**
 * A container registry, read without being managed. Only
 * `Dokploy.Registry.lookup({ registryId })` is offered: Dokploy keeps every
 * registry login in the server's one Docker client, so creating, changing
 * or deleting a registry logs the whole server in to or out of its host,
 * for services this provider cannot see. Create registries in the
 * dashboard.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const registry = Dokploy.Registry.lookup({ registryId: "Abc123" });
 * ```
 */
export const Registry = Resource<Registry>("Dokploy.Registry");

/** A registry was declared as a managed resource, which this provider does not offer. Nothing was written. */
export class RegistryUnsupported extends Data.TaggedError("Dokploy.RegistryUnsupported")<{
  readonly fqn: string;
}> {
  override get message() {
    return `${this.fqn} declares a Dokploy registry, which this provider only reads, so nothing was written. Create it in the dashboard and use Dokploy.Registry.lookup({ registryId }).`;
  }
}

/** The attributes of a registry row read on `target`. */
export const registryAttributes = (
  row: RegistryApi.RegistryRow,
  target: TargetStamp,
): RegistryAttributes => ({
  registryId: row.registryId,
  name: row.registryName,
  type: row.registryType,
  url: row.registryUrl,
  username: row.username,
  imagePrefix: row.imagePrefix,
  target,
});

export const RegistryProvider = () =>
  Provider.succeed(Registry, {
    lookup: Effect.fn(function* ({ registryId }) {
      const stamp = yield* (yield* Target).bind();
      const row = yield* RegistryApi.one(registryId).pipe(
        Effect.catchTag("Dokploy.RegistryNotFound", () => Effect.undefined),
      );
      return row === undefined ? undefined : registryAttributes(row, stamp);
    }),

    reconcile: ({ fqn }) => Effect.fail(new RegistryUnsupported({ fqn })),

    // Nothing is ever created, so there is nothing to delete.
    delete: () => Effect.void,
  });
