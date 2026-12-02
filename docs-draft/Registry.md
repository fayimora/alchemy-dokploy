# README additions for `Dokploy.Registry`

## Resource section (after `Dokploy.Destination`)

### `Dokploy.Registry`

A container registry, created in the dashboard. The provider only reads it.

```ts
const registry = Dokploy.Registry.lookup({ registryId: "Abc123" });
```

- `Dokploy.Registry.lookup({ registryId })` reads a registry without managing it. Its attributes are `registryId`, `name`, `type`, `url` (a host or `host:port`, without a scheme), `username`, `imagePrefix` and `target`. `imagePrefix` is where Dokploy pushes images under the host; `null` means it pushes under the lowercased username. The password never reaches attributes. A registry that does not exist reads as not found.
- A registry cannot be declared as a managed resource; `Dokploy.Registry("Name", ...)` fails with `RegistryUnsupported` before anything is written. Dokploy keeps every registry login in the server's one Docker client: creating or changing a registry logs the whole server in to its host, and deleting one logs the whole server out of it, for every service on the server, including ones the stack cannot see.

## Status line and package exports

Add `Dokploy.Registry` next to `Dokploy.Destination` as a resource that can be looked up.

## Errors

Add `RegistryUnsupported` to the list, and `RegistryNotFound` from `src/api/registry.ts` to the exported API errors if lookups of a missing registry should be matchable by tag (the lookup itself returns nothing for one).

## Limitations

- Registries are read only: create, change and delete them in the dashboard. A Docker login on Dokploy is server-wide: after any login to a host, from a registry row, a registry test or an application's own credentials, every application on the server can pull from that host until something logs out.

## Exports for `src/index.ts`

```ts
export {
  Registry,
  RegistryUnsupported,
  type RegistryAttributes,
  type RegistryLookup,
} from "./Registry.ts";
export { RegistryNotFound } from "./api/registry.ts";
```

`src/Providers.ts`: add `Registry` to the collection and `RegistryProvider()` to the merged layers.

## Live test helpers

`test/live/Registry.test.ts` creates and removes its registry row itself, through `test/live/registry.ts`, and the provider's `Compose` deploys the registry. Nothing in `removeLeftovers` sweeps registry rows yet; a sweep of `alchemy-test-` registry names (`registry.all`, then `registry.remove`) belongs there as a backstop. `registry.create` and `registry.remove` are used by the live fixture only; `registry.one` is used by the provider.
