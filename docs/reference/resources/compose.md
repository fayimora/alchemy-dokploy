# `Dokploy.Compose`

A raw Docker Compose file that Dokploy runs with `docker compose` on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md). The resource also manages the Traefik domains of the file's services.

```ts
const web = yield* Dokploy.Compose("Web", {
  environmentId: project.defaultEnvironmentId,
  name: "web", // defaults to a generated name
  composeFile: `services:
  web:
    image: traefik/whoami:v1.11
    environment:
      TOKEN: \${TOKEN}
`,
  env: { TOKEN: yield* Config.Redacted("TOKEN") },
  domains: { main: { service: "web", host: "web.example.com", port: 80 } },
  rollout: { timeout: "10 minutes", settle: "10 seconds" },
});
```

## Props

### `composeFile`

The provider parses `composeFile` before any request. A file that Dokploy would deploy otherwise than written fails with `ComposeFileInvalid`. The error names the reason and the place, and never the text.

The provider refuses these items in the file:

- `build`. Dokploy writes the generated `.env` into the project, and an ordinary `COPY .` would bake it into the image.
- `container_name`, `include`, `extends`, and `profiles`.
- YAML anchors and merge keys.
- `traefik.` and `run.alchemy.` labels. Use `domains` for routing.
- Relative or interpolated bind mounts.
- Binds into `/etc/dokploy/compose`.
- A volume `name` that contains `$` when the project makes the volume. State records each such volume by Docker name before sending the deploy. An `external` volume name may use interpolation.

Every service must keep running. `runOnce` is for a service that runs to completion, such as a migration. It fails with `ComposeInvalidProps` before anything is written, because the rollout cannot verify such a service.

### `env`

- The provider writes `env` to the project's `.env`, which `${VAR}` in the file reads.
- When you set `env`, the resource owns the whole env. When you omit it, the provider leaves the live env unchanged.
- The provider refuses a value that holds `${`, because Dokploy expands it.

### Secrets in state

- The file and `env` sit in state as given, because the engine stores the props. The local store unwraps `Redacted` values. Use a state store approved for secrets.
- Neither the file nor `env` reaches attributes, errors, logs, or spans.

### `domains`

`domains` are routes by a stable key. Each route goes to a `service` of the file, and follows the same rules as [`Dokploy.Domain`](domain.md). The provider refuses two routes on the same host and path.

### `rollout`

| Field | Default | Maximum |
|---|---|---|
| `rollout.queueTimeout` | 5 minutes | 1 hour |
| `rollout.timeout` | 10 minutes | 1 hour |
| `rollout.settle` | 10 seconds | 5 minutes |

Each duration must be positive. Changing only these durations, or `name`, deploys nothing.

### `serverId`

The `serverId` prop identifies the remote server that runs the raw `docker-compose` file. For example, `serverId: edge.serverId` selects `edge`. When you omit `serverId`, Dokploy runs the project on the Dokploy server.

## Attributes

| Attribute | Value |
|---|---|
| `composeId` | The Compose's id. |
| `appName` | The Compose project name. |
| `name` | The Compose's display name. |
| `environmentId` | The environment's id. |
| `target` | The Dokploy instance. |
| `markerValue` | The ownership marker. |
| `services` | The Compose services. |
| `volumes` | Docker names of the named volumes that the last successful file makes. |
| `pendingVolumes` | Docker names of volumes that a deploy may have made and that `volumes` does not hold. These come from deploys that did not succeed or volumes that an earlier file declared. |
| `revisions`, `pendingRevisions` | The verified revisions and the revisions pending verification. |
| `domains` | The domains, each with its `domainId` and `uniqueConfigKey`. |
| `deploymentId` | The deployment's id. |
| `containers` | The full ids that each service's containers had when the last rollout verified them. |
| `serverId`, `nodeId` | The server and its Swarm node, for a remote Compose. |
| `rolloutPending`, `neverDeployed` | Whether a rollout is pending and whether the provider has never sent a deploy. |

