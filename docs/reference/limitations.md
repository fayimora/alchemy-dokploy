# Limitations

This page lists what the provider does not do, and the gaps that you have to cover by hand.

## State and secrets

The engine stores props as they are, so these secrets sit in state. Use a state store approved for secrets.

- Application env values and pull passwords, and the content of an application's managed files.
- Database passwords, LibSQL passwords included, and a Service's bound database passwords.
- BasicAuth passwords, as props. Their attributes, create attempts, and guard records hold none.
- Compose files and env.
- Given SSH private keys, and certificate private keys.
- Notification and Git connection secrets.
- Members' first passwords.
- AI, DNS, vault, and telemetry provider secrets.

Two kinds of secret attribute sit in state too:

- An API key's `key`.
- An invitation's `invitationId` and `link`.

Other attributes hold no secret. An application's and a database's attributes hold only the random `envRevision` and `passwordRevision`.

## Renames

The provider detects a rename from the `renamedFrom` on the declaration. It reads that value from the stack, in an Alchemy field that is marked internal.

- State that moved to another logical id by other means, such as an edit of the state store, reaches the provider as ordinary state. Nothing refuses it.
- A new declaration can have `renamedFrom`, no former state, and props that are known only during the deploy. The provider refuses it during the deploy, before any write to Dokploy. Destroy drops the attempt that the deploy records in state.

## Project tags

A link has no id of its own, so a replacement cleanup detaches the old link of a `ProjectTag` by its pair. The provider therefore refuses a pair that the cleanup still holds with `ProjectTagCleanupPending`, even when someone detached the old link by hand.

## Organizations and members

- Destroy never deletes an organization, a member's account, or a membership.
- Delete an organization in the dashboard when it holds nothing.
- Remove a member, or delete an account, in the dashboard too.

## AI provider allowlist

The AI provider allowlist limits which URLs AI providers can be saved with. It does not limit where Dokploy sends requests, so it is not egress control.

## Certificates

- Dokploy shows an API key only the organizations that its user belongs to, while every organization on the instance shares one Traefik. Before you rotate or delete a certificate, check the domains of the other organizations by hand.
- Traefik loads a certificate change only after a domain write. A certificate that serves only Compose domains, or no domain, is therefore loaded at the next write of any application domain.

## Compose

- A Compose's named volumes outlive it. Destroy and nuke keep them, and nothing in the provider removes them.
- A Compose that is made again, by a replacement or drift repair, gets a new project name. It would start on new, empty volumes. The provider therefore never makes a Compose with named volumes again.
- A Compose deploys only raw `docker-compose` files of services that keep running, on a single-node Swarm. The Swarm can be on the Dokploy server or on a remote server.
- You cannot adopt existing Compose services.
- The provider never moves a Compose to another environment.

Two limits come from how Dokploy v0.31.4 handles a Compose's directories:

- Dokploy's delete of a Compose on a remote server also removes the directory of its project name on the Dokploy server. The provider therefore deletes a Compose on a remote server only while its project name is the generated name that state records.
- Dokploy empties a Compose's `code` directory at every deploy. Dokploy removes the project directory, `/etc/dokploy/compose/<appName>`, when the Compose is deleted. The provider checks binds into that directory only on the project's own containers. Do not bind another workload to a path inside a Compose project's directory.

## Databases

- A database's data volume outlives it. Destroy and nuke keep the volume, and nothing in the provider removes it.
- A database deploys only to a single-node Swarm.
- A database runs only the engine's official image. Postgres also runs the [pgvector, PostGIS, and TimescaleDB images](resources/postgres.md#extension-images).
- The provider does not create or update Postgres extensions, and it cannot move an existing database from the `postgres` image to one of those images.
- A database never moves to a new major version, to another environment, or to another server.
- Postgres, MySQL, MariaDB, Mongo, and Redis all run on a remote server. The remote live test of each has run on a real remote server.

