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

A change of `databaseUser`, `password`, or `enableNamespaces` fails with `LibSQLChangeUnsupported` before any write. The provider reads the row, its user and password included, and refuses a row whose user or password was changed in Dokploy before any write too, even when its service was deployed again from that row and so matches it: the user fails with `DatabaseIdentityMismatch`, the password with `LibSQLChangeUnsupported`. Either way nothing is written, and the error shows neither value. The provider cannot verify a LibSQL password change, so it never makes one. The password is a prop, so it sits in state as one: in plain text unless the stack encrypts its state.

### Not supported yet

These fail with `DatabaseInvalidProps` naming the field, before any request:

- `image` or `dockerImage`: Dokploy runs one fixed image for every LibSQL database (see below).
- `serverId`: the database runs on the Dokploy server only.
- `externalPort`, `externalGRPCPort`, `externalAdminPort`: no port is published.
- `env`: only the env Dokploy builds for a primary is verified (see below).
- `libsqlId`: no adoption.
- `sqldNode`, `sqldPrimaryUrl`: primaries only, no replicas.

There is also no Service binding, no backup integration, and no start, stop, or rebuild.

## Image

Dokploy v0.31.4 runs `ghcr.io/tursodatabase/libsql-server:v0.24.32` for every LibSQL database, whatever image the row names. The row's `dockerImage` decides only what the deploy pulls. The provider writes that image to the row, so Dokploy pulls the image it runs, and verifies after each deploy that the service runs it.

Dokploy's `libsql.update` resets `dockerImage` and `enableNamespaces` to its defaults when an update leaves them out, as a dashboard edit may. Every update the provider sends carries both. When a run finds either changed, it writes both back and deploys. A service that a dashboard deploy then started without namespaces is deployed again with them. State keeps the `enableNamespaces` set at the create throughout the repair, so a repair that fails part way is finished by the next run with the same declaration.

## Create

Dokploy's `libsql.create` answers `true`, with no id and no app name. The provider finds the new row in its environment by its name and generated app name base, with no ownership label other than its own. A create whose answer is lost is found the same way, so it is never sent twice. If the environment lists no such row, the run fails with `LibSQLCreateUnconfirmed` and sends nothing more; the next run looks for the row before it creates another. Two matching rows fail with `DatabaseOwnershipAmbiguous`.

## Deploy and verification

Dokploy v0.31.4 builds the service from the row:

- The entrypoint `/bin/sh -c` with `sqld --db-path iku.db --http-listen-addr 0.0.0.0:8080 --grpc-listen-addr 0.0.0.0:5001 --admin-listen-addr 0.0.0.0:5000`, and ` --enable-namespaces` appended when the row enables them.
- The env `SQLD_NODE=primary` and `SQLD_HTTP_AUTH=basic:<base64 of user:password>`.

A deploy is verified by the image, entrypoint, arguments, env, data mount, published ports, replica count, and owner label of the service.

Unlike the other engines' builders, Dokploy's LibSQL builder sends no `ForceUpdate`, so Docker sets it to 0 on every deploy, and a deploy that leaves the task template as it was starts no task. The provider therefore checks for the expected spec at `ForceUpdate` 0 and one running task that was not there before the deploy. If the service already ran the expected spec, the task it already ran is accepted instead, but only after Dokploy answered the deploy and only while no new task appears. A rolled-back or paused update, another `ForceUpdate`, three failed new tasks, or a service made again fails the deploy. A deploy whose answer was lost is never taken as this deploy's result. Each of these leaves the deploy pending for the next run. A service whose env lacks the auth, or carries another one, is deployed again. The env is compared redacted: neither the password nor the encoded auth reaches attributes, errors, or logs.

Every LibSQL task runs at `ForceUpdate` 0, so only the task list read before the deploy tells older tasks, failed ones included, apart from new ones. Dokploy answers an empty list whenever `docker service ps` fails. For an existing service, the provider reads the list up to three times, one second apart. If it stays empty, the run fails with `DatabaseServiceUnsupported` (reason `tasks-unlisted`) and sends no deploy. The next run tries again.

The provider refuses, before any write, a row or service it would not deploy over: a remote server, published ports, env, a stored command, replicas, Swarm overrides, a mount other than the data volume, a working directory other than the image's or the data directory, or another password than the declared one.

An existing service may run either `sqld` command line, with or without namespaces; one that runs any other fails with `DatabaseDataOutsideVolume` before any write.

As for the other databases, a service that is gone is made again only while Docker lists the data volume; otherwise the run fails with `DatabaseVolumeMissing`.

## A lost row

When the row of a database that was deployed is gone, a deploy and drift repair fail with `LibSQLRowLost` and create nothing: a new database would start on a new, empty volume. The old data volume is kept. Check the volume and any service of the old name by hand, then remove the declaration, or declare a database under another logical id and move the data into it. A database whose first deploy was never sent is made again, once its old service is shown gone.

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

- It refuses with `DatabaseHasDependents` while backups, volume backups, or schedules reference the database.
- A database another stack labels, or whose label changed, fails with `DatabaseOwnershipChanged` and is not removed.
- A database moved to another environment or organization is left alone.