Neither the file nor the env reaches attributes, a lookup, or an error.

## Ownership

The ownership marker is the row's `description`. It holds the stack, stage, logical id, and the Compose's id.

- Right before each write, before the send, and before destroy, the row must still hold the value that state recorded. Otherwise the operation fails with `ComposeOwnershipChanged`.
- Before each write of the file, env, settings, or a domain, the provider reads the row again. The row must still be in the recorded environment and organization, on the recorded server, and of a kind the provider supports. On a remote server, Swarm must still report the recorded node. If a check fails, the provider sends neither that write nor any later write.

### Interrupted creates

After a crash between the create and the state write, the provider finds the Compose again only in the environment it was sent to. On the Dokploy server, it matches the name and the generated `appName`, with no description or with this resource's marker. Two matches fail with `ComposeOwnershipAmbiguous`.

On a remote server, the provider records the create before it sends the request. It searches only on that server and matches the generated `appName` without checking the display name. A dashboard rename therefore does not hide the row from deploy or destroy. A matching `appName` with another description fails with `ComposeOwnershipChanged` instead of counting as absent. State keeps the create record.

After an interrupted create, do not move the Compose to another environment in the dashboard until a deploy has recorded it.

## Rollout

A deploy holds one lock per Compose in this process, from the wait for earlier deploys to its verdict. It runs these steps:

1. It writes the file with the ownership marker and a revision as labels on every service.
2. It writes the env and the domains.
3. It sends one deploy.
4. It waits until every service runs exactly its replicas as containers of this deploy. The containers must carry the declared Traefik labels, be healthy where the file has a health check, and stay stable for `settle`.

### Revisions

- A service whose config is unchanged keeps its container and its revision.
- Any env change gives every service a new revision, because the provider cannot tell which services read a variable.
- Revisions are random tokens. They are never derived from the file or the env.

### Checks during a rollout

- The provider reads the row and its domains before the send, and again before success. The file, env, `.env` setting, command, deploy on push, and domain rows must be the ones that the provider wrote. Otherwise the deploy fails with `ComposeConfigChanged`.
- With `env` omitted, the env must still be the env that the row held when the deploy began. The provider compares it in memory and never writes or keeps it.

A failed rollout is `ComposeDeploymentFailed`, `ComposeDeploymentAmbiguous`, `ComposeDeploymentTimedOut`, or `ComposeDeploymentLost`. The provider keeps the revisions that a failed rollout wrote apart from the verified revisions. The next deploy of the same file therefore deploys again and expects the same labels.

### Checks before any write