A database write is sent once. When its answer is lost, the next read decides what happened. Dokploy may still apply a request after the run gave up on it, such as a deploy that is still pulling. If the declaration changed or was removed in between, the provider does not notice the late write. This window is known and tracked. After a run that failed on a lost answer, check the database in the dashboard.

The same holds for a port change whose answer was lost. Dokploy may still apply that request later, even after a later run closed or changed the port. After such a failure, check the port that the database's service publishes.

A remote server that is gone for good keeps a destroy of its database failing, because the provider cannot show that the service is gone there. As a last resort, forget the resource by hand:

1. Confirm that the machine and its data are gone, and that nothing still depends on the database.
2. Run `alchemy state rm <stack>/<stage>/<resource>`. The command forgets only that resource and changes only state.

## Backups and destinations

- A backup's dumps outlive it in the bucket, and nothing in the provider deletes them.
- Through v0.31.12, the Dokploy panel exits and starts again when a scheduled backup fails. Requests sent in between fail. Pass `databaseRevision`, so that a password change does not make the scheduled backup fail.
- Destinations are read only. Create, change, and delete them in the dashboard.

## Registries

- Registries are read only. Create, change, and delete them in the dashboard.
- A Docker login on Dokploy is server-wide. A login to a host can come from a registry row, a registry test, or an application's own credentials. After any such login, every application on the server can pull from that host until something logs out.

## Applications

Sources:

- Applications take Docker images, with or without their own pull login.
- Applications take Git repositories over `https`, over SSH with a `Dokploy.SshKey`, or through a Gitea, GitLab, or GitHub connection.
- There is no Bitbucket source.
- The provider refuses `buildRegistryId`, `rollbackRegistryId`, and `buildServerId`.
- Compose services take only an inline Compose file.

Git sources:

- A Git source deploys only to a single-node Swarm. It builds on the server that it runs on, which is the Dokploy server or its remote server.
- A Git source builds the newest commit of its branch. You cannot pin a commit. `commit` reports what was built when Dokploy recorded it.

Deploys:

- The provider serializes its own deploys of an application within one process, from the wait for earlier deploys to the verdict.
- External writers, such as the dashboard, another process, or a Git webhook, are not locked out. A deploy that they send during a rollout fails the rollout with `DeploymentAmbiguous`.
- The label merge reads the labels and writes them back whole. A label that someone adds in between is lost.
- A change to the published ports deploys twice and restarts the tasks twice.
- Dokploy v0.32.0 can cap memory and CPU with a resource limit profile, which needs a Dokploy license. The provider checks that the service runs with the limits that you declare. If a profile changes them, the rollout fails. Declare limits that the profile allows.
- `replicas` must be at least 1, and only replicated mode is supported. The provider refuses global mode and scaling to zero.

Previews:

- [`deployPreview`](preview-actions.md) deploys a preview, and nothing in the provider removes one. Remove it in the dashboard. Dokploy also removes it with its application.

## Remote servers

A remote server is a machine that Dokploy deploys to over SSH. See [`Dokploy.Server`](resources/server.md).

Dedicate a remote server that builds or pulls with credentials to Dokploy, with no other local accounts.

- Dokploy v0.31.4 puts SSH clone keys, Git connection tokens, and registry passwords inside the commands that it runs on the server. Another local account can read process arguments.
- Dokploy writes an SSH clone key to the shared file `/tmp/id_rsa` and does not remove it.
- The same holds on the Dokploy server.
- Serializing builds does not hide the credentials.

Dedicate a remote server that holds a certificate in the same way.

- Dokploy v0.31.4 writes the certificate's private key there as base64 inside the command that it runs.
- Dokploy writes the key to `privkey.key` with no `umask` or `chmod`. Under the common umask 022, every local account can read the file (`createCertificateFiles`, `packages/server/src/services/certificate.ts:100-128`).
- The provider cannot set the mode, because Dokploy writes the file.

Two more limits apply to builds:

