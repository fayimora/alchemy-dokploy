# Changelog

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
