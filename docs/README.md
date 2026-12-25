# alchemy-dokploy documentation

## Dokploy versions

The provider accepts the ten releases from v0.31.4 through v0.31.13, and v0.32.0. A later release requires a separate review. The unit tests cover all of them. The live results cited in these pages are for v0.31.4.

- Starting with v0.31.5, only the instance owner can [create an organization](reference/resources/organization.md) on a self-hosted panel.
- Starting with v0.31.6, [remote Compose deploys](reference/resources/compose.md#remote-servers) use every registry saved in the organization.
- Starting with v0.31.8, Dokploy writes [database dumps](reference/resources/backup.md#folder) and [volume archives](reference/resources/volume-backup.md) under the prefix first. Old files stay where they are.
- On v0.31.9 and v0.31.10, the provider [generates SSH keys](reference/resources/ssh-key.md) in memory because Dokploy's generator fails.
- Starting with v0.31.13, Dokploy refuses to [delete an application](reference/resources/application.md#destroy) while it is being deployed, and [local monitoring](reference/resources/monitoring-configuration.md) runs as another service with other settings.
- Starting with v0.31.13, you can create a [pgvector, PostGIS, or TimescaleDB database](reference/resources/postgres.md#extension-images) on Postgres 18 or later. Postgres 17 and earlier work on every supported release.
- Starting with v0.32.0, a [notification](reference/resources/notification.md#projects) can be limited to projects, an [API key](reference/resources/api-key.md#access) can be limited in what it does, and a script can [deploy a preview](reference/preview-actions.md).

### Upgrade a panel to v0.32.0

Resources in state keep working after the upgrade. An unchanged stack plans no change. Check these points:

- **Cron expressions.** Dokploy v0.32.0 no longer runs a schedule or backup whose expression names a value twice in one field, such as `*,5` or `0,7`. Change such an expression before the upgrade. The provider refuses it on every release. See the [rules for `cron`](reference/resources/schedule.md#props).
- **Servers and schedules.** Dokploy v0.32.0 removes their descriptions, which held the ownership marker. The id in state is then the proof of ownership, so keep your state. Nuke finds no [schedules](reference/resources/schedule.md#nuke) on that release.
- **Unfinished creates.** If a deploy of a [server](reference/resources/server.md#unconfirmed-creates) or a [schedule](reference/resources/schedule.md#writes) stopped in the middle of its create, deploy it again before the upgrade.
- **API key.** The provider needs an API key with full access. Keys from before the upgrade have it.
- **Redis.** A Redis keeps its old start command until its next deploy. The provider accepts both commands.
- **Backups.** New dumps have [other file names](reference/resources/backup.md#files). Old dumps keep theirs, and `listBackupFiles` lists both.
- **Previews.** Applications from before the upgrade share their volumes with their previews. Turn on [isolated volumes](reference/preview-actions.md#your-data) before you deploy a preview of one.
- **Resource limit profiles.** The provider does not support them. See [Limitations](reference/limitations.md#applications).

## Tutorial

- [Getting started](getting-started.md) deploys a project and an application, changes the application, and removes both.

## Guides

Each guide covers one task.

- [Adopt existing resources](guides/adopt-existing-resources.md)
- [Recover after lost state](guides/recover-after-lost-state.md)
- [Deploy private images and Git sources](guides/deploy-private-images-and-git-sources.md)
- [Connect a Service to a database](guides/connect-a-service-to-a-database.md)
- [Back up a database](guides/back-up-a-database.md)
- [Deploy to a remote server](guides/deploy-to-a-remote-server.md)
- [Run `alchemy unsafe nuke` safely](guides/run-alchemy-nuke-safely.md)

## Reference

- [Resources](reference/resources/README.md) lists every resource, with one page for each.
- [Backup actions](reference/backup-actions.md) describes `runBackup`, `listBackupFiles`, and `runVolumeBackup`.
- [Preview action](reference/preview-actions.md) describes `deployPreview`.
- [Runtime logs](reference/runtime-logs.md) describes `readApplicationLogs` and `readComposeLogs`.
- [Errors](reference/errors.md) lists the error classes by resource.
- [Package exports](reference/package-exports.md) describes the three entry points.
- [Limitations](reference/limitations.md) lists what the provider does not do.

## Explanation

- [Ownership and adoption](explanation/ownership-and-adoption.md) explains how the provider knows which rows are a stack's.
- [Secrets in state](explanation/secrets-in-state.md) explains which secrets the state store holds, and why.
- [Deploys and lost answers](explanation/deploys-and-lost-answers.md) explains why the provider sends each write once, and what follows from that.
- [Remote servers](explanation/remote-servers.md) explains why the provider checks and refuses more on a remote server.

## Contributing

[CONTRIBUTING.md](../CONTRIBUTING.md) covers the tools, the test instance, and the test suites.
