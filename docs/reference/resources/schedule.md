# `Dokploy.Schedule`

A cron job that Dokploy runs in a container of an application or of one Compose service. The job runs where the workload runs, on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md).

```ts
yield* Dokploy.Schedule("Cleanup", {
  workload: { composeId: web.composeId, service: "web" }, // or { applicationId }
  cron: "0 3 * * *",
  timezone: "Europe/Berlin", // default UTC
  command: "rm -rf /tmp/cache/*",
  shell: "sh", // default sh; Dokploy's own default bash is missing from many images
  enabled: true, // default true
  name: "cleanup", // defaults to a generated name
});
```

## Props

The provider reads `cron` before any request, the way Dokploy's scheduler reads it. That scheduler uses cron-parser 4.9.0 through v0.31.13, and cron-parser 5.11.0 from v0.32.0 on. The provider accepts only an expression that both read, whichever release it is connected to. An accepted schedule therefore keeps running after an upgrade of the panel.

- `cron` accepts five fields, six fields with seconds first, or a macro such as `@daily`. It can be at most 1,000 characters long.
- A shorter form such as `* *` is refused, because Dokploy v0.32.0 refuses it. Write `*` for each leading field that is missing: `* * * * *`.
- A field that names a value twice is refused, because Dokploy v0.32.0 refuses it. Examples are `*,5` and, for the day of week, `0,7`. Name each value once.
- An expression that only one of the two parsers reads is refused. Examples are `@weekdays` and `H`, which only v0.32.0 reads.
- An expression that neither parser reads is refused. So is an expression with no next run, such as `0 0 30 2 *`.
- The provider sends the expression without spaces around it, as Dokploy v0.32.0 stores it.

A refused `cron` fails with `ScheduleInvalidProps`, and the message says what to change. Provider versions through v0.1.1 accepted short forms and repeated values. Dokploy v0.32.0 does not run a schedule that an earlier release saved with a repeated value, so change such a `cron` before you upgrade the panel.

The two parsers can place an expression on different days if it restricts both the day of month and the day of week, and one of them only with a step, such as `*/1`. Use `*` for a field that you do not restrict.

- A `timezone` that `Intl` does not know fails with `ScheduleInvalidProps`.
- `command` sits in state and attributes as given. Keep secrets in the workload's env and read them from there.

## Attributes

| Attribute | Value |
|---|---|
| `scheduleId` | The schedule's id. |
| `appName` | The schedule's generated name in Dokploy. |
| `name` | The schedule's display name. |
| `workload` | The application or Compose service that runs the job. |
| `cron`, `timezone` | The expression and time zone. |
| `command`, `shell` | The command and shell. |
| `enabled` | Whether Dokploy runs the job. |
| `target` | The Dokploy instance. |
| `serverId`, `nodeId` | The server and its Swarm node, for a remote workload. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token, present until the provider writes the marker. |

## Ownership

The ownership marker sits in the row's `description`. These rows fail with `ScheduleOwnershipChanged`, and the provider does not change them:

- A row whose `description` is no longer this resource's marker.
- A row that runs in another workload than state records.
- A row that runs in another workload when it is read right after a write.

Dokploy v0.32.0 removed the `description` of schedules. On that release, the `scheduleId` in state is the proof of ownership, together with the target and the workload checks. A schedule from an earlier release stays as it is after an upgrade. On a release that has the field, an empty `description` still fails with `ScheduleOwnershipChanged`.

## Writes

A create runs these steps:

1. The provider records a random token in state.
2. It sends the schedule disabled, with the token in its `name` and `description`.
3. It records the schedule's id, then sends a full write with every field, the real name, the ownership marker in `description`, and the declared `enabled`.
4. It reads the row. A field that the row does not hold fails with `ScheduleWriteNotApplied`.

That read shows the configuration that Dokploy saved, not a running job, because Dokploy keeps its jobs in memory.

- After an interrupted create, the provider finds the schedule again only in the declared workload and only by that token, never by its declared name. Two matches fail with `ScheduleOwnershipAmbiguous`.
- Provider versions through v0.1.1 sent the token only in `description`. If such a create was never confirmed and the panel has since been upgraded to Dokploy v0.32.0, nothing shows which schedule it made. While the workload has any schedule, the deploy fails with `ScheduleAttemptUnidentifiable` and sends nothing. Delete the leftover schedule in the dashboard; the create left it disabled. Then remove only the Schedule declaration, deploy, and restore the declaration.

## Remote servers

A schedule has no `serverId` prop. Dokploy keeps the jobs in the Dokploy panel's memory. At each tick, Dokploy v0.31.4 uses SSH to run `docker exec` in the running container of a remote workload. Dokploy keeps each run's log under `/etc/dokploy/schedules/<appName>` on that server. See `packages/server/src/utils/schedules/utils.ts:59-109` and `packages/server/src/services/deployment.ts:448-505`.

### Placement checks

Before a create, the provider reads the workload's server and its Swarm. The server must be active, be a deploy server, and have an SSH key. Its Swarm must consist of exactly one ready and active manager node. Otherwise the deploy fails with `WorkloadServerUnusable` and writes nothing.

State records `serverId` and `nodeId` before the create. A retry after a lost create answer checks both again. Before a create, update, or delete on a remote server, the provider reads the recorded server's Swarm and then checks the row that authorizes the request:

- For a create, the workload must still hold its marker and run on the recorded server.
- For an update or delete, one `schedule.one` read checks the marker, the workload, and the workload's server against state. The row must not name a server of its own.

The row read catches a transfer that happens during the Swarm read. When a plan keeps an existing schedule, it checks placement even if nothing changes. The provider reads the remote Swarm before it reads the row for the placement check. On the Dokploy server, the placement check reads only the row.

