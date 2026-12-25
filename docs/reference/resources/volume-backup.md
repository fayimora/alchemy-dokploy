# `Dokploy.VolumeBackup`

A scheduled tar of a named volume of a service in a [`Dokploy.Compose`](compose.md). Dokploy's own volume backup job uploads the tar to an S3 destination.

```ts
const app = yield* Dokploy.Compose("App", { ... }); // its file declares `volumes: { uploads: {} }`
yield* Dokploy.VolumeBackup("Uploads", {
  composeId: app.composeId,
  service: "web", // a service of the file that mounts the volume
  volume: "uploads", // the volume's key in the file's top-level `volumes`
  deploymentId: app.deploymentId, // applies the backup after each rollout of the Compose
  destinationId: Dokploy.Destination.lookup({ destinationId: "Abc123" }).destinationId,
  schedule: "0 3 * * *",
  enabled: true, // default true
  prefix: "production/my-app", // optional; generated when left out
});
```

## Props

- `volume` is the volume's key in the Compose file's top-level `volumes`, not its Docker name. For a file with `volumes: { uploads: {} }` and a service that mounts `uploads:/srv/uploads`, pass `volume: "uploads"`.
- The provider works out the Docker name that Compose gives the volume, which is `<Compose appName>_<key>` or the volume's `name`. It reports that name as `volumeName`.
- `deploymentId` takes the Compose's `deploymentId` output, as `app.deploymentId` in the example. That output changes with each rollout.
- The provider sends nothing with `deploymentId`. The prop makes the volume backup apply after the Compose's rollout in the same deploy, so the checks on this page read the containers that the rollout started.
- Pass `undefined` as `deploymentId` for a Compose that another stack deploys.
- The provider reads `schedule` as for [`Dokploy.Backup`](backup.md#props).
- `prefix` is optional and follows the rules of [`Dokploy.Backup`](backup.md#props): lowercase segments joined by single slashes, at most 200 characters. Anything else fails with `VolumeBackupInvalidProps` (field `prefix`) before any request. When you leave it out, a new volume backup gets a generated prefix, and an existing one keeps the prefix state records. See [Folder](#folder).
- There is no retention count or `turnOff`. The provider keeps every file and never stops the service.
- Another prop fails with `VolumeBackupInvalidProps`, which names the field.
- A `volumeBackupId` prop fails with `VolumeBackupUnsupported` (reason `adoption`).

## Attributes

| Attribute | Value |
|---|---|
| `volumeName` | The Docker name of the volume. |
| `serverId` | The server from the Compose row. The provider leaves it out for the Dokploy server. |
| `nodeId` | The Swarm node that the provider checked on that server. The provider leaves it out for the Dokploy server. |

The provider records the server and node before it sends the create. There is no `serverId` prop.

## Ownership

These rows fail with `VolumeBackupOwnershipChanged`, and the provider does not change them:

- A row whose `name` is no longer this resource's marker.
- A row that reads another Compose, service, or volume than state records.
- A row whose prefix matches neither the confirmed prefix nor an [unconfirmed write](backup.md#changing-the-prefix).

## A live volume

The service keeps running while Dokploy takes the tar.

- The provider never sets Dokploy's `turnOff`. `turnOff` stops the selected service's container for each run and starts it again after the run. The Compose's other services keep running.
- A file that is being written during a run may be missing, cut short, or inconsistent with the other files in the tar.
- A database's files in particular are not a usable backup when they are taken this way. For a database service, use [`Dokploy.Backup`](backup.md), or a dump that the service writes into the volume.

## Remote servers

A volume backup runs where its Compose runs, either on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md). Dokploy takes the tar and runs rclone on that server. In Dokploy v0.31.4, `backupVolume` in `utils/volume-backups/backup.ts` takes the tar and `runVolumeBackup` in `utils/volume-backups/utils.ts` handles the run.

The destination must be reachable from the Compose's server. The destination's connection test in the dashboard runs rclone on the Dokploy server. That test does not check access from the remote server. An endpoint such as `http://127.0.0.1:9000` reaches a different machine from each server.

If the Compose's server cannot reach the destination, every run there fails. Dokploy marks the run row `error`. The manual action returns `VolumeBackupRunFailed` when it can match the error row to the run.

Before a create or a deploy that leaves the backup enabled, the provider checks the remote server against these requirements:

- The server is active, is a deploy server, and has an SSH key.
- The Swarm has exactly one node. That node must be a ready and active manager.
- If state already records a node, it must match that node.

If a requirement fails, the provider returns `WorkloadServerUnusable` and writes nothing.

Before a create or an enabling write, the provider completes the other reads and the release check. For a create, it also records the create attempt in state. Then it checks the remote server and its node again. It reads the Compose row last so that it sees a transfer that occurs during the node read.

The placement checks follow Dokploy v0.31.4's source and the remote probes. The tests for those checks use a fake. The live test in `test/live/remote/VolumeBackup.test.ts` has not run, so a volume backup has not been tested on a remote server.

### Moving a Compose or its server

If the Compose's current server differs from state, a create or enabling write fails with `VolumeBackupServerChanged` before it writes anything. That includes a move to or from the Dokploy server. If state records no server, the Compose row must still show the Dokploy server.

The refusal stops no job. Dokploy's scheduler reads the Compose's current server at each run in `utils/volume-backups/utils.ts`. If the job stays enabled, Dokploy can send the destination's keys to the new server and run the backup there without a deploy.

Before you move the Compose or repoint its server registration:

1. Set `enabled: false` on its volume backups.
2. Deploy.
3. Wait for any run in progress to finish.

After a move, disable the volume backup or remove it. If a create did not finish and the provider found no row, a move fails the deploy regardless of `enabled`. Move the Compose back or remove the volume backup from the stack. Destroy deletes any row that the create made.

Disabling an existing volume backup and destroying it do not require a server read, so both work while the server is unreachable. Dokploy stops the job in its own process when the provider disables it. A delete only removes the row.

## Mount check

The provider runs the mount check at these points:

- Before it makes or writes an enabled volume backup.
- On every deploy while the volume backup is enabled, even a deploy with nothing to change.

The provider checks Docker on the server where the Compose runs. A container on the Dokploy server never counts for a Compose on a remote server, even if it mounts a volume with the same Docker name.

The check lists the project's containers with `docker.getContainersByAppNameMatch`, and reads each container with `docker.getConfig`. It counts a container only when all of these conditions hold:

- The container belongs to the service and is running.
- The container comes from the Compose's own rollout. Its project, Dokploy owner, and Alchemy marker labels show that.
- The container is not a one-off.

The check passes when both of these conditions hold:

- At least one counted container mounts exactly the volume's Docker name at each path where the file mounts the volume.
- Every counted container does so. A container left from an earlier file does not satisfy the check if it mounts the volume elsewhere.

Otherwise the deploy fails with `VolumeBackupNotMounted` and writes nothing. Dokploy's job would tar a volume that the service no longer uses, or make an empty volume.

### Mount checks on a remote server

The provider reads the recorded Swarm node before and after the Docker reads. Dokploy can return an empty list if a Docker read over SSH fails. The provider does not take that answer as proof that no containers exist.

The provider checks the identity of every container in the project listing before filtering by service, owner, or state. Dokploy can return nothing when an inspection fails. The missing container could be a replica that does not mount the volume.

If the project listing is empty, the provider lists all containers on that server. The provider accepts the empty project listing only if the server listing includes `dokploy-traefik` and no container from the project. A failed `docker ps` can also return an empty list.

If the provider cannot verify the listing or inspections, it returns `VolumeBackupMountUnverifiable`. Deploy again once the server responds or once a container that disappeared during inspection is gone.

### Moving the service to another volume

- A Compose rollout that moves the service to another volume fails the next deploy of the volume backup.
- A `Dokploy.Compose` refuses such a rollout beforehand with `ComposeVolumeBackupsAtRisk` while the volume backup is enabled.
- Set `enabled: false`, or remove the volume backup, in a deploy before the deploy that changes the file.

### Renamed volumes

Each deploy that runs the mount check also reads the volume's key again in the file that Dokploy holds.

- The file can now give the key another Docker name than the name that the volume backup was made for. The volume backup keeps the old name.
- That deploy fails with `VolumeBackupVolumeRenamed`, also while a container still mounts the old name.
- Declare a new volume backup, under another logical id, for the new name.
- Then remove the old volume backup, or set `enabled: false` on it. `enabled: false` skips the file and mount checks for a volume backup that is already made.
- Destroy never runs the file and mount checks.

## Folder

Through v0.31.7, Dokploy writes `<volume>-<time>.tar` under `<Compose appName>_<service>/<prefix>/`. Starting with v0.31.8, it writes under `<prefix>/<Compose appName>_<service>/`. Encrypted destinations add `.bin` to the file name. Old archives stay in their original folder.

With `prefix: "production/my-app"`, service `web`, and a Compose whose `appName` is `app-x1y2z3`, v0.31.7 writes to `app-x1y2z3_web/production/my-app/`, and v0.31.8 writes to `production/my-app/app-x1y2z3_web/`.

- Without a declared prefix, the provider generates one once per volume backup.
- A declared prefix is checked for overlaps like any other folder, against database backups too. On v0.31.8 and later, a prefix such as `production/app-x1y2z3_web` puts this folder inside the folder of a backup of service `web` with prefix `production`, and the deploy fails.
- The folder sits under the path that the destination's bucket field holds after the bucket's name.
- The overlap check works as for [`Dokploy.Backup`](backup.md#overlap-check), with the failures `VolumeBackupFolderAtRisk` and `BackupInventoryIncomplete`.
- The overlap check runs on every deploy, even one with nothing to change. It runs before the create, and again right before the write that enables the job.
- A volume backup keeps every file, so it never deletes another backup's files. The check guards this volume backup's tars from the other backup's retention.

On `VolumeBackupFolderAtRisk`, use one of these fixes:

- Give this volume backup a destination whose bucket, or folder in the bucket field, does not overlap the other backups' folders.
- Move the other backups to such a destination.
- Declare a `prefix` whose folder does not overlap theirs.

Another destination row on the same bucket and folder overlaps in the same way.

### Changing the prefix

A change of `prefix` writes the same volume backup in place, as for [`Dokploy.Backup`](backup.md#changing-the-prefix):

- The provider checks the new folder for overlaps first. An overlap fails with `VolumeBackupFolderAtRisk` and writes nothing.
- If the provider loses the reply, it keeps the unconfirmed prefix in state. Deploy and destroy still recognize the row if Dokploy applies the update late. Deploy restores the declared prefix. Destroy deletes the row. Any prefix outside the confirmed and unconfirmed set fails with `VolumeBackupOwnershipChanged`.
- Later tars go to the new folder. Earlier tars stay where they are; nothing is moved or deleted.
- `runVolumeBackup` requires an exact match with the prefix in the attributes you pass.
- Removing `prefix` from the props keeps the prefix that state records.

## Writes

A create runs these steps:

1. The provider records the token, the Compose, the service, the volume, and the folder in state.
2. It sends the volume backup disabled, with a random token in `name`.
3. It lists the rows that hold the token.
4. It sends a full write with every field, the ownership marker in `name`, `serviceType: "compose"`, `turnOff: false`, retention set to none, and the declared `enabled`.
5. It reads the row. A field that the row does not hold fails with `VolumeBackupWriteNotApplied`.

The dashboard shows the marker as the volume backup's name.

Every reconcile sends the full write, also when the row already holds every field. Dokploy saves the row before it schedules the job, so a matching row that an interrupted write left does not show that the job was scheduled.

### After an interrupted create

Recovery works as for [`Dokploy.Backup`](backup.md#writes), on the declared Compose. The errors are `VolumeBackupOwnershipAmbiguous`, `VolumeBackupCreateUnconfirmed`, and, in drift repair, `VolumeBackupRepairNeedsDeploy`.

- Dokploy answers a create with the row that it made. The provider still lists the rows that hold the token after every create, because a create whose answer an earlier run lost can land while its retry runs.
- The provider writes and enables a row only when exactly one row holds the token and that row is the one that the create answered.
- Any other outcome fails with `VolumeBackupOwnershipAmbiguous` and leaves every row disabled.

State keeps the token after the marker replaces it. A lost create can still land after its retry made its own row.

- The next deploy, even one with nothing to change, disables and deletes such a row. So does destroy. The row must be disabled, hold the token, and be on the Compose, service, and volume that state records, in the folder the create was sent to. State keeps that folder after a prefix change.
- The provider leaves a row that holds the token but is enabled, or that reads another target or folder.

## Drift repair

Reading a volume backup checks the live row for settings that would make its runs unsafe:

- `turnOff` is on.
- The row has a retention count.
- The service type is not `compose`.
- The Compose, service, volume, or folder differs from what state records.

Any of them fails with `VolumeBackupDrifted`, which names the fields. The read does not report the volume backup as unchanged, and state keeps what it recorded. A deploy writes the fields back, or refuses a row that is no longer this resource's.

When the row shows an enabled job, drift detection also checks where the Compose runs. A different server fails with `VolumeBackupServerChanged`. A different node fails with `WorkloadServerUnusable`. If the server read fails, drift detection fails with that read's error. It does not report the backup unchanged. State keeps the recorded server and node.

The provider reads no Swarm node for a volume backup on the Dokploy server. It reads no server for a disabled volume backup. A deploy with `enabled: false` and destroy still work after a move or when the server is unreachable.

## What is refused

Before any write, the provider checks these requirements. A failed requirement gives `VolumeBackupUnsupported` with the listed reason.

| Requirement | Reason |
|---|---|
| The Compose is a `docker-compose` file. | `compose-type` |
| The Compose holds an Alchemy ownership marker for its own id, from this stack or another. | `unmanaged` |
| The target is self-hosted. | `cloud` |
| The destination has no extra rclone flags. | `destination-flags` |
| The destination's endpoint has no user info, query, or fragment. | `destination-endpoint` |
| The destination's bucket field names a bucket. | `destination-bucket` |
| The Compose takes its file from its row, which is source type `raw`. | `compose-source` |

`VolumeBackupUnsupported` keeps the reason `remote-server` for callers that still handle it. The provider never sends it.

The destination checks also run on a deploy with nothing to change. A refusal there leaves the scheduled job running, so fix the destination or destroy the volume backup.

### Volume declaration

The Compose file that Dokploy holds must declare the volume as a named volume that is not external, and the service must mount it. Otherwise the deploy fails with `VolumeBackupVolumeUndeclared`, which names the reason.

- A `name` that the file gives the volume must start with `<Compose appName>_`. Otherwise the reason is `outside`.
- Compose does not scope such a `name` to the project. Two Compose files that give the same `name` share the volume, and its contents would go to this volume backup's destination.
- Dokploy itself accepts any name that starts with the Compose's `appName`. A run on a volume that nothing mounts would tar an empty volume and report success.
- A Compose whose file Dokploy does not hold, or holds in a form that does not parse, fails with reason `file`.

## Destroy

The row must meet these conditions. Otherwise destroy fails and deletes nothing.

- The row holds the marker. Before the marker was written, it holds the create's token.
- The row reads the Compose, service, and volume, and writes to the folder, that state records.
- The row is on the instance and organization that state records.

Dokploy's delete leaves the job running. Destroy therefore runs these steps:

1. It writes the row disabled and reads it back. It does so also when the row already reads disabled. A disable whose answer was lost may have saved the row before Dokploy cancelled the job. If Dokploy v0.32.0 would refuse the row's stored `schedule`, this write replaces it with `@daily`.
2. If the row is still enabled, destroy fails with `VolumeBackupDisableUnconfirmed` and does not delete the row.
3. It deletes the row. A row that is still there after the delete fails with `VolumeBackupDeleteUnconfirmed`.

These rules also apply:

- A volume backup that its Compose took with it counts as deleted.
- The tars stay in the bucket.
- A Compose refuses its own destroy with `ComposeHasDependents` while a volume backup still references it. A stack that declares both deletes the volume backup first.

## Target changes

A volume backup never moves. A change of `composeId`, `service`, or `volume` replaces it. The provider makes the new volume backup before it disables and deletes the old one. The new one takes the declared prefix, or a newly generated one.

With a declared prefix, a change of `volume` alone keeps the folder, so for a moment both generations write there. Dokploy names each tar by its volume and neither row deletes a file, so the overlap check does not count the old generation, but only when all of these hold:

- State records it as an older generation of this resource, on the same instance.
- A fresh read of its row shows its own marker, the same Compose, service, destination, and prefix, and the volume state records for it.
- The folders match exactly and the archive names cannot overlap. The check ignores case and refuses pairs such as `data` and `data-old`, since both match `data-*.tar`.
- It has no retention count and no `turnOff`.

Otherwise it counts, and the replacement fails with `VolumeBackupFolderAtRisk` before anything is created.

Under `RemovalPolicy.retain()`, the plan refuses the replacement with `VolumeBackupUnsupported` (reason `retained`), as for [`Dokploy.Backup`](backup.md#database-changes).

## Run a volume backup now

`runVolumeBackup` tars the volume and uploads it once, whether or not the scheduled job is enabled. It takes the volume backup's [resolved attributes](../backup-actions.md#pass-resolved-attributes). Deploy never calls it.

### Checks before the run

1. The provider checks the live row, as in drift repair. A mismatch fails with `VolumeBackupOwnershipChanged` or `VolumeBackupDrifted`.
2. It runs the checks for an enabling deploy. These cover the destination, the folder, the server and its node, and the mount.
3. It checks the Dokploy release. An untested release fails with `UntestedDokployVersion` unless you set `DOKPLOY_ALLOW_UNTESTED_VERSION`.
4. Right before sending the run, it reads the remote server's node again. Then it reads the volume backup row with its nested Compose.

Dokploy reads the destination and the Compose's server from the row when the run starts. The final row must still match the marker, target, folder, destination, retention, `turnOff`, and enabled state that the provider checked first. A mismatch fails with `VolumeBackupOwnershipChanged` or `VolumeBackupDrifted`. If the Compose no longer runs on the recorded server, the action fails with `VolumeBackupServerChanged`.

### When Dokploy answers

`volumeBackups.runManually` answers when the run is over. The same empty body can mean the tar uploaded or the run failed. The action uses the run row to tell which happened. Any response that is neither the expected empty answer nor `false` counts as a failed request.

An empty answer comes after the run makes its row. Dokploy keeps the row while it is among the newest ten. The provider reads the run rows once after an answer, with no retry. After an empty answer, exactly one new row identifies the manual run, even when the backup is enabled and scheduled.

| Dokploy's answer | Run rows | Result |
|---|---|---|
| Empty body | Exactly one new row ended in `done`. | The action returns `{ deploymentId, finishedAt }`. |
| Empty body | Exactly one new row ended in `error`. | `VolumeBackupRunFailed` with the row's id. |
| `false` | No new row. | `VolumeBackupRunFailed` with no row id. Dokploy refused the run before it made a row and uploaded nothing. |
| `false` | Exactly one new row ended in `error` and the provider can match it to the run. | `VolumeBackupRunFailed` with the row's id. |
| Empty body or `false` | Anything else, including more than one new row. | `VolumeBackupRunUnconfirmed`. |

Dokploy answers `false` if the run throws. For example, Dokploy can end a row in `error` if it cannot make the run's log file on the server. The provider does not wait for a later row to replace a missing one, because a scheduled run could leave that row.

### Matching rows after `false` or a lost request

Dokploy returns no run id. After `false` or a failed request, the provider matches a row to the run only if it is the sole new row. A scheduled run must also be unable to account for it.

The provider uses the enabled state and schedule it read right before the send, not the first values it read. If the job was enabled at the send, the provider checks for scheduled runs in this time window:

- The window starts five minutes before the first read of the run rows.
- It ends when the answer to the read that showed the row arrives.
- It extends by two minutes at each end for clock differences between the caller and the Dokploy server. The check does not account for clocks more than two minutes apart.

A scheduled run inserts its row after it makes its log file, which it does over SSH on a remote server. The row can therefore appear minutes after the scheduled time. Dokploy schedules jobs in its process's local time. No API shows that time zone, so the provider checks for a run under any supported offset from UTC.

### When the request fails

The request lasts the whole run. Node's `fetch` gives up if the response headers take more than 300 seconds. A proxy can give up sooner while Dokploy continues the run.

After a failed request, the provider reads the run rows every three seconds. It follows only the first new row until that row reaches a final status. A failed request never succeeds, even with a `done` row. The provider returns `VolumeBackupRunFailed` only if that row ends in `error` and matches the run. The provider cannot match the row if it disappears, another new row appears, or a scheduled run could have made it.

The action has a ten-minute limit, including checks. If it reaches the limit before sending the run, it returns `RequestFailed` with reason `Timeout`. After sending the run, the limit gives `VolumeBackupRunUnconfirmed`, including when the row still has no final status. The provider never sends the run again because a retry would tar the volume again.

A failure does not mean nothing uploaded. Dokploy removes the local tar after the upload and records the status last. If either step fails, the row can end in `error` even after an upload. Check the folder before you run the action again.

### Limits of run confirmation

Without a run id, the provider cannot distinguish these cases:

- Someone deletes the manual run's own row in the dashboard while another manual run or a scheduled run leaves a new row.
- After `false` or a request that never reaches Dokploy, a scheduled run inserts its row more than five minutes after its scheduled time. Someone can also start a manual run from the dashboard during that interval.

Dokploy cancels future runs of an old schedule, but not a run that already started. A run from the old schedule can leave its row after you disable the backup or change its schedule. After `false` or a lost request within five minutes of such a change, the new row may belong to that scheduled run.

After you disable a volume backup or change its schedule, wait five minutes before relying on the result of a manual run. To rule out concurrent runs, run the action while the job is disabled and no one else runs it. You can also check its run history in the dashboard.

## Nuke

For `alchemy unsafe nuke`, `list` returns every volume backup that an Alchemy stack created on the target. It finds them by their marker, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).

Nuke deletes volume backups before Compose services, environments, and projects.
