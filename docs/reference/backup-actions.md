# Backup actions

`runBackup` and `listBackupFiles` act on a [`Dokploy.Backup`](resources/backup.md) that a stack deployed. Call them from a script or a test. Deploy never calls them.

## Pass resolved attributes

The actions take the backup's resolved attributes. They do not take what `yield* Dokploy.Backup(...)` gives inside the stack. The fields on the stack declaration are outputs.

Return the backup from the stack, so that each deploy stores its attributes in the stack's output.

```ts
// alchemy.run.ts
export default Alchemy.Stack(
  "MyStack",
  { providers: Dokploy.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const nightly = yield* Dokploy.Backup("Nightly", { ... });
    return { nightly };
  }),
);
```

A separate script then reads that output from the same state store. The script runs the actions with the Dokploy provider layer, under the same `DOKPLOY_URL` and `DOKPLOY_API_KEY`.

```ts
// run-backup.ts
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import * as Alchemy from "alchemy";
import * as Dokploy from "alchemy-dokploy";
import { AuthProvidersLive } from "alchemy/Auth";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Effect, Layer } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

const main = Effect.gen(function* () {
  const state = yield* yield* State.State;
  const { nightly } = (yield* state.getOutput({ stack: "MyStack", stage: "prod" })) as {
    readonly nightly: Dokploy.BackupAttributes;
  };
  const run = yield* Dokploy.runBackup(nightly); // { deploymentId, finishedAt }
  const files = yield* Dokploy.listBackupFiles(nightly); // [{ name, size, modifiedAt }]
  yield* Effect.log(`Run ${run.deploymentId} done; ${files.length} files`);
});

// What a stack run provides: the stack's providers and state store, and
// what they need from Alchemy and the platform.
const services = Layer.mergeAll(Dokploy.providers(), Alchemy.localState()).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      AuthProvidersLive,
      SecureRandom.layerWebCrypto,
      Layer.succeed(Stage, "prod"),
      Layer.succeed(Stack, {
        name: "MyStack",
        stage: "prod",
        resources: {},
        bindings: {},
        actions: {},
      }),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

main.pipe(Effect.provide(services), NodeRuntime.runMain);
```

## Checks before both actions

Both actions read the backup on the instance and organization that its attributes record. They continue only while all of these conditions hold:

- The backup holds the recorded marker.
- The backup dumps the recorded database on the recorded server. The database name must also match.
- The backup writes to the same destination and folder. The folder holds the `prefix` of the attributes passed in. After a deploy changes the prefix, attributes from before the change fail with `BackupOwnershipChanged` (reason `prefix`). Pass the attributes that deploy returned.
- The backup keeps every file.
- The destination has no extra rclone flags.
- The destination's endpoint has no user info, query, or fragment.
- The destination's bucket field names a bucket.

An ownership or destination requirement that fails gives `BackupOwnershipChanged` or `BackupUnsupported`. Both actions read the organization's backups as a deploy does. They refuse with `BackupFolderAtRisk` when another backup writes to a folder that overlaps this one.

A destination that is edited in place in the dashboard keeps its id. A new endpoint or bucket therefore still receives the run's dump.