A transfer in the dashboard keeps the workload id. If the workload moves to another server or between a remote server and the Dokploy server, the check fails with `ScheduleWorkloadMoved`. A schedule from before remote support records no server and counts as made on the Dokploy server.

If Swarm reports another node, the check fails with `WorkloadServerUnusable` (reason `node-changed`). If Dokploy cannot reach the server, the Swarm read fails. In each case, the provider writes and deletes nothing.

### Workload transfers in the dashboard

Dokploy can already run an enabled job in the new place after a transfer. The provider does not follow the workload. Before a planned transfer, deploy the schedule with `enabled: false`.

If the provider had already written the ownership marker, delete the schedule in the dashboard. The next deploy makes it where the workload runs now, and a destroy finds it gone. Logs of earlier runs stay where Dokploy wrote them.

If the first full write did not land, `ScheduleWorkloadMoved` gives the token `alchemy-create-attempt/v1/<token>`. It gives the token even if state already has the schedule's id. If the create made a row, its `name` or `description` holds that token. Once the marker write lands, the error gives the advice for an established schedule instead.

For a create whose first full write did not land:

1. If a row holds the token, delete that row, not a row matched by name.
2. Remove only the Schedule declaration.
3. Apply the removal.
4. Restore the declaration.
5. Deploy. The provider creates the schedule where the workload runs now.

### Server overrides

Dokploy accepts a `serverId` on any schedule update. Its delete removes the log folder on that server before it removes the folder on the workload's server. See `packages/server/src/services/schedule.ts:142-160`.

The provider never sets the override. A row that names its own server fails every write or delete with `ScheduleServerOverridden`, including destroy and nuke. The error names the server, and the provider sends nothing. To clear the override, call `schedule.update` with `serverId: null` and the schedule's other fields.

These checks follow the Dokploy v0.31.4 source. The tests for the checks run against a fake. The live test in `test/live/remote/Schedule.test.ts` has not run, so the provider has not tested a schedule on a remote server.

## Drift

- Drift repair does not make a schedule that is gone from Dokploy again, because it cannot record the token first. It fails with `ScheduleRepairNeedsDeploy`, and a deploy makes the schedule again.
- Every `read` for drift checks placement as the plan does. A transfer, a changed node, or an unreachable server makes drift fail rather than report an unchanged schedule.
- If the last placement read no longer finds the schedule, drift reports it missing once a fresh list of its workload agrees. Drift fails while the list still shows the schedule.

## What is refused

These cases fail with `ScheduleUnsupported`:

| Reason | Case |
|---|---|
| `adoption` | A `scheduleId` prop. You cannot adopt an existing schedule. |
| `unmanaged` | A workload with no Alchemy ownership marker for its own id. The provider accepts an application or Compose from this stack or another Alchemy stack. It refuses one made by hand. |

The reason `remote-server` stays in the type so that code that handles it still compiles. The provider never raises that reason.

The provider does not support host scripts. Dokploy calls these the `server` and `dokploy-server` schedule types.

## Destroy

- The row must still hold the marker and run in the workload that state records. Otherwise destroy fails with `ScheduleOwnershipChanged` and deletes nothing.
- The workload must still run where state records. Destroy checks the placement as it does for a write. The checks can fail with `ScheduleWorkloadMoved`, `ScheduleServerOverridden`, or `WorkloadServerUnusable`.
- Dokploy answers `true` to a delete for any id. A schedule that still answers after the delete therefore fails with `ScheduleDeleteUnconfirmed`.
- A schedule that its workload took with it counts as deleted.
- Dokploy deletes the log folder on the workload's remote server over SSH. If Dokploy cannot reach that server, the delete fails and keeps the schedule. See `packages/server/src/services/schedule.ts:142-171`.

## Workload changes

A schedule never moves. A change of `workload` to another application, Compose, or service replaces the schedule.

- The provider deletes the old schedule, and shows it gone, before it creates the new schedule. The two schedules never both run, even when the run stops in between. In that case, no schedule exists until the next deploy.
- Before the delete, the provider refuses props that would fail. It also refuses a workload that no Alchemy stack manages. A workload on a server that the schedule cannot use fails with `WorkloadServerUnusable`.
- These refusals also apply when the new workload is known only once its upstream deploys.

A schedule under `RemovalPolicy.retain()` cannot move to another workload, because the engine would keep the old schedule beside the new one. The plan refuses the move before any write with `ScheduleUnsupported` (reason `retained`). The refusal also applies when the new workload is known only once its upstream deploys. To move such a schedule:

1. Remove `retain()`.
2. Deploy the move.
3. Add `retain()` back.

## Nuke

For `alchemy unsafe nuke`, `list` returns every schedule that an Alchemy stack created on the target. It finds them by their `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).

The result includes the server where the workload runs.

Schedules on Dokploy v0.32.0 have no field for the marker, so nuke cannot tell which schedules a stack created. It lists none there. Destroy the stacks that declare them, or delete them in the dashboard. Nuke of the application or Compose also removes its schedules.

Nuke deletes schedules before applications, Compose services, environments, and projects.

Nuke does not delete a schedule whose workload was on a remote server when listed or is on one now. Nuke reads no state and has no recorded Swarm node to verify the machine that Dokploy would act on. It fails with `ScheduleNukeRemoteRefused`, names the schedule and server, and sends no delete.

A row that names a server of its own fails first with `ScheduleServerOverridden`, wherever its workload runs. The error names that server. Either failure holds back the workload, environment, and project. Destroy the schedule from the stack that created it, or delete it in the dashboard.
