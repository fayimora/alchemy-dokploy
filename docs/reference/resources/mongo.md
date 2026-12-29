# `Dokploy.Mongo`

Mongo runs the official `mongo` image as one Swarm service, not as a replica set, on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md). It stores its data in a Docker volume on `/data/db`.

```ts
const db = yield* Dokploy.Mongo("Db", {
  environmentId: project.defaultEnvironmentId,
  image: "mongo:8.0.12",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
});
```

`Dokploy.Mongo` works as [`Dokploy.Postgres`](postgres.md) does, except for the differences on this page.

## Props

- There is no `databaseName`.
- `databaseUser` is the root user that the image creates in the `admin` database on its first start. It cannot change. A change fails with `DatabaseReplacementRefused`.
- `image` must be `mongo:<major>.<minor>.<patch>`, with an optional `-<variant>` suffix such as `-noble`, from Mongo 6.0 on. The lower bound exists because Dokploy changes passwords with `mongosh`.
- `image` is always required. Dokploy's own default, `mongo:15`, cannot be pulled.
- The provider refuses env keys that start with `MONGO_INITDB_`.
- The provider refuses `WIREDTIGER_CONFIG`. The storage engine reads it after Mongo's own settings. The key can put the journal outside the data volume, where an unclean stop loses the journal.
- If the running service has `WIREDTIGER_CONFIG`, the provider fails with `DatabaseDataOutsideVolume` before any write. This applies even when the row no longer holds the key.

## Attributes

The attributes are the same as for [`Dokploy.Postgres`](postgres.md#attributes), with `mongoId` in place of `postgresId`, `port` 27017, and no `databaseName`.

## Image changes

A release series is the first two numbers of the version, such as `7.0` or `8.0`.

- The image moves only up within its series and variant.
- Another series fails with `DatabaseImageChangeRefused` (reason `series`), because Mongo moves between series only one feature compatibility step at a time.

## Replica sets

- If `replicaSets` is on, the provider fails with `DatabaseUnsupported` (field `replicaSets`) before any write. This applies during adoption and if someone turned it on in the dashboard. The rule also applies on a remote server.
- The startup script of such a database creates the user from the row and carries the password in the container's arguments.
- The provider never creates a database with `replicaSets`.

## Password changes

A password change runs through Dokploy's `changePassword`. Dokploy uses `mongosh` in the container to log in as the user against the `admin` database. It uses the password from the row. Dokploy then stores the new password.

The answer to the call can be lost while Dokploy still holds the old password. The database may have taken the new password anyway, and a second attempt would then fail to log in. `DatabasePasswordUnconfirmed` and `DatabasePasswordChangeFailed` therefore tell you to check first which password the database accepts.

The shared [pending password change rules](postgres.md#password-changes) apply, but Mongo uses the current password to authenticate the retry. If the command fails while an earlier change is pending, the deploy fails with `DatabasePasswordUnsettled`. The error describes how to recover:

1. Find which password the database accepts.
2. Store that password in Dokploy with `mongo.update` and `databasePassword`.
3. Deploy again.

## Remote servers

The [shared remote server rules](postgres.md#remote-servers) apply to `serverId`. Dokploy changes the password in the container on the remote server. The same login and retry behavior applies if Dokploy loses the answer.

When clients connect through `externalPort` on the remote server, they authenticate against `admin` (`authSource=admin`). The host port forwards to port 27017 in the container.

## Destroy

The [shared destroy rules](postgres.md#destroy) apply to database backups, volume backups, and schedules.
