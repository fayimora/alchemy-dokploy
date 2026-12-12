# Recover after lost state

Use this guide when the state store of a stack is gone, and the resources that the stack created still run in Dokploy.

A deploy from empty state does not find those resources. It creates new ones next to them. Reconnect the resources first.

## Before you start

- Use the same stack name, stage, and logical ids as before. The ownership markers in Dokploy name all three.
- Use credentials for the same instance and organization.
- Do not deploy until the declarations name the existing resources.

## Take back projects, applications, and databases

These resources carry an ownership marker that names the stack, the stage, the logical id, and the resource's own id. When you name such a resource by id, the provider takes it back as the stack's own.

1. Get the id of each project, application, and database from Dokploy.
2. Set the id on each declaration. Do not add `adopt(true)`.

   ```ts
   const project = yield* Dokploy.Project("App", { name: "app", projectId: "Def789" });
   const web = yield* Dokploy.Application("Web", {
     environmentId: project.defaultEnvironmentId,
     applicationId: "App456",
     source: { type: "docker", image: "traefik/whoami:v1.10" },
   });
   ```

3. Run `pnpm exec alchemy plan`. The plan must list no create for these resources.
4. Deploy.

These rules apply:

- An application or a database must be in the environment that its declaration names.
- A database password that came from `Alchemy.Random` was lost with the state. A new Random makes another one, and the deploy changes the password in the database. A MySQL or MariaDB root password cannot change, so that deploy fails. To keep a password, copy it from the database in the dashboard and declare it with `Config.Redacted` instead.
- If the marker names another stack, stage, or logical id, the provider does not take the resource back, and the deploy fails. Check the stack name and the stage.
- The provider records no ports for an application that it takes back. A declared port that the application already publishes fails the deploy with `PortConflict`. Leave `ports` out, or delete the port rows in the dashboard and deploy with `ports` again.

Keep the id in the declaration afterwards. The provider never replaces a resource that is declared by id.

## Adopt the resources that have no marker

Environments, domains, tags, and members carry no ownership marker. Adopt them as described in [Adopt existing resources](adopt-existing-resources.md).

Destroy never deletes an adopted resource. After this recovery, remove such a resource in the dashboard when you no longer need it.

## Replace the resources that cannot be taken back

No other resource can be taken back or adopted. That includes Compose services, Services, schedules, backups, SSH keys, certificates, notifications, and Git connections. A deploy creates each one again, and the old row stays in Dokploy.

1. For each such resource, decide whether a second copy can run next to the old one. A Compose that is created again starts on new, empty volumes.
2. Remove the old row in the dashboard, or leave the resource out of the stack until you have removed it.
3. Deploy.

To list the rows that Alchemy stacks created on the instance, run a dry run of nuke. The dry run deletes nothing. It lists the rows of every stack and stage, not only yours.

```sh
export DOKPLOY_NUKE_ORIGIN="https://dokploy.example.com"
pnpm exec alchemy unsafe nuke --dry-run
```

See [Run `alchemy unsafe nuke` safely](run-alchemy-nuke-safely.md) before you run nuke without `--dry-run`.

## Prevent the next loss

Keep state in a store that is backed up and approved for secrets. [Secrets in state](../explanation/secrets-in-state.md) lists what the state holds.
