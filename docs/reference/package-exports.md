# Package exports

The package has three entry points. You cannot import any other path in the package.

## `alchemy-dokploy`

The main entry exports the following items. `src/index.ts` lists every export.

- Every managed resource in the [resource index](resources/README.md), with its props, attributes, and lookup types.
- The lookup-only resources, with their attributes and lookup types. They are `Dokploy.Destination`, `Dokploy.Registry`, `Dokploy.GitHubConnection`, `Dokploy.AiProviderAllowlist`, `Dokploy.InstancePanelSettings`, `Dokploy.TraefikConfiguration`, and `Dokploy.MonitoringConfiguration`.
- `providers()`, the `Providers` collection that it provides, and the `DokployAuth` layer.
- The backup actions `runBackup` and `listBackupFiles`.
- The volume backup action `runVolumeBackup`.
- The [preview action](preview-actions.md) `deployPreview`, with its option and result types.
- The [runtime log](runtime-logs.md) actions `readApplicationLogs` and `readComposeLogs`, with their option and result types.
- The Service database bindings `ConnectPostgres`, `ConnectMySQL`, `ConnectMongo`, and `ConnectRedis`.
- The layers for those bindings: `ConnectPostgresLive`, `ConnectMySQLLive`, `ConnectMongoLive`, and `ConnectRedisLive`.
- The error classes that a caller can catch or match by tag.

## `alchemy-dokploy/Bootstrap`

A `Dokploy.Service` bundle starts from this entry. The entry serves the program, and the bundle needs nothing else from the package.

The entry exports two items:

- `bootstrap`, which the generated entry calls.
- `ServiceStartupFailed`, which the process logs in place of a program that fails to start. The process does not log the cause, because the cause could hold config values.

`alchemy`, `effect`, and `@effect/platform-node` are peer dependencies. The bundle compiles them from the stack's own install.

## `alchemy-dokploy/Contributions`

This entry exists for the alchemy CLI. The CLI finds the entry through `alchemy.contributes` in `package.json`. The entry registers the Dokploy auth provider, so `alchemy profile edit --add Dokploy` can store a URL and an API key.