- A remote server must build with Docker's default builder, as Dokploy's server setup installs it. A non-default Buildx builder that does not load images into the server's Docker can finish a build without replacing the application's image tag. The service then keeps running the previous image while `commit` reports the new checkout.
- Do not register the same machine twice as a server when its applications use SSH sources. Dokploy serializes builds per registration, not per machine.

## Redirects and BasicAuth

- Ownership of a redirect or BasicAuth entry is the id in state: nothing in Dokploy marks it, so nuke never lists them.
- Writes on one instance, domain writes included, take turns only in one process. Deploys in other processes are not locked out, and the duplicate checks are made just before each write.
- A destroy that runs while a replacement's create has no recorded outcome fails with `MiddlewareReplacementOpen` and keeps the old row. Deploy the replacement first, then destroy. A create that never lands is recovered with a row carrying its exact marker, never by deleting state: see [An open create](resources/basic-auth.md#an-open-create).
- A BasicAuth rename whose answer is lost blocks every change and destroy of the entry with `BasicAuthRenameOpen` until the entry has the new name: see [An open rename](resources/basic-auth.md#an-open-rename). A 401 or 403 page from a proxy in front of Dokploy counts as a lost answer, not a refusal.
- A BasicAuth password change, or the write-back of a lost user, whose answer is lost may still land later and set the password it sent, even after a revert. No read can rule that out, so it blocks every change and destroy of the entry with `BasicAuthUpdateOpen` until Dokploy's logs rule it out and the entry is renamed to the recovery name the error gives: see [An open change](resources/basic-auth.md#an-open-change). Each such change costs no extra request, but it needs state to record it first, so drift repair cannot send one.
- A BasicAuth rename or password change whose answer is lost, and whose entry is then deleted in the dashboard, may still remove the entry's old username from Traefik. While its application exists, it blocks the plan, every deploy, a refresh, and a destroy of the entry with `BasicAuthChangeOpen`, until Dokploy's logs rule it out and an operator adds the acknowledgement user the error names: see [An open change of a deleted entry](resources/basic-auth.md#an-open-change-of-a-deleted-entry). That user stays until it is deleted by hand.
- After Dokploy refuses a BasicAuth password change with a 400, the next deploy writes the declared password again, even when nothing changed, since Traefik may hold the refused one.
- A lost create whose row lands after the resource was destroyed is left with its marker. Delete it in the dashboard.
- When a BasicAuth entry deleted outside the stack is replaced on the same application, the old entry's cleanup counts a line with its username as the new entry's only while the new entry has that username. If the new entry is gone or renamed first, the cleanup fails with `BasicAuthRevocationUnconfirmed` while such a line is left.
- Neither writes to an application on a remote server: creates and changes fail with `MiddlewareRemoteUnsupported` before anything is sent. A BasicAuth destroy fails there too; a Redirect destroy still deletes.
- BasicAuth checks every write in the Dokploy host's Traefik files, so it needs an admin API key, which reading the middlewares file takes. Where Dokploy refuses that read, or answers something that is not a file, as Dokploy Cloud does, BasicAuth fails with `BasicAuthUnverifiable` and sends nothing.
- Those checks see user and middleware names, not hashes, so they cannot prove that Traefik holds the declared password's hash.

## LibSQL

- LibSQL is a first release: one primary on the Dokploy server, no remote server, published port, adoption, replica, Service binding, or backup.
- Its password, user, and namespaces cannot change after the create. The provider reads the row's user and password to compare them, and refuses a change or drift before any write.
- Its data volume outlives it, as for the other databases.

## Runtime logs

- The actions read at most 1,000 lines and 1,000,000 characters, and expose neither `since` nor `search`.
- A container that starts after the action's listing is not ruled out.

## Repair

`deploy` is the supported way to repair a resource that was deleted outside the stack. It plans a replacement and replans whatever uses the old id. Alchemy's drift repair rebuilds from the stored props and does not do that.