- Every container in the project must be this Compose's, or the project must be shown empty. Otherwise the deploy fails with `ComposeContainersUnverifiable`.
- Before the provider sends a deploy, it checks the project containers the same way as [destroy](#project-container-check).
- Dokploy empties the project's files at every deploy. The live file must therefore be one that the provider could have written. No container may bind a path in the project directory or in a directory above it. Otherwise the deploy fails with `ComposeProjectFilesAtRisk`. A relative bind that was added in the dashboard would lose its data.

### Volume backups at risk

Before a deploy writes a new file or rolls out, the provider lists the Compose's volume backups.

- An enabled volume backup is at risk when its service no longer mounts, in the new file, the Docker volume that the backup tars. The volume can be external or not. The volume backup can come from a `Dokploy.VolumeBackup` or from the dashboard.
- The deploy then fails with `ComposeVolumeBackupsAtRisk`, which names the volume backups, and writes nothing. Their jobs would go on tarring a volume that the service no longer uses.
- The plan runs this check once the new file is known. A refused deploy therefore leaves the Compose's state as it was, and reverting the file plans no change to its volume backups.
- The deploy runs the check again right before the write.
- Disable or remove those volume backups first.
- A disabled volume backup does not hold a deploy back. Destroy never runs this check.

## Remote servers

The same file and rollout rules apply on remote servers. The remote server's Traefik serves the domains from labels on the containers.

### Registry credentials

At each deploy, Dokploy tries to log the remote server in to every saved registry in the organization, even for public images. Use a server you trust with all those credentials.

The API key needs permission to list registries. Before a remote deploy, the provider checks each saved address. A local or invalid address fails with `ComposeRemoteCredentialRefused` because it can reach a different host on the server. The provider checks again before it queues the deploy. Dokploy reads the registry list when the job runs, so avoid changing registries while a deploy is pending.

### Server and node checks

Before a create and before each deploy that writes or rolls out, the provider reads the server and its Swarm. The server must be active, be a deploy server, and have an SSH key. Its Swarm must consist of exactly one ready and active manager node. Otherwise the deploy fails with `WorkloadServerUnusable` and writes nothing. The `nodeId` attribute records that node.

Every plan and every `read` for drift checks the remote Swarm, even if the plan changes nothing. If the server's address now reaches another node, the check fails with `ComposeNodeChanged`. A deploy checks again before each write and fails with `WorkloadServerUnusable` (reason `node-changed`). A destroy cannot verify containers on a different node and fails with `ComposeContainersUnverifiable` (reason `server-unproven`). A plan on the Dokploy server does not read its Swarm node.

Every Docker read during deploy or destroy goes to the remote server's Docker. The provider accepts the result only between two reads of Swarm that both report the recorded node. An unreachable server never counts as having no containers.

The provider accepts a container listing as complete only when it includes the server's Traefik container, `dokploy-traefik`. If Docker does not list that container before a create, the create fails with `ComposePanelContainerMissing`.

### Server transfers

A Compose never moves between servers or between a remote server and the Dokploy server. Changing `serverId` or declaring one the plan cannot resolve fails with `ComposeReplacementRefused` (reason `server`).

A transfer in the dashboard keeps the same Compose id. The provider checks the server on each read before a write, deploy, delete, or state write. If the row is on another server than the declared or recorded server, the operation fails with `ComposeNotOnServer` before the write.

### Create records

Before the provider sends a create to a remote server, state records the server and the Swarm node that the provider checked. If the answer is lost, the provider recovers the Compose only on that server and records it with that node. If the server has a Compose with the name of an interrupted create but state has no create record, the operation fails with `ComposeCreateUnrecorded`. The provider changes nothing.

Drift repair cannot record the create intent because the state row is not in flight. It fails with `ComposeRepairNeedsDeploy` and creates nothing.

If state still holds the Compose and the server now reports a different node, the create fails with `ComposeNodeChanged` and names both nodes. The project may still run on the old machine. Check that machine, then run an ordinary deploy.

If a retry finds no Compose from an earlier intent on the declared server, the provider treats that attempt as having created nothing. The retry sends the create to the machine that the server's registration names now. The provider notes that it replaced the intent if the engine has not already cleared the intent from state.

These checks follow the Dokploy v0.31.4 source and the remote probes. The tests for the checks run against a fake. The live tests in `test/live/remote/Compose.test.ts` passed on a real remote server with Dokploy v0.32.1. They deploy, update, and destroy a raw Compose, and fail a destroy while Dokploy cannot reach the server.

## Networks on another server

A Compose can join a [`Dokploy.Network`](network.md) only on its own server. Before each create or update, the provider refuses only a literal network name that it can prove belongs to another server. Docker handles interpolated names.

### Networks the provider checks

The provider takes the Docker name of each external network that a service is shown to join. It uses `name`, then the legacy `external.name`, then the network key. It looks at literal entries or keys in the service's `networks`. It also takes each service's `network_mode` that names a network the file does not make.

- A service with no network and no mode joins `default`.
- An empty `network_mode: ""` lets the service join its listed networks. The key alone still prevents the service from joining `default` by default.
- Dokploy adds `default` to the networks of a service that a `domains` entry routes.
- Compose drops networks that no service joins. The provider does not check an external network that no service is shown to join. For example, only a service whose network list interpolates may join it.

Compose reads a literal `external` as a boolean, including `yes`, `on`, `no`, and `off`. A network whose `external` value interpolates is neither checked nor counted as a network that the file makes.

Compose fills in expressions such as `${NETWORK}` and `${NETWORK:-shared}` at deploy time. The values come from the deploy's shell, variables that Dokploy sets, and the `.env` file that Dokploy writes from `env`. The provider does not know those values before the deploy. A network name, an `external` flag, a `network_mode`, or an entry in a service's `networks` can interpolate. So can a value nested under a network key in the service, such as an alias.

Compose reads `$$` as one literal `$`. A `$` followed by neither `{` nor a letter or `_` is also literal, as in `lan-$5`. The provider does not check a network name that interpolates.

### Network modes

Compose makes the networks in the file before it creates containers, so the provider does not check a mode that names one. The file makes only non-external networks that a service joins.

- Compose names each network by its `name`, or by `<appName>_<key>` if the file gives no name.
- For an update, the provider uses the `appName` that state records. For a create, it uses the generated base followed by the `-` and six characters that Dokploy appends. The provider still checks another project's `<project>_default`.
- If any network that a service may join is unknown, the provider skips every mode in the file. That includes an unknown `name` or legacy `external.name` on an external network. It also includes an unknown `external`, `networks`, or `network_mode`.
- The provider does not check the modes `host`, `none`, and `bridge`, or the `service:` and `container:` prefixes.
- The provider does not check `dokploy-network`. Every server has it. Once a service joins it, Dokploy replaces the file's declaration with its own, regardless of the file's name or flag.

### Docker network listing

The provider lists the Compose server's networks with `network.networksToSync`. On a remote server, the listing counts only between two reads of the server's Swarm node. Otherwise the deploy fails with `NetworkReadUnframed`.

A name that Docker has on that server passes, whether or not Dokploy has a row for it. The listing includes unimported bridge and overlay networks and Dokploy rows whose networks are missing from Docker. Only a row of the name with a missing Docker network proves absence. If Dokploy has a network of that name on another server, including the Dokploy server, the deploy fails with `NetworkOnOtherServer` and writes nothing.

The provider leaves other names to Docker because a name missing from the listing may be a network of another driver, such as macvlan. If only another server has the name, Docker usually fails the deploy after the write rather than the provider refusing it before the write.

The provider reads `server.all` only when the listing shows a name absent. It cannot check a remote server that the API key cannot see. For a Compose on the Dokploy server, if Dokploy denies the API key access to `server.all`, the provider leaves the remote servers unchecked. Any other failure of that read fails the deploy.

### Which network a name means

Docker resolves the Docker name on the Compose's server. When two servers have a network by that name, the provider cannot tell which `Dokploy.Network` the name came from. Compose joins the one on its own server. Give networks on different servers different names to keep them apart.

## Drift

- `read` checks that the row exists and takes its name. For a remote Compose, it checks the recorded node and server as well. `alchemy drift` does not see a file, env, setting, or domain row that was changed in the dashboard. A deploy compares them and writes them back.
- `read` can find a Compose gone, with the absence confirmed by its environment's list. Drift repair then makes the Compose again only on the terms of a deploy. Otherwise `read` fails with `ComposeReplacementRefused`.

## What is refused

- You cannot adopt an existing Compose. A `composeId` prop fails with `ComposeUnsupported` (field `adoption`).
- A Compose never moves to another environment.
- A domain row of the Compose that state does not record fails with `ComposeUnmanagedDomain`, because a deploy would publish it.

A row with any of these settings fails with `ComposeUnsupported`, which names the field:

- A `stack` type.
- A Git source.
- A custom command.
- Randomized names.
- Isolated networks.
- Service networks.
- File mounts.
- Another file path.
- A `.env` that is turned off with no `env` prop.

For a Compose on the Dokploy server, the provider reads the containers on that server's Docker. Two requirements follow:

- A Swarm with more than one node, or one whose nodes cannot be read, fails with `ComposeSingleNodeRequired` before any create, write, deploy, or delete.
- The provider creates a Compose only where Docker lists the Dokploy panel's own Swarm container. Destroy later needs that container to show that the Compose's containers are gone. A panel that runs as a process, as in Dokploy's development setup, fails with `ComposePanelContainerMissing` before anything is created.

## Destroy

The provider waits for deploys that are still queued or running, and reads the row again. It refuses, and changes nothing, in these cases:

- `ComposeHasDependents`. The Compose has schedules, backups, volume backups, patches, or domains that the provider does not manage.
- `ComposeProjectFilesAtRisk`. The project directory may hold files that the provider did not write. That means a file that the provider could not have written, file mounts, or a container that binds a path in the directory or in a directory above it, `/` included.
- `ComposeContainersUnverifiable`. A container in the project is not this Compose's.
- `ComposeUnsupported`. The row is a `stack`.
- `ComposeNotOnServer`. The row runs on another server than state records.
- `ComposeOwnershipChanged`. The row is in another environment than state records.

In the last three cases, Dokploy would take down another project than the one whose containers the provider checked.

### Project container check

A container belongs to the project if it carries the project label, regardless of its name. The `docker compose` command acts on every container with that label.

Dokploy returns an empty filtered list when its listing fails. A filtered list that returns some containers also does not prove it found them all. The provider lists every container and inspects those missing from the filtered list, a few at a time, for the project label. If the provider cannot read one of those containers, destroy fails.

### Checks right before delete

Dokploy deletes the project that the row describes when the delete runs. After the container and file checks, the provider reads the row again. It checks the marker, environment, organization, server, project name, project type, file, and file mounts. If any check fails, the provider sends no delete. A change to the file or file mounts fails with `ComposeProjectFilesAtRisk` (reason `changed`).

The provider checks dependents again on the last row. It rereads the schedules, volume backups, patches, and domains. If a backup or schedule appears during the container reads, destroy fails with `ComposeHasDependents`. The provider cannot catch a change that happens after those reads and before the delete.

If the checks pass, the provider deletes the Compose with `deleteVolumes: false`. A row that is still there after the delete fails with `ComposeDeleteUnconfirmed`.

### Remote destroy

Dokploy answers a delete even when it cannot reach the remote server, and leaves the project running there. Before the delete, the provider reads the project between two reads of the recorded Swarm node. If the server does not answer, destroy fails with `ComposeContainersUnverifiable` (reason `server-unproven`) and deletes nothing.

If the remote row takes its file from Git, destroy fails with `ComposeUnsupported` (field `sourceType`). Such a project runs the file from the checkout, not the file that the provider checked.

Deleting a remote Compose also runs `rm -rf /etc/dokploy/compose/<appName>` on the Dokploy server. The delete procedure in `apps/dokploy/server/api/routers/compose.ts:272` calls `removeComposeDirectory` without the server id. See `packages/server/src/utils/filesystem/directory.ts:66-80`.

On the remote server, Dokploy removes only the `code` folder of the project directory, which holds the Compose file and its `.env`. It leaves the directory and anything else in it. See `removeCompose` in `packages/server/src/services/compose.ts`. The provider relies on neither removal.

Dokploy gives each new project name a suffix of six random characters and never changes the name. The directory for a remote project normally does not exist on the Dokploy server. The database does not require a unique project name or rule out `..`. The provider sends the delete only if the row's `appName` matches state and ends in a hyphen followed by six lowercase letters or digits. Otherwise destroy fails with `ComposeOwnershipChanged` (reason `appName`) and deletes nothing.

### Containers after the delete

Deleting the row does not clean up the runtime. Dokploy removes the row first, then takes the containers and the project directory down, and hides any failure of that step.

The provider waits up to 30 seconds, including the time for its reads, for Docker to show the project gone. It checks even when the row was already gone:

- The full container listing must include the Dokploy panel's container on the Dokploy server, or `dokploy-traefik` on a remote server. That shows Docker answered.
- No container can carry the project's label or have an id that state records.
- On a remote server, the Docker reads must still come from the recorded Swarm node.

Otherwise destroy fails with `ComposeContainersLeft`. For a remote Compose, the error names the server and its Swarm node. State keeps the Compose so the next destroy can check again.

| `ComposeContainersLeft` field | Meaning |
|---|---|
| `survivors` | Containers that carry this Compose's project, owner, and marker labels. The error says to remove them. |
| `ambiguous` | Containers that prevent the provider from showing the project gone. The error says not to remove them, because another workload may use them. |
| `containerIds` | Deprecated. The short ids of both sets are for diagnostics only, not a list of containers to remove. |

### Deploys still running after a dashboard delete

Dokploy v0.31.4 cancels only waiting deploys when it deletes a Compose. It lists no deploys of a Compose whose row is gone. The provider therefore cannot see a deploy that was already running. That deploy can start containers after destroy shows them gone.

If the row is already gone, destroy logs a warning for both local and remote projects. The warning names the project and its location. It includes the server id and node only for a remote project. Once such a deploy has ended, check the project on that machine.

### Volumes

Destroy keeps the named volumes on the server where the Compose ran. When the provider deletes the row, it notes their names and lists `pendingVolumes` apart. For a remote Compose, the notes include the server. Remove the volumes there with `docker volume rm` once you no longer need the data.

## Replacement

When a Compose that this stack created is gone, the provider makes it again only when all of these conditions hold:

- State records no named volume in either `volumes` or `pendingVolumes`.
- The file declares no named volume.
- The file is known when the plan is made.

Otherwise the plan fails with `ComposeReplacementRefused`. The new project would start on new, empty volumes while the old volumes keep the data.

Before sending a deploy, the provider records the new file's named volumes in `pendingVolumes` if `volumes` does not already hold them. A deploy can make a volume even if the rollout fails. A successful rollout records the file's volumes in `volumes`. If a later file drops a volume, the provider keeps the name in `pendingVolumes` because Docker keeps the volume.

### Replacement on a remote server

The named volume rules still apply. The plan replaces a missing remote Compose with a delete before the create. Before it sends the create, the provider also checks each earlier generation's project between two reads of its recorded node. It checks for containers by project label, even when the engine skips deleting a generation under `RemovalPolicy.retain()`.

If containers remain or the Docker reads lack confirmation from the recorded node, the deploy fails with `ComposeContainersLeft`. If the server reports a different node from an earlier generation's node, the deploy fails with `ComposeNodeChanged`. Neither failure creates a Compose.

The engine resumes an interrupted replacement with the retry's props. If the retry declares another `serverId` or none, it fails with `ComposeReplacementRefused` (reason `server`) and creates nothing.

## Lookup

`Dokploy.Compose.lookup({ composeId })` reads a Compose without managing it.

## Nuke

For `alchemy unsafe nuke`, `list` returns every Compose that an Alchemy stack created on the target. It finds them by their `created` marker.

- `list` runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`.
- Nuke deletes Compose services before environments and projects, and keeps their volumes.
- Nuke lists remote Compose services but never deletes them. It fails with `ComposeNukeRemoteRefused`, names the Compose and server, and leaves the row.
- Nuke refuses a Compose that has a domain, even a domain that the provider made. The marker shows which stack made the Compose, not that the stack made its domain rows, and nuke has no state to show it.

Nuke has no record of the Swarm node that ran a remote project. An empty listing from the machine at the server's current address cannot prove the project is gone. The delete would also remove the directory for that project name on the Dokploy server.

To remove a Compose that has a domain, use one of these options:

- Destroy the stack that declares the Compose with `alchemy destroy`, whose state records its domains.
- Delete the domains in the dashboard first.

