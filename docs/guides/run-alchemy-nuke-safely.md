# Run `alchemy unsafe nuke` safely

`alchemy unsafe nuke` deletes resources without state. Use this guide to remove what Alchemy stacks left on a Dokploy instance, for example after a test run or lost state.

Nuke is not scoped to one stack. It lists every resource that any Alchemy stack created on the target, in every stage. If you only want to remove one stack, run `pnpm exec alchemy destroy`.

## Before you start

- Use an owner's or an admin's API key. With another key, nuke fails with `ReferenceInventoryIncomplete` and deletes no database.
- Check which instance the credentials reach. That is `DOKPLOY_URL` when it is set, and otherwise the URL in the selected Alchemy profile.
- Run nuke in a folder with a stack file whose providers include `Dokploy.providers()`.

## Run nuke

1. Set `DOKPLOY_NUKE_ORIGIN` to the origin of that instance. Without it, the scans fail with `NukeOriginMismatch`.

   ```sh
   export DOKPLOY_NUKE_ORIGIN="https://dokploy.example.com"
   ```

2. List what nuke would delete.

   ```sh
   pnpm exec alchemy unsafe nuke --dry-run
   ```

3. Read the list. Every row on it will be deleted, whichever stack made it.
4. Remove what blocks a delete. See [Remove the blockers](#remove-the-blockers).
5. Run nuke.

   ```sh
   pnpm exec alchemy unsafe nuke
   ```

6. Unset `DOKPLOY_NUKE_ORIGIN`.

## Remove the blockers

Nuke cannot find domains or schedules, so it refuses the workloads that hold a domain, and each database or Compose that holds a schedule.

- **A Compose with a domain.** Destroy the stack that declares the Compose, or delete its domains in the dashboard.
- **A Service with a domain.** Remove the routes of the Service by hand.
- **A database with a bound Service.** Nuke deletes no database while any Service remains on the target. It fails with `DatabaseServicesRemain`, which names the Services.
- **A database or a Compose with a schedule.** Nuke fails with `DatabaseHasDependents` or `ComposeHasDependents`, which names the schedules. Destroy the stack that declares them, or delete them in the dashboard.
- **A certificate.** Its delete fails while a host that it covers still has no other certificate.

## Workloads on a remote server

Nuke reads no state, so it has no recorded Swarm node for a [remote server](../explanation/remote-servers.md). Nuke lists these resources and deletes none of them.

| Resource on a remote server | Error |
|---|---|
| A database of any engine | `DatabaseNukeRefused` (reason `node-unrecorded`) |
| A Compose | `ComposeNukeRemoteRefused` |
| A Service | `ServiceNukeRemoteRefused` |
| A certificate | `CertificateNukeRemoteRefused` |

- Nuke sends nothing for a refused resource.
- Nuke holds back the environment and the project that hold a refused database.

To remove these resources, run `pnpm exec alchemy destroy` in the stack that declares them. Destroy has the recorded node in state.

## What nuke lists

Nuke lists these resources, by the ownership marker that a create wrote:

- Projects and applications, but never adopted ones.
- Services, Compose services, and databases other than LibSQL.
- Backups and volume backups.
- SSH keys, certificates, notifications, and Git connections.
- AI, DNS, and telemetry providers.

Nuke deletes dependents first. Backups go before workloads and databases. Workloads and databases go before environments and projects.

## What nuke never lists

Remove these in the dashboard when you no longer need them:

- Tags, links between tags and projects, and domains.
- Networks.
- LibSQL databases. Nuke also keeps the project that holds one.
- Servers.
- Schedules. Dokploy removes a schedule with its application. Nuke refuses a [database or Compose that has one](#remove-the-blockers).
- Organizations, API keys, members, and invitations.
- Vault providers.
- The instance maintenance policy, which has nothing to delete.

Nuke also keeps data:

- The data volume of each database, `<appName>-data`.
- The named volumes of each Compose.
- The dumps in each backup's bucket.

To free the space of a volume, run `docker volume rm` on the server that holds the volume, once you no longer need the data.