Dokploy runs both actions on the database's server. Before sending an action request to Dokploy, the provider checks the remote server's Swarm node, then reads the backup row. If the database now runs elsewhere, the action fails with `BackupDatabaseMoved`. See [Placement checks](resources/backup.md#placement-checks).

## `runBackup`

`runBackup` dumps the database and uploads the dump now, once. It returns `{ deploymentId, finishedAt }`. Like a deploy, it refuses an untested Dokploy release unless you set `DOKPLOY_ALLOW_UNTESTED_VERSION=1`.

### When Dokploy answers

Dokploy answers the request when the run is over. Each manual or scheduled run leaves one run row that ends in `done` or `error`. Dokploy does not return a run id.

When Dokploy answers `true`, the run has already left its row. Dokploy prunes only rows older than the newest ten. If there is exactly one new row, the provider treats it as the manual run's row. A scheduled run in the same interval would add another new row. The provider can therefore confirm a manual run of an enabled job after `true`, even when a scheduled run could have occurred.

After `true` or a route refusal, the provider reads the run rows with one request and no retry. It does not wait for a late row to replace a missing one.

| Dokploy's answer | Run rows | Result |
|---|---|---|
| `true` | Exactly one new row ended in `done`. | The action returns the run's id and finish time. |
| `true` | Exactly one new row ended in `error`. | `BackupRunFailed` with the row's `deploymentId`. |
| HTTP 400 | No new row. | `BackupRunFailed` without a `deploymentId`. |
| HTTP 400 | Exactly one new row ended in `error` and the provider can match it to the run. | `BackupRunFailed` with the row's `deploymentId`. |
| HTTP 400 | A new row ended in `done`. | `BackupRunUnconfirmed`. The upload may have finished. |
| HTTP 401 or 403 from Dokploy | The route did not run. | `RequestFailed` with reason `Unauthorized` or `Forbidden`. |
| Any other result | The run rows do not explain the answer. | `BackupRunUnconfirmed`. |

`BackupRunFailed` carries none of Dokploy's text. In Dokploy v0.31.4, `trpc.ts:164-176` checks the session before the route runs. The provider distinguishes Dokploy's own denial response from an HTTP status that a proxy can return. A failure inside the route returns HTTP 400 in `routers/backup.ts:326-464`. That status covers these cases:

- A backup lookup, access check, or database lookup fails before the run makes a row.
- The run fails to start on its server and leaves an `error` row.
- The dump or upload fails and Dokploy sets the row to `error`.
- A retention or audit step fails after Dokploy sets the row to `done`.

### Matching rows after a refusal or lost request

Unlike a `true` answer, a refusal or a lost request does not show that the run has made its row. The provider can match a row to that run only if it is the sole new row and no scheduled run could have made it.

The provider considers the schedules from both the first backup read and the read right before the send. It considers each schedule only if the job was enabled in that read. The job may have kept the earlier schedule until the last read.

The provider checks for scheduled runs from seven minutes before the first read of the run rows until two minutes after it sees the new row. The check allows five minutes for a scheduled run to insert its row after its scheduled time. It allows another two minutes at each end for clock differences. The provider cannot distinguish a row that a scheduled run inserts after that allowance.

The Dokploy panel does not report its time zone. The provider checks offsets from UTC-12:00 through UTC+14:00 at 15-minute intervals. This range covers every offset in use and some that no time zone uses. A scheduled run at any of those offsets can make a row ambiguous.

### When the request fails

The request can time out while the run continues. For example, `rclone` can keep trying to reach an unavailable destination after the client times out.

The provider polls the run rows every three seconds and follows only the first new row. If the row ends in `error` and still matches the run, the provider returns `BackupRunFailed` with its `deploymentId`. A failed request never succeeds.

The action returns `BackupRunUnconfirmed` if that row disappears, another new row appears, or a scheduled run could have made the row. It does not switch to another row.

The action has a ten-minute limit, including checks. If it reaches the limit before it sends the run, it returns `RequestFailed` with reason `Timeout`. If it reaches the limit after sending the run, it returns `BackupRunUnconfirmed`.

The provider never sends the run again because a retry would dump again.

### Limits of run confirmation

Without a run id, the provider cannot distinguish these cases:

- Someone deletes the manual run's row in the dashboard while a scheduled run leaves a new row. That can happen regardless of Dokploy's answer.
- Someone starts another manual run of the same backup at the same time, from the dashboard or another script.

To avoid confusion with scheduled runs, run the backup while its job is disabled. If another operator can run the same backup, check its run history in the dashboard.

## `listBackupFiles`

`listBackupFiles` lists the dumps in the backup's folder, newest first. Each entry is `{ name, size, modifiedAt }`. Through v0.31.7, Dokploy includes other dumps in that folder. Starting with v0.31.8, it matches the backup's `appName` and some older file names. From v0.32.0 on, it also matches the [id at the end of the name](resources/backup.md#files). It searches only the [current folder](resources/backup.md#folder). After a [prefix change](resources/backup.md#changing-the-prefix), dumps written under the earlier prefix stay in their folder and are not listed.

The provider sends the listing request once. Dokploy resolves the database's server on each request and sends that server the destination's keys. A retry could reach a server that the provider did not check. If the answer is lost, the listing fails. Calling the action again repeats every check.

Dokploy returns an empty list when rclone reports "directory not found". A missing bucket can therefore look like an empty folder. For a remote server, the provider verifies an empty listing as follows:

1. The provider checks the node and backup row again.
2. From the same server, `backup.listBackupFiles` lists the root of the destination's bucket field. The provider sends that request once.
3. If the root lists successfully, the action returns the empty list. Otherwise it returns `BackupListingUnconfirmed`. A bucket field with a path that has no objects yet can fail the same way.

The error's `cause` gives the operation and the kind of failure. It includes a description from the provider for recognized messages, such as an rclone exit or an SSH connection error. The provider drops Dokploy's text because it can expose the destination's keys or the server's address.

## `runVolumeBackup`

`runVolumeBackup` takes the resolved attributes of a [`Dokploy.VolumeBackup`](resources/volume-backup.md) that a stack deployed. It tars the volume and uploads it once, even if the scheduled job is disabled. Deploy never calls it. See [Run a volume backup now](resources/volume-backup.md#run-a-volume-backup-now) for the checks and results.
