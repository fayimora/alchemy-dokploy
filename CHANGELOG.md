# Changelog

## v0.2.0

alchemy-dokploy 0.2.0 supports Dokploy v0.32.3. Version 0.1 supported Dokploy v0.31.4. The release also adds three resources, managed application mounts, previews, and actions that read runtime logs.

### Upgrade the panel and the provider together

Each provider version supports one Dokploy release and refuses every write to another one. Follow [Upgrade to Dokploy v0.32.3](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/README.md#upgrade-to-dokploy-v0323) in order, because some steps come before the panel's upgrade. Keep your state.

If you cannot upgrade Dokploy yet, pin the provider to `alchemy-dokploy@~0.1.0`.

The peer dependencies changed too:

```sh
pnpm add alchemy-dokploy@0.2.0 alchemy@2.0.0-beta.88 effect@~4.2.0 @effect/platform-node@~4.2.0
```

### Breaking changes

- The error `UntestedDokployVersion` is now `UnsupportedDokployVersion`. `DOKPLOY_ALLOW_UNTESTED_VERSION=1` still allows writes to a newer release, and no longer allows an older one.
- The provider refuses cron expressions that Dokploy no longer runs: fewer than five fields, or a value named twice in one field, such as `*,5`. See the [rules for `cron`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/schedule.md#props).
- Dokploy writes new backups to `<prefix>/<appName>/`. Dokploy v0.31.4 wrote them to `<appName>/<prefix>/`. Nothing moves the old files, and `listBackupFiles` does not list them.
- Dokploy no longer stores a description for servers and schedules, so the id in state is the only proof of ownership. `alchemy unsafe nuke` no longer finds schedules. It refuses a database or Compose that holds one.
- The `MonitoringConfiguration` lookup no longer returns `port` or `containerRefreshRate`.
- The errors `ServerMarkerBlocked` and `ScheduleNukeRemoteRefused` are gone.
- Only the API key of the instance owner can create an `Organization`.

### New resources

- [`Redirect`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/redirect.md) redirects an application's requests by a regular expression.
- [`BasicAuth`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/basic-auth.md) asks for a username and password before requests reach an application.
- [`LibSQL`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/libsql.md) runs a LibSQL database on the Dokploy server. It has [fewer options](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/limitations.md#libsql) than the other databases.

`Redirect` and `BasicAuth` do not support applications on a remote server.

### New actions

Call these from a script. A deploy never calls them.

- [`deployPreview`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/preview-actions.md) deploys a branch or an image tag of an application as a preview.
- [`readApplicationLogs` and `readComposeLogs`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/runtime-logs.md) read the recent logs of a workload.

### New options

- `Application` takes [`mounts`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/application.md#mounts) for named volumes and managed files.
- The Docker `source` of an `Application` takes [`deployment: "external"`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/application-sources.md#images-deployed-by-ci), which leaves the Docker image and the deploys to CI.
- `Postgres` runs [pgvector, PostGIS, and TimescaleDB images](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/postgres.md#extension-images).
- `Schedule` runs jobs in the container of a database.
- `Backup` and `VolumeBackup` take a [`prefix`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/backup.md#folder) for their folder. `databaseRevision` is now optional for every `Backup`.
- `ApiKey` takes [`access`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/api-key.md#access) to limit what the key may do and reach.
- `Notification` takes [`projectIds`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/notification.md#projects) to limit it to chosen projects.
- `VaultProvider` supports 1Password.
- A database password can be the `text` of an [`Alchemy.Random`](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/postgres.md#a-generated-password), and a `Service` can bind to that database.

### Security fixes

- A `TelemetryProvider` write whose answer is lost no longer hides which credentials Dokploy may hold. The provider refuses a later write that could send a stored credential to another address.
- Telemetry settings that someone typed in the dashboard no longer appear in span values.
- Before a deploy to a remote server, `Compose` refuses saved registries whose address is local or invalid. Dokploy logs the remote server in to every saved registry, and such an address can reach another host there.

### Other fixes

- A destroy no longer fails with `RequestFailed` when an application or Compose is deleted while the provider reads it. This could happen when one destroy removed a `Certificate` and an `Application` at the same time.

[Changes since v0.1.1](https://github.com/fayimora/alchemy-dokploy/compare/v0.1.1...v0.2.0)

---

## v0.1.1

The README and the getting started guide now install the package from npm instead of a clone of the repository.

[Changes since v0.1.0](https://github.com/fayimora/alchemy-dokploy/compare/v0.1.0...v0.1.1)

---

## v0.1.0

alchemy-dokploy 0.1.0 is the first release of the Dokploy provider for [Alchemy](https://alchemy.run) v2. You declare Dokploy projects, applications, databases, servers, and settings in TypeScript, and Alchemy deploys them.

### Install

Install the package with its peer dependencies:

```sh
pnpm add alchemy-dokploy alchemy@2.0.0-beta.87 effect @effect/platform-node
```

The [getting started tutorial](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/getting-started.md) deploys a first application.

### Resources

The provider manages the following Dokploy resources. A lookup reads a resource that you create in the dashboard.

- Projects: `Project`, `Environment`, `Tag`, and `ProjectTag`.
- Workloads: `Application`, `Service`, `Compose`, `Domain`, `Schedule`, and `Network`.
- Databases: `Postgres`, `MySQL`, `MariaDB`, `Mongo`, and `Redis`.
- Backups: `Backup`, `VolumeBackup`, and the `Destination` lookup.
- Servers: `Server`.
- Credentials and connections: `SshKey`, `Certificate`, `GiteaConnection`, `GitLabConnection`, `BitbucketConnection`, and the `Registry` and `GitHubConnection` lookups.
- Organization: `Organization`, `ApiKey`, `Member`, `OrganizationInvitation`, and `Notification`.
- Integrations and instance settings: `AiProvider`, `DnsProvider`, `VaultProvider`, `TelemetryProvider`, `InstanceMaintenancePolicy`, and the `AiProviderAllowlist`, `InstancePanelSettings`, `TraefikConfiguration`, and `MonitoringConfiguration` lookups.

The [resource index](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/resources/README.md) has a reference page for each resource.

### Adoption, database bindings, backups, and remote servers

The release also has these features:

- `adopt(true)` brings an existing project, environment, application, domain, database, tag, or member into a stack. See [Adopt existing resources](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/guides/adopt-existing-resources.md).
- `ConnectPostgres`, `ConnectMySQL`, `ConnectMongo`, and `ConnectRedis` give a `Service` program the connection URL of a database that the same stack creates. See [Connect a Service to a database](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/guides/connect-a-service-to-a-database.md).
- `runBackup`, `listBackupFiles`, and `runVolumeBackup` run a backup or list its files from a script. A deploy never calls them. See [Backup actions](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/backup-actions.md).
- `Server` registers a remote machine with Dokploy. A workload runs on that machine when it sets `serverId`. See [Deploy to a remote server](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/guides/deploy-to-a-remote-server.md).

### Read the limitations first

Read the [limitations](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/reference/limitations.md) before you manage a Dokploy instance that matters. Two of them affect most stacks:

- The state of a stack holds secrets in plain text unless the state store encrypts them. The secrets include env values, database passwords, and private keys. [Secrets in state](https://github.com/fayimora/alchemy-dokploy/blob/main/docs/explanation/secrets-in-state.md) explains why.
- Destroy keeps the data volume of a database and the named volumes of a Compose. Nothing in the provider removes them.

[Code at v0.1.0](https://github.com/fayimora/alchemy-dokploy/tree/v0.1.0)
