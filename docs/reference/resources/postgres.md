# `Dokploy.Postgres`

Postgres runs the official `postgres` image, or a pgvector, PostGIS, or TimescaleDB image, as a Swarm service and keeps its data in a Docker volume. The service runs on the Dokploy server or on a remote server registered with [`Dokploy.Server`](server.md).

```ts
const db = yield* Dokploy.Postgres("Db", {
  environmentId: project.defaultEnvironmentId,
  name: "app-db", // defaults to a generated name
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
  externalPort: 5433, // null closes it; omitted leaves it alone
  env: { TZ: "UTC" },
  timeout: "10 minutes",
  settle: "10 seconds",
});
// Other services in the environment reach it at `${db.host}:${db.port}`.
```

## Props

### `image`

`image` takes these repositories. Write them as shown, without a registry such as `docker.io`.

| Repository | Tags | Examples |
|---|---|---|
| `postgres` | `<major>.<minor>`, with an optional `-<variant>` | `postgres:17.5-alpine` |
| `pgvector/pgvector` | `pg<major>` or `<version>-pg<major>`, with an optional `-<variant>` | `pgvector/pgvector:pg18`, `pgvector/pgvector:0.8.7-pg18-trixie` |
| `postgis/postgis` | `<major>-<version>`, with an optional `-<variant>` | `postgis/postgis:18-3.6`, `postgis/postgis:18-3.6-alpine` |
| `timescale/timescaledb` | `latest-pg<major>` or `<version>-pg<major>`, with an optional `-oss` | `timescale/timescaledb:latest-pg18`, `timescale/timescaledb:2.32.3-pg18-oss` |

- The provider refuses versions before Postgres 10. Their major version took two numbers, so a move from `9.5` to `9.6` would look like a minor update.
- For `postgres`, the provider refuses a tag without a minor version, such as `postgres:17`, and a digest.
- The provider refuses every other repository, such as `supabase/postgres` or `timescale/timescaledb-ha`. It also refuses the `-bitnami` tags of `timescale/timescaledb`, because those images keep their data on another path.

