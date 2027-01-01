# alchemy-dokploy documentation

## Dokploy version

This version of the provider supports Dokploy v0.32.3 only. The [table in the README](../README.md#status) lists the Dokploy release for each provider version. On another release, every write fails with [`UnsupportedDokployVersion`](reference/errors.md#credential-and-target-errors).

The live test suite passed on v0.32.3, and so did the tests on a real remote server. An upgrade of a stack from provider v0.1.1 on Dokploy v0.31.4 was tested to v0.32.1, not to v0.32.3: the new provider planned no change, and the containers kept running. The API probes that these pages cite, remote ones included, ran on v0.31.4.

## Upgrade to Dokploy v0.32.3

These steps are for a stack that you deployed with provider v0.1.1 on Dokploy v0.31.4. Each provider version refuses to write to the other's release, so upgrade the panel and the provider together. Keep your state: the new provider uses it as it is, and an unchanged stack plans no change.

### Before you upgrade the panel

Do these with provider v0.1.1:

- **Finish every create.** If a deploy of a [server](reference/resources/server.md#unconfirmed-creates) or a [schedule](reference/resources/schedule.md#writes) stopped in the middle of its create, deploy it again until the deploy succeeds. If a server's deploy keeps failing with `ServerCreateUnconfirmed`, no server holds the create's token: remove the declaration, deploy, declare the server again, and deploy. Do not upgrade with an unfinished create. Dokploy v0.32.0 drops the field that holds the token, and then nothing shows which row the create made.
- **Change cron expressions that v0.32.0 refuses.** Dokploy v0.32.0 no longer runs a schedule or backup whose expression names a value twice in one field, such as `*,5` or `0,7`. It also refuses to save fewer than five fields, such as `* *`. See the [rules for `cron`](reference/resources/schedule.md#props).
- **Check the days of a cron that restricts two day fields.** If one of the two uses a step such as `*/1`, v0.32.0 can run the expression on other days. An example is `0 0 */1 * 0`, which ran on Sundays and now runs every day. Write `*` for a field that you do not restrict.
- **Note where your backups are.** Dokploy v0.31.4 wrote [dumps](reference/resources/backup.md#folder) to `<database appName>/<prefix>/`, and v0.32.0 writes to `<prefix>/<database appName>/`. [Volume archives](reference/resources/volume-backup.md#folder) move the same way. Nothing moves the old files, and `listBackupFiles` does not list them. Copy them if you need them in the new folder.
- **Check that no new folder is another backup's old folder.** The two parts of the path change places, so a backup of database `orders` with prefix `billing` moves into the old folder of database `billing` with prefix `orders`. The provider compares only the new folders. A backup with retention, which you can set in the dashboard, can then delete the other's old files. If two folders match, copy the old files elsewhere before you upgrade.

### Upgrade

1. Upgrade the panel to v0.32.3.
2. Upgrade the provider to 0.2.
3. Run `pnpm exec alchemy plan`, read the plan, and deploy.

### After the upgrade

- **Servers and schedules.** Dokploy v0.32.0 removes their descriptions, which held the ownership marker. The id in state is now the only proof of ownership. `alchemy unsafe nuke` no longer finds [schedules](reference/resources/schedule.md#nuke).
- **Redis.** A Redis keeps its old start command until its next deploy. The provider accepts both commands.
- **Previews.** Applications from before the upgrade share their volumes with their previews. Turn on [isolated volumes](reference/preview-actions.md#your-data) before you deploy a preview of one.
- **Organizations.** Only the instance owner's API key can [create an organization](reference/resources/organization.md).
- **Remote Compose services.** Each deploy logs the remote server in to [every registry saved in the organization](reference/resources/compose.md#remote-servers).
- **Remote Compose directories.** Destroying a Compose on a remote server now leaves [its directory](reference/resources/compose.md#remote-destroy) there, without the files that the provider deployed.
- **Local monitoring.** Dokploy runs a new agent in place of the old service once someone sets up monitoring again. The [lookup](reference/resources/monitoring-configuration.md) no longer returns `port` or `containerRefreshRate`.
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
