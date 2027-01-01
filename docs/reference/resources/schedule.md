# `Dokploy.Schedule`

A cron job that Dokploy runs in a container of an application, of one Compose service, or of a database. The job runs where the workload runs, on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md).

```ts
yield* Dokploy.Schedule("Cleanup", {
  workload: { composeId: web.composeId, service: "web" }, // or { applicationId }, { postgresId }
  cron: "0 3 * * *",
  timezone: "Europe/Berlin", // default UTC
  command: "rm -rf /tmp/cache/*",
  shell: "sh", // default sh; Dokploy's own default bash is missing from many images
  enabled: true, // default true
  name: "cleanup", // defaults to a generated name
});
```

## Props

`workload` names one of these:

- `{ applicationId }` for an application.
- `{ composeId, service }` for one service of a Compose.
- `{ postgresId }`, `{ mysqlId }`, `{ mariadbId }`, `{ mongoId }`, `{ redisId }`, or `{ libsqlId }` for a database.

A command in a database's container can use the client in its image, such as `psql`:

```ts
yield* Dokploy.Schedule("Vacuum", {
  workload: { postgresId: db.postgresId },
  cron: "0 4 * * 0",
  command: "psql -U app -d app -c 'vacuum analyze'",
});
```

The provider checks `cron` before any request, by the rules that Dokploy uses to save and run it. It also refuses `H`, which Dokploy accepts.

- `cron` accepts five fields, six fields with seconds first, or a macro such as `@daily` or `@weekdays`.
- A shorter form such as `* *` is refused. Write `*` for each leading field that is missing: `* * * * *`.
- A field that names a value twice is refused. Examples are `*,5` and, for the day of week, `0,7`. Name each value once.
- An expression with no next run is refused, such as `0 0 30 2 *`.
- `H`, for which Dokploy draws a value, is refused. Dokploy draws it again whenever it schedules the job, such as after a restart of the panel. Write the value.
- The provider sends the expression without spaces around it, as Dokploy stores it.

