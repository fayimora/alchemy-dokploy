# `Dokploy.Backup`

A scheduled dump of a Postgres, MySQL, MariaDB, or Mongo database to an S3 destination. Dokploy's backup job runs where the database runs, on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md).

```ts
const db = yield* Dokploy.MySQL("Db", { ... });
yield* Dokploy.Backup("Nightly", {
  database: { mysqlId: db.mysqlId }, // or { postgresId }, { mariadbId }, { mongoId }
  databaseRevision: db.passwordRevision,
  destinationId: Dokploy.Destination.lookup({ destinationId: "Abc123" }).destinationId,
  schedule: "0 3 * * *",
  databaseName: "app", // defaults to the database's; required for Mongo
  enabled: true, // default true
  prefix: "production/my-app", // optional; generated when left out
});
```

## Props

The provider reads `schedule` before any request, the way Dokploy's backup scheduler reads it. The scheduler uses the Dokploy panel's time zone, which is UTC in the official image.

These schedules fail with `BackupInvalidProps`:

- An expression that any supported Dokploy release rejects. See the [rules for `cron`](schedule.md#props).
- An expression longer than 1,000 characters.
- An expression with no next run.
- An expression that runs more than once a minute.

`databaseRevision` takes the database's `passwordRevision`.

- Through v0.31.12, Dokploy's job keeps the password that it was scheduled with. A password change would therefore leave the job dumping with the old password. Starting with v0.31.13, each run reads the current password.
- A new revision rewrites the backup, which schedules the job again with the new password.
- `databaseRevision` is required for MySQL, MariaDB, and Mongo, whose dumps log in with a password.
- `databaseRevision` is optional for Postgres, whose dump logs in over `localhost`.

`prefix` is optional. It names the folder under which Dokploy writes the dumps. See [Folder](#folder) for where Dokploy puts it.

- A prefix is one or more segments joined by single slashes, such as `production` or `production/my-app`, at most 200 characters in all.
- Each segment starts with a lowercase letter or a digit and holds only lowercase letters, digits, `.`, `-`, and `_`.
- Anything else fails with `BackupInvalidProps` (field `prefix`) before any request. That includes an empty string, a leading, trailing, or repeated slash, a `.` or `..` segment, surrounding space, upper case, a backslash, and characters such as `%`, `:`, `*`, or `$`.

The rules leave each folder one spelling. Dokploy stores the prefix as sent and trims slashes and spaces only when it builds the path, so `/production` and `production` name one folder. A store on a case-insensitive file system writes `Production/` and `production/` to one folder too.

When you leave `prefix` out, a new backup gets a generated prefix, and an existing backup keeps the prefix state records.

There is no retention count or `turnOff`. The provider keeps every file and never stops the database.

- Another prop fails with `BackupInvalidProps`, which names the field.
- A `backupId` prop fails with `BackupUnsupported` (reason `adoption`).

## Attributes

| Attribute | Value |
|---|---|
| `backupId` | The backup's id. |
| `appName` | Dokploy's own name for the backup. |
| `database` | The database's engine and id. |
| `databaseAppName` | The database's application name. |
| `destinationId` | The destination's id. |
| `prefix` | The folder prefix: the declared one, or the one generated when none was declared. |
| `schedule` | The backup schedule. |
| `enabled` | Whether the job runs on its schedule. |
| `databaseName` | The name of the database to dump. |
| `databaseRevision` | The database's declared password revision, if set. |
| `serverId` | The remote server where the database runs. |
| `nodeId` | The Swarm node the provider checked on that server. |
| `target` | The Dokploy instance and organization. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token. The row holds it until the marker replaces it. State keeps it after that. |

- No password or key reaches attributes, a lookup, an error, a log, or a span.
- A backup's props hold no secret. The database's password is a prop of the database and sits in state with it, so use a state store approved for secrets.

## Ownership

These rows fail with `BackupOwnershipChanged`, and the provider does not change them:

- A row whose `customName` is no longer this resource's marker.
- A row that dumps another database than state records.
- A row whose prefix matches neither the confirmed prefix nor an [unconfirmed write](#changing-the-prefix).

## Remote servers

The backup has no `serverId` prop. The provider takes the server from the database and records its `serverId` and `nodeId`. The provider leaves out both attributes for the Dokploy server.

On a remote server, Dokploy runs the dump and upload over SSH in that server's host shell. It runs `rclone` there to write to the destination. The destination must be reachable from the server that runs the database. Dokploy runs the dashboard's connection test on the Dokploy server. The test does not check access from a remote server.

- If the remote server cannot reach the destination, every run there fails, even if the Dokploy server can reach it.
- `runBackup` reports `BackupRunFailed` if it can match the error row to the run. That applies even if the request ends before the run. See [Backup actions](../backup-actions.md#runbackup).
- `listBackupFiles` also fails because Dokploy lists the folder from the same server.

On the first deploy, the provider records the node only after it finds the database's Swarm service with the database's own id. Otherwise the provider returns `BackupDatabaseUnplaced` before sending the create. The database row alone cannot show that a server registration still points at the database's machine.

The placement checks follow Dokploy v0.31.4's source and the remote probes. The tests for those checks use a fake. The live test in `test/live/remote/Backup.test.ts` has not run, so a backup has not been tested on a remote server.

### Moving a database or its server

A refusal stops only the provider's requests. Dokploy's job keeps the database row that it used when it scheduled the job. Each run uses the server in that row at the address in the current server registration. When Dokploy restarts, it schedules every enabled job again from the current rows.

If the job stays enabled during a transfer or a change to the server's address, Dokploy can run the dump on the new machine. It can also send the destination's keys to that machine. Neither requires a deploy.

To keep backing up the database after a transfer or a change to the server's registration:

1. Deploy the backup with `enabled: false` before you move the database or repoint the server registration.
2. Wait for any run in progress to finish.
3. Move the database or repoint the server registration.
4. Remove the backup from the stack.
5. Deploy.
6. Declare the backup again.

## Folder

The folder holds the prefix and the database's `appName`. The panel version determines their order:

| Dokploy version | Folder |
| --- | --- |
| v0.31.4 through v0.31.7 | `<database appName>/<prefix>/` |
| v0.31.8 and later | `<prefix>/<database appName>/` |

With `prefix: "production/my-app"` and a database whose `appName` is `app-pg-x1y2z3`, v0.31.7 writes to `app-pg-x1y2z3/production/my-app/`, and v0.31.8 writes to `production/my-app/app-pg-x1y2z3/`.

Without a declared prefix, the provider generates one once per backup.

Two backups of different databases can share a declared prefix, because each folder also holds its own database's `appName`. Two backups of the same database cannot.

After you upgrade across v0.31.8, Dokploy writes and lists dumps in the new folder. Neither Dokploy nor the provider moves old dumps. Check the old folder in your bucket if you need one.

Dokploy takes the first segment of a destination's bucket field, after any leading slashes, as the bucket. It takes the rest as a path in front of the folder. A bucket field such as `archive/orders` therefore writes under `orders/` in `archive`. The provider compares folders with that path included.

### Overlap check

The provider runs the overlap check at these points:

- On every deploy, even one with nothing to change.
- Before the create.
- Right before the write that enables the job.

The check reads these backups, each with the storage of the destination that it nests:

- Every backup and volume backup of the organization.
- The web-server backups of the API key's user. Dokploy lists these from every organization of the user.

Another backup that writes to the same bucket, in a folder that equals, contains, or sits inside this folder, fails the deploy with `BackupFolderAtRisk`. The error names the ids of the overlapping backups. Older releases can delete unrelated files during retention. Newer releases still match some legacy file names. The provider keeps retention off and refuses overlapping folders on all supported releases.

The check has these limits:

- The read needs an owner or admin API key. Another role fails with `BackupInventoryIncomplete`.
- The read cannot see another user's web-server backups.
- The read cannot see backups in other organizations or on other instances, except the user's own web-server backups.
- The read cannot see anything outside Dokploy that writes to the bucket.
- A generated prefix keeps the backups that this provider makes apart from each other. A declared one is checked like any other. Neither stops someone from pointing another backup at the same folder later. The next deploy or action refuses that overlap.
- Destroy does not read the other backups. You can still delete a backup whose folder is now shared.

### Changing the prefix

A change of `prefix` writes the same backup in place. It is not replaced.

1. The provider checks the new folder for overlaps, as for a create. An overlap fails with `BackupFolderAtRisk` and writes nothing.
2. It records the new prefix in state as unconfirmed, beside the one the row holds.
3. It writes the whole backup with the new prefix, and reads the row back.

New dumps go to the new folder. The provider never moves or deletes earlier dumps. `listBackupFiles` lists only the current folder. To find an earlier dump, look in the old folder in your bucket.

If the provider loses the reply, Dokploy may still apply that update after a later deploy succeeds. The provider keeps the unconfirmed prefix in state so it can recognize the row even then.

- Deploy and destroy accept the confirmed prefix and any unconfirmed ones. Deploy restores the declared prefix. Destroy deletes the row, not the files.
- When a deploy sees an unconfirmed prefix in place of the confirmed one, it clears one outstanding write for that prefix. A dashboard edit to that same prefix is indistinguishable from the delayed update.
- Any other prefix fails with `BackupOwnershipChanged` (reason `prefix`). Manual actions require an exact match with the prefix in the attributes you pass. If a delayed update changed the prefix, deploy again before running an action.

Removing `prefix` from the props keeps the prefix that state records; it does not go back to a generated one. After a lost write, that is the prefix from before the change.

Drift repair does not change the prefix, because it cannot record the new prefix in state first. It fails with `BackupRepairNeedsDeploy` (`change: "prefix"`), and a deploy makes the change.

### Files

Through v0.31.7, each dump is `<markerValue>-<time>.sql.gz`. Starting with v0.31.8, the name is `<backup appName>-<markerValue>-<time>.sql.gz`. Starting with v0.32.0, it is `<markerValue>-<time>-<id>.sql.gz`, where `<id>` is the last part of the backup's `appName`. Mongo uses `.bson.gz`. Encrypted destinations add `.bin`.

An upgrade does not rename older dumps. Dokploy lists the dumps with the old and the new names.

## Writes

A create runs these steps:

1. The provider records the token, the database, and the folder in state. The folder uses the declared prefix, or a generated one.
2. It sends the backup disabled, with a random token in `customName`. It finds the row by that token even on v0.31.11 and later, when Dokploy returns the row.
3. It sends a full write with every field, the ownership marker in `customName`, retention set to none, and the declared `enabled`.
4. It reads the row. A field that the row does not hold fails with `BackupWriteNotApplied`. A retention count on the row fails the same way.

Every update writes the whole backup, because Dokploy schedules the job again only on a write.

After an interrupted create:

- The provider finds the backup again only on the declared database and only by that token, never by its name.
- Two matches fail with `BackupOwnershipAmbiguous`.
- A create whose answer is lost, with no row that holds the token, fails with `BackupCreateUnconfirmed`.

State keeps the token after the marker replaces it. A lost create can still land after its retry made its own row.

- The next deploy, even one with nothing to change, deletes such a row. So does destroy. The row must be disabled, hold the token, and be on the database and in the folder the create was sent to. State keeps that folder after a prefix change.
- The provider leaves a row that holds the token but is enabled, or that reads another database or folder.

## Drift

Drift detection reads the backup row once to check whether it exists and where the database runs. If that read misses the row, the provider counts the row as gone only when the database's list also omits it.

When the row shows an enabled job, the provider checks the database's placement and the remote server's node. This includes a job that a deploy disabled and that someone later enabled in the dashboard. If the database moved, the node changed, or the server read fails, drift detection fails instead of reporting the backup unchanged. State keeps the recorded server and node.

If someone turns the job on or off in the dashboard, the change shows as drift in `enabled`.

Drift repair does not make a backup that is gone from Dokploy again. It fails with `BackupRepairNeedsDeploy`, and a deploy makes the backup.

## What is refused

Before any write, the provider checks these requirements. A failed requirement gives `BackupUnsupported` with the listed reason.

| Requirement | Reason |
|---|---|
| The database holds an Alchemy ownership marker for its own id, from this stack or another. | `unmanaged` |
| The target is self-hosted. | `cloud` |
| The destination has no extra rclone flags. | `destination-flags` |
| The destination's endpoint has no user info, query, or fragment. | `destination-endpoint` |
| The destination's bucket field names a bucket. | `destination-bucket` |

`BackupUnsupported` keeps the reason `remote-server` for callers that still handle it. The provider never sends it.

The destination requirements exist for these reasons:

- A flag such as `--dry-run` would make every upload report success and write nothing.
- Dokploy passes the endpoint to rclone as written, and logs the command with only the two key flags masked.

The destination checks also run on a deploy with nothing to change. A refusal there leaves the scheduled job running, so fix the destination or destroy the backup.

### Placement checks

When a database runs somewhere other than where state records it, `BackupDatabaseMoved` names both places. The check covers transfers between remote servers and transfers to or from the Dokploy server.

The provider checks placement on a deploy that leaves the job enabled, even when nothing changes. It also checks placement before a create, even when the job starts disabled. Both backup actions check placement. If a check fails before the request, the provider sends no create, enabling write, or action request.

The folder check reads the organization's backups. That inventory includes the database but does not check where it runs. The provider checks placement after it reads the inventory:

- Before a create, the provider checks the remote server's Swarm node, then reads the database row again. The database row must still hold its marker and name the expected server.
- Before a write that enables the job or a request from `runBackup` or `listBackupFiles`, the provider checks the node, then reads the backup row again. The backup row must still hold the marker and show the database on the recorded server.
- After an enabling write, the provider checks placement on the row it gets back. If the provider first sees a move in that row, it returns `BackupDatabaseMoved` with `written: true`. Dokploy has received the write and may now run the job on the new server.

The provider returns `WorkloadServerUnusable` if a server cannot take workloads or if its address now reaches a different Swarm node. If Dokploy cannot reach the server, the node read fails. The provider does not read a Swarm node on the Dokploy server.

A backup row without its database fails the placement check with `BackupUnsupported` and reason `placement-unknown`. The provider cannot tell where the database runs.

A deploy with `enabled: false` can still turn an existing job off after a move or while its server is unreachable. Destroy can still delete it.

## Destroy

The row must meet these conditions. Otherwise destroy fails and deletes nothing.

- The row holds the marker. Before the marker was written, it holds the create's token.
- The row dumps the database and writes to the folder that state records.
- The row is on the instance and organization that state records.

Then the following applies:

- Dokploy stops the job as it deletes the row.
- A row that is still there after the delete fails with `BackupDeleteUnconfirmed`.
- A backup that its database took with it counts as deleted.
- The dumps stay in the bucket.
- A database refuses its own destroy with `DatabaseHasDependents` while a backup still references it. A stack that declares both deletes the backup first.

## Database changes

A backup never moves to another database. A change of `database` replaces the backup. The provider makes the new backup, in its own folder, before it deletes the old backup. The new backup takes the declared prefix, or a newly generated one.

A backup under `RemovalPolicy.retain()` cannot be replaced, because the engine would keep the old backup running beside the new one.

- The plan refuses the replacement with `BackupUnsupported` (reason `retained`). It does so also when the database is known only once its upstream deploys.
- The plan also refuses any deploy under `retain()` while an older generation of an unfinished replacement is still there. That includes a deploy that changes nothing else.

To change the database of a retained backup:

1. Remove `retain()`.
2. Deploy the change.
3. Add `retain()` back.

## Nuke

For `alchemy unsafe nuke`, `list` returns every backup that an Alchemy stack created on the target. It finds them by their marker, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).

Nuke deletes backups before databases, environments, and projects.