See [Extension images](#extension-images) for digests, the Dokploy release, and `CREATE EXTENSION`.

### Extension images

These rules apply to the pgvector, PostGIS, and TimescaleDB images.

- **The tag must name the Postgres major version.** Dokploy reads the major version from the tag when it creates the database, and chooses the [data path](#single-node-and-the-data-mount) from it. The provider refuses `pgvector/pgvector:latest`. It also refuses a digest without a tag, because Dokploy would mount the volume on the wrong path for Postgres 18.
- **Postgres 18 or later needs Dokploy v0.31.13 or later.** An earlier release mounts the volume on the wrong path for these images. The provider fails with `DokployReleaseRequired` before it sends the create. Postgres 17 and earlier work on every supported release. An existing database does not need the release: the provider checks its data mount before each deploy and adoption.
- **Run `CREATE EXTENSION` yourself.** The provider does not create or update an extension. Connect to the database and run, for example, `CREATE EXTENSION IF NOT EXISTS vector`. After you deploy a newer extension version, run `ALTER EXTENSION ... UPDATE` as that extension's documentation describes.
- **An existing `postgres` database cannot switch to one of these images.** See [Image changes](#image-changes). Declare a new database and move the data.

A digest after the tag is optional, and recommended:

```ts
image: "pgvector/pgvector:0.8.7-pg18@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11",
```

A publisher can rebuild any of these tags on another Postgres minor version or another Debian or Alpine release. A new operating system release can sort text differently, which breaks existing indexes on text columns. With a digest, a later deploy runs the same build.

**Copy the digest from the tag it follows.** Docker runs the build that the digest names and ignores the tag, while Dokploy and the provider read the Postgres major version from the tag. The provider asks no registry, so it cannot tell that the two disagree. With `pg18` and the digest of a Postgres 17 build, the database keeps its data outside the named volume, and the next deploy starts it empty. A wrong digest also gets past the variant and version checks in [Image changes](#image-changes). To look up a digest, run `docker buildx imagetools inspect pgvector/pgvector:0.8.7-pg18`.

The provider passes the whole reference to Dokploy unchanged.

### `password`

- `password` is 16 to 128 letters, digits, `_`, or `-`, and starts with a letter or digit. Dokploy puts the password in the container's env and in its own shell commands, so the provider refuses other characters.
- `password` must be `Redacted`, as `Config.Redacted`, `Redacted.make`, or the `text` of an `Alchemy.Random` gives it. See [A generated password](#a-generated-password).
- The provider reads a `Config` given as the prop once, where the database is declared. The database and every binding to it keep the `Redacted` value from that read. A plan that reads config from elsewhere therefore cannot change it.
- The provider refuses a plain string with `DatabaseInvalidProps` when the database is declared, even while other props wait on another resource. It refuses the string again in the plan. The plan would otherwise print the password, and state would record it as it is.
- The plain-string rule holds for every engine, and for `rootPassword` too.

### A generated password

`Alchemy.Random` makes a password once and keeps it in state, so every deploy uses the same one. `Dokploy.providers()` includes its provider.

```ts
const dbPassword = yield* Alchemy.Random("DbPassword");
const db = yield* Dokploy.Postgres("Db", {
  environmentId: project.defaultEnvironmentId,
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: dbPassword.text,
});
```

- Give `password` the `text` itself. A [Service binding](service.md#which-databases-a-binding-accepts) refuses a value made from it, for example with `Output.map`.
- The default of 32 bytes makes a password of 64 characters. Keep `bytes` from 8 to 64, so that the password has 16 to 128 characters.
- A change of `bytes` does not change the password. To rotate the password, rename the Random's logical id and deploy.
- State holds the only copy of the password. See [Recover after lost state](../../guides/recover-after-lost-state.md) before you deploy from new state.
- `rootPassword` on MySQL and MariaDB can come from a Random too. The root password cannot change, so a rename of that Random fails the plan.

### Other props

| Prop | Value |
|---|---|
| `databaseName`, `databaseUser` | A lowercase letter or `_`, then up to 62 lowercase letters, digits, or `_`. |
| `serverId` | The id of a remote server, as in `serverId: edge.serverId`. If omitted, the database runs on the Dokploy server. See [Remote servers](#remote-servers). |
| `externalPort` | A host port from 1 to 65535 on the machine that runs the database. The service forwards it to the engine's port in the container. Set it to `null` to close the port, or omit it to leave the port as Dokploy last set it. |
| `env` | Variables to add to the container. When you set `env`, the resource owns the whole env string. When you omit it, the provider leaves the live env unchanged. |
| `timeout` | Defaults to 10 minutes. The maximum is 1 hour. |
| `settle` | Defaults to 10 seconds. The maximum is 5 minutes. |

Invalid props fail with `DatabaseInvalidProps` before any write. The error names the field and never the value.

### Refused env keys

The provider refuses these keys and values:

- Keys that start with `POSTGRES_` or `PG`. The image reads them, and they could move the data directory or turn off password checks.
- Values with `${{...}}` references.
- `SHELLOPTS`, `BASHOPTS`, `BASH_ENV`, and `ENV`, for every engine.

The image's entrypoint is a shell script that assigns the passwords. Shell tracing turned on through those four keys would print the passwords to the container log. The provider refuses them in the props with `DatabaseInvalidProps`. It refuses them in the row and in the running service with `DatabaseUnsupported`.

## Attributes

| Attribute | Value |
|---|---|
| `postgresId` | The database's id. Other engines use their own id attribute. |
| `appName` | The Swarm service name. |
| `name`, `description` | The name and description on the row. |
| `environmentId`, `projectId` | The environment and project ids. |
| `serverId`, `nodeId` | The remote server and its verified Swarm node, for databases on a remote server. |
| `image`, `databaseName`, `databaseUser` | The image and database identity on the row. |
| `externalPort` | The published host port for a managed database. See [External port](#external-port) for when the provider keeps the last verified port. A lookup returns the port from the row. |
| `host`, `port` | The Swarm service name and container port. The Postgres container port is 5432. |
| `dataVolume` | `<appName>-data`. |
| `envRevision`, `passwordRevision` | Random values that change whenever the env or the password changes. They are not derived from the values. |
| `rollout` | The inputs that the last verified deploy ran. |
| `serviceId` | The current service id from Docker. |
| `rolloutPending` | Whether state records a deploy as due. |
| `neverDeployed` | Whether the provider created the database and no deploy may have run. |
| `markerValue`, `target` | The ownership marker and the Dokploy target. |
| `adopted`, `claimed` | Whether the database was adopted and whether the stack has claimed it. |

Neither the password nor the env reaches attributes, a lookup, or an error.

## Ownership

The ownership marker is the Swarm label `run.alchemy.owner`, as on a [`Dokploy.Application`](application.md#ownership), with the database's id.

- The provider reads the row again right before each write, before each deploy, and before destroy. The label must still have the value that state recorded. Otherwise the operation fails with `DatabaseOwnershipChanged`.
- After a crash between the create and the state write, the provider finds the database again in its environment by its name and its generated `appName`. Two matches fail with `DatabaseOwnershipAmbiguous`. See [Interrupted creates and adoptions](#interrupted-creates-and-adoptions) for remote servers.

## Adoption

To adopt an existing database, declare it by id:

`Dokploy.Postgres("Legacy", { environmentId, postgresId: "...", image, databaseName, databaseUser, password }).pipe(adopt(true))`.

The database must meet these conditions:

- It belongs to `environmentId`. Otherwise adoption fails with `DatabaseNotInEnvironment`.
- It belongs to the target's organization. Otherwise adoption fails with `DatabaseNotInOrganization`.
- Its database name and user are the declared ones. Otherwise adoption fails with `DatabaseIdentityMismatch`.
- The declared image is one that the database could move to.

Adoption also fails before any write in these cases:

| Error | Condition |
|---|---|
| `DatabaseAdoptionWouldDropEnvKeys` | `env` lacks keys that the live env has. The error names the keys and not the values. |
| `DatabaseManagedElsewhere` | Another resource in the stack records the database, or another declaration claimed it earlier in the same run. |
| `DatabaseOwnedElsewhere` | Another stack's label is on the database. |
| `DatabaseNotOnServer` | The database does not run on the server that `serverId` names, or on the Dokploy server when you omit `serverId`. |
| `DatabaseUnsupported` | The service or row has a setting listed under [What is refused](#what-is-refused). The error names the field. |
| `DatabaseServiceRollingOut` | The service is still updating, is paused, or has not finished rolling back. An older task may still publish another port. Run adoption again once the service settles. |

Adoption proceeds in these stages:

1. The first deploy writes only the label, reads it back, and deploys nothing.
2. The provider records the running service as the last deploy only if it matches what a deploy of the row would run. If the service has an update, that update must have completed. A task of the current version must run. Otherwise the next deploy deploys and verifies the service.
3. A later deploy applies the props.

The provider checks each write of the whole env on the read right before it. If someone added a key in the dashboard, the provider fails with `DatabaseAdoptionWouldDropEnvKeys` instead of dropping it.

When the password differs from the row, the provider uses `changePassword` for all engines except Redis. See [Password changes](#password-changes) and [Redis password changes](redis.md#password-changes). The provider records the password as declared only once the row holds it.

The provider never replaces an adopted database. `postgresId` cannot change once deployed. A change fails with `DatabaseIdChanged`.

## Writes

### Rollout

A deploy writes the config, then sends one deploy. The provider waits for Swarm to run the new task with the declared image, env, and data volume. The task must stay unchanged for `settle`.

- Every deploy is stop-first. Swarm stops the running task before it starts the new task, so the database is down for the restart.
- A verified deploy means that Swarm settled on the new spec. It does not prove that a client can log in or that the data survived. Only a query shows that.
- A deploy that fails is never sent again in the same run. The next deploy sends it again.
- A change to a name or description writes the row and restarts nothing.
- The provider records the image, the env, and the published port separately for the last successful deploy.

Dokploy keeps one deploy status per database. A deploy whose answer was lost may still be pulling the image and may finish after a later deploy. The provider checks for that case and for changes to the row:

1. Before its first write, the provider waits up to two minutes for an active deploy of the database to finish. If Dokploy still reports an active deploy, the provider fails with `DatabaseStillDeploying` and sends nothing.
2. Before the first deploy, the provider sets the row's rollback order to stop-first. Dokploy would otherwise use start-first to roll back a failed update. That order runs two Postgres processes on one data directory for a moment.
3. Before sending the deploy, the provider reads the row and service again and repeats the checks it ran before its first write. The row must still hold what the provider wrote, including the external port that a plain deploy would publish. Otherwise the deploy fails with `DatabaseConfigChanged`.
4. After the last service and task reads, the provider reads the row once more. Dokploy builds the service from the row it reads when the deploy starts. If the service name changed, the provider fails with `DatabaseAppNameChanged`. If the image, env, password, data mount, or port changed, it fails with `DatabaseConfigChanged`. If another deploy is active, it fails with `DatabaseStillDeploying`. The provider sends no deploy in any of these cases.

### Image changes

The image moves only up, within its repository, Postgres major version, and variant. A move from `postgres:17.5-alpine` to `postgres:17.6-alpine` is an update with one write and one deploy.

For an [extension image](#extension-images), the version that moves up is the extension's. You can also add, remove, or change the digest, and move between a tag with a version and one without, such as `pgvector/pgvector:0.8.7-pg18` and `pgvector/pgvector:pg18`.

These changes fail with `DatabaseImageChangeRefused` before any write:

| Reason | Change |
|---|---|
| `repository` | An image of another repository, such as `postgres` to `pgvector/pgvector` or back. The other image may lack an extension the database uses, or sort text differently. |
| `series` | A new major version. A new major version cannot start on the old data directory. |
| `variant` | Another image variant. |
| `downgrade` | A lower version. An older version may not read files that a newer version wrote. For an extension image, the provider compares the extension versions only when both tags state one. |
| `unparsed` | The database runs an image that `image` cannot name, such as a digest without a tag. |

- The rule holds before the first deploy succeeds too, because nothing proves that the volume is still empty.
- The provider compares the declared image with the image that the service runs. If that image is not available, it compares with the image that the last verified deploy ran.
- After a dashboard deploy of a missing tag, the row names an image that never ran. Declaring the running image repairs it.
- A tag is not a build. If the publisher rebuilds `postgres:17.5-alpine`, the next deploy that pulls the tag runs the new build. For example, the publisher can rebuild it on a new Alpine release. The provider cannot tell that the build changed.
- The tag of an extension image does not show the Postgres minor version. The provider therefore cannot detect a move to a lower one, for example through an older digest.

To move to a new major version:

1. Dump the data.
2. Declare a new database.
3. Restore the data there.

### Password changes

For Postgres, a password change runs in the database through Dokploy's `changePassword`. That call runs `ALTER USER` in the container and stores the new password on the row.

- The change runs after any deploy that the same run sends.
- The change goes ahead only while the row names the declared database and user, because Dokploy changes the account that the row names.
- The container's `POSTGRES_PASSWORD` matters only on the first start, so a password rotation restarts nothing.
- Postgres can retry the change because `psql` uses the container's socket, which needs no password.

For engines that use `changePassword`, the command takes effect outside the transaction that writes the row. If Dokploy never receives the exit status, the database may take the new password while the row keeps the old password.

- The provider records the change as pending in state before it sends the change. While a change is pending, the plan shows an update and the next deploy sends it again.
- The retry also runs if you declare the old password again or if the row already holds the declared password.
- To confirm the change, the provider checks that the row holds the declared password. Dokploy must also confirm success, or the row must have changed to the declared password. Without that confirmation, the provider fails with `DatabasePasswordUnconfirmed`. That includes a lost answer when the row already held the declared password.
- Dokploy can refuse the change at its permission check, at its input check, or because no container runs. If Dokploy refuses before it runs the command, the deploy fails with the refusal. The provider clears the pending change unless an earlier one was already pending.
- Only Dokploy's own JSON error for the procedure counts as a refusal. A 401 or 403 page from a proxy or gateway may arrive after the command ran. The change stays pending.

### External port

- The provider writes `externalPort` through Dokploy's `saveExternalPort`, which redeploys the service itself. The provider then waits for the new task as for any deploy.
- Dokploy refuses a port that another service already publishes on the machine that runs the database. That refusal fails with `DatabaseExternalPortInUse`.
- Before a deploy that does not call `saveExternalPort`, the service must publish the port that the row stores. The provider checks this before its first write and again before sending the deploy. If the service does not publish that port, the deploy fails with `DatabasePortUnpublished`.
- If Docker confirms the service is absent and the row stores a port, the provider uses `saveExternalPort` with that port. Dokploy checks that no other container publishes the port before it creates the service again. A conflict fails with `DatabaseExternalPortInUse` and sends no deploy. This also applies after a failed first image pull, because Dokploy stores the port before it deploys.
- With `externalPort: null`, the row can store no port while the service still publishes one. If no deploy is due, deploy and drift repair fail with `DatabasePortStillPublished`. The provider names the port and sends nothing. To close it, redeploy in the dashboard. Dokploy publishes only the port that the row stores.

A published port is a TCP publication of the engine's port. A UDP-only publication counts as no port. Deploy, drift repair, first adoption, and `read` report the service's published port, not the number on the row.

Dokploy answers when it updates the service, before the tasks settle. An older task may still publish the old port. These rules apply until the update or its rollback completes:

- While the update runs or is paused, `read` keeps the last verified port. A deploy or drift repair that sends no deploy also keeps that port.
- First adoption fails with `DatabaseServiceRollingOut` and writes nothing.

If the provider cannot verify the service or confirm its absence when observing a database, it cannot report the port. The `read` operation and the plan's port drift check fail with `DatabasePortUnknown`. A deploy, repair, or adoption can instead fail its service checks with `ServiceUnverifiable` or `ServiceOwnershipUnclear` before it writes.

### Remote servers

The remote server rules apply to all five engines. The [MySQL](mysql.md), [MariaDB](mariadb.md), [Mongo](mongo.md), and [Redis](redis.md) pages describe their differences.

The provider reads the server and its Swarm before create and before any deploy that writes, deploys the service, or changes the password. The remote server must meet these conditions:

- It is an active deploy server with an SSH key.
- Its Swarm has exactly one node. The node is a ready and active manager, and it holds the data volume.

If a condition fails, the deploy fails with `WorkloadServerUnusable` and writes nothing. An unreachable server fails the deploy as a failed read. An empty answer from that server does not establish that a service is missing.

The provider records the verified node as `nodeId`. It reads the server and node again right before every write and delete, and again after it verifies a deploy. Reads before writes, deploys, deletes, adoption label removal, and state writes also check the row's server.

The provider verifies deployment on the remote server:

1. The provider runs all checks on the final service and task reads before the deploy.
2. It reads the row, the server, and the node again right before sending the deploy.
3. It verifies the rollout using Docker reads from that server. The recorded node must answer before and after the Docker reads that verify the deploy.
4. If a pre-deploy check finds a different node, the deploy fails with `WorkloadServerUnusable` (reason `node-changed`). If the post-deploy check cannot verify the recorded node, see `DatabaseNodeUnverified` under [Destroy](#destroy).

Docker reads for the rollout, published port, and destroy go to the remote server. The service publishes `externalPort` there and forwards it to the engine's port in the container. Dokploy checks that the port is free on that server. `DatabaseExternalPortInUse` reports a conflict on that server, not on the Dokploy server. Dokploy changes the password in the container on the remote server. For Redis, the provider writes the new password and deploys instead.

The provider refuses a row on a different server than the declaration or state records. Adoption, destroy, `read`, and the plan of an unchanged declaration fail with `DatabaseNotOnServer`. A dashboard transfer between remote servers or between the Dokploy server and a remote server therefore fails before the provider sends anything.

A [`Dokploy.Service`](service.md#database-bindings) can bind a database on a remote server only when the Service runs on the same server. A [`Dokploy.Backup`](backup.md) of a database on a remote server dumps the database there.

The remote live test for each engine in `test/live/remote/` has run against a real remote server with Dokploy v0.31.4. The other checks follow the Dokploy v0.31.4 source and the probes of Postgres on a remote server. The tests for those checks use a fake.

#### Interrupted creates and adoptions

- Before sending a create, the provider records the server and the checked Swarm node in state. If the answer is lost, the provider recovers the database only on that server and records it with that node.
- If the server reports a different node during recovery, deploy or destroy fails with `WorkloadServerUnusable` (reason `node-changed`) and writes nothing.
- If the provider finds a database with the name of an interrupted create but no record of that create, it fails with `DatabaseCreateUnrecorded`. Nothing changes.
- Before writing an adoption label, the provider records the server and its verified node in state while the database is still unclaimed. If it cannot record the node first, adoption fails with `DatabaseRepairNeedsDeploy` (action `adopt`) and writes nothing.
- An adoption retry or a destroy that removes the label must check the same node. If the server reports another node, the operation fails with `WorkloadServerUnusable` (reason `node-changed`).

## Drift

- The plan compares the declared image with the row's image. A dashboard image change plans an update. The deploy restores the declared image within the same [image change rules](#image-changes).
- The plan does not compare the env or password with the row. It does not detect or log a dashboard change to either. To write either value again, change its declaration.
- A port changed or closed in the dashboard, or stored but not published, plans an update even when the declaration did not change.
- If you omit `externalPort`, a published port that differs from state also plans an update. That includes a port that the service no longer publishes. The update records the published port without deploying or opening a port when no deploy is due.
- When an omitted port changes or closes in the dashboard, the provider can record it without deploying once three conditions hold. The service must publish what the row stores. The update must finish. A task of the current service version must run. While the change is still rolling out, the deploy deploys the row and verifies the service.
- Drift repair cannot record a deploy as due before it writes the image, env, password, or port of an existing database. It fails with `DatabaseRepairNeedsDeploy` (action `repair`) and sends nothing. A deploy writes the change and verifies it.

### Missing service

When the provider confirms that the service is gone but the row remains, the plan shows an update. The deploy recreates the service on its existing volume and records the new service, never the old one. `read` reports no `serviceId` while the service is gone. It reports the new id after the service returns, even if the deploy answer was lost.

If the database may hold data, Docker must list the data volume where the database ran. On a remote server the provider reads the volume listing between two reads of the recorded node. An empty or unreadable listing does not establish that the volume exists.

Docker creates an empty named volume if a new service mounts a volume that does not exist. For example, a dashboard transfer can move the data, remove the source volume, then fail and point the row back to the source. The provider avoids deploying on an empty volume:

- Before planning any update, the provider checks the volume. The provider checks even when a prop change asks for the update or some props still wait on another resource.
- The deploy checks before its first write and again before it sends the deploy.
- If the listing does not confirm the volume, the provider fails with `DatabaseVolumeMissing` and deploys nothing. The error names the database, the volume, and the remote server or the Dokploy server.
- If the database never held data, create the empty volume by hand where the database runs.

An adopted database may hold data. So may a database whose first deploy may have run. The provider treats a server error or a lost answer as a deploy that may have run. It does the same for a 401 or 403 other than Dokploy's own JSON error.

Once the provider finds the database's service, the database may hold data even if the service disappears later. The deploy records that fact before checking the service, even for a stopped service that the provider refuses. The provider also records it if the check after a failed port publication finds the service. The `read` operation reports it too.

Only a database that this stack created and never deployed needs no existing volume. If the provider proves the first deploy made no service, it still treats the database as never deployed. That exception applies after one of these failures:

- Dokploy refuses permission with its own 401 or 403 JSON error for the procedure.
- Dokploy refuses the port.
- The image pull fails.

That exception requires three checks. The provider must confirm that the service was absent right before the send. The row must show that no deploy runs afterwards. Docker must confirm service absence again afterwards using the same checks as for any database.

## What is refused

Before a claim or a deploy of an existing service, the service must meet these conditions:

- It mounts `<appName>-data` at the path where the image keeps its data.
- It runs the placement that Dokploy will apply.

The provider fails with `DatabaseUnsupported` before any write for these settings:

- A mount or placement that differs from what Dokploy will apply. A deploy would start the database on an empty data directory.
- A command or args override.
- A mode, endpoint, or network override.
- More than one replica.
- A start-first update or rollback order.

### Single node and the data mount

Dokploy keeps the data in a local Docker volume on whichever node runs the task. On the Dokploy server, the provider fails with `DatabaseSingleNodeRequired` if Swarm does not have exactly one node or it cannot read the nodes. The provider fails before it creates or deploys the database. For remote placement checks, see [Remote servers](#remote-servers).

Starting with v0.31.5, Dokploy can add a temporary shared-memory mount at `/dev/shm`. The provider allows one such mount when its size matches the database's `shmSize`. The data volume must still match the database image.

Dokploy mounts the whole volume for every engine. A mount of only a subdirectory, Docker's `VolumeOptions.Subpath`, fails with `DatabaseDataOutsideVolume` (field `subpath`) before any label or config write. If the service mounts a subdirectory after the deploy, the deploy fails with `DatabaseDeployFailed` (reason `config-changed`).

The provider takes the data path from the Postgres major version in the image's tag, and never from the row:

- `/var/lib/postgresql/data` before version 18.
- `/var/lib/postgresql/<major>/docker` from version 18 on.

Dokploy chooses the path of the mount once, when it creates the database, and never changes it. If that path is not the one above, the provider fails with `DatabaseUnsupported` (field `mounts`) and deploys nothing. For example, a pgvector database on Postgres 18 that Dokploy v0.31.12 created has the wrong path.

The running service must also keep its data on that path. Any of these overrides fails with `DatabaseDataOutsideVolume`, which names the override:

- A `PGDATA` that points elsewhere.
- A write-ahead log directory set through `POSTGRES_INITDB_WALDIR`, or through `--waldir` in `POSTGRES_INITDB_ARGS`.
- Another entrypoint or other arguments.

The failure also applies when the row no longer holds the override. Dokploy writes the row, and the service takes the row only at the next deploy.

## Destroy

Destroy deletes a database that this stack created, with its Swarm service. It does so only when both of these conditions hold:

- The database's label is still the label that state recorded.
- A Swarm service of the database's name is its own, or no such service exists.

Dokploy builds a database service from the row it reads when its deploy begins. Before using that row for a delete, the provider waits up to two minutes for a running deploy to finish. The provider then runs the checks on a fresh read. If a deploy is still running then or right before the remove, destroy fails with `DatabaseStillDeploying`. It keeps state and sends nothing.

Dokploy removes the service that the row names when the remove runs. The provider checks `appName` on the first settled row and again right before the remove. If it differs from state, destroy fails with `DatabaseAppNameChanged` and reports both names. The provider sends nothing and keeps state.

Then the following applies:

- A fresh read decides whether the delete happened, also when the answer is lost or Dokploy returns an error that does not confirm refusal.
- On the Dokploy server, the provider waits up to a minute for the service to go. If the service stays, destroy fails with `DatabaseServiceLeft`, which names it.
- Dokploy keeps the data volume, `<appName>-data`, and so does the provider. Destroy notes the volume's name. To free the space, run `docker volume rm <appName>-data` on the Dokploy server once you no longer need the data.
- Destroy keeps an adopted database and removes only the label.
- If a dashboard move changes the database's environment or organization, destroy releases it from state and notes where it went. It sends no remove and writes no label. A write, deploy, or claim fails with `DatabaseNotInEnvironment` or `DatabaseNotInOrganization`.
- Destroy and nuke refuse, and delete nothing, while backups or volume backups still reference the database. Dokploy would delete them with the database. The error is `DatabaseHasDependents`, which names their ids. Redis has only volume backups.

### Destroy on a remote server

Dokploy removes the service over SSH and deletes the row even if that removal fails. The provider releases the database from state only after Docker confirms the service is gone between two reads of the recorded node.

If the provider cannot confirm absence within a minute, destroy fails with `DatabaseServiceRemovalUnconfirmed` and names the server, node, and service. State keeps the database. The next destroy checks again and sends no further remove.

`DatabaseNodeUnverified` names the server, node, and service when a node check fails:

| Phase | Meaning |
|---|---|
| `remove-not-sent` | Before the remove, the provider could not read the node or the server reported a different node. The provider did not send the remove and keeps the database in state. |
| `deploy-sent` | The provider sent and verified the deploy, but could not confirm the recorded node afterwards. If the server reports a different node, the reason is `node-changed`. State keeps the deploy as due. |

The data volume stays on the remote server. Once you no longer need the data, run `docker volume rm <appName>-data` on that server.

### A renamed service

The `read` operation, the plan, and the deploy before its first write also refuse a row whose `appName` differs from state. In these cases `DatabaseAppNameChanged` reports `withheld` as `read`. If the name changes after its writes, the error reports `withheld` as `record`. The provider never reports or records the renamed row as the original database.

The Dokploy v0.31.4 update keeps the stored `appName`. Only an edit outside that API can rename the row, and Dokploy cannot set it back. Recreate the database or adopt the row by id in a declaration of its own. The recorded service's data stays in the volume named `<appName>-data` for the original name.

## What cannot change

The image creates the database, the user, and the data directory on its first start, and never reads those settings again.

- A change of `databaseName`, `databaseUser`, or `environmentId` fails the plan with `DatabaseReplacementRefused`, which names the field. Nothing changes.
- The volume stays on the machine that ran the database. Moving to another machine would start the database with an empty volume. Changing `serverId` on a deployed database, or using a value the plan cannot yet resolve, fails with `DatabaseReplacementRefused` (reason `server`).
- The provider never replaces an existing database, because a replacement would start a new database with an empty volume.

To start over:

1. Remove the declaration.
2. Deploy.
3. Declare a new database.

### Missing database row

When an adopted database, or one declared by `postgresId`, is gone, the plan fails with `DatabaseReplacementRefused` (reason `gone`).

When a database that this stack created is gone, the provider makes it again under a new `appName`. The new database starts with a new, empty volume. The provider first checks that the old service is gone from the Dokploy server or from the recorded node of the remote server.

Dokploy deletes the row even when it cannot remove the service. In these cases the plan fails with `DatabaseServiceRemains`, names the old service and its volume, and creates nothing:

- The old service still runs.
- The remote server now reports a different node, or state records no node for it.
- The reads cannot confirm that the old service is gone.

Drift repair does not recreate the database on the Dokploy server or on a remote server. It fails with `DatabaseRepairNeedsDeploy` (action `create`), names the old service and volume, and sends nothing. If the database was adopted or declared by id, the error also says a deploy will not recreate it. Otherwise a deploy can recreate it once the provider confirms that the old service is gone.

Drift repair cannot record a create intent for a remote server, so it cannot create a database there. It fails with `DatabaseRepairNeedsDeploy`. When a missing database's remote server reports a different node than state records, drift repair fails with `DatabaseNodeChanged` instead.

## Lookup

`Dokploy.Postgres.lookup({ postgresId })` reads a database without managing it.

## Nuke

For `alchemy unsafe nuke`, `list` returns every Postgres database that an Alchemy stack created on the target. It finds them by their `created` label.

- `list` runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`.
- Nuke deletes databases before environments and projects, and keeps their volumes.
- Nuke deletes a database only once no managed `Dokploy.Service` remains on the target, because nuke orders only the Services that it listed.
- While a Service remains, nuke fails with `DatabaseServicesRemain`, which names the Services' application ids.
- When the Services cannot be read, nuke deletes nothing.
- Dokploy shows a key that is not an owner's or an admin's only the Services that the key was given. With such a key, nuke fails with `ReferenceInventoryIncomplete` and deletes no database.

Nuke lists databases on remote servers but never removes one, regardless of engine. Nuke reads no state, so it has no recorded Swarm node on which to check for the service. Another machine may now answer at the remote server's address.

If the database was on a remote server when nuke listed it or is on one now, nuke fails with `DatabaseNukeRefused` (reason `node-unrecorded`). That also applies if the database moved to another environment after listing or if its row is gone. The error names the database, its service, and the remote server. Nuke sends no remove and keeps the environment and project that hold the database.

Destroy the database from the stack that created it, or remove it in the dashboard.
