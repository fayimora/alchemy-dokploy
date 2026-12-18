import * as DokployRegistry from "@distilled.cloud/dokploy/registry";
import { Data, Schema } from "effect";
import { query, whenNotFound } from "./operation.ts";

// `registry.all` answers every row with its password in plain text
// (`deps-a/registry/registry.all.json`); `registry.one` leaves it out
// (`registry.one.json`). No schema here names it, so it is dropped while
// decoding. Registries are only read: a write logs the whole Dokploy server
// in to or out of the registry's host.

/** No registry with this id exists in the caller's organization. */
export class RegistryNotFound extends Data.TaggedError("Dokploy.RegistryNotFound")<{
  readonly registryId: string;
}> {
  override get message() {
    return `Dokploy has no registry ${this.registryId}.`;
  }
}

/** A registry row without its password. Fixtures: `registry.one.json`, `registry.all.json`. */
export const RegistryRow = Schema.Struct({
  registryId: Schema.String,
  registryName: Schema.String,
  /** Where pushes go under the host; `null` pushes under the lowercased username. */
  imagePrefix: Schema.NullOr(Schema.String),
  username: Schema.String,
  /** A host or `host:port`, without a scheme. */
  registryUrl: Schema.String,
  registryType: Schema.String,
  organizationId: Schema.String,
});
export type RegistryRow = typeof RegistryRow.Type;

/** Read a registry. A missing one is a 404 (`registry.one.after-remove.json`). */
export const one = (registryId: string) =>
  DokployRegistry.getRegistry({ registryId }).pipe(
    query(
      "registry.one",
      RegistryRow,
      whenNotFound(/^Registry not found$/, () => new RegistryNotFound({ registryId })),
    ),
  );

/** Every registry of the caller's organization, without passwords. */
export const all = () =>
  DokployRegistry.listRegistries({}).pipe(query("registry.all", Schema.Array(RegistryRow)));
