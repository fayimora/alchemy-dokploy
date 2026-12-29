# `Dokploy.MariaDB`

MariaDB runs the official `mariadb` image as a Swarm service and keeps its data in a Docker volume on `/var/lib/mysql`. The service runs on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md).

```ts
const db = yield* Dokploy.MariaDB("Db", {
  environmentId: project.defaultEnvironmentId,
  image: "mariadb:11.4.5",
  databaseName: "app",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
  rootPassword: yield* Config.Redacted("DB_ROOT_PASSWORD"),
});
```

`Dokploy.MariaDB` works as [`Dokploy.MySQL`](mysql.md) does, except for the differences on this page. The shared behavior includes `rootPassword` and the password change.

## Props

- `image` must be `mariadb:<major>.<minor>.<patch>`, with an optional `-<variant>` suffix such as `-noble`, from MariaDB 10.6 on.
- The provider refuses older images for two reasons. Dokploy gives the container only the `MARIADB_` settings, which older images may not read. Dokploy changes passwords with the `mariadb` client, which older images may not ship.
- `image` is always required. Dokploy's own default, `mariadb:6`, cannot be pulled.
- The provider refuses floating tags such as `mariadb:11.4`.
- `databaseUser` must not be `root`, which the image refuses to create. MariaDB uses the shared limit of 63 characters, not MySQL's limit of 32.
- The provider refuses env keys that start with `MARIADB_` or `MYSQL_`, because the image reads both.
- `MARIADB_HOME` and `MYSQL_HOME` name a directory whose `my.cnf` can choose another data directory. If the running service has either key, the provider fails with `DatabaseDataOutsideVolume` before any write. This applies even when the row no longer holds the key.

## Attributes

The attributes are the same as for [`Dokploy.Postgres`](postgres.md#attributes), with `mariadbId` in place of `postgresId` and `port` 3306.

## Image changes

A release series is the first two numbers of the version, such as `10.11` or `11.4`.

- The image moves only up within its series and variant.
- A move from `mariadb:11.4.5` to `mariadb:11.8.2` fails with `DatabaseImageChangeRefused` (reason `series`).
- A later series upgrades the data directory, and MariaDB cannot take the upgrade back.

## Remote servers

The same [remote server rules as MySQL](mysql.md#remote-servers) apply to `serverId`. Dokploy uses the `mariadb` client in the container on the remote server. It logs in as root to change the user's password. The service publishes `externalPort` on the remote server and forwards it to port 3306 in the container.

## Destroy

The [shared destroy rules](postgres.md#destroy) apply to database backups, volume backups, and schedules.
