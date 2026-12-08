# Back up a database

Use this guide to dump a Postgres, MySQL, MariaDB, or Mongo database to an S3 bucket on a schedule, and to run a dump on demand.

## Before you start

- Use a self-hosted instance and a database that an Alchemy stack manages.
- Use an owner's or an admin's API key.
- If the database runs on a remote server, use a destination that the remote server can reach. The dashboard tests it from the Dokploy server only. See [Remote servers](../reference/resources/backup.md#remote-servers).

## Create the destination

1. In the dashboard, create an S3 destination for the bucket.
2. Leave the extra rclone flags empty. Give the endpoint without user info, query, or fragment.
3. Copy the destination's id.

## Declare the backup

1. Look the destination up, and declare the backup next to the database.

   ```ts
   const db = yield* Dokploy.MySQL("Db", { ... });
   const nightly = yield* Dokploy.Backup("Nightly", {
     database: { mysqlId: db.mysqlId },
     databaseRevision: db.passwordRevision,
     destinationId: Dokploy.Destination.lookup({ destinationId: "Abc123" }).destinationId,
     schedule: "0 3 * * *",
   });
   ```

2. For another engine, use `{ postgresId }`, `{ mariadbId }`, or `{ mongoId }` as `database`. For Mongo, also set `databaseName`.
3. For MySQL, MariaDB, and Mongo, pass the database's `passwordRevision` as `databaseRevision`. The provider then reschedules the job with the new password after a password change.
4. Set `schedule` in the Dokploy panel's time zone. The official image uses UTC. See the [backup props](../reference/resources/backup.md#props).
5. Deploy.

## Run a backup now

`runBackup` runs from a script, not from the stack.

1. Return the backup from the stack, so that the deploy stores its attributes in the stack's output.

   ```ts
   return { nightly };
   ```

2. Deploy.
3. Write the script that [Backup actions](../reference/backup-actions.md#pass-resolved-attributes) shows. It reads the output from the state store and calls `Dokploy.runBackup(nightly)`.
4. Run the script with the same `DOKPLOY_URL` and `DOKPLOY_API_KEY`.

If `runBackup` returns `BackupRunUnconfirmed`, check the bucket before you run it again. A second run dumps again. See [run results](../reference/backup-actions.md#runbackup).

## Check the dumps

Call `Dokploy.listBackupFiles(nightly)` in the same script. It lists the files in the backup's folder, newest first. See [how Dokploy lists files](../reference/backup-actions.md#listbackupfiles).

## Fix a refused backup

- If you get `BackupUnsupported`, look up the reason in [What is refused](../reference/resources/backup.md#what-is-refused). Fix the requirement named there.
- If you get `BackupFolderAtRisk`, point the overlapping backup somewhere else. See the [overlap check](../reference/resources/backup.md#overlap-check).
- If you get `BackupInventoryIncomplete`, use an owner's or an admin's API key.

## Remove the backup

Remove the declaration and deploy. The dumps stay in the bucket. See [backup removal](../reference/resources/backup.md#destroy).

If you need to back up a named volume instead of dumping a database, see [`Dokploy.VolumeBackup`](../reference/resources/volume-backup.md).
