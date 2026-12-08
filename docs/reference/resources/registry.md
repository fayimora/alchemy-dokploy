# `Dokploy.Registry`

A container registry, created in the dashboard. The provider only reads it.

```ts
const registry = Dokploy.Registry.lookup({ registryId: "Abc123" });
```

## Lookup

`Dokploy.Registry.lookup({ registryId })` reads a registry without managing it.

The attributes are `registryId`, `name`, `type`, `url`, `username`, `imagePrefix`, and `target`.

- `url` is a host or `host:port`, without a scheme.
- `imagePrefix` is where Dokploy pushes images under the host. `null` means that Dokploy pushes under the lowercased username.
- The password never reaches attributes.
- A registry that does not exist reads as not found.

## Why registries are read only

You cannot declare a registry as a managed resource. `Dokploy.Registry("Name", ...)` fails with `RegistryUnsupported` before anything is written.

Dokploy keeps every registry login in the server's one Docker client:

- Creating or changing a registry logs the whole server in to the registry's host.
- Deleting a registry logs the whole server out of that host.

Both effects apply to every service on the server, including services that the stack cannot see.
