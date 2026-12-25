# `Dokploy.InstanceMaintenancePolicy`

Three settings of a self-hosted instance: the build limit, the nightly Docker cleanup, and the cleanup of Traefik's access log.

Dokploy keeps them in one settings row for the whole instance. The owner or an admin of any organization can change the row.

A declaration manages only the settings that it gives. Remote servers keep their own build limit and Docker cleanup, which this resource does not manage.

```ts
import { adopt } from "alchemy/AdoptPolicy";

// First deploy, in stack dokploy-maintenance-<settings id>, stage instance.
yield* Dokploy.InstanceMaintenancePolicy("Maintenance", {}).pipe(adopt(true));

// Next deploy, replacing the declaration above.
yield* Dokploy.InstanceMaintenancePolicy("Maintenance", {
  buildsConcurrency: 1,
  enableDockerCleanup: false,
  logCleanupCron: "17 3 * * 1",
});
```

## One writer

Only one address may manage the row. If the settings row id is `s`, that address is:

- The logical id `Maintenance`, outside any namespace.
- The stack `dokploy-maintenance-s`.
- The stage `instance`.

Every other stack, stage, logical id, or namespace fails with `InstanceMaintenancePolicyWrongAddress` before any write, with every API key. [`Dokploy.InstanceMaintenancePolicy.lookup({})`](#lookup) prints the id as `settingsId`.

The address check is not a lock.

- Two state stores for the same address would both write. Keep one state store, and deploy that stack from one place at a time.
- Nothing stops a dashboard user or another API client from changing the row.

## Claim

The first deploy claims the row. It declares no props and adopts the row, with `adopt(true)` or `--adopt`.

- The claim records itself in state and writes nothing. You can therefore claim a row whose current values the provider would refuse.
- Without adoption the deploy fails, as for any resource that already exists.
- The next deploy can add the settings.

A first claim that goes wrong:

- An adopted first claim that declares a setting fails with `InstanceMaintenancePolicyClaimRequired` and writes nothing, even when the row already holds that value. The provider never takes a row with the same value as proof that this stack wrote it.
- `acknowledgeNoSshBuilds` without a setting fails sooner, with `InstanceMaintenancePolicyInvalidProps`.
- After such a refusal, deploy the claim with no props, or destroy the stack. Both work from the same state and write nothing.

## Settings

| Prop | Value |
|---|---|
| `buildsConcurrency` | A whole number from 1 to 100. |
| `enableDockerCleanup` | `true` or `false`. |
| `logCleanupCron` | A cron expression, or `null` to turn the log cleanup off. |

`logCleanupCron` follows these rules:

- It has five fields separated by single spaces: minute, hour, day of month, month, and day of week.
- Each field is a comma-separated list of `*`, numbers, and ranges.
- A `*` or a range can take a step of at least 1, as in `*/15` or `8-18/2`. A single number cannot.
- A field names each value once. Dokploy v0.32.0 refuses repeats such as `*,5` or `0,7`, so the provider refuses them on every release.
- It is at most 256 characters, and it must run at least once.
- The provider refuses strings, aliases such as `@daily`, a seconds field, and dates that never come.

These cases fail with `InstanceMaintenancePolicyInvalidProps`, which names the field and never the value:

- A prop of the wrong shape.
- An unknown key such as `serverId`.
- An `acknowledgeNoSshBuilds` other than `true`.

The provider checks every prop before the first write. A bad schedule therefore never leaves a changed build limit behind.

### Leaving a setting out

- When you leave a setting out of the props, the provider leaves it unchanged.
- Dropping a setting from the props stops managing it and changes nothing in Dokploy.
- `null` for `logCleanupCron` and `false` for `enableDockerCleanup` are values, and the provider writes them.

## Builds over SSH

A `buildsConcurrency` above 1 fails with `InstanceMaintenancePolicySshBuildsUnacknowledged`, unless the same declaration sets `acknowledgeNoSshBuilds: true`.

- Dokploy clones every Git repository over SSH through one key file. Two parallel clones can therefore use each other's key.
- The acknowledgement states that nothing on the instance, in any organization, clones over SSH. It also states that nothing will while the limit is above 1. The provider cannot check that.
- `acknowledgeNoSshBuilds` without a limit above 1 fails with `InstanceMaintenancePolicyInvalidProps`.

[`Dokploy.Application`](application-sources.md) still refuses an SSH source unless the limit is 1.

- Before you add an SSH source, set the limit to 1 in a finished deploy.
- Before you raise the limit, remove every SSH source.

## Docker cleanup

With `enableDockerCleanup` on, Dokploy prunes the Dokploy host every night at 23:50 in the host's time zone.

- The prune removes stopped containers, build cache, and every unused image and network. That includes the images of stopped applications in any organization, which a rollback may need.
- The prune leaves volumes.
- The next run can be the same night.

Dokploy sends the cleanup report to one organization's notifications:

- Until Dokploy restarts, the organization whose key turned the cleanup on.
- After a restart, the first owner's organization.

The provider never sends a value equal to the live one. Sending `true` while the cleanup is on starts a second nightly job, and turning the cleanup off does not stop that job. The provider never sends a server id, and never runs a cleanup itself.

## Log cleanup

On `logCleanupCron`, in the time zone of the Dokploy process, Dokploy cuts Traefik's access log down to its last 1,000 lines. It then signals Traefik to reopen the file.

- The provider checks only that the expression is valid.
- Every deploy that declares `logCleanupCron` reads the row and `settings.getLogCleanupStatus`. Both report the saved expression, so neither proves that a job is scheduled or that one ran.
- A schedule that was saved in the dashboard may be one that the provider would not write. It reads as `invalidLogCleanupCron: true` in place of the text. That shows as drift while the declaration manages `logCleanupCron`.

## Writes

A deploy runs these steps:

1. It reads the row.
2. It takes the build limit, the Docker cleanup, and the log cleanup, in that order. It writes each declared setting that differs, and reads it back before the next.
3. When the declaration gives `logCleanupCron`, `settings.getLogCleanupStatus` must report it, whether this deploy or an earlier one wrote it.
4. A final read must hold every declared value.

Two failures are possible:

- **`InstanceMaintenancePolicyConflict`.** Step 3 or step 4 does not agree. The error names the fields that another writer changed meanwhile.
- **`InstanceMaintenancePolicyWriteUnconfirmed`.** A write was refused, lost, answered with anything but `true`, or not found in the read back. The error names the field that may have changed. The provider sends nothing after it and undoes nothing.

The next deploy reads the row again and writes only what still differs.

Each setting is a separate request, and the three are not one transaction. Dokploy keeps an audit entry for every setter call, and the entry stays when a later write restores the value.

## Drift

- Drift detection reads the settings that the declaration manages. A change to one of them in the dashboard shows as drift, and the next deploy or drift repair writes the declared value back.
- A change to a setting that the declaration leaves out does not show as drift.

## What is refused

| Case | Error |
|---|---|
| Dokploy Cloud, which has no settings row. This applies to a declaration and to a lookup. | `InstanceMaintenancePolicyUnsupported` (reason `cloud`) |
| An API key that is not an owner's or an admin's. | `InstanceMaintenancePolicyUnsupported` (reason `role`) |
| A replacement of the resource. | `InstanceMaintenancePolicyUnsupported` (reason `replacement`) |
| A state record that this provider did not write. | `InstanceMaintenancePolicyStateInvalid` |
| A reconcile with no recorded claim. | `InstanceMaintenancePolicyClaimRequired` |

A key of another organization, another origin, or a settings row with another id fails the target check and writes nothing.

## Attributes

| Attribute | Value |
|---|---|
| `settingsId` | The id of the settings row. |
| `target` | The Dokploy instance. |
| `claimed` | Whether the claim is recorded. |
| Each managed setting | The live value, or `invalidLogCleanupCron`. |

## Destroy

Destroy forgets the claim and writes nothing.

- The settings stay as the last deploy left them.
- A new claim needs adoption again.
- Nothing restores the values from before the first deploy. A read cannot tell this stack's write from an identical one that was made in the dashboard.

## Lookup

`Dokploy.InstanceMaintenancePolicy.lookup({})` reads `settingsId`, `target`, and all three settings with any member's key. It claims nothing.

- Use it from stacks other than the writer stack.
- A lookup in the writer stack is not supported. The engine refuses it only when that stack's state already records the managed row, so do not count on the refusal.

## Nuke

For `alchemy unsafe nuke`, `list` returns nothing.
