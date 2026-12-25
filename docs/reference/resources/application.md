# `Dokploy.Application`

An application that runs a Docker image or an image Dokploy builds from a Git repository. The resource manages published ports, named volumes, and managed files for the Swarm service on the Dokploy server or a remote server registered with [`Dokploy.Server`](server.md).

```ts
const web = yield* Dokploy.Application("Web", {
  environmentId: project.defaultEnvironmentId,
  name: "web", // defaults to a generated name
  description: "The web app",
  source: { type: "docker", image: "traefik/whoami:v1.10" },
  env: { WHOAMI_NAME: "web", TOKEN: yield* Config.Redacted("TOKEN") },
  command: ["/whoami"],
  args: ["--port", "80"],
  replicas: 2,
  resources: { memoryLimitBytes: 268435456, cpuLimit: 0.5 },
  ports: [{ published: 8080, target: 80 }],
  mounts: {
    data: { type: "volume", mountPath: "/data" },
    config: { type: "file", mountPath: "/app/config.json", content: '{"debug":false}' },
  },
  healthCheck: { test: ["CMD", "/whoami", "-h"], interval: "5 seconds", retries: 3 },
  updateConfig: { parallelism: 1, order: "start-first", failureAction: "rollback" },
  labels: { team: "web" },
  rollout: { timeout: "5 minutes", settle: "10 seconds" },
});

const site = yield* Dokploy.Application("Site", {
  environmentId: project.defaultEnvironmentId,
  source: {
    type: "git",
    url: "https://github.com/mdn/beginner-html-site.git",
    branch: "main",
    build: { type: "static" },
    revision: "1", // change it to build the branch's newest commit again
  },
  ports: [{ published: 8081, target: 80 }],
});
```

## Props

