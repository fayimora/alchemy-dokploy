# `Dokploy.MySQL`

MySQL runs the official `mysql` image as a Swarm service and keeps its data in a Docker volume on `/var/lib/mysql`. The service runs on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md).

```ts
const db = yield* Dokploy.MySQL("Db", {
  environmentId: project.defaultEnvironmentId,
  image: "mysql:8.4.7",
  databaseName: "app",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
  rootPassword: yield* Config.Redacted("DB_ROOT_PASSWORD"),
  externalPort: 3307,
});
```

`Dokploy.MySQL` works as [`Dokploy.Postgres`](postgres.md) does, except for the differences on this page.

## Props

- `image` must be `mysql:<major>.<minor>.<patch>`, with an optional `-<variant>` suffix such as `-oracle`, from MySQL 8.0 on.
- The provider refuses `mysql:8.4` and `mysql:8`, because those tags move to new releases on their own.
- `databaseUser` has at most 32 characters and must not be `root`. For `root`, Dokploy creates no user and gives the container another env.
- `rootPassword` is required and follows the rules for `password`.
- The provider refuses env keys that start with `MYSQL_`, because the image reads them to set up the root account.
- `MYSQL_HOME` also names a directory whose `my.cnf` can choose another data directory. If the running service has `MYSQL_HOME`, the provider fails with `DatabaseDataOutsideVolume` before any write. This applies even when the row no longer holds the key.

## Attributes

The attributes are the same as for [`Dokploy.Postgres`](postgres.md#attributes), with `mysqlId` in place of `postgresId` and `port` 3306. Neither password reaches attributes, a lookup, or an error.

## What cannot change

- MySQL adds `rootPassword` to the shared [immutable props](postgres.md#what-cannot-change). A change of `rootPassword` fails the plan with `DatabaseReplacementRefused`, which names the field.
- Attributes do not record the root password. The provider compares the root password with the last props applied, in the plan and again right before the first write.
- The provider never changes the root password. Dokploy's own root password change alters only `root@'%'`. Dokploy's later password changes log in as root inside the container.
- Adopting a database whose row holds another root password fails with `DatabaseIdentityMismatch` (field `rootPassword`) before anything is written.

## Image changes

A release series is the first two numbers of the version, such as `8.4`, the long-term release, or `9.1`.

- The image moves only up within its series and variant. A move from `mysql:8.4.3` to `mysql:8.4.7` is an update with one deploy.
- A move to `mysql:9.1.0` or `mysql:8.0.40` fails with `DatabaseImageChangeRefused` (reason `series`).
- MySQL upgrades a data directory to a later series in place and cannot take the upgrade back.

## Password changes

A password change runs through Dokploy's `changePassword` for the user, never for root. Dokploy runs `ALTER USER` as root with the row's root password. The call does not need the user's old password, so the next deploy can send it again after a lost answer.

The shared [pending password change rules](postgres.md#password-changes) apply until the provider confirms the change.

## Startup

On its first start, MySQL initializes the data directory. Initialization can take 15 seconds or more after the task runs. A verified deploy does not mean that the server accepts connections yet.

## Remote servers

The [shared remote server rules](postgres.md#remote-servers) apply to `serverId`, including the checks before writes, deploys, and deletes. The Service binding and backup rules also apply.

On a remote server, Dokploy runs `changePassword` in the container as root with the row's root password. The provider changes only the user's password, not the root password. The service publishes `externalPort` on the remote server and forwards it to port 3306 in the container.

## Destroy

The [shared destroy rules](postgres.md#destroy) apply to database backups, volume backups, and schedules.