A refused `cron` fails with `ScheduleInvalidProps`, and the message says what to change. Provider versions through v0.1.1 accepted short forms and repeated values. See [Upgrade to Dokploy v0.32.3](../../README.md#upgrade-to-dokploy-v0323).

If an expression restricts both the day of month and the day of week, Dokploy runs it on a day that matches either. A step such as `*/1` restricts a field too. Use `*` for a field that you do not restrict.

- A `timezone` that `Intl` does not know fails with `ScheduleInvalidProps`.
- `command` sits in state and attributes as given. Keep secrets in the workload's env and read them from there.

## Attributes

| Attribute | Value |
|---|---|
| `scheduleId` | The schedule's id. |
| `appName` | The schedule's generated name in Dokploy. |
| `name` | The schedule's display name. |
| `workload` | The application, Compose service, or database that runs the job. |
| `cron`, `timezone` | The expression and time zone. |
| `command`, `shell` | The command and shell. |
| `enabled` | Whether Dokploy runs the job. |
| `target` | The Dokploy instance. |
| `serverId`, `nodeId` | The server and its Swarm node, for a remote workload. |
| `markerValue` | The stack, stage, and logical id that the state was written for. |
| `attempt` | The create's token, present until the provider writes the real name. |

## Ownership

The `scheduleId` in state is the proof of ownership, together with the target and the workload checks. Dokploy has no field for an ownership marker on a schedule. These cases fail with `ScheduleOwnershipChanged`, and the provider does not change the row:

- The state was written for another stack, stage, or logical id.
- The row runs in another workload than state records.
- The row runs in another workload when it is read right after a write.

## Writes

A create runs these steps:

1. The provider records a random token in state.
2. It sends the schedule disabled, with the token in its `name`.
3. It records the schedule's id, then sends a full write with every field, the real name, and the declared `enabled`.
4. It reads the row. A field that the row does not hold fails with `ScheduleWriteNotApplied`.

That read shows the configuration that Dokploy saved, not a running job, because Dokploy keeps its jobs in memory.

- After an interrupted create, the provider finds the schedule again only in the declared workload and only by that token, never by its declared name. Two matches fail with `ScheduleOwnershipAmbiguous`.
- Provider versions through v0.1.1 sent the token only in `description`. Dokploy v0.32.0 dropped that field. If such a create was never confirmed before the panel's upgrade, nothing shows which schedule it made. While the workload has any schedule, the deploy fails with `ScheduleAttemptUnidentifiable` and sends nothing. The create left its schedule disabled, but other schedules can be disabled too. Delete one in the dashboard only if you know that your stack made it. Then remove only the Schedule declaration, deploy, and restore the declaration.

## Remote servers

A schedule has no `serverId` prop. Dokploy keeps the jobs in the Dokploy panel's memory. At each tick, Dokploy uses SSH to run `docker exec` in the running container of a remote workload. Dokploy keeps each run's log under `/etc/dokploy/schedules/<appName>` on that server. See `runCommand` in `packages/server/src/utils/schedules/utils.ts` and `createDeploymentSchedule` in `packages/server/src/services/deployment.ts`.

### Placement checks

Before a create, the provider reads the workload's server and its Swarm. The server must be active, be a deploy server, and have an SSH key. Its Swarm must consist of exactly one ready and active manager node. Otherwise the deploy fails with `WorkloadServerUnusable` and writes nothing.

State records `serverId` and `nodeId` before the create. A retry after a lost create answer checks both again. Before a create, update, or delete on a remote server, the provider reads the recorded server's Swarm and then checks the row that authorizes the request:

- For a create, the workload must still hold its marker and run on the recorded server.
- For an update or delete, the state must be this resource's, and one `schedule.one` read checks the workload and the workload's server against state. The row must not name a server of its own.

The row read catches a transfer that happens during the Swarm read. When a plan keeps an existing schedule, it checks placement even if nothing changes. The provider reads the remote Swarm before it reads the row for the placement check. On the Dokploy server, the placement check reads only the row.

A transfer in the dashboard keeps the workload id. If the workload moves to another server or between a remote server and the Dokploy server, the check fails with `ScheduleWorkloadMoved`. A schedule from before remote support records no server and counts as made on the Dokploy server.

If Swarm reports another node, the check fails with `WorkloadServerUnusable` (reason `node-changed`). If Dokploy cannot reach the server, the Swarm read fails. In each case, the provider writes and deletes nothing.

### Workload transfers in the dashboard

Dokploy can already run an enabled job in the new place after a transfer. The provider does not follow the workload. Before a planned transfer, deploy the schedule with `enabled: false`.

If the first full write landed, delete the schedule in the dashboard. The next deploy makes it where the workload runs now, and a destroy finds it gone. Logs of earlier runs stay where Dokploy wrote them.

If the first full write did not land, `ScheduleWorkloadMoved` gives the token `alchemy-create-attempt/v1/<token>`. It gives the token even if state already has the schedule's id. If the create made a row, its `name` holds that token. Once the first full write lands, the error gives the advice for an established schedule instead.

For a create whose first full write did not land:

1. If a row holds the token, delete that row, not a row matched by name.
2. Remove only the Schedule declaration.
3. Apply the removal.
4. Restore the declaration.
5. Deploy. The provider creates the schedule where the workload runs now.

### Server overrides

Dokploy v0.31.4 accepted a `serverId` on a schedule in a workload. Dokploy v0.32.0 and later refuse one, but a row from before can still hold it. The delete removes the log folder on that server, and leaves the one on the workload's server. See `deleteSchedule` in `packages/server/src/services/schedule.ts`.

The provider never sets the override. A row that names its own server fails every write or delete with `ScheduleServerOverridden`, including destroy. The error names the server, and the provider sends nothing. Dokploy v0.32.0 does not let an update change the field. Delete the schedule in the dashboard, which also removes its log folder on that server. The next deploy makes the schedule again.

These checks follow the Dokploy v0.31.4 source. The tests for the checks run against a fake. The live test in `test/live/remote/Schedule.test.ts` passed on a real remote server with Dokploy v0.32.3: a schedule ran in an application's container on the server.

## Drift

- Drift repair does not make a schedule that is gone from Dokploy again, because it cannot record the token first. It fails with `ScheduleRepairNeedsDeploy`, and a deploy makes the schedule again.
- Every `read` for drift checks placement as the plan does. A transfer, a changed node, or an unreachable server makes drift fail rather than report an unchanged schedule.
- If the last placement read no longer finds the schedule, drift reports it missing once a fresh list of its workload agrees. Drift fails while the list still shows the schedule.

## What is refused

These cases fail with `ScheduleUnsupported`:

| Reason | Case |
|---|---|
| `adoption` | A `scheduleId` prop. You cannot adopt an existing schedule. |
| `unmanaged` | A workload with no Alchemy ownership marker for its own id. The provider accepts an application, Compose, or database from this stack or another Alchemy stack. It refuses one made by hand. |

The reason `remote-server` stays in the type so that code that handles it still compiles. The provider never raises that reason.

The provider does not support host scripts. Dokploy calls these the `server` and `dokploy-server` schedule types.

## Destroy

- The state must be this resource's, and the row must still run in the workload that state records. Otherwise destroy fails with `ScheduleOwnershipChanged` and deletes nothing.
- The workload must still run where state records. Destroy checks the placement as it does for a write. The checks can fail with `ScheduleWorkloadMoved`, `ScheduleServerOverridden`, or `WorkloadServerUnusable`.
- Dokploy answers `true` to a delete for any id. A schedule that still answers after the delete therefore fails with `ScheduleDeleteUnconfirmed`.
- A schedule that its workload took with it counts as deleted.
- A database refuses its own destroy with `DatabaseHasDependents` while a schedule still runs in it. A stack that declares both deletes the schedule first.
- Dokploy deletes the log folder on the workload's remote server over SSH. If Dokploy cannot reach that server, the delete fails and keeps the schedule. See `deleteSchedule` in `packages/server/src/services/schedule.ts`.

## Workload changes

A schedule never moves. A change of `workload` to another application, Compose, service, or database replaces the schedule.

- The provider deletes the old schedule, and shows it gone, before it creates the new schedule. The two schedules never both run, even when the run stops in between. In that case, no schedule exists until the next deploy.
- Before the delete, the provider refuses props that would fail. It also refuses a workload that no Alchemy stack manages. A workload on a server that the schedule cannot use fails with `WorkloadServerUnusable`.
- These refusals also apply when the new workload is known only once its upstream deploys.

A schedule under `RemovalPolicy.retain()` cannot move to another workload, because the engine would keep the old schedule beside the new one. The plan refuses the move before any write with `ScheduleUnsupported` (reason `retained`). The refusal also applies when the new workload is known only once its upstream deploys. To move such a schedule:

1. Remove `retain()`.
2. Deploy the move.
3. Add `retain()` back.

## Nuke

For `alchemy unsafe nuke`, `list` returns nothing. A schedule has no field for the ownership marker, so nuke cannot tell which schedules a stack created. Destroy the stacks that declare them, or delete them in the dashboard. Nuke of an application also removes its schedules. Nuke refuses a Compose or a database that still has one, with `ComposeHasDependents` or `DatabaseHasDependents`. See [Remove the blockers](../../guides/run-alchemy-nuke-safely.md#remove-the-blockers).
