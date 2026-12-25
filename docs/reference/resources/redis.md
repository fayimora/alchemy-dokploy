# `Dokploy.Redis`

Redis runs the official `redis` image as a Swarm service and keeps its data in a Docker volume on `/data`. The service runs on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md).

```ts
const cache = yield* Dokploy.Redis("Cache", {
  environmentId: project.defaultEnvironmentId,
  image: "redis:7.4.7-alpine",
  password: yield* Config.Redacted("REDIS_PASSWORD"),
});
```

`Dokploy.Redis` works as [`Dokploy.Postgres`](postgres.md) does, except for the differences on this page.

## Props

- There is no `databaseName` or `databaseUser`. Clients log in as the default user with `password`.
- `image` must be `redis:<major>.<minor>.<patch>-alpine`.
- Other variants, the plain Debian tag among them, fail with `DatabaseInvalidProps` (field `image`) before any request. The rule applies at create, update, and adoption.
- The provider refuses the env key `REDIS_PASSWORD`, because Dokploy sets it.

### Why only Alpine images

Before v0.32.0, Dokploy starts Redis with `/bin/sh -c` and no `exec`. On Debian, the shell stays the parent process and takes Swarm's stop signal. Swarm then kills Redis before it writes its shutdown snapshot. A redeploy loses every write since the last snapshot. Dokploy v0.32.0 adds the `exec`, but a service that an earlier release started runs without it until its next deploy. The rule is therefore the same on every release.

The live test writes a key without saving, changes the password, and reads the key back. `redis:7.4.7-alpine` kept the key, and `redis:7.4.7` lost it.

### Stop grace period

Redis needs time to write that snapshot. If the row or running service has a stop grace period shorter than Docker's default of ten seconds, the provider refuses it before any write. It fails with `DatabaseUnsupported` (field `stopGracePeriodSwarm`). A large dataset may need longer than ten seconds, which the provider cannot check.

## Attributes

The attributes are the same as for [`Dokploy.Postgres`](postgres.md#attributes), with `redisId` in place of `postgresId`, `port` 6379, and no `databaseName` or `databaseUser`.

## Image changes

A release series is the major version.

- The image moves only up within its major version and variant.
- A move from `redis:7.4.7-alpine` to `redis:8.0.2-alpine` fails with `DatabaseImageChangeRefused` (reason `series`). An older Redis may not read the snapshot that a newer Redis wrote.

## Password changes

Dokploy starts Redis with `/bin/sh -c "redis-server --requirepass <password>"`, and from v0.32.0 on with `exec` before `redis-server`, so Redis reads the password only when it starts.

- A password change writes the password to the row and deploys. The deploy restarts Redis stop-first, so Redis is down for the restart.
- The provider never sends `changePassword`. Dokploy's `changePassword` for Redis changes the running process and the row, but not the task spec of the Swarm service. The arguments in that spec still carry the old password, so the next restart from the spec brings the old password back.
- When the write succeeds but its answer is lost, the next deploy uses the new password from the row. If the row still holds the old password, the provider writes the declared password before deploying.
- The password is in the service's arguments, so anyone who can inspect the Swarm service can read it. The provider keeps those arguments redacted in its own reads, errors, and logs.

## Command line

- Any stored `command` or `args` on the row replaces Dokploy's command line, even an empty argument list. It fails with `DatabaseUnsupported` (field `command` or `args`) before anything is written.
- The running service must use one of Dokploy's two command lines exactly, but it can use a different password than the next deploy. An upgrade to v0.32.0 changes nothing until the next deploy, which gives the service the command line with `exec`.
- Other arguments, such as `--dir` or `--dbfilename`, could keep the data off the volume. They fail with `DatabaseDataOutsideVolume` (field `args`) before anything is written.

Redis writes its snapshot in the directory where it starts. Dokploy sets no working directory during a deploy, so the service must start in the image's `/data` directory. If the service sets another working directory, the provider fails with `DatabaseDataOutsideVolume` (field `workingDir`) before any write. If the service starts elsewhere after a deploy, the deploy fails with `DatabaseDeployFailed` (reason `config-changed`).

The provider accepts a running password that the row no longer holds. You can therefore adopt a database whose password changed in the dashboard without a deploy. Its next deploy restarts it with the row's password.

The running password may be any one word that the shell reads as it is:

- Letters, digits, and `@ % ^ _ + = : , . -`.
- `#` and `~` after the first character.
- `-` anywhere but first.

A dashboard password such as `p.ss@word` is adopted this way. A new `password` prop still follows the stricter [rule for `Dokploy.Postgres`](postgres.md#password).

## Remote servers

The [shared remote server rules](postgres.md#remote-servers) apply to `serverId`. A password change writes the row and deploys on the remote server, which restarts Redis there. The provider checks the remote server and node before each write and deploy. If the row write succeeds but the deploy does not reach the remote server, the next deploy uses the new password from the row.

The image, stop grace period, and command line rules also apply on a remote server. The service publishes `externalPort` there and forwards it to port 6379 in the container.

## Destroy

Destroy refuses with `DatabaseHasDependents` while volume backups still reference the database. Dokploy keeps no database backups of Redis.
