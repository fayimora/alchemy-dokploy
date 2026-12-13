# alchemy-dokploy documentation

These pages describe the provider as tested against Dokploy v0.31.4.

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