| Prop | Value | Default |
|---|---|---|
| `source` | `docker` for a Docker image, or a Git source such as `git`. With [`deployment: "external"`](application-sources.md#images-deployed-by-ci), CI selects the Docker image and starts deployments. See [Application sources](application-sources.md). | Required. |
| `serverId` | The id of the remote server that builds and runs the application. For example, `serverId: edge.serverId`. | The Dokploy server. |
| `command` | The entrypoint as a list of words. | The image's entrypoint. |
| `args` | The arguments to the entrypoint. | The image's arguments. |
| `replicas` | The replica count in replicated mode. | 1. |
| `resources` | The memory and CPU limits and reservations. | No limits or reservations. |

The provider always manages `command`, `args`, `replicas`, and `resources`.

- `command` is a list of words, because Dokploy splits the stored command on single spaces. The provider refuses a word that is empty or holds whitespace.
- `replicas` must be at least 1, in replicated mode.
- `memoryLimitBytes` and `memoryReservationBytes` are whole bytes.
- `cpuLimit` and `cpuReservation` are cores. Their NanoCPUs value must be whole.
- `env` follows the [env rules of `Project`](project.md#env). When you set `env`, the resource owns the whole string. When you omit it, the provider leaves the live env unchanged.
- The provider refuses an env value with a `${{...}}` reference, because the provider cannot tell when the referenced value changes.
- Invalid props fail with `ApplicationInvalidProps`, which names the field, before the provider writes anything.
- Changing `name` or `description` writes the row and restarts nothing.

## Attributes

The attributes are `applicationId`, `appName`, `name`, `description`, `environmentId`, `projectId`, `serverId`, `nodeId`, `image`, `external`, `source`, `envFile`, `command`, `args`, `replicas`, `resources`, `envRevision`, `ports`, `mounts`, `mountsUnsettled`, `volumesVerified`, `volumesDetached`, `swarm`, `labels`, `labelKeys`, `labelsPending`, `labelsUnsettled`, `rollout`, `deploymentId`, `commit`, `serviceId`, `rolloutPending`, `portsPending`, `portsUnsettled`, `neverDeployed`, `markerValue`, `target`, `adopted`, and `claimed`.

Identity and source:

- `appName` is the Swarm service name.
- On a remote server, `serverId` identifies the server. `nodeId` records the Swarm node that the provider verified for the application.
- Each entry of `ports` carries its `portId`.
- Each entry of `mounts` carries its `key`, `mountId`, `type`, and `mountPath`, with `volumeName` for a volume and `filePath` for a file. The attributes never hold a file's content, not even as a digest. State still stores the props as given, so it holds the content in plain text.
- `envRevision` is a random value that changes whenever the env value changes. It is not derived from the values.
- For [external deployments](application-sources.md#images-deployed-by-ci), `external.repository` names the repository CI uses. The `image` attribute records the image only if it belongs to that repository. Otherwise it is `null`. The rollout fields stay unset.
- `external.autoDeploy` is present when a deploy webhook still needs disabling. `external.credentialsPending` tells the next deploy to reapply the declared pull credentials after adoption or an interrupted password change.
- `source` is the source that the row holds. A Git URL that the provider does not accept reads as `null`, so its text never reaches state.
- `commit` is the full hash of the commit that a Git build checked out. It is present when Dokploy has recorded the commit on the deployment by the time the rollout succeeds. It says what was cloned, not what the image holds. Switching to a Docker image clears it.
- `serviceId` is the full id of the Swarm service that the last successful rollout ran on. It is only a hint, and the provider checks it every time it uses it.

Settings that can hold secrets:

- `swarm` holds the Swarm settings that the props manage, as the row holds them, in Dokploy's spelling. Each setting is `null` for Dokploy's default.
- `labels` holds the row's values of the label keys that this resource manages. `labelKeys` holds those keys.
- A setting or label that the props do not manage never reaches state or a lookup. An example is a health check whose command holds a token.
- A managed setting or label can hold another value in the row than in the props. An example is that health check under `healthCheck: null`. Such a value reaches state only as `{ revision }`, the SHA-256 of the value.
- `command` and `args` follow the same rule, because a dashboard edit can put a token in them. State records them as the row holds them only when they are the declared ones. A lookup or list shows them only as `{ revision }`, or `null` when unset.
- `rollout` records each managed Swarm setting, and the managed labels, only as the SHA-256 of the value.

Bookkeeping:

- `rolloutPending`, `portsPending`, and `portsUnsettled` are the provider's own bookkeeping, not settings.
- State carries them while a deploy that rolls out is part way through. The next deploy then rolls out again. It rolls out twice when the interrupted deploy moved ports.
- `portsUnsettled` lists the port keys that the interrupted deploy was creating or removing.
- `mountsUnsettled` lists the mount paths that the interrupted deploy was creating, removing, or moving away from.
- `volumesVerified` lists the named volumes that a deploy of the interrupted reconcile verified it mounted. The provider records them as soon as that deploy succeeds, before anything else can fail.
- `volumesDetached` lists the named volumes of managed mounts that an earlier rollout mounted and the last one did not. This happens when a mount row is deleted in the dashboard and a rollout with `mounts` omitted then succeeds. It survives later reconciles, and clears for a volume once a rollout mounts it again or the props drop its key. A deploy that makes such a mount again but stops before its new row is recorded, for example after making another new mount first, keeps the key recorded with its gone row, so a retry with `mounts` omitted still keeps the volume.
- An interrupted deploy that changed only the name, description, or label leaves these fields unset.
- `neverDeployed` marks an application that this resource created and has not yet sent a deploy for.

The provider reads a missing Swarm service as absent only in two cases:

- The application is `neverDeployed`.
- Swarm's service list has no entry for the name. That list always holds Dokploy's own service `dokploy`.

In both cases the name must inspect as nothing and list no task. A name that starts with `dokploy-` is never in the service list, so the provider never reads it as absent in the second way.

## Ownership

The ownership marker is the Swarm label `run.alchemy.owner`. It uses the same encoding as a [project marker](project.md#ownership), with the application's own id in place of the project id.

- The deploy that creates the application writes the marker first. The write keeps every other label that the read right before it shows.
- The provider reads the application again right before each write, before each deploy that it sends, and before destroy. That includes the second deploy of a port move.
- At each of those reads, the label must still have the exact value that state recorded. Otherwise the deploy fails with `ApplicationOwnershipChanged` and sends nothing more.
- State records a new label only once a read shows it on the application.
- A label for this application id from another stack, stage, or logical id fails with `ApplicationOwnedElsewhere`.

After a crash between the create and the state write, the provider finds the application again in its environment. It matches the application's name and its generated `appName`. The generated `appName` ends in the resource's instance id plus the six characters that Dokploy adds. Two matches fail with `ApplicationOwnershipAmbiguous`.

## Adoption

For example, this declaration adopts an application by id: `Dokploy.Application("Legacy", { environmentId, applicationId: "...", source }).pipe(adopt(true))`.

The application must belong to `environmentId` and to the target's organization. Otherwise adoption fails with `ApplicationNotInEnvironment` or `ApplicationNotInOrganization`.

Adoption also fails, before anything is written, with one of these errors:

- `ApplicationNotOnServer`. The application is not on the declared server.
- `ApplicationRemoteCredentialRefused`. The declared connection or push registry fails the [remote credential checks](application-sources.md#remote-credential-destinations).
- `ApplicationAdoptionWouldDropEnvKeys`. `env` lacks keys that the live env has. The error names the keys and not the values.
- `PortConflict`. A live port holds a key that the props list.
- `ApplicationLabelConflict`. A live label holds a key that `labels` lists. The read right before the label write checks again.
- `ServiceUnverifiable` or `ServiceOwnershipUnclear`. The provider can show neither that the Swarm service is the application's own nor that it is absent.
- `ApplicationSingleNodeRequired` or `ApplicationUnsupported`. The declared Git source could not be built here, as for any deploy. The same applies to a live Git source that the first deploy leaves in place.
- `ApplicationUnsupported` (`placement`). The application has mounts, and its service does not run the placement that the next deploy applies.
- `ApplicationManagedElsewhere`. Another resource in the stack records the application, or another declaration claimed it earlier in the same run.

Adoption proceeds in these stages:

- The first deploy writes only the label and deploys nothing. What runs at that point is the baseline.
- Later deploys apply the props. The first of them deploys once if it has to rewrite anything, such as a port, or the env in the provider's own serialization.
- That next deploy writes and deploys a declared env whose values differ from the live env.
- Adoption records no ports.

These rules also apply:

- The provider never replaces an application that was adopted or is declared by `applicationId`. When such an application is gone, the plan fails with `ApplicationReplacementRefused`.
- The provider claims a candidate only while the declaration still names it. Otherwise the deploy fails with `ApplicationAdoptionWithdrawn`.
- `applicationId` cannot change once deployed. A change fails with `ApplicationIdChanged`.

## Remote servers

A remote server builds Git sources itself. Docker reads during rollout and destroy go to the remote server's Docker. Swarm publishes the ports on the remote server, and its Traefik serves the domains. [Sources on a remote server](application-sources.md#sources-on-a-remote-server) describes builds and credentials.

Before a create or a deploy that writes or deploys, the provider checks the remote server and its Swarm. The server must meet these requirements:

- Dokploy marks the server active.
- Dokploy registers it as a deploy server.
- The server has an SSH key.
- The server's Swarm has exactly one node, a ready and active manager.

When a requirement fails, the provider returns `WorkloadServerUnusable` and writes nothing. If the server is unreachable, the read fails and the deploy stops. If the server now reaches another node, a later deploy or destroy fails with `WorkloadServerUnusable` (reason `node-changed`).

The provider rechecks the Swarm right before an adoption label, each write, and each deploy it sends. It checks again after the deploy succeeds. If a node joins or the recorded node changes, the deploy fails with `WorkloadServerUnusable` and the provider sends nothing more. Another node might lack the built image or volumes.

The dashboard can move an application to another server without changing its id. The provider checks the server before a write, deploy, delete, adoption label removal, or state write. If the server differs from the one declared or recorded, the provider fails with `ApplicationNotOnServer` before making the change. This check also applies during adoption and destroy.

An earlier version deployed an application on a real remote server. The current checks follow Dokploy v0.31.4's source, and the tests use a fake. The current checks have not run against a real remote server.

## Writes

### Create recovery on a remote server

Before it sends a create to a remote server, the provider records the checked server and Swarm node in state. Drift repair cannot record that intent because the state row is not in flight. It fails with `ApplicationRepairNeedsDeploy` and creates nothing.

If Dokploy's response to a create is lost, the same deploy, a later deploy, or destroy can recover the row. The provider accepts a matching row only on the recorded server and records it with the original node. Later Docker reads and writes require that node. If another node answers, the deploy or destroy fails with `WorkloadServerUnusable` (reason `node-changed`) and writes nothing.

| Error | Condition |
|---|---|
| `ApplicationNotOnServer` | A matching row is on another server. The provider does not create the application again. |
| `ApplicationCreateUnrecorded` | A row matches the interrupted create's name on the remote server, but state has no record of the intent. The provider changes nothing. |
| `ApplicationNodeChanged` | A create would replace an application whose node is still recorded in state, but the server reports a different node. The error names both nodes. |

If a create fails with `ApplicationNodeChanged`, the old machine may still run the application. Check that machine, then run an ordinary deploy.

If the retry finds no row for the earlier intent, Dokploy made no application on the old machine for that intent. The retry sends the create to the machine the server registration names now. The provider notes the replaced intent only if state still holds it when the create runs. The engine can clear the earlier intent first.

## Rollout

This section applies to managed deployments. With [external Docker deployments](application-sources.md#images-deployed-by-ci), CI decides when to apply configuration changes to running containers.

A deploy runs these steps in order:

1. It waits for earlier deploys of the application to finish.
2. It writes the config.
3. It writes the ports.
4. It sends one deploy.
5. It waits until Swarm runs the new version and the version stays unchanged for `settle`.

Before the new version counts as running, the service must also meet these conditions:

- It runs the command, args, replicas, limits, published ports, env, managed Swarm settings, and managed labels that this deploy wrote.
- It no longer publishes a managed port that the props dropped.

The provider compares the env in memory and never shows it.

### Rollout failures

A deploy that does not reach that state fails with one of these errors. The provider never sends the deploy again in the same run.

- `DeploymentFailed`. The reason is the row's error, a crash loop, a rollback, a paused update, or `config-changed`. `config-changed` means that the service runs other config, as after a dashboard edit while the deploy waited.
- `DeploymentAmbiguous`.
- `DeploymentTimedOut`.
- `DeploymentLost`.

#### Build log diagnostics

When Dokploy marks a Git build's deployment as failed, the provider reads the last 200 log lines with `deployment.readLogs`. It checks only the failed build step. The check uses the lines after the last step start or completion marker before the builder's failure line. A failed clone, a failed registry push, and output from a completed step do not count.

The check looks for these signs:

- Exit code or status 137.
- `signal: killed` or a shell's `Killed`.
- Node's or Go's out-of-memory error, or "Cannot allocate memory".

If the check finds a sign, the deploy still fails with `DeploymentFailed`. The error adds `likelyOutOfMemory: true` and says the build log suggests that the build ran out of memory. Exit 137 can indicate any kill by SIGKILL, so it does not establish the cause. The provider checks the log in memory. No error, note, or state holds its contents.

Dokploy reads the log on the application's current server. Before and after reading the log, the provider checks that the application is still on the server where the build ran. On a remote server, both checks also verify the recorded Swarm node. The provider gives the full check 10 seconds. If a read fails, the check times out, or the server or node changes, the provider reports the original error without the flag.

A build that stalls instead fails with `DeploymentTimedOut`. For example, the kernel can kill the SSH session. The cx23 remote test server had about 3.2 GiB of its 3.7 GiB free with an application, a Compose project, and a Postgres database running. The tests did not measure build memory use there.

### How the provider finds the Swarm service

- The provider finds the service by its id, or by its name, a task, or the service list.
- The service must carry the application's id in its `dokploy.application.id` label. Otherwise the deploy fails with `ServiceOwnershipUnclear`.
- A service that is made again under another id while the deploy runs gives `DeploymentAmbiguous`.
- Before a deploy writes or deploys anything, it finds the service or shows that there is none.
- A service that the provider can neither find nor show absent fails the deploy with `ServiceUnverifiable`, before anything is written.
- A service without the application's id fails the deploy with `ServiceOwnershipUnclear`, before anything is written.
- A deploy that changes nothing reads no service.

### Timeouts

The `rollout` prop sets three durations.

| Field | Default | Maximum | What it bounds |
|---|---|---|---|
| `queueTimeout` | 5 minutes | 1 hour | The wait for earlier deploys, and for this deploy to be listed. |
| `timeout` | 10 minutes | 1 hour | The rest of the rollout. |
| `settle` | 10 seconds | 5 minutes | How long the new version must stay unchanged. |

### What starts a rollout

The provider records what the last successful rollout deployed, per input. The inputs are:

- The image, or the Git source with its build settings, env-file setting, and `revision`.
- The command, args, replicas, and limits.
- The env, the ports, and the mounts: each key's type, volume or file, and path.
- Each managed Swarm setting and the managed labels.

A deploy rolls out only in these cases:

- An input changed since the last successful rollout.
- The deploy had to rewrite an input that someone changed in the dashboard.
- The last deploy did not finish.

Leaving out `env`, `ports`, `mounts`, a Swarm setting, or `labels` keeps the last value, so it restarts nothing. A file's content is not part of the record, but writing it deploys too, and so does content that differs from the last applied props even when Dokploy already holds it, for example after an edit in the dashboard. State marks the rollout unfinished before the write or the deploy, so a deploy interrupted after either deploys again next time. The content is only compared, and no digest of it is kept. A failed rollout records nothing, so the next deploy deploys again.

## Ports

- Each port is keyed by `published` and `protocol`. `protocol` defaults to `tcp`, and `publishMode` defaults to `ingress`.
- When you omit `ports`, the provider leaves the live ports unchanged, and they stay recorded.
- When you set `ports`, it lists every port that this resource manages.

For the ports that this resource made, the provider does the following:

- It updates a port in place when its target or mode changes.
- It makes a port again when the port is gone.
- It deletes a port when the list drops its key.
- It treats a changed `published` as a new key. The old row goes, and the provider makes a new row.

The provider never changes or takes over a port that this resource did not make:

- Such a port on a key that the props list fails the deploy with `PortConflict`, before any write. The error names the port's row. The deploy fails even when the port matches the props exactly.
- A port made outside the stack on another key stays unchanged, and a note names it.

An interrupted port write has these effects:

- The next deploy reports the row that the interrupted write left with `PortConflict`, before it deploys. It does so even when the declaration no longer lists that key. Delete the row in the dashboard and deploy again.
- A port key that the interrupted deploy removed stays recorded until a rollout succeeds. The retry therefore still checks that the service no longer publishes it.
- A retry that omits `ports` leaves a recorded row that still holds such a key unchanged, and does not check it.

A deploy that changes the published ports deploys twice, because Swarm's ingress serves a moved port only after a second update of the service. The provider follows both deploys to a verdict. The same double deploy happens in these cases:

- A deploy puts back a port row that someone moved in the dashboard.
- A port move stopped before both deploys succeeded. The next deploy deploys twice even when the rows already match the props.

## Mounts

`mounts` maps a stable key to a named volume or a managed file. A key is 1 to 32 lowercase letters, digits, and inner dashes.

- `{ type: "volume", mountPath, volumeName? }` mounts a named Docker volume whole. `volumeName` defaults to `<appName>-<key>`.
- `{ type: "file", mountPath, content }` makes Dokploy write `content` to `files/alchemy-<key>` in the application's folder on the server, and bind that file on `mountPath`. `content` is a string or a `Redacted` string.
- `mountPath` is an absolute, normalized path in the container: not `/`, with no empty, `.`, or `..` segment, no trailing slash, and no whitespace, control character, comma, or colon. Each path and each `volumeName` appears once.
- Bind mounts of host paths are not supported, and fail with `ApplicationInvalidProps`.
- When you omit `mounts`, the provider leaves the live mounts unchanged, and they stay recorded. It still reads the rows that state records. A recorded row that now holds another type, volume, or file fails the deploy with `ApplicationMountChanged`, and the rollout must still mount each recorded row that is live.
- When you set `mounts`, it lists every mount that this resource manages.

For the mounts that this resource made, the provider does the following:

- It moves a mount in place when its `mountPath` changes, and deploys. The volume stays the same.
- It writes a file's new content in place, reads the file back from the server, and fails with `ApplicationMountContentUnverified` unless it holds the content. It then deploys, so a process that reads the file only at startup gets the new content. Content that differs from the last applied props deploys even when the row and the file already hold it.
- Every plan that sets `mounts` reads the rows and each file back, even when the props did not change. A file that differs on the server, or a managed row that is gone or changed, plans an update, which writes the content again or refuses, and deploys.
- It makes a mount again when its row is gone, on the same volume or file, and deploys.
- It deletes a mount when the map drops its key, and deploys. Dokploy deletes a file with its row. A volume stays, with its data.
- After a deploy, the service must mount each volume whole on its path and each file from the application's `files` folder on its path, and mount nothing on a path that a managed mount left. Otherwise the rollout fails with `config-changed`.

The provider never switches a key to another volume, which could mount an empty one in place of the data:

- A key whose `type` or `volumeName` changes fails with `ApplicationMountChanged` before any write. Declare the new mount under a new key.
- A managed mount whose row now has another type, volume, or file than this resource wrote fails with `ApplicationMountChanged` before any write. Put it back in the dashboard, or remove it there and drop its key.
- A new application gets a new `appName`, so a default volume name would name a new, empty volume. When an application this stack created is gone, the plan and drift repair therefore make it again only if state records no volume mount and no unsettled mount path, and the props declare no volume mount. Otherwise they fail with `ApplicationReplacementRefused` (reason `gone-with-volumes`, or `gone-mounts-unknown` while the props' mounts are not resolved), and nothing changes. Remove the resource from the stack, or move the data and declare it under a new logical id.

The provider never changes or takes over a mount that this resource did not make:

- Such a mount on a path that the props list, or one that uses a volume that the props list, fails the deploy with `ApplicationMountConflict`, before any write. The deploy fails even when the mount matches the props exactly. This includes the mounts of an adopted application.
- Such a file mount whose file is the file of a mount that the props list or that this resource made also fails with `ApplicationMountConflict` before any write, even when the props drop that key: Dokploy rewrites the file on an update and deletes it with its row. Paths compare as Dokploy joins them, so `./alchemy-<key>` and `alchemy-<key>/` name the same file. Props that omit `mounts` write and delete no file, so they leave such a mount alone.
- A mount made outside the stack on another path stays unchanged, and a note names its path.
- After an interrupted deploy, a mount on a path in `mountsUnsettled` fails the next deploy with `ApplicationMountConflict`, even when the props no longer list it, because nothing proves who made it. Delete the row in the dashboard and deploy again.

When the Swarm service is gone, but a rollout deployed the application before, Docker would make a missing named volume again, empty. Each volume that the last successful rollout mounted and the deploy mounts again, declared or recorded while the props omit `mounts`, must be listed by Docker where the application runs. Otherwise the deploy fails with `ApplicationMountVolumeMissing`, and no deploy is sent. Dokploy answers an empty list when it cannot read Docker, so only a listing that names the volume counts. A volume that no rollout mounted yet is not checked.

- The provider checks before any write when the service is gone already.
- It checks again right before each deploy it sends, when the service is gone then, even if it was found before the writes.
- When a port move deploys twice, the second deploy also checks each volume that the first one mounted.
- When a reconcile stops after a deploy succeeded, the next one also checks each volume in `volumesVerified`, even when the props omit `mounts`.
- A successful rollout records every mount that it mounted, including the recorded mounts that props without `mounts` deploy. Leaving `mounts` out again does not deploy.
- A volume of a managed key that a rollout mounted before is checked too when the service exists but no longer mounts it. Examples are a volume in `volumesDetached`, or one that an interrupted rollout with `mounts` omitted left off after its row was deleted. Once the props drop the key, declaring it again counts as a new mount and is not checked.

Volumes and files stay on the node that holds them. A deploy that writes or deploys therefore needs a Swarm of exactly one node while the props set mounts, or while state records mounts that the props omit. On the Dokploy server, other Swarms fail with `ApplicationMountsNeedSingleNode` before any write. A remote server is always one node, and a deploy fails before any write when the server reports another node than state recorded.

Limits:

- Dokploy shows a file's content in plain text in the dashboard and in its API. `Redacted` keeps it out of the plan's display only. The attributes never hold it, but state stores the props, and so the content, in plain text. Treat state as secret.
- The provider does not back up or copy volumes. [`Dokploy.VolumeBackup`](volume-backup.md) backs up only Compose volumes.

## Swarm settings

`healthCheck`, `restartPolicy`, `updateConfig`, `rollbackConfig`, `placement`, and `stopGracePeriod` are Dokploy's Swarm columns of the same names. Their fields use camel case. Durations are `Duration.Input` values, which the provider sends as whole nanoseconds.

- `healthCheck.test` must be `["CMD", ...words]`, `["CMD-SHELL", command]`, or `["NONE"]`. Dokploy passes these forms to Docker unchanged.
- `updateConfig` and `rollbackConfig` need `parallelism` and `order`.
- A rollback's `failureAction` is `pause` or `continue`.

Each setting has three states:

- **Set.** The provider writes the setting whole, in the one config update. A field that the setting leaves out goes back to Docker's default for that field.
- **`null`.** The provider puts back Dokploy's default.
- **Omitted.** The provider leaves the live setting unchanged and does not check it.

Dokploy's defaults are:

- The image's own health check.
- A restart on any exit, after 5 seconds.
- Updates that start the new task first and roll back on failure.
- Rollbacks that pause on failure.
- No placement constraint.
- 10 seconds to stop.

A change to a setting deploys. Starting to manage a setting also deploys, once.

After the deploy, the service must run each managed setting whole. If the service still runs a field that the setting no longer has, the rollout fails with `config-changed`.

Invalid settings fail with `ApplicationInvalidProps` before anything is written. So does a field that a setting, a placement preference, or a platform does not have, such as a misspelled field.

## Placement and mounts

Without `placement`, Dokploy pins an application with mounts to a manager node, where its volumes and bind mounts are. A deploy that adds the first mount or removes the last one changes that default, and the rollout check expects the default for the mounts that the deploy leaves.

- On an application with mounts, a deploy must not run the tasks under another placement than the Swarm service runs. Such a deploy fails with `ApplicationUnsupported` (`placement`) before anything is written.
- One case is allowed: a deploy that made the first mounts stopped before Dokploy deployed them. Its rollout is still pending, its last successful rollout deployed no mount, state records every live mount, and the service mounts nothing and runs Dokploy's placement for no mounts. A deploy that applies Dokploy's default then goes ahead on a Swarm of exactly one node, and so does a retry that drops those mounts.
- The placement that counts is the declared `placement`. When you omit `placement`, it is the placement saved in Dokploy, which the next deploy applies even if it was never deployed.
- A `placement` with the same effect is allowed. Examples are `null` or `{ constraints: ["node.role==manager"] }` on a service that Dokploy pinned to a manager.
- Constraints compare as a set, because a task needs all of them. Their order does not count.
- Preferences compare in order.
- The rollout check after a deploy compares constraints and preferences the same way.

## Labels

`labels` are Swarm labels, which Dokploy puts on the containers. The resource owns labels per key, as it owns ports.

- When you set `labels`, the provider sets the listed keys. It removes the keys that this resource set and the list drops. Every other label, and the ownership label, stays.
- When you omit `labels`, the provider leaves the labels unchanged, and the managed keys stay recorded.
- A label change deploys. The containers must then carry each listed label and none of the removed labels.

Label conflicts:

- A live label on a listed key that this resource did not set fails the deploy with `ApplicationLabelConflict`, before anything is written. The error names the key but not the value. The deploy fails even when the label's value is the listed value.
- The read right before the label write checks for the conflict again.
- Adoption records no label keys. Adopting an application whose label holds a listed key therefore fails the same way, before the provider writes the ownership label.

Bookkeeping for an interrupted label write:

- Before the label write, state records the keys that the write adds in `labelsPending`, and the keys that it removes in `labelsUnsettled`.
- An added key becomes managed, in `labelKeys`, only once a read shows that the row carries it.
- After a deploy that stopped before that read, the provider drops a pending key that the row does not hold.
- A pending key that the row holds may be someone else's. A declaration that lists or drops the key fails with `ApplicationLabelConflict` and changes nothing until you remove the label in the dashboard. Leaving `labels` out keeps the key pending.
- A key that the write removes stays managed until a rollout shows the containers without it. A deploy that stops part way therefore still removes the key once a later declaration drops it.
- A retry that omits `labels` checks a removed key only when the row no longer holds it.

The provider refuses these keys:

- Keys that start with `traefik.`, because they could route a host past [`Domain`](domain.md). The provider compares keys trimmed and lowercased, as Dokploy compares them.
- Keys that start with `dokploy.` or `com.docker.`, which Dokploy and Docker set.
- `run.alchemy.owner`.

## Settings that the provider does not manage

- `networkSwarm` and `ulimitsSwarm` are not props. The provider leaves them unchanged, and the rollout check ignores them.
- The provider refuses `modeSwarm` and `endpointSpecSwarm`. See [Unsupported applications](#unsupported-applications).

## Unsupported applications

Before the first write of any deploy, the live application must meet all of these conditions:

- It is built from a source that the props declare.
- It has registry credentials, a push registry, an SSH key, and Git connections only as the props declare them or as the provider last wrote them.
- It has no Bitbucket connection.
- It has no build registry, no rollback registry, and no build server.
- It runs in the replicated mode that Dokploy derives from `replicas`.
- It has no `endpointSpecSwarm`, which would override the port rows.

Before the provider gives a new application its source, the row can still hold Dokploy's blank GitHub source. That source has no connection or other source values and uses the default build paths.

The provider repeats the checks before the adoption label, each write, and each deploy it sends. If a check fails, the provider does not send that write or deploy. The error is `ApplicationUnsupported`, which names the field but never the URL. For a `modeSwarm` override, the error is `ApplicationLiveSettingOverridesProps`.

### Build servers

The provider never sets `buildServerId`. An application with that field fails with `ApplicationUnsupported` whether it runs on the Dokploy server or a remote server.

Dokploy clones and builds on the build server in this configuration. Without a registry, `uploadImageRemoteCommand` fails because the image has no way to reach the application server. The log stays on the build server, but `deployment.readLogs` reads the application's server, as defined in `routers/deployment.ts:304-308`. The provider supports neither a push registry for a separate build server nor a separate log read.

## Destroy

Destroy deletes an application that this stack created, with its ports, domains, deployment rows, and Swarm service. It does so only while the application's label is still the label that state recorded.

Destroy runs these checks first:

- A deploy that is still queued or running would bring the service back. Destroy therefore waits for that deploy, up to 5 minutes, and then reads the label again. When the wait times out, destroy fails with `DeploymentTimedOut` and keeps the application.
- From v0.31.13 on, Dokploy refuses to delete an application that is being deployed. A deploy that starts after the wait therefore fails the destroy with `ApplicationStillDeploying`. Nothing is deleted. Wait for the deploy to finish or stop it in the dashboard, then run the destroy again.
- Dokploy removes the service by name. Destroy therefore fails with `ServiceOwnershipUnclear` when a Swarm service of that name does not carry the application's id.
- Destroy fails with `ServiceUnverifiable` when the provider can neither find the service nor show it absent.
- After either service error, nothing is deleted and state is kept.

Dokploy deletes the application's [previews](../preview-actions.md) with it, before the application itself.

After the delete, the provider confirms that the application is gone. On the Dokploy server, it waits up to 30 seconds for the tasks to stop. Named Docker volumes, the managed ones included, and pulled images stay. Remove a volume with `docker volume rm` once you no longer need its data.

Special cases:

- **An interrupted create.** Destroy deletes an application whose create was interrupted before its label only when its `appName` is exactly this resource's generated `appName`. Otherwise destroy fails with `ApplicationOwnershipChanged`. Delete the application by hand in the dashboard and drop the resource from state.
- **An adopted application.** Destroy keeps the application and removes only the label. Its ports and mounts stay too.
- **A candidate.** Destroy keeps a candidate whose adoption never completed. It removes the candidate's label only when the label is exactly the adopted marker that this resource would have written for that application. That case follows an adoption interrupted right after the label write. Otherwise destroy changes nothing.
- **A refused destroy.** After a destroy that was refused part way, the next deploy resumes the application. If that deploy stops part way, state keeps its unfinished rollout too. The deploy after it then writes and deploys again, and does not count the old rollout as done.

### Destroy on a remote server

Dokploy can report a successful delete even if it could not reach the remote server over SSH. The provider waits up to 30 seconds for the remote Docker reads to show that the service is gone. The check verifies the recorded Swarm node before and after those reads. Destroy checks even if the application row is already gone.

| Error | Condition |
|---|---|
| `ApplicationServiceRemovalUnconfirmed` | The provider cannot show that the service is gone. The error names the service, server, and node. |
| `ApplicationServiceNotOwned` | After the application row is gone, a service with the application's name lacks the expected id in its `dokploy.application.id` label. The provider does not remove that service. |

Both errors keep the application in state. The next destroy checks again. The provider does not send a separate delete by service name.

The message for `ApplicationServiceRemovalUnconfirmed` describes how to check a service by hand. Before removing a service by hand, verify all of these conditions:

- The remote server's Docker reports the recorded Swarm node.
- The service has the exact name.
- If state records a service id, the service has that id.
- The `dokploy.application.id` label holds the application's id.

Never remove a service by name alone.

If the server is gone for good, destroy keeps failing. As a last resort, confirm that the machine is destroyed and that no Dokploy row or other resource still depends on the application. Only then can `alchemy state rm <stack>/<stage>/<resource>` forget just that resource. Use the `<resource>` path listed by `alchemy state ls <stack>/<stage>`. The path is the logical id under the namespace of any parent. The command only changes state and does not prove that anything was cleaned up.

## Replacement

### Server changes

The provider does not move an application between servers, including the Dokploy server. Changing `serverId` or declaring a `serverId` that the plan cannot resolve fails the plan with `ApplicationReplacementRefused` (reason `server`). For an adoption candidate, a resolved server mismatch fails with `ApplicationNotOnServer` instead.

### Environment changes

An application never moves to another environment.

- Changing `environmentId` fails the plan with `ApplicationReplacementRefused` (reason `environment`), and nothing changes. So does declaring an `environmentId` that the plan cannot resolve yet. For an adoption candidate, a resolved environment mismatch fails with `ApplicationNotInEnvironment` instead.
- Setting the old value back deploys again.
- To move an application, delete it from the stack and declare it in the new environment.
- When an application that the stack created is gone, the provider makes it again, because there is nothing to delete first. It refuses when volume mounts could come back empty; see [Mounts](#mounts).

## Lookup

`Dokploy.Application.lookup({ applicationId })` reads an application without managing it.

## Nuke

For `alchemy unsafe nuke`, `list` returns every application that an Alchemy stack created on the target, from any stack and stage. It finds them by their `created` label.

- `list` runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`.
- `list` never returns adopted applications.
- Nuke deletes applications before environments and projects.
