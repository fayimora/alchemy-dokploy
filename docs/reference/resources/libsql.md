# `Dokploy.LibSQL`

LibSQL runs `sqld` as one primary Swarm service on the Dokploy server and keeps its data in the Docker volume `<appName>-data` on `/var/lib/sqld`.

```ts
const db = yield* Dokploy.LibSQL("Database", {
  environmentId: project.defaultEnvironmentId,
  name: "app-db",
  databaseUser: "app",
  password: yield* Config.Redacted("LIBSQL_PASSWORD"),
});
```

This is a first release. It creates, deploys, reads, repairs drift, and removes a database, and it keeps the data volume on destroy. It follows [`Dokploy.Postgres`](postgres.md) where LibSQL allows, with the differences on this page.

## Props

| Prop | Notes |
|---|---|
| `environmentId` | Required. It cannot change. |
| `name` | Display name. Defaults to the generated app name base. |
| `description` | Left as it is in Dokploy when omitted. |
| `databaseUser` | Required. The user clients log in as over HTTP: a lowercase letter or `_`, then up to 62 lowercase letters, digits, or `_`. It cannot change. |
| `password` | Required, `Redacted`. 16 to 128 letters, digits, `_`, or `-`, starting with a letter or digit. It cannot change. |
| `enableNamespaces` | Default `false`. It cannot change after the create. |
| `timeout`, `settle` | As for [`Dokploy.Postgres`](postgres.md). |

A change of `databaseUser`, `password`, or `enableNamespaces` fails with `LibSQLChangeUnsupported` before any request. The provider cannot verify a LibSQL password change, so it never makes one. The password is a prop, so it sits in state as one: in plain text unless the stack encrypts its state.

### Not supported yet

These fail with `DatabaseInvalidProps` naming the field, before any request:

- `image` or `dockerImage`: Dokploy runs one fixed image for every LibSQL database (see below).
- `serverId`: the database runs on the Dokploy server only.
- `externalPort`, `externalGRPCPort`, `externalAdminPort`: no port is published.
- `env`: the env Dokploy builds for LibSQL cannot be verified.
- `libsqlId`: no adoption.
- `sqldNode`, `sqldPrimaryUrl`: primaries only, no replicas.

There is also no Service binding, no backup integration, and no start, stop, or rebuild.

## Image

Dokploy v0.31.4 runs `ghcr.io/tursodatabase/libsql-server:v0.24.32` for every LibSQL database, whatever image the row names. The row's `dockerImage` decides only what the deploy pulls. The provider writes that image to the row, so Dokploy pulls the image it runs, and verifies after each deploy that the service runs it.

Dokploy's `libsql.update` resets `dockerImage` and `enableNamespaces` to its defaults when an update leaves them out, as a dashboard edit may. Every update the provider sends carries both. When a run finds either changed, it writes both back and deploys.

## Create

Dokploy's `libsql.create` answers `true`, with no id and no app name. The provider finds the new row in its environment by its name and generated app name base, with no ownership label other than its own. A create whose answer is lost is found the same way, so it is never sent twice. If the environment lists no such row, the run fails with `LibSQLCreateUnconfirmed` and sends nothing more; the next run looks for the row before it creates another. Two matching rows fail with `DatabaseOwnershipAmbiguous`.

## Deploy and verification

A deploy is verified by the image, entrypoint, arguments, data mount, published ports, replica count, and owner label of the service. The env is not compared, since the env Dokploy builds for LibSQL is not known.

The provider refuses, before any write, a row or service it would not deploy over: a remote server, published ports, env, a stored command, replicas, Swarm overrides, a mount other than the data volume, a working directory other than the image's or the data directory, or another password than the declared one.

As for the other databases, a service that is gone is made again only while Docker lists the data volume; otherwise the run fails with `DatabaseVolumeMissing`.

## Attributes

| Attribute | Notes |
|---|---|
| `libsqlId`, `appName`, `name`, `description` | As Dokploy reports them. |
| `environmentId`, `projectId` | Where the database lives. |
| `databaseUser`, `enableNamespaces` | As created. |
| `image` | The image the row names. |
| `host`, `port`, `url` | The service name, `8080`, and `http://<appName>:8080` inside the Dokploy network. |
| `dataVolume` | `<appName>-data`. Destroy keeps it. |

No password or env value reaches the attributes.

## Destroy

Destroy removes the database and its service, and keeps the data volume. Remove the volume by hand when the data is no longer needed.

- It refuses with `DatabaseHasDependents` while backups or volume backups reference the database.
- A database another stack labels, or whose label changed, fails with `DatabaseOwnershipChanged` and is not removed.
- A database moved to another environment or organization is left alone.
