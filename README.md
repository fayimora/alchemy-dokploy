# alchemy-dokploy

A [Dokploy](https://dokploy.com) provider for [Alchemy](https://alchemy.run), built on the `@distilled.cloud/dokploy` SDK.

**Status: early.** The resources are `Dokploy.Tag`, `Dokploy.Project`, `Dokploy.Environment`, `Dokploy.ProjectTag`, `Dokploy.Application`, `Dokploy.Domain`, `Dokploy.Postgres`, `Dokploy.MySQL`, `Dokploy.MariaDB`, `Dokploy.Mongo`, `Dokploy.Redis`, `Dokploy.Compose`, `Dokploy.Schedule`, `Dokploy.Backup`, `Dokploy.VolumeBackup`, `Dokploy.Network`, `Dokploy.SshKey`, `Dokploy.Certificate`, `Dokploy.Notification`, `Dokploy.GiteaConnection`, `Dokploy.GitLabConnection` and `Dokploy.BitbucketConnection`, and `Dokploy.Destination`, `Dokploy.Registry` and `Dokploy.GitHubConnection` can be looked up. Nothing is published to npm.

## Package exports

`alchemy-dokploy` exports the twenty-two resources, `Dokploy.Destination`, `Dokploy.Registry` and `Dokploy.GitHubConnection` with their props, attributes and lookup types, `providers()`, the `DokployAuth` layer, the backup actions `runBackup` and `listBackupFiles`, and the error classes a caller can catch or match by tag; `src/index.ts` lists them. `alchemy-dokploy/Contributions` is there for the alchemy CLI, which finds it through `alchemy.contributes` in `package.json`. No other path in the package can be imported.

## Resources

No resource can move to another logical id: a declaration with `renamedFrom` fails the plan with `TagRenameUnsupported`, `ProjectRenameUnsupported`, `EnvironmentRenameUnsupported`, `ProjectTagRenameUnsupported`, `ApplicationRenameUnsupported` or `DatabaseRenameUnsupported`, before the engine moves any state, and nothing in Dokploy or state changes. That holds after an interrupted create too. Remove `renamedFrom` and keep the old logical id.

A destroy that does not finish leaves the resource in state, and the next deploy that declares it resumes it with the same id. That deploy records what it makes, such as an application port or a Compose domain, even when it fails later, so a retry still owns it. It compares the env, Compose file and password with the props the resource last applied, so what did not change gets no new revision and is not restarted. When the object is gone, as after a remove that went through and a later check that failed, an application, Compose, database, domain or project fails with `DestroyUnfinished` and nothing is created in its place: finish the destroy, by running it again or by deploying once without the declaration, then declare it again. A schedule, backup or volume backup moved to another target, or a network whose settings change, is refused in such a deploy, and its error says to finish the destroy, or to restore the declaration it had, before making the change.

### `Dokploy.Tag`

A tag, unique by name in the organization. Deploying over an existing tag needs `adopt(true)`. Until its first deploy succeeds, an adopted tag is only a candidate (`claimed: false`), claimed and changed only while the declaration still names it: a deploy after the name changes fails with `TagAdoptionWithdrawn` and leaves the tag alone, and one after the tag is renamed in Dokploy fails with `TagChangedDuringAdoption` and leaves it alone too. Destroy never deletes an adopted tag. A tag removed outside the stack is replaced with a new one on the next deploy, so whatever uses its id is replanned. An adopted tag is never replaced: the plan fails with `TagReplacementRefused`, and the change is yours to make by hand in Dokploy. A replacement never takes over an existing tag by its name.

### `Dokploy.Project`

A project and the default `production` environment Dokploy creates with it.

```ts
const project = yield* Dokploy.Project("App", {
  name: "app", // defaults to a generated name
  description: "The app",
  env: { DATABASE_URL: yield* Config.Redacted("DATABASE_URL") },
  defaultEnvironment: { description: "Production", env: { LOG_LEVEL: "info" } },
});
```

- `env` and `defaultEnvironment.env` each own the whole env string when given, so keys left out are removed. When omitted, the live env is left alone. Keys must be variable names (`[A-Za-z_][A-Za-z0-9_]*`). Values are written so that Dokploy's parser reads them back unchanged, `${{project.NAME}}` references included; the whole string is parsed again with Dokploy's parser before it is written. A value that does not read back unchanged, alone or next to the other keys, is refused with `UnrepresentableEnvValue`, which names the key and never the value. An empty map clears the env.
- The attributes are `projectId`, `name`, `description`, `defaultEnvironmentId`, `defaultEnvironmentDescription`, `envRevision`, `defaultEnvironmentEnvRevision`, `markerTagId`, `markerName`, `target`, `adopted` and `claimed`. Env values never appear in them. `envRevision` is the SHA-256 of the env string, present only when the env is managed, so a workload can tell that it changed. A digest of a secret with little entropy can be guessed, so treat state as secret. The props themselves, env values included, are kept in state as the engine stores them.
- Dokploy project names are not unique, so ownership is recorded in a tag the provider attaches to the project. Its name is `alchemy-owner/v1/<created|adopted>/<stack>/<stage>/<logical id>/<project id>`, each part percent-encoded. A marker counts only on the project whose id it names, so a copy made with `project.duplicate`, or the same tag attached to another project, does not read as owned. Without state, a project is found again only by the name generated for the resource, which ends in its instance id, as after a crash between the create and the state write. A marker alone is not enough, because it reads the same on whichever instance the credentials reach, and a name you chose is never taken as proof. After lost state, set `projectId` to the project's id: a project whose marker names this stack, stage and logical id is then taken back as the resource's own, without `adopt(true)`.
- Adopt an existing project by id: `Dokploy.Project("Legacy", { projectId: "..." }).pipe(adopt(true))`. Adoption fails with `ProjectOwnedElsewhere` when the project already carries a marker for another stack, stage or logical id, so a project never has two owners; a deploy that finds such a marker on a project it manages fails the same way rather than add a second one. That holds for the marker tag state recorded too: if its name now gives the project to another logical id, the deploy fails rather than take it back. Adoption also fails, before anything is written, with `ProjectAdoptionWouldDropEnvKeys` (naming the keys, not the values) if a managed env lacks keys the live env has. The first deploy only attaches the marker, even when it is retried. Later deploys apply the props. Destroy never deletes an adopted project: it removes only the project's marker and drops the state. Until its first deploy succeeds, an adopted project is only a candidate (`claimed: false`), and destroy leaves it alone; so a refused adoption, whether refused during the plan or only during the deploy, leaves nothing for destroy to change. Attributes without `claimed: true` always count as a candidate. A candidate is claimed only while the declaration still sets `projectId` to it: a deploy after the declaration drops `projectId` fails with `ProjectAdoptionWithdrawn` and changes nothing. The provider cannot see the adoption policy at that point, so it checks the id alone. Remove the resource and deploy to leave the candidate behind, or set `projectId` again with `adopt(true)` to finish the adoption.
- Destroy fails closed: it deletes only a project that has nothing but its default environment, with no services in it, and only with an `owner` or `admin` key. Otherwise it fails with `ProjectNotEmpty` or `ProjectDeleteNotPermitted`. Right before the delete it reads the markers again. The project must carry exactly one marker: the tag that state recorded, still named for this stack, stage, logical id, project and recorded origin, or, under nuke, the tag `list` found, still with the name `list` found. Otherwise it fails with `ProjectOwnershipChanged` and the project stays. A project with no marker at all and this resource's generated name, as an interrupted create leaves, is the one exception.
- A project removed outside the stack is replaced with a new one on the next deploy, so whatever uses its id is replanned. One that was adopted or is declared by `projectId` is never replaced: the plan fails with `ProjectReplacementRefused`, and the change is yours to make by hand in Dokploy. A replacement never takes over an existing project. A new declaration whose `projectId` names no project fails with `ProjectNotFound` before anything in the stack is applied; when the id is only known during the deploy, it fails then instead, and destroy drops what that attempt left in state.
- `Dokploy.Project.lookup({ projectId })` reads a project without managing it.
- For `alchemy unsafe nuke`, `list` returns every project an Alchemy stack created on the target, from any stack and stage, because nuke scans with a placeholder stage. It runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`. Adopted projects are never listed.

### `Dokploy.Environment`

An additional environment in a project. The default `production` environment belongs to `Dokploy.Project` and its `defaultEnvironment` prop; this resource refuses the name `production` and any default environment with `DefaultEnvironmentRefused`.

```ts
const staging = yield* Dokploy.Environment("Staging", {
  projectId: project.projectId,
  name: "staging", // defaults to a generated name
  description: "Staging",
  env: { LOG_LEVEL: "debug", DATABASE_URL: "${{project.DATABASE_URL}}" },
});
```

- Changing `projectId` replaces the environment, unless it was adopted or is declared by `environmentId`: such an environment is never replaced, so the plan fails with `EnvironmentReplacementRefused` and nothing changes. Move it by hand in Dokploy instead. Changing `name`, `description` or `env` updates it in place. `env` follows the same rules as on `Project`: given, it owns the whole string; omitted, the live env is left alone.
- The attributes are `environmentId`, `projectId`, `name`, `description`, `envRevision` (present only when `env` is managed), `target`, `adopted` and `claimed`.
- Environments have no place for an ownership marker, so ownership is the id in state. After a crash between the create and the state write, the environment is found again by its generated name. Dokploy allows several environments with one name in a project, so a name you chose is never claimed: a new environment is created next to it. Adopt the existing one by id instead.
- Adopt an existing environment by id: `Dokploy.Environment("Preview", { projectId, environmentId: "..." }).pipe(adopt(true))`. It must belong to `projectId` (`EnvironmentNotInProject` otherwise) and to the target's organization. Adoption fails with `EnvironmentManagedElsewhere`, naming the other logical id, when another resource in the same stack and stage records the environment, even one the same deploy would delete. It also fails, before anything is written, with `EnvironmentAdoptionWouldDropEnvKeys` (naming the keys, not the values) if `env` lacks keys the live env has. The first deploy changes nothing, even when it is retried. Later deploys apply the props. Destroy never deletes an adopted environment, and leaves one whose first deploy never succeeded alone. That candidate is claimed only while the declaration still sets `environmentId` to it; otherwise the deploy fails with `EnvironmentAdoptionWithdrawn` and changes nothing. An `environmentId` that names no environment fails with `EnvironmentNotFound` before anything in the stack is applied, as on `Project`.
- Destroy fails closed: it re-reads the environment and refuses with `EnvironmentNotEmpty` while it holds any service. An environment or project that is already gone counts as deleted.
- An environment removed outside the stack is replaced with a new one on the next deploy. One that was adopted or is declared by `environmentId` is never replaced: the plan fails with `EnvironmentReplacementRefused`. A replacement never takes over an existing environment.
- `Dokploy.Environment.lookup({ environmentId })` reads an environment without managing it.
- Nuke never lists environments, because nothing marks who owns one. Nuke deletes environments before projects.

### `Dokploy.ProjectTag`

Attaches a tag to a project: `Dokploy.ProjectTag("AppTeam", { projectId, tagId })`. Changing either id replaces the link: the new link is made before the old one is detached, so a failure leaves the old link in place. A replacement never takes over a link that already exists, even with `adopt(true)`: it fails with `ProjectTagLinkExists` and nothing changes. A replacement that only resolves during the deploy and turns out to be the same pair fails with `ProjectTagCleanupPending` before the link is touched, whether or not the old link is still attached. An adopted link is never replaced: a new pair fails the plan with `ProjectTagReplacementRefused`. While an earlier replacement has not finished, for example because its tag was missing, its cleanup will still detach the links state records; a new pair that is one of those, or one not known until the deploy runs, fails with `ProjectTagCleanupPending` before anything changes. Remove the link and deploy, then declare it again. Removing the resource detaches only that tag, and only when this resource made the link: an adopted link stays attached. A link that already exists when no state records it needs `adopt(true)`; one that appears while a new link is being made fails with `ProjectTagLinkExists` too. When Dokploy refuses the attach and a read finds no link, the deploy fails with `ProjectTagAssignFailed` instead. After a destroy that did not finish, the next deploy resumes the link state records; when the declaration names another pair, it fails with `ProjectTagPairChanged` before anything changes, since attaching the new pair would leave the recorded link unmanaged. Finish the destroy, or restore the pair, before changing it. It refuses to attach or detach a project ownership marker. Nuke never lists links.

### `Dokploy.Application`

An application that runs a public Docker image, or an image Dokploy builds from a public Git repository, as a Swarm service on the Dokploy server, with the published ports it manages.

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

- **Props.** `source.type` is `docker`, for a public image, or `git`, for a public repository Dokploy clones and builds. `command`, `args`, `replicas` and `resources` are always managed; leaving one out means Dokploy's default (the image's entrypoint and arguments, 1 replica, no limits). `command` is a list of words because Dokploy splits the stored command on single spaces, so a word that is empty or holds whitespace is refused. `replicas` must be at least 1, in replicated mode. `memoryLimitBytes` and `memoryReservationBytes` are whole bytes; `cpuLimit` and `cpuReservation` are cores whose NanoCPUs must be whole. `env` follows the same rules as on `Project`: given, it owns the whole string; omitted, the live env is left alone. An env value with a `${{...}}` reference is refused, because the provider cannot tell when what it points at changes. Invalid props fail with `ApplicationInvalidProps`, naming the field, before anything is written. Changing `name` or `description` writes the row and restarts nothing.
- **Git source.** `url` must be `https`, with a host and no user info, query or fragment, so it can hold no credential; Dokploy clones it with no key. `branch` is cloned at depth 1, so every deploy builds the branch's newest commit; a tag name works too. `buildPath` (default `/`) is the directory to build, and `submodules` (default `false`) clones submodules too. `build.type` is `dockerfile` (with `dockerfile`, default `Dockerfile`, `context` and `target`), `nixpacks` (with `publishDirectory`), `railpack` (with `version`, default `0.15.4`), `heroku` (with `version`, the `heroku/builder` tag, default `24`), `paketo` or `static` (with `publishDirectory` and `spa`). Paths and names follow Dokploy's own rules for them; a path with a `..` part is refused. `revision` is opaque: changing it deploys again with nothing else changed, which is how to build new commits on the branch. A change to anything else in `source`, or to `envFile`, deploys too. The provider writes the source, the build settings and `envFile` in one update, compares them all, and checks them again right before the deploy is sent and once it succeeds; a change by someone else in between fails the deploy with `ApplicationSourceChanged`, and the next deploy writes them again. Dokploy builds on the server and keeps the image there without a registry, so a Git source needs a Swarm of exactly one node (`ApplicationSingleNodeRequired` otherwise, before a new application is even created), and it refuses an application with an enabled patch, which changes the checkout before the build. Switching between `docker` and `git` is an ordinary update of the same application, written in one update either way. Alchemy stores the props in state as given, so a URL the provider refuses still sits there; credentials never belong in a URL.
- **What a build receives.** A Git build receives the application's env, with project and environment references resolved, by these channels (Dokploy v0.31.4):

  | Build type | What reaches the build |
  |---|---|
  | `dockerfile` | A `.env` file with the env next to the Dockerfile when `envFile` is on; `COPY . .` puts it in the image. The row's build args and build secrets, which the provider does not manage. |
  | `static` | Built through the same Dockerfile step, with the row's build args and build secrets. |
  | `nixpacks` | Every env variable as `--env`. With `publishDirectory`, its publish stage goes through the Dockerfile step with the row's build args and build secrets. |
  | `heroku`, `paketo` | Every env variable as `pack build --env`. |
  | `railpack` | Every env variable as `railpack prepare --env`, in the build shell, and as a BuildKit secret, plus a SHA-256 of all `KEY=VALUE` pairs as the build argument `secrets-hash`, from which a short secret can be guessed. Railpack's installer is fetched from `railpack.com` and run on the Dokploy server on every build. |

  Whether Nixpacks, `pack` or Railpack keep env values in image layers is up to them; this provider does not check it.
- **`envFile`.** Whether the build writes the env to a `.env` file in the build path. The Dockerfile build puts it next to the Dockerfile, where `COPY . .` copies it into the image. The provider turns it off on an application it creates; on an adopted one, leaving `envFile` out keeps the live value. A static build, and Nixpacks with `publishDirectory`, serve files from the checkout, so they refuse `envFile: true` (`ApplicationInvalidProps`), and an adopted one with the env file on fails with `ApplicationUnsupported` until you set `envFile: false`. On a Docker image, changing `envFile` writes the row and restarts nothing, but a deploy that rolls out checks it right before the send and once it succeeds, as it checks the image, and fails with `ApplicationSourceChanged` if someone changed it.
- **Attributes.** `applicationId`, `appName` (the Swarm service name), `name`, `description`, `environmentId`, `projectId`, `image`, `source`, `envFile`, `command`, `args`, `replicas`, `resources`, `envRevision`, `ports` (each with its `portId`), `swarm`, `labels`, `labelKeys`, `labelsPending`, `labelsUnsettled`, `rollout`, `deploymentId`, `commit`, `serviceId`, `rolloutPending`, `portsPending`, `portsUnsettled`, `neverDeployed`, `markerValue`, `target`, `adopted` and `claimed`. `envRevision` is a random value that changes whenever the env value does; it is not derived from the values. `swarm` holds the Swarm settings the props manage as the row holds them, in Dokploy's spelling, each `null` for Dokploy's default; `labels` holds the row's values of the label keys this resource manages, and `labelKeys` those keys. A setting or label the props do not manage, such as a health check whose command holds a token, never reaches state or a lookup. A managed one that the row holds with another value than the props, such as that health check under `healthCheck: null`, reaches state only as `{ revision }`, the SHA-256 of its value. `command` and `args` follow the same rule, since a dashboard edit can put a token in them: state records them as the row holds them only when they are the declared ones, and a lookup or list shows them only as `{ revision }`, or `null` when unset. `rollout` records each managed Swarm setting, and the managed labels, only as the SHA-256 of its value. `rolloutPending`, `portsPending` and `portsUnsettled` are the provider's own bookkeeping, not settings: state carries them while a deploy that rolls out is part way through, so the next deploy rolls out again, twice when the interrupted deploy moved ports. `portsUnsettled` lists the port keys that deploy was creating or removing. An interrupted deploy that only changed the name, description or label leaves neither set. `source` is the source the row holds; a Git URL the provider does not accept reads as `null`, so its text never reaches state. `commit` is the full hash of the commit a Git build checked out, when Dokploy has recorded it on the deployment by the time the rollout succeeds; it says what was cloned, not what the image holds. Switching to a Docker image clears it. `serviceId` is the full id of the Swarm service the last successful rollout ran on; it is only a hint, checked every time it is used. `neverDeployed` marks an application this resource created and has not yet sent a deploy for. A missing Swarm service is read as absent only then, or when Swarm's service list, which always holds Dokploy's own service `dokploy`, has no entry for the name; in both cases the name must inspect as nothing and list no task. A name that starts `dokploy-` is never in that list, so it is never read as absent that way.
- **Rollout.** A deploy first waits for earlier deploys of the application to finish, then writes the config, then the ports, then sends one deploy and waits until Swarm runs the new version and it stays unchanged for `settle`. Before it counts as there, the service must also run the command, args, replicas, limits, published ports, env, managed Swarm settings and managed labels this deploy wrote, and no longer publish a managed port the props dropped; the env is compared in memory and never shown. A deploy that does not get there fails with `DeploymentFailed` (with its reason: the row's error, a crash loop, a rollback, a paused update, or `config-changed` when the service runs other config, as after a dashboard edit while the deploy waited), `DeploymentAmbiguous`, `DeploymentTimedOut` or `DeploymentLost`, and is never sent again in the same run. The service is found by its id, or by its name, a task or the service list, and must carry the application's id in its `dokploy.application.id` label (`ServiceOwnershipUnclear` otherwise); a service made again under another id while the deploy ran gives `DeploymentAmbiguous`. Before a deploy writes or deploys anything, it finds the service or shows that there is none; one that can be neither found nor shown absent fails it with `ServiceUnverifiable`, and one without the application's id with `ServiceOwnershipUnclear`, before anything is written. A deploy that changes nothing reads no service. `queueTimeout` (default 5 minutes) bounds the wait for earlier deploys and for this one to be listed, `timeout` (default 10 minutes) the rest, each at most 1 hour; `settle` defaults to 10 seconds, at most 5 minutes. What the last successful rollout deployed is recorded per input: image or Git source with its build settings, env-file setting and `revision`, command, args, replicas, limits, env, ports, each managed Swarm setting and the managed labels. A deploy rolls out only when one of them changed since then, when it had to rewrite one that someone changed in the dashboard, or when the last deploy did not finish. Leaving `env`, `ports`, a Swarm setting or `labels` out keeps their last value, so it restarts nothing. A failed rollout records nothing, so the next deploy deploys again.
- **Ports.** Each port is keyed by `published` and `protocol` (default `tcp`); `publishMode` defaults to `ingress`. Given, `ports` lists every port this resource manages: ports it made are updated in place when their target or mode changes, made again when they are gone, and deleted when the list drops their key. Changing `published` is a new key, so the old row goes and a new one is made. Omitted, the live ports are left alone and stay recorded. A port this resource did not make is never changed or taken over: one on a key the props list fails with `PortConflict`, naming its row, before any write, even when it matches the props exactly. After an interrupted port write, that is also how the next deploy reports the row it left, before it deploys, even when the declaration no longer lists that key; delete the row in the dashboard and deploy again. A port key the interrupted deploy removed stays recorded until a rollout succeeds, so the retry still checks that the service no longer publishes it. A retry that omits `ports` leaves a recorded row that still holds such a key alone and does not check it. A port made outside the stack on another key is left alone and named in a note. A deploy that changes the published ports deploys twice, because Swarm's ingress serves a moved port only after a second update of the service; both deploys are followed to a verdict. That includes a deploy that puts back a port row moved in the dashboard, and the next deploy after a port move that stopped before both deploys succeeded, even when the rows already match the props.
- **Swarm settings.** `healthCheck`, `restartPolicy`, `updateConfig`, `rollbackConfig`, `placement` and `stopGracePeriod` are Dokploy's Swarm columns of the same names, with camel-case fields and durations as `Duration.Input`, sent as whole nanoseconds. `healthCheck.test` must be `["CMD", ...words]`, `["CMD-SHELL", command]` or `["NONE"]`, the forms Dokploy passes to Docker unchanged. `updateConfig` and `rollbackConfig` need `parallelism` and `order`; a rollback's `failureAction` is `pause` or `continue`. A setting given is written whole, in the one config update, so a field it leaves out goes back to Docker's default for that field. `null` puts back Dokploy's default: the image's own health check, restart on any exit after 5 seconds, updates that start the new task first and roll back on failure, rollbacks that pause on failure, no placement constraint and 10 seconds to stop. Omitted, the live setting is left alone and not checked. A change to a setting deploys, and so does starting to manage one, once. After the deploy the service must run each managed setting whole: a field the setting no longer has but the service still runs fails the rollout with `config-changed`. Invalid settings, and a field a setting or a placement preference or platform does not have, such as a misspelled one, fail with `ApplicationInvalidProps` before anything is written.
- **Placement and mounts.** Without `placement`, Dokploy pins an application with mounts to a manager node, where its volumes and bind mounts are. On an application with mounts, a deploy that would run its tasks under another placement than its Swarm service runs fails with `ApplicationUnsupported` (`placement`) before anything is written. That is the declared `placement`, or, when it is omitted, the one saved in Dokploy, which the next deploy applies even if it was never deployed. A `placement` with the same effect, such as `null` or `{ constraints: ["node.role==manager"] }` on a service Dokploy pinned to a manager, is allowed. Constraints compare as a set, since a task needs all of them, so their order does not count; preferences compare in order. The rollout check after a deploy compares them the same way.
- **Labels.** `labels` are Swarm labels, which Dokploy puts on the containers. They are owned per key, like ports. Given, the listed keys are set and the keys this resource set that the list drops are removed; every other label, and the ownership label, stays. Omitted, the labels are left alone and the managed keys stay recorded. A live label on a listed key that this resource did not set fails with `ApplicationLabelConflict`, naming the key but not the value, before anything is written, even when its value is the one listed; the read right before the label write checks it again. Adoption records no label keys, so adopting an application whose label holds a listed key fails the same way, before the ownership label is written. Before the label write, state records the keys it adds in `labelsPending` and the keys it removes in `labelsUnsettled`. A key it adds is managed, in `labelKeys`, only once a read shows the row carries it. After a deploy that stopped before that, a pending key the row does not hold is dropped. One the row holds may be someone else's: a declaration that lists or drops it fails with `ApplicationLabelConflict` and changes nothing until the label is removed in the dashboard, and leaving `labels` out keeps it pending. A key the write removes stays managed until a rollout shows the containers without it, so a deploy that stops part way still removes it once a later declaration drops it. A label change deploys, and the containers must then carry each listed label and none of the removed ones. A retry that omits `labels` checks a removed key only when the row no longer holds it. Keys starting `traefik.`, compared trimmed and lowercased as Dokploy compares them, are refused because they could route a host past `Domain`; so are keys starting `dokploy.` or `com.docker.`, which Dokploy and Docker set, and `run.alchemy.owner`.
- **Not managed.** `networkSwarm` and `ulimitsSwarm` are not props and are left as they are; the waiter does not check them. `modeSwarm` and `endpointSpecSwarm` are refused as described below.
- **Ownership.** The marker is the Swarm label `run.alchemy.owner`, with the same encoding as a project marker and the application's own id in place of the project id. The deploy that creates the application writes it first, keeping every other label that the read right before the write shows. Right before each write and each deploy it sends, including the second deploy of a port move, and before destroy, the provider reads the application again, and the label must still have the exact value state recorded; otherwise the deploy fails with `ApplicationOwnershipChanged` and sends nothing more. State records a new label only once a read shows it on the application. A label for this id from another stack, stage or logical id fails with `ApplicationOwnedElsewhere`. After a crash between the create and the state write, the application is found again in its environment by its name and its generated `appName`, which ends in the resource's instance id plus the six characters Dokploy adds. Two matches fail with `ApplicationOwnershipAmbiguous`.
- **Unsupported applications.** Before the first write of any deploy, the live application must be on the Dokploy server itself (no `serverId`), from a Docker image or a Git URL the provider accepts, with no registry, registry credentials, SSH key or build server, in the replicated mode Dokploy derives from `replicas`, and without `endpointSpecSwarm`, which would override the port rows. Otherwise the deploy fails with `ApplicationUnsupported`, naming the field but never the URL, or with `ApplicationLiveSettingOverridesProps` for a `modeSwarm` override, and nothing is written.
- **Adoption.** Adopt an existing application by id: `Dokploy.Application("Legacy", { environmentId, applicationId: "...", source }).pipe(adopt(true))`. It must belong to `environmentId` (`ApplicationNotInEnvironment`) and to the target's organization (`ApplicationNotInOrganization`). Adoption fails, before anything is written, with `ApplicationAdoptionWouldDropEnvKeys` (naming the keys, not the values) if `env` lacks keys the live env has, with `PortConflict` if a live port holds a key the props list, with `ApplicationLabelConflict` if a live label holds a key `labels` lists, checked again on the read right before the label write, with `ServiceUnverifiable` or `ServiceOwnershipUnclear` if its Swarm service is neither shown to be its own nor shown absent, with `ApplicationSingleNodeRequired` or `ApplicationUnsupported` if the declared Git source, or a live one the first deploy leaves in place, could not be built here, as for any deploy, with `ApplicationUnsupported` (`placement`) if it has mounts and its service does not run the placement the next deploy applies, and with `ApplicationManagedElsewhere` when another resource in the stack records the application, or another declaration claimed it earlier in the same run. The first deploy writes only the label and deploys nothing; what runs then is the baseline. Later deploys apply the props, and the first of them deploys once if it has to rewrite anything, such as the env in the provider's own serialization or a port. A declared env whose values differ from the live one is written and deployed by that next deploy. Adoption records no ports. An adopted application, or one declared by `applicationId`, is never replaced: finding it gone fails the plan with `ApplicationReplacementRefused`. A candidate is claimed only while the declaration still names it (`ApplicationAdoptionWithdrawn` otherwise), and `applicationId` cannot change once deployed (`ApplicationIdChanged`).
- **Destroy.** An application this stack created is deleted with its ports, domains, deployment rows and Swarm service, only while its label is still the one state recorded. A deploy still queued or running would bring the service back, so destroy first waits for it, up to 5 minutes, reads the label again, and fails with `ServiceOwnershipUnclear` when a Swarm service of its name does not carry the application's id, or with `ServiceUnverifiable` when the service can be neither found nor shown absent, since Dokploy removes the service by name; either way nothing is deleted and state is kept; when the wait times out, it fails with `DeploymentTimedOut` and keeps the application. The provider then confirms that the application is gone and waits up to 30 seconds for its tasks to stop. Named Docker volumes and pulled images stay. An application whose create was interrupted before its label is deleted only when its `appName` is exactly this resource's generated one; otherwise destroy fails with `ApplicationOwnershipChanged`, and you delete it by hand in the dashboard and drop the resource from state. An adopted application is kept: destroy removes only the label. A candidate whose adoption never completed is kept too; destroy removes its label only when it is exactly the adopted marker this resource would have written for that application, as after an adoption interrupted right after the label write, and otherwise changes nothing.
- An application never moves to another environment. Changing `environmentId`, or declaring one the plan cannot resolve yet, fails the plan with `ApplicationReplacementRefused` (reason `environment`) and nothing changes; setting the old value back deploys again. To move one, delete it from the stack and declare it in the new environment. An application the stack created that is gone is made again, since there is nothing to delete first.
- `Dokploy.Application.lookup({ applicationId })` reads an application without managing it.
- For `alchemy unsafe nuke`, `list` returns every application an Alchemy stack created on the target, from any stack and stage, by its `created` label. It runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`. Adopted applications are never listed. Nuke deletes applications before environments and projects.

### Private images, push registries and connected repositories

```ts
// A private image, pulled with the application's own login.
yield* Dokploy.Application("Api", {
  environmentId,
  source: {
    type: "docker",
    image: "registry.example.com/acme/api:1.4",
    credentials: {
      registryUrl: "registry.example.com", // the image's host
      username: "deploy",
      password: yield* Config.Redacted("REGISTRY_PASSWORD"),
    },
  },
});

// A build pushed to a registry made in the dashboard.
const registry = Dokploy.Registry.lookup({ registryId: "Abc123" });
yield* Dokploy.Application("Site", {
  environmentId,
  source: {
    type: "git",
    url: "https://github.com/acme/site.git",
    branch: "main",
    build: { type: "static" },
    push: registry, // or { registryId: "Abc123" }
  },
});

// A private repository cloned over SSH with a deploy key.
const key = yield* Dokploy.SshKey("DeployKey", {});
yield* Dokploy.Application("Worker", {
  environmentId,
  source: {
    type: "git",
    url: "git@git.example.com:acme/worker.git",
    sshKeyId: key.sshKeyId,
    branch: "main",
    build: { type: "dockerfile" },
  },
});

// A repository of a Git connection.
const gitea = yield* Dokploy.GiteaConnection("Gitea", {
  url: "https://git.example.com",
  accessToken: yield* Config.Redacted("GITEA_TOKEN"),
});
yield* Dokploy.Application("Web", {
  environmentId,
  source: {
    type: "gitea",
    giteaId: gitea.giteaId,
    owner: "acme",
    repository: "web",
    branch: "main",
    build: { type: "dockerfile" },
  },
});
```

The other provider sources take the same build props:

- `{ type: "gitlab", gitlabId, projectId, pathNamespace, owner, repository }`, from a `Dokploy.GitLabConnection`. `projectId` is GitLab's numeric project id and `pathNamespace` its full path, such as `group/project`.
- `{ type: "github", githubId, owner, repository }`, from `Dokploy.GitHubConnection.lookup`.

There is no Bitbucket source. Compose services still take only an inline Compose file.

- **Pull credentials.** `credentials` are the application's own, not a registry row's: Dokploy logs in with them before it pulls. `registryUrl` must be the image's host, `docker.io` for an image with no host, with no scheme or path. `password` must be a `Redacted`, non-empty string. A plain-text password, or a `registryUrl` that is not a host, fails with `ApplicationInvalidProps` at plan. The declaration dies on either while other props wait on another resource, also when the props are given as an Effect, the field as a `Config`, or the constructor is taken with `yield* Dokploy.Application`, so neither reaches the printed plan. A `Config` is checked as the value it resolves to. A `registryUrl` the application row holds that is not a host is shown as `null`, since it may hold a credential. The password sits in state as the `Redacted` prop it is, in plain text unless the state store encrypts it. Dokploy returns it in every read of the application, and the provider keeps only whether one is set. So the provider cannot tell a password changed in the dashboard. It writes the credentials whenever the props change them and deploys, so the pull checks them before the deploy succeeds. While a deploy is unfinished, every later deploy writes the declared credentials again: setting the old password back after a rotation whose pull failed writes it and pulls with it.
- **Server-wide login.** Dokploy logs in with the server's one Docker client. After one deploy with credentials, every application on the server can pull from that host until something logs out of it, such as the delete of a registry row on the same host.
- **Push registry.** `push` takes a `Dokploy.Registry.lookup` or a `{ registryId }`, on Git, Gitea, GitLab and GitHub sources only. A first build whose push the registry refuses leaves the built image under the application's name and no service. The next deploy or destroy reads the service as absent once Swarm's service listing shows none, and goes ahead. Dokploy then pushes each build to `<registryUrl>/<imagePrefix>/<appName>:latest`, where `imagePrefix` defaults to the registry's lowercased username, and the service runs that image. Before it writes anything, the provider reads the registry and fails with `RegistryNotFound` for one that does not exist or belongs to another organization. On a Docker source `push` fails with `ApplicationInvalidProps`: Dokploy would push a copy of the pulled image and change nothing that runs. `push` does not give a pull login. A private image needs `credentials`.
- **SSH.** With `sshKeyId`, `url` may be `ssh://user@host[:port]/path` or `user@host:path`. It must have a user and no password, query or fragment, and a URL in either form without `sshKeyId` is refused. A Git URL with a password, query or fragment fails at plan, and at declaration while other props wait on another resource. Before any write the provider checks that the key exists in the organization, or fails with `SshKeyNotFound`. Dokploy writes the key to the same file in its container for every clone. Two builds at once could clone with each other's key, so an SSH source needs the `buildsConcurrency` web server setting at 1, Dokploy's default. The provider reads it before every deploy that writes or deploys an SSH source. It fails with `ApplicationSshBuildsConcurrency` when the setting is higher or cannot be read, and writes nothing. The setting covers deploys only. Opening **Preview Compose** in the dashboard for a Compose service with an SSH source clones it at once, outside the build queue, with the same file, so doing that during a deploy can clone with the wrong key.
- **SSH host keys.** Dokploy does not verify Git host keys. Before every SSH clone it adds whatever `ssh-keyscan` reports for the host to its `known_hosts`, so a host key that changed is trusted again. Someone who can intercept the connection to the Git host can serve another repository under its name.
- **Connections.** Before any write the provider looks the connection up in `gitProvider.getAll`. It fails with `GitConnectionNotFound` when the connection does not exist in the organization. For a Gitea connection, Gitea must list repositories with the connection's token, or the deploy fails with `GitConnectionFailed`. A GitLab or GitHub connection must be configured, or the deploy fails with `ApplicationConnectionNotConfigured`. A `Dokploy.GitLabConnection` is not configured until a person completes its OAuth step in the dashboard. The GitLab and GitHub sources have not been tested end to end against those services.
- **Deploy on push.** Dokploy turns deploy on push on for a new application. A push through a connection, or a call to the application's deploy webhook for a Docker image or a Git URL, would then deploy without Alchemy. The provider writes `autoDeploy: false` with every source, and writes it again when the row holds anything else.
- **Switching sources.** A deploy writes the whole source in one update, and sets to null the SSH key, connection ids, push registry and pull credentials the new source does not use. A key or connection the stack no longer declares can go in the same deploy: its delete runs after the application stops using it. State records the keys, connection ids, registry and login the provider last wrote. A row that still holds one of them is accepted while the props move away from it. A value the props do not declare and the provider did not write fails with `ApplicationUnsupported`, as before. That includes a Gitea, GitLab or GitHub connection id the row holds under any source, which fails with field `gitConnection`. `buildRegistryId` and `rollbackRegistryId` stay refused.
- **Refused destroy.** After a destroy refused part way, the next deploy resumes the application. A deploy there that stops part way keeps its unfinished rollout in state too, so the deploy after it writes and deploys again rather than counting the old rollout as done.
- **What starts a deploy.** A change to the image, the repository, the connection id, the SSH key or the push registry deploys. A change to the pull credentials writes them and deploys. A connection's token or a key's material is not a deploy input.

### `Dokploy.Domain`

Routes a host and path of an application through Traefik. Dokploy applies a domain as soon as it is saved, with no deploy.

```ts
const web = yield* Dokploy.Domain("Web", {
  applicationId: app.applicationId,
  host: "app.example.com",
  path: "/", // the default
  port: 3000,
  https: true, // defaults to false
  certificateType: "letsencrypt", // defaults to "none"
});
```

- `host` is stored lowercase without a trailing dot, and must be letters, digits, hyphens and dots. A `path` without a leading `/` gets one. `https: true` needs `certificateType: "letsencrypt"`, and `letsencrypt` needs `https: true`. Custom certificates are not supported. Bad props fail with `InvalidDomainProps` before any request.
- Changing `host`, `path`, `port`, `https` or `certificateType` updates the domain in place. `stripPath`, `internalPath` and `enabled` are left as Dokploy sets them.
- A domain never moves to another application. Changing `applicationId` fails the plan with `DomainReplacementRefused` (reason `application`) and nothing changes. When the new id is known only during the deploy, the plan is an update, and the deploy fails the same way before any write if the id differs. To route the host to another application, declare the domain there under a new logical id and remove the old declaration: the deploy makes the new domain first and then deletes the old one, so for a moment both applications have a router for the route. An adopted old domain is never deleted: its router stays in Dokploy, next to the new one, until you remove it there. A domain that was adopted or is declared by `domainId` is never replaced either: the plan fails with `DomainReplacementRefused`.
- Dokploy allows several domains on one route. An update is sent again until state records its props, even when the row already has them, because Dokploy saves the row before it writes the route. Before each create and update, the provider reads the application's domains and fails with `DomainConflict`, naming the other domain's id, when one already has the same host and path. Deploys in one process take turns per application. Domains of other applications and Compose services are not checked.
- Domains have no place for an ownership marker, so ownership is the id in state. A domain the state does not record is never claimed, even one with the same props. After a crash between the create and the state write, the next deploy fails with `DomainConflict` naming the domain's id: delete it in Dokploy or adopt it by id. A deploy or destroy that drops that declaration instead, as when an interrupted cutover is reverted, fails the same way while the application has a domain on the route that no other resource in the stack records, and keeps the attempt in state until you delete that domain in Dokploy.
- Adopt an existing domain by id: `Dokploy.Domain("Web", { applicationId, domainId: "...", host, port }).pipe(adopt(true))`. It must belong to `applicationId` (`DomainNotInApplication` otherwise). The first deploy changes nothing, and later deploys apply the props. Adoption fails with `DomainManagedElsewhere` when another resource in the stack records the domain or another declaration claimed it earlier in the same run, and with `DomainAdoptionWithdrawn` when a candidate's declaration drops `domainId`. Destroy never deletes an adopted domain.
- `renamedFrom` fails with `DomainRenameUnsupported`, and a logical id whose state records another resource type fails with `DomainTypeChanged`. Neither changes anything.
- A domain removed outside the stack is made again on the next deploy, on the application the declaration names, unless it was adopted or is declared by `domainId`. A domain already gone counts as deleted on destroy.
- `Dokploy.Domain.lookup({ domainId })` reads a domain without managing it. Nuke never lists domains, because nothing marks who owns one.

### `Dokploy.Certificate`

A TLS certificate and its private key. Dokploy writes them to Traefik's dynamic directory on the Dokploy server, and Traefik serves the certificate by SNI for every name its leaf covers, whatever a domain's `certificateType`. The provider never generates a certificate: pass a pair from your certificate authority.

```ts
const certificate = yield* Dokploy.Certificate("Wildcard", {
  certificateData: Redacted.make(chainPem), // the leaf first, then any intermediates
  privateKey: Redacted.make(keyPem),
});
yield* Dokploy.Domain("Web", {
  applicationId: app.applicationId,
  host: "app.example.com",
  port: 80,
  https: true,
  certificateRevision: certificate.revision,
});
```

- **Props.** Both props are `Redacted`. Before any request, the chain must parse as PEM, the leaf must not have expired and must name at least one DNS host, and the key must parse and belong to the leaf. Otherwise the deploy fails with `CertificateInvalidProps`, which names the field and a reason (`parse`, `expired`, `no-names` or `key-mismatch`) and never a value. A `certificateId` fails with `CertificateUnsupported` (reason `adoption`): existing certificates cannot be adopted.
- **Traefik reloads.** Traefik loads a new, changed or removed certificate only after a file directly in its dynamic directory changes. `revision` changes whenever a write changes the chain Dokploy holds, a renewal that only adds intermediates included. Pass it to every application domain the certificate serves as `certificateRevision`. The domain then depends on the certificate, so a new certificate is made before the domain, and a rotated pair is followed in the same deploy by a domain write with unchanged values, which rewrites the domain's file. The domain records the revision once Dokploy answers that write, so a write Dokploy refuses is sent again on the next deploy. Dokploy answers success even when it fails to write the Traefik file, and logs the failure only on the server. To check what Traefik serves, run `openssl s_client -connect <server>:443 -servername <host> -showcerts </dev/null`. It prints every certificate Traefik presents, the leaf first. Compare the leaf's `openssl x509 -noout -fingerprint -sha256` with the certificate's `fingerprint` attribute, which is the same SHA-256 in lowercase hex without colons, and compare the intermediates after it with the ones in your chain: a renewal that changes only the intermediates keeps the leaf, and its fingerprint, the same. `https: true` with `certificateType: "none"` is allowed only on a domain with `certificateRevision`. Compose domains are labels, not files, and do not trigger a reload.
- **Coverage.** Before a write that changes the chain, and before a delete, the provider reads the names the live leaf covers and every host Traefik routes for the organization: each application, Compose and preview deployment domain, whatever its `https` and `certificateType`, and the panel's own host from the web server settings. When a host the leaf covers would be left with no other certificate covering it, the deploy or destroy fails with `CertificateInUse`, naming each domain's id and host (the id is `null` for the panel's host), and changes nothing. A name covers a host when it is equal, ignoring case and a trailing dot, or when it is `*.` and the host's parent domain, one label deep. Another certificate counts as cover only when it is on the Dokploy server, its chain parses, its leaf's validity has begun and has not ended, and its name holds neither an Alchemy marker nor a create token, since an Alchemy run, this destroy included, may delete such a certificate at the same time.
- **Coverage refusals.** The read needs an owner or admin API key. Another role fails with `CertificateUnsupported` (reason `role`) before the first write, and later with `ReferenceInventoryIncomplete`. A domain that cannot be read fails the same way, so nothing is changed on a partial view. A live chain that does not parse fails with `CertificateCoverageUnknown` (reason `leaf`). So does a preview deployment that links no domain (reason `preview`): Dokploy routes a preview's host before it links the domain, so an interrupted preview create leaves a routed host no read shows. Every organization on the instance shares the Traefik of the Dokploy server, but Dokploy shows an API key only its active organization's domains. When `organization.all` lists more than one organization for the key's user, a rotation or delete fails with `CertificateCoverageUnknown` (reason `organizations`). Organizations the user does not belong to are invisible to the key, so on an instance that has any, check their domains by hand before you rotate or delete a certificate.
- **Writes.** A create sends the pair with a random token in `name`, after the token is in state. A full write follows with the ownership marker in `name` and the pair, then a read: a chain or name the row does not hold fails with `CertificateWriteNotApplied`. After an interrupted create, the certificate is found again only by that token; two rows holding it fail with `CertificateOwnershipAmbiguous`. State keeps the token after the marker replaces it, so a row a lost create made after its retry made its own is deleted by the next deploy, one with nothing to change included, and by destroy. A `privateKey` prop that differs from the last one deployed, such as the same key in another encoding, sends the pair again and keeps the `revision`, since the chain did not change. A chain changed in the dashboard is written back on the next deploy, with a new `revision`, and drift detection reports it, as `read` returns the digest of the chain Dokploy holds. A certificate deleted outside the stack is made again on the next deploy, with a new id. Drift repair does not make a gone certificate again: it fails with `CertificateRepairNeedsDeploy`, and a deploy makes it.
- **Where.** Certificates are made on the Dokploy server itself, never on a remote server, and only on a self-hosted instance: Dokploy Cloud fails with `CertificateUnsupported` (reason `cloud`) before any write. Dokploy's own renewal (`autoRenew`) is left off.
- **Attributes.** `certificateId`, `certificatePath` (the folder under Traefik's `dynamic/certificates/`), `names` (the leaf's DNS names, lowercase), `notAfter`, `fingerprint` (SHA-256 of the leaf), `chainSha256`, `revision`, `target`, `markerValue` and, until the marker is written, `attempt`. The chain is recorded only as its SHA-256. The private key never reaches attributes, an error, a log or a span, and the provider never decodes it from a read. Both props sit in state as given, so use a state store approved for secrets.
- **Ownership.** A row whose `name` no longer holds this resource's marker fails every write and destroy with `CertificateOwnershipChanged`, and is not changed.
- **Destroy.** The row must still hold the marker, or before the marker was written the create's token, on the instance and organization state records. A row still there after the delete fails with `CertificateDeleteUnconfirmed`. A certificate already gone counts as deleted. Traefik keeps serving a deleted certificate until its next reload, such as a domain write.
- `renamedFrom` fails with `CertificateRenameUnsupported`, and a logical id whose state records another resource type fails with `CertificateTypeChanged`. Neither changes anything.
- For `alchemy unsafe nuke`, `list` returns every certificate an Alchemy stack created on the target, by its marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose. Nuke deletes certificates after applications and Compose services, whose deletes take their domains with them, and a certificate's delete fails while a host it covers still has no other certificate.

### `Dokploy.Postgres`

A Postgres database that runs the official `postgres` image as a Swarm service on the Dokploy server, with its data in a Docker volume.

```ts
const db = yield* Dokploy.Postgres("Db", {
  environmentId: project.defaultEnvironmentId,
  name: "app-db", // defaults to a generated name
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
  externalPort: 5433, // null closes it; omitted leaves it alone
  env: { TZ: "UTC" },
  timeout: "10 minutes",
  settle: "10 seconds",
});
// Other services in the environment reach it at `${db.host}:${db.port}`.
```

- **Props.** `image` must be `postgres:<major>.<minor>`, with an optional `-<variant>` suffix such as `-alpine`, from Postgres 10 on. A floating tag such as `postgres:17` is refused, because the provider has to know which major version holds the data. Versions before 10 are refused too: their major version took two numbers, so `9.5` to `9.6` would look like a minor update. `password` is 16 to 128 letters, digits, `_` or `-`, starting with a letter or digit. Dokploy puts it in the container's env and in its own shell commands, so other characters are refused. `databaseName` and `databaseUser` are a lowercase letter or `_`, then up to 62 lowercase letters, digits or `_`. `externalPort` is a port on the Dokploy server, from 1 to 65535. `env` adds variables to the container. Given, it owns the whole env string; omitted, the live env is left alone. Keys that start with `POSTGRES_` or `PG` are refused, since the image reads them and they could move the data directory or turn off password checks. `${{...}}` references are refused too. So are `SHELLOPTS`, `BASHOPTS`, `BASH_ENV` and `ENV`, for every engine, in the props (`DatabaseInvalidProps`), the row and the running service (`DatabaseUnsupported`): the image's entrypoint is a shell script that assigns the passwords, and shell tracing turned on through them would print the passwords to the container log. Invalid props fail with `DatabaseInvalidProps`, naming the field and never the value, before any write.
- **What cannot change.** The image creates the database, the user and the data directory on its first start, and never reads those settings again. A change of `databaseName`, `databaseUser` or `environmentId` therefore fails the plan with `DatabaseReplacementRefused`, naming the field, and nothing changes. The provider never replaces a database, since that would start a new one with an empty volume. To start over, remove the declaration, deploy, and declare a new one. An adopted database, or one declared by `postgresId`, that is found gone fails the plan the same way (reason `gone`). One this stack created that is gone is made again, under a new `appName`, so it starts with a new, empty volume.
- **Image changes.** The image moves only up, within its major version and variant: `postgres:17.5-alpine` to `postgres:17.6-alpine` is an update with one write and one deploy. A new major version, another variant or a lower version fails with `DatabaseImageChangeRefused` (reason `series`, `variant` or `downgrade`) before any write. A new major version cannot start on the old data directory, and an older version may not read files a newer one wrote. The rule holds before the first deploy succeeds too, since nothing proves the volume is still empty. The image compared with is the one the service runs, else the one the last verified deploy ran: after a dashboard deploy of a missing tag, the row names an image that never ran, and declaring the running one repairs it. A tag is not a build: when the publisher rebuilds `postgres:17.5-alpine`, for example on a new Alpine release, the next deploy that pulls it runs the new build, and the provider cannot tell. To move to a new major version, dump the data, declare a new database and restore it there.
- **Password.** A password change runs in the database through Dokploy's `changePassword`, which runs `ALTER USER` in the container and stores the new password on the row, after any deploy the same run sends. The row decides the outcome, also when the answer is lost. A row that still holds the old password fails with `DatabasePasswordUnconfirmed`, and the next deploy tries again. The change goes ahead only while the row names the declared database and user, since Dokploy changes the account the row names. The container's `POSTGRES_PASSWORD` only matters on the first start, so rotating the password restarts nothing.
- **Rollout.** A deploy writes the config, then sends one deploy and waits until Swarm runs the new task with the declared image, env and data volume, and it stays unchanged for `settle`. Every deploy is stop-first: Swarm stops the running task before it starts the new one, so the database is down for the restart. A verified deploy means Swarm settled on the new spec; it does not prove that a client can log in or that the data survived, which only a query shows. `timeout` defaults to 10 minutes, at most 1 hour; `settle` defaults to 10 seconds, at most 5 minutes. Before the first deploy the provider sets the row's rollback order to stop-first. Dokploy would otherwise roll a failed update back with start-first, which runs two Postgres processes on one data directory for a moment. Right before the send, the provider reads the row and the service again and runs the same checks as before its first write. The row must still hold what this run wrote, including the external port a plain deploy would publish, or the deploy fails with `DatabaseConfigChanged`. A deploy that fails is never sent again in the same run, and the next deploy sends it again. What the last successful deploy ran is recorded per input: image, env and published port. A change to a name or description writes the row and restarts nothing.
- **External port.** `externalPort` is written through Dokploy's `saveExternalPort`, which redeploys the service itself; the provider then waits for the new task as for any deploy. Dokploy refuses a port another service already publishes, which fails with `DatabaseExternalPortInUse`. A stored port that the service does not publish fails the next deploy with `DatabasePortUnpublished` before anything is written, and again right before the send.
- **Single node and the data mount.** Dokploy keeps the data in a local Docker volume on whichever node runs the task, so a Swarm with more than one node, or one whose nodes cannot be read, fails with `DatabaseSingleNodeRequired` before a database is created or deployed. Before a claim or a deploy of an existing service, the service must mount `<appName>-data` at the path the image keeps its data in, and run the placement Dokploy will apply. A service mounted or placed otherwise fails with `DatabaseUnsupported` before any write: a deploy would start the database on an empty data directory. The path comes from the image, `/var/lib/postgresql/data` before version 18 and `/var/lib/postgresql/<major>/docker` from 18 on, and never from the row. The running service must also keep its data there: a `PGDATA` pointing elsewhere, a write-ahead log directory set through `POSTGRES_INITDB_WALDIR` or `--waldir` in `POSTGRES_INITDB_ARGS`, another entrypoint or arguments fail with `DatabaseDataOutsideVolume`, naming which, also when the row no longer holds the override, since Dokploy writes the row and the service only takes it at the next deploy.
- **Attributes.** `postgresId`, `appName` (the Swarm service name), `name`, `description`, `environmentId`, `projectId`, `image`, `databaseName`, `databaseUser`, `externalPort`, `host`, `port`, `dataVolume` (`<appName>-data`), `envRevision`, `passwordRevision`, `rollout`, `serviceId`, `rolloutPending`, `neverDeployed`, `markerValue`, `target`, `adopted` and `claimed`. `envRevision` and `passwordRevision` are random values that change whenever the env or the password does; they are not derived from the values. Neither the password nor the env reaches attributes, a lookup or an error.
- **Ownership.** The marker is the Swarm label `run.alchemy.owner`, as on an application, with the database's id. Right before each write and each deploy, and before destroy, the provider reads the row again, and the label must still have the value state recorded (`DatabaseOwnershipChanged` otherwise). After a crash between the create and the state write, the database is found again in its environment by its name and its generated `appName`. Two matches fail with `DatabaseOwnershipAmbiguous`.
- **Adoption.** Adopt an existing database by id: `Dokploy.Postgres("Legacy", { environmentId, postgresId: "...", image, databaseName, databaseUser, password }).pipe(adopt(true))`. It must belong to `environmentId` (`DatabaseNotInEnvironment`) and to the target's organization (`DatabaseNotInOrganization`). Its database name and user must be the declared ones (`DatabaseIdentityMismatch`), and the declared image must be one it could move to. Adoption fails before anything is written with `DatabaseAdoptionWouldDropEnvKeys` (naming the keys, not the values) if `env` lacks keys the live env has, with `DatabaseManagedElsewhere` when another resource in the stack records it or another declaration claimed it earlier in the same run, with `DatabaseOwnedElsewhere` when another stack's label is on it, and with `DatabaseUnsupported`, naming the field, for a service mounted or placed otherwise than Dokploy will apply, a database on a remote server, a command or args override, a mode, endpoint or network override, more than one replica, or a start-first update or rollback order. The first deploy writes only the label, reads it back, and deploys nothing. It records the running service as the last deploy only when the service runs what a deploy of the row would, its last update completed, and a task of its current version runs; otherwise the next deploy deploys and verifies it. A later deploy applies the props. Each write of the whole env is checked on the read right before it, so a key added in the dashboard in the meantime fails with `DatabaseAdoptionWouldDropEnvKeys` instead of being dropped. A password that differs from the row is changed through `changePassword`, and the provider records the password as declared only once the row holds it. An adopted database is never replaced, and `postgresId` cannot change once deployed (`DatabaseIdChanged`).
- **Destroy.** A database this stack created is deleted with its Swarm service, only while its label is still the one state recorded, and only when a Swarm service of its name is its own or none is. A fresh read decides whether the delete happened, also when Dokploy refuses or the answer is lost. Then the provider waits up to a minute for the service to go, and fails with `DatabaseServiceLeft`, naming it, if it stays. Dokploy keeps the data volume, `<appName>-data`, and so does the provider; destroy notes its name. To free the space, remove it on the Dokploy server with `docker volume rm <appName>-data` once the data is no longer needed. An adopted database is kept: destroy removes only the label. Destroy and nuke refuse, deleting nothing, while backups or volume backups still reference the database, since Dokploy would delete them with it (`DatabaseHasDependents`, naming their ids).
- `Dokploy.Postgres.lookup({ postgresId })` reads a database without managing it.
- For `alchemy unsafe nuke`, `list` returns every Postgres database an Alchemy stack created on the target, by its `created` label, and runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`. Nuke deletes databases before environments and projects, and keeps their volumes.

### `Dokploy.MySQL`

A MySQL database that runs the official `mysql` image as a Swarm service on the Dokploy server, with its data in a Docker volume on `/var/lib/mysql`. It works as `Dokploy.Postgres` does, rollout, external port, single node, data mount, ownership, adoption, destroy, lookup and nuke included, except for what follows.

```ts
const db = yield* Dokploy.MySQL("Db", {
  environmentId: project.defaultEnvironmentId,
  image: "mysql:8.4.7",
  databaseName: "app",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
  rootPassword: yield* Config.Redacted("DB_ROOT_PASSWORD"),
  externalPort: 3307,
});
```

- **Props.** `image` must be `mysql:<major>.<minor>.<patch>`, with an optional `-<variant>` suffix such as `-oracle`, from MySQL 8.0 on. `mysql:8.4` and `mysql:8` are refused, since they move to new releases on their own. `databaseUser` has at most 32 characters and must not be `root`: for `root`, Dokploy creates no user and gives the container another env. `rootPassword` is required and follows the rules for `password`. Env keys that start with `MYSQL_` are refused, since the image reads them to set up the root account. `MYSQL_HOME` also names a directory whose `my.cnf` can choose another data directory, so a running service with it fails with `DatabaseDataOutsideVolume` before anything is written, even when the row no longer holds it.
- **What cannot change.** `databaseName`, `databaseUser`, `rootPassword` and `environmentId` fail the plan with `DatabaseReplacementRefused`, naming the field. The root password is never recorded, so it is compared with the last props applied, in the plan and again right before the first write. Dokploy's own root password change alters only `root@'%'`, while its later password changes log in as root inside the container, so the provider never changes the root password. Adopting a database whose row holds another root password fails with `DatabaseIdentityMismatch` (field `rootPassword`) before anything is written.
- **Image changes.** A release series is the first two numbers of the version, such as `8.4`, the long-term release, or `9.1`. The image moves only up within its series and variant: `mysql:8.4.3` to `mysql:8.4.7` is an update with one deploy, while `mysql:9.1.0` or `mysql:8.0.40` fails with `DatabaseImageChangeRefused` (reason `series`). MySQL upgrades a data directory to a later series in place and cannot take it back.
- **Password.** A password change runs through Dokploy's `changePassword` for the user, never root: Dokploy runs `ALTER USER` as root with the row's root password. It does not need the user's old password, so the next deploy can send it again after a lost answer.
- **Startup.** MySQL's first start initializes the data directory and can take 15 seconds or more after the task runs. A verified deploy does not mean the server accepts connections yet.
- **Attributes.** As for Postgres, with `mysqlId` and `port` 3306. Neither password reaches attributes, a lookup or an error.
- **Destroy.** As for Postgres, it refuses while backups or volume backups still reference the database (`DatabaseHasDependents`).

### `Dokploy.MariaDB`

A MariaDB database that runs the official `mariadb` image, with its data in a Docker volume on `/var/lib/mysql`. It works as `Dokploy.MySQL` does, `rootPassword` and the password change included, except for what follows.

```ts
const db = yield* Dokploy.MariaDB("Db", {
  environmentId: project.defaultEnvironmentId,
  image: "mariadb:11.4.5",
  databaseName: "app",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
  rootPassword: yield* Config.Redacted("DB_ROOT_PASSWORD"),
});
```

- **Props.** `image` must be `mariadb:<major>.<minor>.<patch>`, with an optional `-<variant>` suffix such as `-noble`, from MariaDB 10.6 on: Dokploy gives the container only the `MARIADB_` settings and changes passwords with the `mariadb` client, which older images may not read or ship. The image is always required. Dokploy's own default, `mariadb:6`, cannot be pulled, and floating tags such as `mariadb:11.4` are refused. `databaseUser` must not be `root`, which the image refuses to create. Env keys that start with `MARIADB_` or `MYSQL_` are refused, since the image reads both. A running service with `MARIADB_HOME` or `MYSQL_HOME`, which name a directory whose `my.cnf` can choose another data directory, fails with `DatabaseDataOutsideVolume` before anything is written, even when the row no longer holds it.
- **Image changes.** A release series is the first two numbers of the version, such as `10.11` or `11.4`. The image moves only up within its series and variant; `mariadb:11.8.2` over `mariadb:11.4.5` fails with `DatabaseImageChangeRefused` (reason `series`). A later series upgrades the data directory, which MariaDB cannot take back.
- **Attributes.** As for Postgres, with `mariadbId` and `port` 3306.
- **Destroy.** As for Postgres, it refuses while backups or volume backups still reference the database (`DatabaseHasDependents`).

### `Dokploy.Mongo`

A Mongo database that runs the official `mongo` image as one Swarm service, not a replica set, with its data in a Docker volume on `/data/db`. It works as `Dokploy.Postgres` does, except for what follows.

```ts
const db = yield* Dokploy.Mongo("Db", {
  environmentId: project.defaultEnvironmentId,
  image: "mongo:8.0.12",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
});
```

- **Props.** There is no `databaseName`: `databaseUser` is the root user the image creates in the `admin` database on its first start, and it cannot change (`DatabaseReplacementRefused`). `image` must be `mongo:<major>.<minor>.<patch>`, with an optional `-<variant>` suffix such as `-noble`, from Mongo 6.0 on, since Dokploy changes passwords with `mongosh`. The image is always required: Dokploy's own default, `mongo:15`, cannot be pulled. Env keys that start with `MONGO_INITDB_` are refused, and so is `WIREDTIGER_CONFIG`: the storage engine reads it after Mongo's own settings, and it can put the journal outside the data volume, where an unclean stop loses it. A running service with `WIREDTIGER_CONFIG` fails with `DatabaseDataOutsideVolume` before anything is written, even when the row no longer holds it.
- **Image changes.** A release series is the first two numbers of the version, such as `7.0` or `8.0`. The image moves only up within its series and variant; another series fails with `DatabaseImageChangeRefused` (reason `series`), since Mongo moves between them only one feature compatibility step at a time.
- **Replica sets.** A database with `replicaSets` set fails with `DatabaseUnsupported` (field `replicaSets`) before anything is written, adopted or turned on in the dashboard: its startup script creates the user from the row and carries the password in the container's arguments. The provider never creates one.
- **Password.** A password change runs through Dokploy's `changePassword`, which logs in as the user with the password Dokploy holds and then stores the new one. When its answer is lost and Dokploy still holds the old password, the database may have taken the new one anyway; sending the change again would then fail to log in. So `DatabasePasswordUnconfirmed` and `DatabasePasswordChangeFailed` tell you to check which password the database accepts first. If it accepts the declared one, store it in Dokploy with `mongo.update` and `databasePassword`, then deploy again. This window is known and tracked.
- **Attributes.** As for Postgres, with `mongoId`, `port` 27017 and no `databaseName`.
- **Destroy.** As for Postgres, it refuses while backups or volume backups still reference the database (`DatabaseHasDependents`).

### `Dokploy.Redis`

A Redis database that runs the official `redis` image as a Swarm service, with its data in a Docker volume on `/data`. It works as `Dokploy.Postgres` does, except for what follows.

```ts
const cache = yield* Dokploy.Redis("Cache", {
  environmentId: project.defaultEnvironmentId,
  image: "redis:7.4.7-alpine",
  password: yield* Config.Redacted("REDIS_PASSWORD"),
});
```

- **Props.** There is no `databaseName` or `databaseUser`: clients log in as the default user with `password`. `image` must be `redis:<major>.<minor>.<patch>-alpine`. Other variants, the plain Debian tag among them, fail with `DatabaseInvalidProps` (field `image`) before any request, at create, update and adoption alike. Dokploy starts Redis with `/bin/sh -c` and no `exec`. On Debian the shell stays the parent and takes Swarm's stop signal, so Redis is killed without the snapshot it writes when stopped, and a redeploy loses every write since its last snapshot. The live test writes a key without saving, changes the password and reads the key back: `redis:7.4.7-alpine` kept it, `redis:7.4.7` lost it. Redis also needs time to write that snapshot, so a stop grace period shorter than Docker's default ten seconds, on the row or the running service, fails with `DatabaseUnsupported` (field `stopGracePeriodSwarm`) before any write; a large dataset may need longer than ten seconds, which the provider cannot check. The env key `REDIS_PASSWORD` is refused, since Dokploy sets it.
- **Image changes.** A release series is the major version. The image moves only up within its major version and variant; `redis:8.0.2-alpine` over `redis:7.4.7-alpine` fails with `DatabaseImageChangeRefused` (reason `series`), since an older Redis may not read the snapshot a newer one wrote.
- **Password.** Dokploy starts Redis with `/bin/sh -c "redis-server --requirepass <password>"`, so Redis reads the password only when it starts. A password change writes it to the row and deploys, which restarts Redis stop-first; Redis is down for the restart. Dokploy's `changePassword` for Redis changes the running process and the row, but not the Swarm service's task spec, whose arguments still carry the old password, so the next restart from that spec brings the old password back. That is why the provider changes it by writing the row and deploying, and never sends `changePassword`. When the answer to the write is lost, the next deploy deploys the password the row holds. The password is in the service's arguments, so anyone who can inspect the Swarm service can read it; the provider keeps those arguments redacted in its own reads, errors and logs.
- **Command line.** Any stored `command` or `args` on the row, even an empty argument list, replaces Dokploy's command line, and fails with `DatabaseUnsupported` (field `command` or `args`) before anything is written. The running service must run Dokploy's command line exactly, with any password in it, since the next deploy might not: other arguments, such as `--dir` or `--dbfilename`, could keep the data off the volume, and fail with `DatabaseDataOutsideVolume` (field `args`) before anything is written. A password that the row no longer holds is accepted there, so a database whose password changed in the dashboard without a deploy can be adopted, and its next deploy restarts it with the row's password. The running password may be any one word the shell reads as it is: letters, digits and `@ % ^ _ + = : , . -`, with `#` and `~` allowed after the first character and `-` not first. A dashboard password such as `p.ss@word` is adopted this way; a new `password` prop still follows the stricter rule given for Postgres.
- **Attributes.** As for Postgres, with `redisId`, `port` 6379 and no `databaseName` or `databaseUser`.
- **Destroy.** It refuses while volume backups still reference the database (`DatabaseHasDependents`). Dokploy keeps no database backups of Redis.
### `Dokploy.Compose`

A raw Docker Compose file that Dokploy runs with `docker compose` on its own server, with the Traefik domains of its services.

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

- **Props.** `composeFile` is parsed before any request, and a file Dokploy would deploy otherwise than written fails with `ComposeFileInvalid`, naming the reason and where, never the text. It refuses `build`, since Dokploy writes the generated `.env` into the project and an ordinary `COPY .` would bake it into the image, and `container_name`, `include`, `extends`, `profiles`, YAML anchors and merge keys, `traefik.` and `run.alchemy.` labels (use `domains` for routing), relative or interpolated bind mounts, and binds into `/etc/dokploy/compose`. Every service must keep running. `runOnce`, for a service that runs to completion such as a migration, fails with `ComposeInvalidProps` before anything is written, since the rollout cannot verify it. `env` is written to the project's `.env`, which `${VAR}` in the file reads; given, it owns the whole env, omitted, the live env is left alone. A value holding `${` is refused, because Dokploy expands it. The file and `env` sit in state as given, since the engine stores the props, and the local store unwraps `Redacted` values: use a state store approved for secrets. Neither reaches attributes, errors, logs or spans. `domains` are routes by a stable key, each to a `service` of the file, with the same rules as `Dokploy.Domain`; two on the same host and path are refused. `rollout.queueTimeout` (default 5 minutes), `rollout.timeout` (10 minutes) and `rollout.settle` (10 seconds) bound the rollout; each is positive, `settle` at most 5 minutes and the others at most 1 hour. Changing only them or `name` deploys nothing.
- **Rollout.** A deploy holds one lock per Compose in this process from the wait for earlier deploys to its verdict. It writes the file with two labels on every service, the ownership marker and a revision, then the env and the domains, then sends one deploy and waits until every service runs exactly its replicas as containers of this deploy, with the declared Traefik labels, healthy where the file has a health check, and stable for `settle`. A service whose config is unchanged keeps its container and its revision. Any env change gives every service a new revision, since the provider cannot tell which services read a variable. Revisions are random tokens, never derived from the file or the env. Before the send and again before success, the provider reads the row and its domains: the file, env, `.env` setting, command, deploy on push and domain rows must be the ones it wrote, or the deploy fails with `ComposeConfigChanged`. With `env` omitted, the env must still be the one the row held when the deploy began; the provider compares it in memory and never writes or keeps it. A failed rollout is `ComposeDeploymentFailed`, `ComposeDeploymentAmbiguous`, `ComposeDeploymentTimedOut` or `ComposeDeploymentLost`; the revisions it wrote are kept apart from the verified ones, so the next deploy of the same file deploys again and expects the same labels. Before any write, every container in the project must be this Compose's, or the project shown empty, else `ComposeContainersUnverifiable`. Dokploy empties the project's files at every deploy, so before a deploy writes anything the live file must be one the provider could have written and no container may bind a path in that directory or a directory above it, else `ComposeProjectFilesAtRisk`: a relative bind added in the dashboard would lose its data. Before a deploy writes a new file or rolls out, the provider lists the Compose's volume backups: if the service of an enabled one, made by a `Dokploy.VolumeBackup` or in the dashboard, no longer mounts in the new file the Docker volume it tars, external or not, the deploy fails with `ComposeVolumeBackupsAtRisk`, naming them, and writes nothing, since their jobs would go on tarring a volume the service no longer uses. The plan runs this check once the new file is known, so a refused deploy leaves the Compose's state as it was and reverting the file plans no change to its volume backups; the deploy runs it again right before the write. Disable or remove those volume backups first. A disabled volume backup does not hold a deploy back, and destroy never runs this check.
- **What is refused.** An existing Compose cannot be adopted: a `composeId` prop fails with `ComposeUnsupported` (field `adoption`). A Compose never moves to another environment, and one this stack created that is found gone is made again only when state records no named volume, its file declares none and the file is known when the plan is made; otherwise the plan fails with `ComposeReplacementRefused`, because the new project would start on new, empty volumes while the old ones keep the data. A row on a remote server, a `stack` type, a Git source, a custom command, randomized names, isolated networks, service networks, file mounts, another file path or a `.env` turned off with no `env` prop fails with `ComposeUnsupported`, naming the field. A domain row of the Compose that state does not record fails with `ComposeUnmanagedDomain`, since a deploy would publish it. A Swarm with more than one node, or whose nodes cannot be read, fails with `ComposeSingleNodeRequired` before any create, write, deploy or delete: the provider reads the containers on the Dokploy server's own Docker. A Compose is created only where Docker lists the Dokploy panel's own Swarm container, which destroy later needs to show the containers gone; a panel run as a process, as in Dokploy's development setup, fails with `ComposePanelContainerMissing` before anything is created.
- **Drift.** `read` checks only that the row exists and takes its name, so `alchemy drift` does not see a file, env, setting or domain row changed in the dashboard; a deploy compares them and writes them back. A Compose that `read` finds gone, its absence confirmed by its environment's list, is made again by drift repair only on the terms of a deploy: otherwise `read` fails with `ComposeReplacementRefused`.
- **Attributes.** `composeId`, `appName` (the Compose project name), `name`, `environmentId`, `target`, `markerValue`, `services`, `volumes` (the Docker names of the named volumes the file makes), `revisions`, `pendingRevisions`, `domains` (each with its `domainId` and `uniqueConfigKey`), `deploymentId`, `containers` (the full ids each service's containers had when the last rollout verified them), `rolloutPending` and `neverDeployed`. Neither the file nor the env reaches attributes, a lookup or an error.
- **Ownership.** The marker is the row's `description`, which holds the stack, stage, logical id and the Compose's id. Right before each write, before the send and before destroy, the row must still hold the value state recorded (`ComposeOwnershipChanged` otherwise). After a crash between the create and the state write, the Compose is found again in its environment by its name and generated `appName`, with no description or this resource's marker. Two matches fail with `ComposeOwnershipAmbiguous`.
- **Destroy.** The provider waits for deploys still queued or running and reads the row again. It refuses, changing nothing, while the Compose has schedules, backups, volume backups, patches or domains it does not manage (`ComposeHasDependents`), while the project directory may hold files it did not write (`ComposeProjectFilesAtRisk`: a file it could not have written, file mounts, or a container binding a path in it or a directory above it, `/` included), while a container in the project is not this Compose's (`ComposeContainersUnverifiable`), and while the row is a `stack`, is bound to a remote server (`ComposeUnsupported`) or is in another environment than state records (`ComposeOwnershipChanged`), since Dokploy would then take down another project than the one whose containers the provider checked. Otherwise it deletes the Compose with `deleteVolumes: false`; a row still there after the delete fails with `ComposeDeleteUnconfirmed`. Deleting the row is not cleaning up the runtime: Dokploy removes the row first, then takes the containers and project directory down and hides any failure of that. So the provider waits up to 30 seconds until the containers are shown gone: the project lists none, and the listing of every container holds Dokploy's own, which shows Docker was read, and none named after the project or with an id state records. Otherwise destroy fails with `ComposeContainersLeft`, naming what is left, and a later destroy checks again, also once the row is gone. The named volumes are kept, and destroy notes their names: remove them on the Dokploy server with `docker volume rm` once the data is no longer needed.
- `Dokploy.Compose.lookup({ composeId })` reads a Compose without managing it.
- For `alchemy unsafe nuke`, `list` returns every Compose an Alchemy stack created on the target, by its `created` marker, and runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`. Nuke deletes Compose services before environments and projects and keeps their volumes. It refuses a Compose that has a domain, even one the provider made: the marker shows which stack made the Compose, not that the stack made its domain rows, and nuke has no state to show it. Destroy the stack that declares such a Compose with `alchemy destroy`, whose state records its domains, or delete the domains in the dashboard first.

### `Dokploy.Schedule`

A cron job Dokploy runs in a container of an application or of one Compose service.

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

- **Props.** `cron` is read before any request the way Dokploy's scheduler reads it (cron-parser 4.9.0, through node-schedule): five fields, or six with seconds first, or a macro such as `@daily`. A shorter form such as `* *` is accepted as well, because that parser fills in the missing leading fields with `*` and reads the given ones as the last fields: `* *` runs every minute, and `0 3` is refused, since its `0` lands in the month field. An expression it rejects, or one with no next run such as `0 0 30 2 *`, fails with `ScheduleInvalidProps`, as does a `timezone` that `Intl` does not know. `command` sits in state and attributes as given: keep secrets in the workload's env and read them from there.
- **Writes.** A create sends the schedule disabled, with a random token in its `description`, after the token is in state. A full write follows, with every field, the ownership marker in `description` and the declared `enabled`, then a read: a field the row does not hold fails with `ScheduleWriteNotApplied`. That read shows the configuration Dokploy saved, not a running job, since Dokploy keeps its jobs in memory. After an interrupted create, the schedule is found again only in the declared workload and only by that token, never by its name; two matches fail with `ScheduleOwnershipAmbiguous`. Drift repair does not make a schedule gone from Dokploy again, since it cannot record the token first: it fails with `ScheduleRepairNeedsDeploy`, and a deploy makes the schedule again.
- **Workload changes.** A schedule never moves. A change of `workload` (another application, Compose or service) replaces it, and the old one is deleted, and shown gone, before the new one is created, so both never run, even when the run stops in between. Until the next deploy, there is then no schedule. Props that would fail, and a workload on a remote server or that no Alchemy stack manages, are refused before the delete, also when the new workload is known only once its upstream deploys. A schedule under `RemovalPolicy.retain()` cannot move to another workload: the plan refuses it before any write (`ScheduleUnsupported`, reason `retained`), also when the new workload is known only once its upstream deploys, since the engine would keep the old schedule beside the new one. Remove `retain()` first, deploy the move, then add `retain()` back.
- **What is refused.** An existing schedule cannot be adopted: a `scheduleId` prop fails with `ScheduleUnsupported` (reason `adoption`), as does a workload on a remote server (`remote-server`) or one that holds no Alchemy ownership marker for its own id (`unmanaged`): an application or Compose of this stack or of another Alchemy stack is accepted, one made by hand is not. A row whose `description` is no longer this resource's marker, or that runs in another workload than state records, fails with `ScheduleOwnershipChanged` and is not changed, as does a row that, read right after a write, runs in another workload.
- **Attributes.** `scheduleId`, `appName`, `name`, `workload`, `cron`, `command`, `shell`, `timezone`, `enabled`, `target` (the Dokploy instance), `markerValue` and, until the marker is written, `attempt`.
- **Destroy.** The row must still hold the marker and run in the workload state records, or destroy fails with `ScheduleOwnershipChanged` and deletes nothing. A delete still answered by the schedule fails with `ScheduleDeleteUnconfirmed`, since Dokploy answers `true` for any id. A schedule its workload took with it counts as deleted.
- For `alchemy unsafe nuke`, `list` returns every schedule an Alchemy stack created on the target, by its `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose. Nuke deletes schedules before applications, Compose services, environments and projects.

### `Dokploy.Destination`

An S3 destination for backups, created in the dashboard. The provider only reads it.

```ts
const bucket = Dokploy.Destination.lookup({ destinationId: "Abc123" });
```

- `Dokploy.Destination.lookup({ destinationId })` reads a destination without managing it. Its attributes are `destinationId`, `name`, `provider`, `bucket`, `region`, `endpoint`, `hasUnsafeEndpoint`, `hasAdditionalFlags` and `target`. The endpoint is lower-cased, without user info, query, fragment or trailing slash; `hasUnsafeEndpoint` says whether the endpoint Dokploy holds has any of the first three. Neither key reaches attributes, and nor do the extra rclone flags: `hasAdditionalFlags` only says whether there are any, since a flag can be as secret as the keys.
- A destination cannot be declared as a managed resource; `Dokploy.Destination("Name", ...)` fails with `DestinationUnsupported` before anything is written. Deleting a destination makes Dokploy delete every backup and volume backup that writes to it, including ones no API key of the organization can list, and changing its endpoint or bucket sends all of them somewhere else.

### `Dokploy.Registry`

A container registry, created in the dashboard. The provider only reads it.

```ts
const registry = Dokploy.Registry.lookup({ registryId: "Abc123" });
```

- `Dokploy.Registry.lookup({ registryId })` reads a registry without managing it. Its attributes are `registryId`, `name`, `type`, `url` (a host or `host:port`, without a scheme), `username`, `imagePrefix` and `target`. `imagePrefix` is where Dokploy pushes images under the host; `null` means it pushes under the lowercased username. The password never reaches attributes. A registry that does not exist reads as not found.
- A registry cannot be declared as a managed resource; `Dokploy.Registry("Name", ...)` fails with `RegistryUnsupported` before anything is written. Dokploy keeps every registry login in the server's one Docker client: creating or changing a registry logs the whole server in to its host, and deleting one logs the whole server out of it, for every service on the server, including ones the stack cannot see.

### `Dokploy.Backup`

A scheduled dump of a Postgres, MySQL, MariaDB or Mongo database to an S3 destination, made by Dokploy's own backup job.

```ts
const db = yield* Dokploy.MySQL("Db", { ... });
yield* Dokploy.Backup("Nightly", {
  database: { mysqlId: db.mysqlId }, // or { postgresId }, { mariadbId }, { mongoId }
  databaseRevision: db.passwordRevision,
  destinationId: Dokploy.Destination.lookup({ destinationId: "Abc123" }).destinationId,
  schedule: "0 3 * * *",
  databaseName: "app", // defaults to the database's; required for Mongo
  enabled: true, // default true
});
```

- **Props.** `schedule` is read before any request the way Dokploy's backup scheduler reads it, in the server's time zone, UTC in the official image. An expression it rejects, one with no next run and one that runs more than once a minute fail with `BackupInvalidProps`. `databaseRevision` takes the database's `passwordRevision`. Dokploy's job keeps the password it was scheduled with, so a password change would leave the job dumping with the old one; a new revision rewrites the backup, which schedules the job again with the new password. It is required for MySQL, MariaDB and Mongo, whose dumps log in with a password, and optional for Postgres, whose dump logs in over `localhost`. There is no prefix, retention count or `turnOff`: the provider chooses the folder, keeps every file, and never stops the database. Another prop fails with `BackupInvalidProps` (field named), and a `backupId` with `BackupUnsupported` (reason `adoption`).
- **What is refused.** Before any write, the database must run on the Dokploy server itself and hold an Alchemy ownership marker for its own id, from this stack or another (`BackupUnsupported`, reason `remote-server` or `unmanaged`); the target must be self-hosted (`cloud`); the destination must have no extra rclone flags (`destination-flags`), since a flag such as `--dry-run` would make every upload report success and write nothing; and its endpoint must have no user info, query or fragment (`destination-endpoint`), since Dokploy passes the endpoint to rclone as written and logs the command with only the two key flags masked; and its bucket field must name a bucket (`destination-bucket`). These destination checks also run on a deploy with nothing to change; a refusal there leaves the scheduled job running, so fix the destination or destroy the backup.
- **Folder.** Each backup writes to `<database appName>/<prefix>/` in its bucket, with a prefix generated once per backup. Dokploy takes the first segment of a destination's bucket field, after any leading slashes, as the bucket and the rest as a path in front of that folder, so a bucket field such as `archive/orders` writes under `orders/` in `archive`; folders are compared with that path included. On every deploy, one with nothing to change included, before the create, and again right before the write that enables the job, the provider reads every backup and volume backup of the organization, and the API key's user's web-server backups, which Dokploy lists from every organization of the user, each with the storage of the destination it nests. One that writes to the same bucket in a folder that equals, contains or sits inside this one fails the deploy with `BackupFolderAtRisk`, naming their ids: its retention, now or once someone sets it, could delete this backup's dumps, or this backup's theirs. That read needs an owner or admin API key; another role fails with `BackupInventoryIncomplete`. It cannot see another user's web-server backups, backups in other organizations or on other instances (but the user's own web-server backups), or anything outside Dokploy that writes to the bucket. The prefix keeps the backups this provider makes apart from each other; it does not stop someone from pointing another backup at the same folder later, which the next deploy or action refuses. Destroy does not read them, so a backup whose folder is now shared can still be deleted.
- **Files.** Each dump is `<database appName>/<prefix>/<markerValue>-<time>.sql.gz` (`.bson.gz` for Mongo): the marker in `customName` starts every file name, so the backup's own dumps can be told from anything else in the folder.
- **Writes.** A create sends the backup disabled, with a random token in `customName`, after the token, the database and the folder are in state. A full write follows, with every field, the ownership marker in `customName`, retention set to none and the declared `enabled`, then a read: a field the row does not hold, a retention count among them, fails with `BackupWriteNotApplied`. Every update writes the whole backup, since Dokploy schedules the job again only on a write. After an interrupted create, the backup is found again only on the declared database and only by that token, never by its name; two matches fail with `BackupOwnershipAmbiguous`, and a create whose answer is lost with no row holding the token fails with `BackupCreateUnconfirmed`. State keeps the token after the marker replaces it: a lost create can still land after its retry made its own row, and such a row, disabled, holding the token, on the database and folder state records, is deleted by the next deploy, one with nothing to change included, and by destroy. A row holding the token that is enabled, or reads another database or folder, is left. Drift repair does not make a backup gone from Dokploy again: it fails with `BackupRepairNeedsDeploy`, and a deploy makes it.
- **Database changes.** A backup never moves to another database. A change of `database` replaces it: the new backup, in its own folder, is made before the old one is deleted. A backup under `RemovalPolicy.retain()` cannot be replaced, since the engine would keep the old one running beside the new one: the plan refuses it (`BackupUnsupported`, reason `retained`), also when the database is known only once its upstream deploys, and so is any deploy under `retain()` while an older generation of an unfinished replacement is still there, even one that changes nothing else. Remove `retain()` first, deploy the change, then add `retain()` back.
- **Attributes.** `backupId`, `appName` (Dokploy's own name for the backup), `database`, `databaseAppName`, `destinationId`, `prefix`, `schedule`, `enabled`, `databaseName`, `databaseRevision`, `target`, `markerValue` and, until the marker is written, `attempt`. No password or key reaches attributes, a lookup, an error, a log or a span. A backup's props hold no secret, but the database's password is a prop of the database and sits in state with it, so use a state store approved for secrets.
- **Ownership.** A row whose `customName` is no longer this resource's marker, or that dumps another database or writes to another folder than state records, fails with `BackupOwnershipChanged` and is not changed.
- **Destroy.** The row must still hold the marker, or before the marker was written the create's token, and dump the database and folder state records, on the instance and organization state records; otherwise destroy fails and deletes nothing. Dokploy stops the job as it deletes the row. A row still there after the delete fails with `BackupDeleteUnconfirmed`. A backup its database took with it counts as deleted. The dumps stay in the bucket. A database refuses its own destroy while a backup still references it (`DatabaseHasDependents`); a stack that declares both deletes the backup first.
- For `alchemy unsafe nuke`, `list` returns every backup an Alchemy stack created on the target, by its marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose. Nuke deletes backups before databases, environments and projects.

### Backup actions

Two functions act on a backup a stack deployed, for a script or a test. Deploy never calls them. They take the backup's resolved attributes, not what `yield* Dokploy.Backup(...)` gives inside the stack, whose fields are outputs. Return the backup from the stack, so each deploy stores its attributes in the stack's output:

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

Then a separate script reads that output from the same state store and runs the actions with the Dokploy provider layer, under the same `DOKPLOY_URL` and `DOKPLOY_API_KEY`:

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

- Both read the backup on the instance and organization its attributes record, and go ahead only while it holds the recorded marker, dumps the same database, by name too, to the same destination and folder, keeps every file, and its destination has no extra rclone flags and an endpoint without user info, query or fragment (`BackupOwnershipChanged` or `BackupUnsupported` otherwise). They read the organization's backups as a deploy does, and refuse with `BackupFolderAtRisk` when another writes to a folder that overlaps this one. A destination edited in place in the dashboard keeps its id, so a new endpoint or bucket still sends the run's dump there.
- `runBackup` dumps the database and uploads it now, once. It succeeds only when Dokploy answers that the run finished and the backup has exactly one new run row, finished `done`. It fails with `BackupRunFailed`, which carries none of Dokploy's text, only when Dokploy refuses the run and the one new run row ended in `error`: Dokploy answers a step that fails after a finished upload with the same refusal. Anything else, a lost answer or a refusal the run rows do not explain included, fails with `BackupRunUnconfirmed`, and the run is never sent again, since a retry would dump again.
- `listBackupFiles` lists the dumps in the backup's folder, newest first. Files another backup wrote to the same folder are listed too.

### `Dokploy.VolumeBackup`

A scheduled tar of a named volume of a service in a `Dokploy.Compose`, uploaded to an S3 destination by Dokploy's own volume backup job.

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
});
```

- **A live volume.** The service keeps running while the tar is taken: the provider never sets Dokploy's `turnOff`, which stops the selected service's container for each run (the Compose's other services keep running) and starts it again after. A file being written during a run may be missing, cut short or inconsistent with the others in the tar. A database's files in particular are not a usable backup this way; use `Dokploy.Backup` for a database service, or a dump the service writes into the volume.
- **Props.** `volume` is the volume's key in the Compose file's top-level `volumes`, not its Docker name: for a file with `volumes: { uploads: {} }` and a service that mounts `uploads:/srv/uploads`, pass `volume: "uploads"`. The provider works out the Docker name Compose gives it, `<Compose appName>_<key>` or the volume's `name`, and reports it as `volumeName`. `deploymentId` takes the Compose's `deploymentId` output, as `app.deploymentId` in the example, which changes with each rollout: nothing is sent with it, but it makes the volume backup apply after the Compose's rollout in the same deploy, so the checks below read the containers that rollout started. Pass `undefined` for a Compose another stack deploys. `schedule` is read as for `Dokploy.Backup`. There is no prefix, retention count or `turnOff`: the provider chooses the folder, keeps every file, and never stops the service. Another prop fails with `VolumeBackupInvalidProps` (field named), and a `volumeBackupId` with `VolumeBackupUnsupported` (reason `adoption`).
- **What is refused.** Before any write, the Compose must be a `docker-compose` file on the Dokploy server itself that holds an Alchemy ownership marker for its own id, from this stack or another (`VolumeBackupUnsupported`, reason `compose-type`, `remote-server` or `unmanaged`); the target must be self-hosted (`cloud`); and the destination must have no extra rclone flags (`destination-flags`), no user info, query or fragment in its endpoint (`destination-endpoint`), and a bucket field that names a bucket (`destination-bucket`). These destination checks also run on a deploy with nothing to change; a refusal there leaves the scheduled job running, so fix the destination or destroy the volume backup. The Compose file Dokploy holds must declare the volume as a named volume that is not external, and the service must mount it; otherwise the deploy fails with `VolumeBackupVolumeUndeclared`, naming the reason. A `name` the file gives the volume must start with `<Compose appName>_` (reason `outside`): Compose does not scope such a name to the project, so two Compose files that give the same one share the volume, and its contents would go to this volume backup's destination. Dokploy itself accepts any name that starts with the Compose's `appName`, and a run on a volume nothing mounts would tar an empty volume and report success. A Compose whose file Dokploy does not hold, or holds in a form that does not parse, fails with reason `file`. The file is read only from a Compose that takes it from its row (source type `raw`); any other fails with `VolumeBackupUnsupported`, reason `compose-source`.
- **Mount check.** Before an enabled volume backup is made or written, and on every deploy while it is enabled, one with nothing to change included, the provider lists the project's containers (`docker.getContainersByAppNameMatch`) and reads each with `docker.getConfig`. At least one running container of the service, from the Compose's own rollout (its project, Dokploy owner and Alchemy marker labels) and not a one-off, must mount exactly the volume's Docker name at each path where the file mounts the volume, and every such container must: a container left from an earlier file that mounts the volume elsewhere does not count. Otherwise the deploy fails with `VolumeBackupNotMounted` and writes nothing: Dokploy's job would tar a volume the service no longer uses, or make an empty one. A Compose rollout that moves the service to another volume therefore fails the next deploy of the volume backup; a `Dokploy.Compose` refuses such a rollout beforehand while the volume backup is enabled (`ComposeVolumeBackupsAtRisk`), so set `enabled: false` or remove the volume backup in a deploy before the one that changes the file. Each such deploy also reads the volume's key in the file Dokploy holds again: a file that now gives the key another Docker name than the one the volume backup was made for, which it keeps, fails with `VolumeBackupVolumeRenamed`, also while a container still mounts the old name. Declare a new volume backup, under another logical id, for the new name. Remove the volume backup, or set `enabled: false`, which skips the file and mount checks for a volume backup already made; destroy never runs them.
- **Folder.** Each volume backup writes `<volume>-<time>.tar` to `<Compose appName>_<service>/<prefix>/` in its bucket, with a prefix generated once per volume backup, under the path the destination's bucket field holds after the bucket's name. The overlap check, its `VolumeBackupFolderAtRisk` failure and its `BackupInventoryIncomplete` failure work as for `Dokploy.Backup`: on every deploy, one with nothing to change included, before the create, and again right before the write that enables the job. A volume backup keeps every file, so it never deletes another backup's; the check guards its tars from the other backup's retention. On `VolumeBackupFolderAtRisk`, give this volume backup a destination whose bucket, or folder in the bucket field, does not overlap the other backups', or move them to one: the prefix is the provider's, and another destination row on the same bucket and folder overlaps just the same.
- **Writes.** A create sends the volume backup disabled, with a random token in `name`, after the token, the Compose, service, volume and folder are in state. A full write follows, with every field, the ownership marker in `name`, `serviceType: "compose"`, `turnOff: false`, retention set to none and the declared `enabled`, then a read: a field the row does not hold fails with `VolumeBackupWriteNotApplied`. Every reconcile sends that write, also when the row already holds every field: Dokploy saves the row before it schedules the job, so a matching row left by an interrupted write does not show that the job was scheduled. The dashboard shows the marker as the volume backup's name. Recovery after an interrupted create works as for `Dokploy.Backup`, on the declared Compose, with `VolumeBackupOwnershipAmbiguous`, `VolumeBackupCreateUnconfirmed` and, in drift repair, `VolumeBackupRepairNeedsDeploy`. Dokploy answers a create with the row it made, but the provider lists the rows holding the token after every create, as for `Dokploy.Backup`: a create whose answer an earlier run lost can land while its retry runs. Only one row holding the token, the one the create answered, is written and enabled; any other outcome fails with `VolumeBackupOwnershipAmbiguous` and leaves every row disabled. State keeps the token after the marker replaces it: a lost create can still land after its retry made its own row, and such a row, disabled, holding the token, on the Compose, service, volume and folder state records, is disabled and deleted by the next deploy, one with nothing to change included, and by destroy. A row holding the token that is enabled, or reads another target or folder, is left.
- **Target changes.** A volume backup never moves. A change of `composeId`, `service` or `volume` replaces it: the new one, in its own folder, is made before the old one is deleted. Under `RemovalPolicy.retain()` the plan refuses the replacement (`VolumeBackupUnsupported`, reason `retained`), as for `Dokploy.Backup`.
- **Ownership.** A row whose `name` is no longer this resource's marker, or that reads another Compose, service or volume, or writes to another folder than state records, fails with `VolumeBackupOwnershipChanged` and is not changed.
- **Drift repair.** Reading a volume backup checks the live row for what would make its runs unsafe: `turnOff` on, a retention count, a service type other than `compose`, or another Compose, service, volume or folder than state records. Any of them fails with `VolumeBackupDrifted`, naming the fields, instead of reporting the volume backup unchanged, and state keeps what it recorded. A deploy writes the fields back, or refuses a row that is no longer this resource's.
- **Destroy.** The row must still hold the marker, or before the marker was written the create's token, and read the Compose, service and volume and write to the folder state records, on the instance and organization state records; otherwise destroy fails and deletes nothing. Dokploy's delete leaves the job running, so the row is first written disabled and read back, also when it reads disabled already: a disable whose answer was lost may have saved the row before Dokploy cancelled the job. One still enabled fails with `VolumeBackupDisableUnconfirmed` and is not deleted. A row still there after the delete fails with `VolumeBackupDeleteUnconfirmed`. A volume backup its Compose took with it counts as deleted. The tars stay in the bucket. A Compose refuses its own destroy while a volume backup still references it (`ComposeHasDependents`); a stack that declares both deletes the volume backup first.
- There is no action to run a volume backup now.
- For `alchemy unsafe nuke`, `list` returns every volume backup an Alchemy stack created on the target, by its marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose. Nuke deletes volume backups before Compose services, environments and projects.

### `Dokploy.Network`

A Docker network that Dokploy creates on its own server, for Compose services in different projects to share.

```ts
const shared = yield* Dokploy.Network("Shared", {}); // driver bridge, attachable
const api = yield* Dokploy.Compose("Api", {
  environmentId: project.defaultEnvironmentId,
  composeFile: Output.map(
    shared.name,
    (name) => `services:
  api:
    image: traefik/whoami:v1.11
    networks: [shared]
networks:
  shared:
    external: true
    name: ${name}
`,
  ),
});
```

Reference `network.name` in each Compose file, as above, rather than copying a generated name into the file. A replacement changes a generated name, and only a file that references `network.name` follows it to the new network. A copied name keeps pointing at the old one, and the check before a replacement cannot catch it: it sees which stack and stage a container belongs to, not which name its file uses.

- **Props.** `name` (letters, digits, `_`, `.` and `-`, starting with a letter or digit), `driver` (`bridge`, the default, or `overlay`), `internal` (default `false`), `attachable` (default `true`) and `ipv6` (default `false`). `dokploy-network`, `bridge`, `host`, `none`, `ingress` and `docker_gwbridge` are refused, as is a `networkId`: an existing network cannot be adopted. A bad prop fails with `InvalidNetworkProps` before any request. With no `name`, the provider generates one from the stack, logical id and stage, with a random suffix that is new for every create.
- **Create.** The provider calls `network.create`, then reads the Docker network with `network.inspect`. Docker must report the declared driver, internal, attachable and IPv6 settings, or the deploy fails with `NetworkConfigMismatch`; state then records the network as Docker reports it, so the next deploy replaces it. The Docker id comes from the inspect, since Dokploy leaves the row's `dockerId` empty after a create. A name Docker already has fails with `NetworkNameTaken`, and the provider never takes that network over.
- **Changes.** Docker cannot change a network, so every change to the props replaces it. So does a network found gone: its row is gone, or Docker has no network by the row's name, which happens when Dokploy's cleanup prunes an unused network and keeps its row. Each deploy plan reads the row and inspects the Docker network for this. With a generated name the new network exists before the old one goes, and the Compose services that name it deploy in between. With a `name` set, the new network would need the old one's name while the old one still exists, so the plan fails with `NetworkReplacementRefused` (reason `fixed-name`) and nothing changes. A gone network with a `name` set fails the same way (reason `gone`): Dokploy removes the old row's network by name, which would by then be the new one. Leave `name` out, or remove the declaration, deploy, then declare it again.
- **Consumers in other stacks.** A replacement moves only the Compose services this stack deploys to the new network; a container another stack or stage attached to the old one would lose it. So before planning a replacement, the provider inspects the old network: every attached container must be a Compose service whose marker label names this stack and stage, and the Compose that Dokploy labels it with. Any other container, one without a marker included, fails the plan with `NetworkReplacementRefused` (reason `attached-elsewhere`), which names the containers by id. On an overlay network Docker also lists its own load balancer, keyed `lb-<network name>` and named `<network name>-endpoint`; that entry is not a container and is left out. To change a network that other stacks use, migrate through a second network:
  1. Declare a second `Dokploy.Network` with the new settings, under a new logical id, beside the old one, and deploy.
  2. Point every consumer, in this stack and the others, at the second network's name, and deploy each.
  3. Remove the old declaration and deploy. Docker refuses to remove a network that containers still use (`NetworkInUse`), so a consumer you missed keeps it in place.
- **Props not known yet.** A prop that comes from another resource's output may not be known while the deploy is planned, such as a name taken from a project that is being updated. When no known prop forces a replacement, the plan keeps the network and compares once the props resolve. If they resolve to what state records, nothing changes. If they resolve to a change, the deploy fails with `NetworkReplacementUnplanned` and leaves the network alone; the next deploy plans the change, which replaces a network with a generated name and is refused for one with a `name` set. While `name` is not known, the plan neither replaces nor refuses anything that depends on it, since the name may turn out generated or set.
- **Drift.** `read` finds a network gone on the same terms as a deploy, and checks the row and Docker id as destroy does. Drift repair makes a gone network with a generated name again under a new name, but leaves the row of a pruned network behind; a deploy replaces the network and removes that row, so prefer it. For a network with a `name` set, `read` fails with `NetworkReplacementRefused` (reason `gone`).
- **Ownership.** A network has no field for a marker, and Docker networks created through Dokploy carry no labels, so the state is the only proof. A generated name is written to state before `network.create` is sent, and after a crash between the create and the state write the provider finds the network again by exactly that name and no other. If Docker has no network by that name any more, as after a cleanup that prunes unused networks, the row is stale: the next deploy removes it (Dokploy asks Docker to remove the network by name and, as Docker has none, deletes only the row), checks that `network.one` no longer finds it, and creates the network again under the same name. Destroy removes the stale row the same way. A network created with a `name` set is never found again that way: the retry fails with `NetworkNameTaken`. Check in the dashboard that the network is the one the interrupted deploy made before you delete it, or choose another name.
- **Destroy.** Dokploy removes the Docker network by the row's name. So the row must still have the recorded name and be on the Dokploy server itself, and Docker's network of that name must have the recorded id, or destroy fails with `NetworkOwnershipChanged` and removes nothing. Do not delete that row in the dashboard: Dokploy would remove whatever Docker network has the row's name. Check which network is the resource's, and if it is not this one, forget the resource with `alchemy state delete <stack>/<stage>/<logical id>`, which leaves Dokploy and Docker alone. `NetworkOwnershipAmbiguous`, for several rows with the generated name an interrupted create sent, asks the same. When Docker answers that it has no network by the row's name, the removal goes ahead: Dokploy then deletes only the row. Docker refuses to remove a network that containers still use, which fails with `NetworkInUse` and keeps the row, so destroy the Compose services first; a stack that declares both does that. A row still there after the removal fails with `NetworkDeleteUnconfirmed`.
- `alchemy unsafe nuke` lists no network: with no marker, nothing shows which stack made one. Remove leftover networks in the dashboard.

### `Dokploy.SshKey`

An SSH key pair Dokploy keeps for its organization, which applications and Compose services clone private Git repositories with. Dokploy generates the pair, or you give one.

```ts
const deployKey = yield* Dokploy.SshKey("DeployKey", {
  key: { generate: "ed25519" }, // default; or "rsa"
  name: "deploy-key", // defaults to a generated name
});
// deployKey.publicKey goes to the Git host as a read-only deploy key.

yield* Dokploy.SshKey("GivenKey", {
  key: { privateKey: yield* Config.Redacted("DEPLOY_KEY"), publicKey: "ssh-ed25519 AAAA... ci" },
});
```

- **Props.** A given `privateKey` must be a `Redacted` string in a format Dokploy accepts: an unencrypted OpenSSH key (`BEGIN OPENSSH PRIVATE KEY`, Ed25519 or RSA) or a PKCS#1 RSA PEM key (`BEGIN RSA PRIVATE KEY`), with LF line ends and the header and the footer each on its own line. `publicKey` must be one `ssh-ed25519` or `ssh-rsa` line of at most 16,384 characters, with canonical base64, at most one line end, at the end, and no other line break, U+2028 and U+2029 included. A private key longer than 16,384 characters, or an RSA key larger than 16384 bits, is refused before it is decoded. The provider reads every field of the private key and refuses one whose public key copies, RSA primes, RSA CRT exponents, padding or check numbers are inconsistent. It refuses a pair whose public key is not the private key's, and one where a signature the private key makes does not verify with the public key. It also refuses a key encrypted with a passphrase, a PKCS#8 key, an ECDSA key and a non-`Redacted` private key. Each refusal fails with `SshKeyInvalidProps` naming the field, at plan time and before any write, and never includes key material, so a private key put in the wrong field never reaches the printed plan. A key field already known is checked at plan even while others wait on another resource. The plan does not check a new key whose other props are not known yet, so the declaration itself dies with `SshKeyInvalidProps` (a defect, not a failure) on a private key that is not `Redacted` or a `publicKey` that is not a public key line; the rest of the pair check runs when the deploy reaches the key. The declaration checks the same when the props are given as an Effect, a key field as a `Config`, or the constructor is taken with `yield* Dokploy.SshKey`. A `Config` is checked as the value it resolves to.
- **Secrets in state.** A given private key sits in state as the `Redacted` prop it is, in plain text unless the state store encrypts it, so use a state store approved for secrets. A generated private key never reaches state, attributes, errors, logs or spans: Dokploy is the only place it is kept. The provider never calls `sshKey.one`, which answers the private key, and drops the private key from every other answer before decoding it.
- **Key material changes.** Dokploy refuses new key material on an update, so another generated type, another given public key, or a switch between generated and given replaces the key. The new key is made first. Services the stack manages move to the new id in the same deploy, then the old key's delete checks what still uses it. A generated key is never generated again while its row exists, nor for a type not known at plan, such as one another resource being changed outputs: that plan fails with `SshKeyInvalidProps` (field `key.generate`, or `key`), so declare the type as a literal. A given pair in another encoding of the same key keeps the key, since the key in the public key line names the pair. The line's comment is fixed at create: Dokploy cannot change it in place, so a new comment keeps the key, and Dokploy and the `publicKey` attribute keep the first line. A `name` change is written in place.
- **Writes.** Before a create the provider generates the pair if asked, then puts a random token and the public key in state. The create sends the pair with the token in `description`. A write follows with the name and the ownership marker in `description`, then a read: a field the row does not hold fails with `SshKeyWriteNotApplied`. Dokploy answers the create with no id, so the row is found by the token and the public key, never by its name. Two matches fail with `SshKeyOwnershipAmbiguous`, and a create whose answer is lost with no row holding the token fails with `SshKeyCreateUnconfirmed`; the next deploy looks for the token before it creates another. State keeps the token after the marker replaces it. A key holding the token and the public key that a lost create made after its retry made its own is deleted by the next deploy and by destroy, after the same check of what uses it. A key holding the token with another public key is left alone. A retry of a generated key generates a new pair, so state also keeps the public keys the last ten earlier attempts sent, and a key holding the token and one of them is deleted the same way. One made late by an attempt older than those stays: find it in the dashboard by the token in its `description`. Drift repair does not make a key gone from Dokploy again: it fails with `SshKeyRepairNeedsDeploy`, and a deploy makes it. A key gone between the plan and its write fails with `ObjectGone`; deploy again, and the plan makes it again.
- **What is refused.** An existing key cannot be adopted: an `sshKeyId` prop fails with `SshKeyUnsupported` (reason `adoption`). Dokploy Cloud is refused (`cloud`). Every create and update needs an owner's or an admin's API key (`role`), because the delete reads what uses the key across the organization and Dokploy shows a member only what it was given. A row whose `description` is no longer this resource's marker, or that holds another public key than state records, fails with `SshKeyOwnershipChanged` and is not changed; drift detection fails the same way. A name changed in the dashboard shows as drift, and drift repair writes it back.
- **Attributes.** `sshKeyId`, `name`, `publicKey`, `target` (the Dokploy instance), `material` (`generated` or `given`), `markerValue`, `attempt` (the create's token) and `earlierPublicKeys` (the public keys of earlier attempts with that token). No private key.
- **Destroy.** Dokploy deletes a key in use and leaves the applications, Compose services and servers that used it without one, so their next clone fails. Destroy reads every application, Compose service and server of the organization first and fails with `SshKeyInUse`, naming their ids by kind, while any of them uses the key. That read needs an owner's or an admin's API key; another role fails with `ReferenceInventoryIncomplete`. A dashboard user who points a service at the key between that read and the delete is not seen. The row must still hold the marker, or before the marker was written the create's token, and the public key state records. A key still listed after the delete fails with `SshKeyDeleteUnconfirmed`. A deploy after a destroy that stopped resumes the key instead of replacing it, so when the declared key is of another generated type, another given pair, or a switch between generated and given, it fails with `SshKeyMaterialChanged` and changes nothing: deploy the key material it holds, then change it in a later deploy. Under `RemovalPolicy.retain()` a replaced key stays in Dokploy, unmanaged, and services outside the stack may still use it.
- For `alchemy unsafe nuke`, `list` returns every key an Alchemy stack created on the target, by its `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose. The key's own provider declares no `nuke.dependsOn`: applications and Compose services must list `Dokploy.SshKey` in theirs so nuke deletes them first, or the key's delete fails with `SshKeyInUse` until they are gone.

### Git connections

`Dokploy.GiteaConnection`, `Dokploy.GitLabConnection` and `Dokploy.BitbucketConnection` manage the connections Dokploy clones private repositories through. `Dokploy.GitHubConnection` only reads one.

```ts
const gitea = yield* Dokploy.GiteaConnection("Gitea", {
  url: "https://git.example.com", // shown in links
  internalUrl: "http://gitea:3000", // optional; Dokploy clones and calls the API here
  accessToken: Redacted.make(process.env.GITEA_TOKEN!),
});

const gitlab = yield* Dokploy.GitLabConnection("GitLab", {
  url: "https://gitlab.example.com",
  internalUrl: "http://gitlab", // optional
  applicationId: "4f1c...", // the GitLab OAuth application
  secret: Redacted.make(process.env.GITLAB_APP_SECRET!),
  redirectUri: "https://dokploy.example.com/api/providers/gitlab/callback",
  groupName: "acme", // optional; lists only this group's repositories
});

yield* Dokploy.BitbucketConnection("Bitbucket", {
  username: "deploy-bot",
  email: "deploy-bot@example.com", // required with an API token
  workspace: "acme", // optional
  auth: { apiToken: Redacted.make(process.env.BITBUCKET_TOKEN!) }, // or { appPassword }
});

const github = Dokploy.GitHubConnection.lookup({ githubId: "Abc123" });
```

- **Secrets.** `accessToken`, `secret` and the Bitbucket credential must be `Redacted` non-empty strings, or the plan fails with `GitConnectionInvalidProps`. They sit in state as given, so use a state store that encrypts them. No attribute, checkpoint, error, log line or span holds them, and the provider never reads them back from Dokploy. A secret changed in the dashboard is therefore not seen, and the next deploy that writes the connection puts the declared one back.
- **URLs.** `url`, `internalUrl` and `redirectUri` must be `http` or `https` URLs without user info, query or fragment. Dokploy writes these URLs to its logs and into clone commands, so the plan refuses one that carries a credential before state records it (`GitConnectionInvalidProps`, with the field named and the value never quoted). When another prop comes from a resource not deployed yet, the plan checks no prop of a new connection, so the declaration checks each URL and secret already known instead, and dies with the same error before the plan can print or record it. It does so also when the props are given as an Effect, a field as a `Config`, or the constructor is taken with `yield* Dokploy.GiteaConnection` or another connection's. A `Config` is checked as the value it resolves to. A URL that comes from such a resource is known only during the deploy, and Alchemy writes a new resource's props to state before the provider sees them, so pass such a URL only from a resource you trust.
- **Gitea.** The connection holds only an access token, used as given. Dokploy never refreshes it. The OAuth fields `clientId`, `clientSecret`, `refreshToken`, `expiresAt` and `redirectUri` fail with `GitConnectionUnsupported` (reason `oauth`), since with them Dokploy would refresh the token and overwrite the declared one. Every deploy that writes the connection then calls `gitea.testConnection`, which lists the token's repositories through the internal URL. A token Gitea refuses, or a Gitea Dokploy cannot reach, fails with `GitConnectionFailed` (reason `unauthorized`, `unreachable` or `other`). The connection stays recorded, and the next deploy writes and tests it again.
- **GitLab.** A new connection holds no token. It works only after a person opens it in the dashboard and completes GitLab's OAuth step, and Dokploy then refreshes the tokens itself. The `configured` attribute says whether Dokploy holds both the access token and the refresh token, which it needs to clone. Every deploy reads it, and the deploy after the OAuth step writes `true` to state. Changing `url`, `internalUrl` or `applicationId` replaces the connection, because Dokploy would otherwise send the tokens it holds to the new host or application. The new connection needs the OAuth step again. A change of `secret`, `redirectUri` or `groupName` is written in place.
- **Bitbucket.** Nothing checks the credential when the provider writes it. An API token needs `email`, since Dokploy refuses every repository listing without it, so the plan fails with `GitConnectionInvalidProps` when it is missing. An app password works without one. Dokploy keeps any field an update leaves out, so switching between `apiToken` and `appPassword`, or removing `email` or `workspace`, replaces the connection. Other changes are written in place.
- **Fields that only a replacement changes.** A destroy that fails, for example because an application uses the connection, leaves the connection in Alchemy's state as being deleted. The next deploy resumes the same connection instead of replacing it. Before every write, the provider compares the connection with the declaration in the fields that only a replacement changes: GitLab's `url`, `internalUrl` and `applicationId`, and Bitbucket's kind of credential and its removed `email` or `workspace`. A difference fails with `GitConnectionAuthorityChanged` naming the fields, and nothing is written. The same happens when someone changes those fields in the dashboard. Deploy the connection with the values it holds, then change them in a later deploy. Applications and Compose services cannot use a Bitbucket source yet: Bitbucket puts the credential in the clone URL, and Git keeps that URL in `.git/config`, where a Dockerfile build can copy it into an image.
- **GitHub.** `Dokploy.GitHubConnection.lookup({ githubId })` reads a GitHub App connection made in the dashboard. Its attributes are `gitProviderId`, `githubId`, `name`, `githubAppName`, `githubInstallationId`, `configured` (whether the app has its private key, app id and installation id) and `target`. None of the app's secrets reach them. The lookup sees connections the API key's user owns and those shared with the organization. Declaring `Dokploy.GitHubConnection("Name", ...)` fails with `GitConnectionUnsupported` (reason `create`), because Dokploy makes GitHub connections only through the GitHub App flow.
- **Writes.** A create sends a random token as the connection's name, after the token is in state. The provider then finds the new row by that token in `gitProvider.getAll`, records its ids, and sends a full write with every field, the secret and the ownership marker as the name. A read follows, and a field the row does not hold fails with `GitConnectionWriteNotApplied`. The dashboard shows the marker as the connection's name. Every deploy that changes the connection sends the full write, because a secret cannot be read to tell whether it changed. After an interrupted create, the provider finds the connection again only by that token, never by its name, and records its ids before it writes the marker. Gitea answers a create with the new connection's id, and the provider claims only the row with that id. Two rows holding the token fail with `GitConnectionOwnershipAmbiguous`, and a create that left no row fails with `GitConnectionCreateUnconfirmed`. A create whose answer was lost can still land after a retry made the connection. The token stays in state, and every later deploy and destroy deletes a connection of the same type still named with it, after the same in-use check as a destroy. Drift repair does not make a connection gone from Dokploy again, since it cannot record the token first. It fails with `GitConnectionRepairNeedsDeploy`, and a deploy makes the connection again.
- **Ownership.** A connection belongs to the API key's user and is not shared with the organization. A dashboard user can share it, and the provider leaves sharing alone. A row whose name is no longer this resource's marker, or whose typed row now joins another connection, fails with `GitConnectionOwnershipChanged` and is not changed.
- **What is refused.** An existing connection cannot be adopted. A `gitProviderId`, `giteaId`, `gitlabId` or `bitbucketId` prop fails with `GitConnectionUnsupported` (reason `adoption`). So does Dokploy Cloud (`cloud`), and an API key whose user is neither the organization's owner nor an admin (`role`), before any write.
- **Attributes.** `gitProviderId`, the typed id (`giteaId`, `gitlabId` or `bitbucketId`, which an application's source takes), the declared fields other than secrets, `target` (the Dokploy instance), `markerValue` and `attempt`, the create's token. Drift detection reads the connection from Dokploy, so it reports a field changed in the dashboard, and fails with `GitConnectionOwnershipChanged` when the name no longer holds the marker. No secret is read. A URL saved in the dashboard that a write would refuse, such as one with a credential, shows as a fixed hidden text in drift, plans and the nuke listing, never as its value. The next deploy writes the declared URL back, except GitLab's `url` and `internalUrl`, which fail with `GitConnectionAuthorityChanged` instead.
- **Destroy.** Dokploy deletes a connection that an application or Compose service uses and leaves those services unable to deploy. Destroy therefore reads every application and Compose service of the organization first, and fails with `GitConnectionInUse` naming their ids. A service a dashboard user points at the connection after that read is not seen. The row must still hold the marker, or before the marker was written the create's token, or destroy fails with `GitConnectionOwnershipChanged` and deletes nothing. A connection still readable after `gitProvider.remove` fails with `GitConnectionDeleteUnconfirmed`.
- For `alchemy unsafe nuke`, `list` returns every connection of its type that an Alchemy stack created on the target, by a `created` marker that names the connection's own id, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose.

### `Dokploy.Notification`

Messages Dokploy sends to one channel when chosen events happen. A notification hears every service of its organization, with the exceptions under Events: Dokploy scopes it to no project.

```ts
yield* Dokploy.Notification("Deploys", {
  events: { appDeploy: true, appBuildError: true }, // each default false; at least one true
  channel: {
    type: "ntfy",
    serverUrl: "https://ntfy.example.com",
    topic: "deploys",
    accessToken: Redacted.make(token), // optional
    priority: 3, // default 3
  },
});
```

- **Channels.** `channel.type` is one of twelve, each with its own fields; secrets are `Redacted`, and a webhook URL counts as one, since the URL is the credential:
  - `slack`: `webhookUrl` (secret), `channel?`
  - `telegram`: `botToken` (secret), `chatId`, `messageThreadId?`
  - `discord`: `webhookUrl` (secret), `decoration?` (default `true`)
  - `email`: `smtpServer`, `smtpPort`, `username`, `password` (secret), `fromAddress`, `toAddresses`
  - `resend`: `apiKey` (secret), `fromAddress`, `toAddresses`
  - `gotify`: `serverUrl`, `appToken` (secret), `priority?` (1 to 10, default 5), `decoration?` (default `true`)
  - `ntfy`: `serverUrl`, `topic`, `accessToken?` (secret), `priority?` (1 to 5, default 3)
  - `mattermost`: `webhookUrl` (secret), `channel?`, `username?`
  - `pushover`: `userKey` and `apiToken` (secrets), `priority?` (-2 to 2, default 0), `retry?` and `expire?` (both required at priority 2)
  - `custom`: `endpoint` (secret), `headers?` (one secret map, since header values are usually tokens)
  - `lark`, `teams`: `webhookUrl` (secret)
- **URLs.** Every webhook, endpoint and server URL must be `http` or `https` with no user name or password, or the plan fails with `NotificationInvalidProps` before it shows the props; while some props wait on another resource, the declaration checks the URL, webhook, token and header fields already known and dies with `NotificationInvalidProps` before the plan can print them, also when the props are given as an Effect, a field as a `Config`, or the constructor is taken with `yield* Dokploy.Notification` (a `Config` is checked as the value it resolves to); a value known only once another resource is deployed is refused before any write. Node's `fetch` refuses such a URL and puts all of it in its error, which Dokploy logs. For a custom endpoint that needs credentials, put them in a `Redacted` `Authorization` header. Each custom header name and value must be one `fetch` accepts (a value has no line break), checked the same way, since `fetch` quotes a refused value in its error; the refusal names only `channel.headers`. The Gotify `appToken` and the ntfy `accessToken` are checked the same way, since Dokploy sends each as a header value.
- **Events.** `appDeploy`, `appBuildError`, `databaseBackup`, `volumeBackup`, `dokployRestart`, `dokployBackup` and `dockerCleanup`. Dokploy's `serverThreshold` is refused, since it never fires for Dokploy's own server; turned on in the dashboard, it shows as drift (`events.serverThreshold` `true`), and repair or the next deploy turns it off. Most events reach only the notifications of the organization they happen in, with these exceptions: Dokploy sends `dokployRestart` and `dokployBackup` (the backup of the instance itself) to every notification with the switch on, in every organization; and the scheduled Docker cleanup of Dokploy's own server goes to the organization of the first owner Dokploy finds, while a remote server's cleanup goes to that server's organization.
- **Secrets.** Secrets are sent with every write and never read back. A change in the props writes the new value; a secret changed in the dashboard is not seen, and the next deploy that writes, for any reason, puts the declared one back. Every `Redacted` prop sits in state in plain text, because the engine stores the props as they are; use a state store approved for secrets. Attributes hold no secret.
- **Writes.** A create sends the notification with every event off and a random token as its `name`, after the token is in state, so a create that lands after its answer was lost sends nothing. Dokploy answers a create with no id, so the row is found by that token and its channel type, never by a name: two matches fail with `NotificationOwnershipAmbiguous`, and none after an answer with `NotificationCreateUnconfirmed`; the next deploy looks for the same token before it creates again. Then a full write sends the ownership marker as `name`, every event and every channel field, secrets included, with the dashboard's default or an explicit clear value for each optional field left out; an ntfy token left out is cleared, since Dokploy clears it on any ntfy write without one. A read follows: a switch or a field that is not a secret and that the row does not hold fails with `NotificationWriteNotApplied`. A late duplicate of an interrupted create, silent and holding its token, has its secrets overwritten and is removed by the next deploy. Drift repair does not make a notification gone from Dokploy again, since it cannot record the token first: it fails with `NotificationRepairNeedsDeploy`, and a deploy makes it again. Drift detection reads each switch and each channel field that is not a secret, so one changed in the dashboard shows as drift and repair writes the declared value back; a Gotify or ntfy server URL saved in the dashboard that a write would refuse, such as one with a user name and password, shows as `(hidden: not an http or https URL without a user name or password)`, never as itself, and destroy overwrites it with the placeholder URL; a row whose name or channel is no longer this resource's fails with `NotificationOwnershipChanged` and is not changed. The dashboard shows the marker as the notification's name.
- **Channel type changes.** Another `channel.type` replaces the notification: the new one is made before the old one is removed, so both send for a moment. A notification under `RemovalPolicy.retain()` cannot change type: the plan refuses it before any write (`NotificationUnsupported`, reason `retained`), since the engine would keep the old one sending beside the new one. Remove `retain()` first, deploy the change, then add `retain()` back.
- **What is refused.** An existing notification cannot be adopted: a `notificationId` prop fails with `NotificationUnsupported` (reason `adoption`), as does Dokploy Cloud (`cloud`). A prop of the wrong shape fails with `NotificationInvalidProps`, which names the field and never a value. A row whose `name` is no longer this resource's marker, or whose channel is not the one state records, fails with `NotificationOwnershipChanged` and is not changed. A write Dokploy refuses because the row has another type fails with `NotificationTypeMismatch`.
- **Attributes.** `notificationId`, `type`, `channelId`, `events`, `settings` (the channel's fields that are not secrets), `target` (the Dokploy instance), `markerValue` and `attempt` (the create's token).
- **Retained notifications.** Under `RemovalPolicy.retain()`, a destroy, or dropping the resource from the stack, leaves the notification in Dokploy as it is: still sending, its secrets not overwritten. To have it scrubbed and removed, deploy without `retain()` first, then destroy.
- **Destroy.** The row must still hold the marker and the channel state records, or destroy fails with `NotificationOwnershipChanged` and removes nothing. Dokploy's removal deletes the notification but keeps its channel row, secrets included, with nothing pointing at it and no operation that reaches it. So destroy first turns every event off and overwrites each secret with a fixed placeholder (`https://alchemy-removed.invalid/` for a URL, `alchemy-removed` for a token or password, an empty header map, no ntfy token), and reads the events back off; a failed overwrite fails with `NotificationScrubFailed` and removes nothing. All twelve channel types accept the placeholders on Dokploy v0.31.4, so the channel row left in Dokploy's database holds none of your secrets, only the fields that are not secrets. A removal still answered by the notification fails with `NotificationDeleteUnconfirmed`. A notification removed outside the stack counts as removed.
- A notification a read reports gone must also be missing from `notification.all`, or the deploy fails with `AbsenceNotConfirmed`. One gone between the plan and its write fails with `ObjectGone`; deploy again, and the plan makes it again.
- For `alchemy unsafe nuke`, `list` returns every notification an Alchemy stack created on the target, by its `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose.

### Errors

- A failed request that the provider does not recognize is `RequestFailed`, with the operation and the SDK's error tag (`BadRequest`, `NotFound`, ...). It carries none of Dokploy's text, which can quote input or SQL; a refusal the provider knows gets a `description` in its own words.
- Dokploy answers some writes, such as `tag.update` and `tag.remove`, with the same 404 for "not found" and "not permitted". That is `NotFoundOrNotPermitted`, never read as absent.
- A 400 or 404 counts as Dokploy's refusal only when its body is Dokploy's JSON refusal: the code for its status, and `data` with that code, `httpStatus` equal to the response status and `path` naming the operation. Any other did not come from Dokploy, so it never reads as absent either, and fails as `RequestFailed` with reason `HttpClientError`; destroy then fails and leaves the object. The media type alone is not enough.
- Before a deploy plans a replacement for a tag, project or environment that a read reports gone, a listing that cannot answer 404 (`tag.all`, `project.all`, the project's environment list) must agree. When it still shows the object, the plan fails with `AbsenceNotConfirmed`. Each answer is kept for the rest of the run, so every part of one plan sees the same one; the next run reads again.
- The refusals that keep a deploy from changing something that is not the stack's to change are typed and change nothing: `TagReplacementRefused`, `ProjectReplacementRefused`, `EnvironmentReplacementRefused`, `ProjectTagReplacementRefused`, `ApplicationReplacementRefused` and `DomainReplacementRefused` for a replacement of an adopted or id-named resource, or a move of an application or domain; `TagRenameUnsupported`, `ProjectRenameUnsupported`, `EnvironmentRenameUnsupported`, `ProjectTagRenameUnsupported`, `ApplicationRenameUnsupported` and `DomainRenameUnsupported` for `renamedFrom`; `TagTypeChanged`, `ProjectTypeChanged`, `EnvironmentTypeChanged`, `ProjectTagTypeChanged`, `ApplicationTypeChanged` and `DomainTypeChanged` for a logical id whose state records another resource type; `TagAdoptionWithdrawn`, `ProjectAdoptionWithdrawn`, `EnvironmentAdoptionWithdrawn`, `ApplicationAdoptionWithdrawn` and `DomainAdoptionWithdrawn` for an unfinished adoption the declaration no longer names, and `TagChangedDuringAdoption` for one whose tag was renamed in Dokploy; `ProjectOwnedElsewhere`, `EnvironmentManagedElsewhere`, `ApplicationOwnedElsewhere`, `ApplicationManagedElsewhere` and `DomainManagedElsewhere` for an adoption of something another resource manages; `ApplicationOwnershipChanged`, `ApplicationUnsupported`, `ApplicationSingleNodeRequired`, `ApplicationLiveSettingOverridesProps`, `PortConflict`, `ApplicationLabelConflict` and `DomainConflict` for an application, port, label or domain the provider cannot prove it may change. A database has its own: `DatabaseReplacementRefused`, `DatabaseImageChangeRefused`, `DatabaseRenameUnsupported`, `DatabaseTypeChanged`, `DatabaseAdoptionWithdrawn`, `DatabaseOwnedElsewhere`, `DatabaseManagedElsewhere`, `DatabaseOwnershipChanged`, `DatabaseUnsupported`, `DatabaseDataOutsideVolume`, `DatabaseSingleNodeRequired` and `DatabaseConfigChanged`. A Compose has its own: `ComposeInvalidProps`, `ComposeFileInvalid`, `ComposeUnsupported`, `ComposeSingleNodeRequired`, `ComposePanelContainerMissing`, `ComposeOwnershipAmbiguous`, `ComposeOwnershipChanged`, `ComposeReplacementRefused`, `ComposeUnmanagedDomain`, `ComposeConfigChanged`, `ComposeContainersUnverifiable`, `ComposeHasDependents`, `ComposeProjectFilesAtRisk`, `ComposeDeleteUnconfirmed`, `ComposeContainersLeft`, `ComposeVolumeBackupsAtRisk`, `ComposeRenameUnsupported` and `ComposeTypeChanged`. A schedule has its own: `ScheduleInvalidProps`, `ScheduleUnsupported`, `ScheduleOwnershipAmbiguous`, `ScheduleOwnershipChanged`, `ScheduleWriteNotApplied`, `ScheduleDeleteUnconfirmed`, `ScheduleRepairNeedsDeploy`, `ScheduleRenameUnsupported` and `ScheduleTypeChanged`. A backup has its own: `BackupInvalidProps`, `BackupUnsupported`, `BackupFolderAtRisk`, `BackupInventoryIncomplete`, `BackupOwnershipAmbiguous`, `BackupOwnershipChanged`, `BackupCreateUnconfirmed`, `BackupWriteNotApplied`, `BackupDeleteUnconfirmed`, `BackupRepairNeedsDeploy`, `BackupRenameUnsupported`, `BackupTypeChanged`, `BackupRunFailed`, `BackupRunUnconfirmed` and `DestinationUnsupported`. A volume backup has its own: `VolumeBackupInvalidProps`, `VolumeBackupUnsupported`, `VolumeBackupVolumeUndeclared`, `VolumeBackupVolumeRenamed`, `VolumeBackupNotMounted`, `VolumeBackupFolderAtRisk`, `VolumeBackupOwnershipAmbiguous`, `VolumeBackupOwnershipChanged`, `VolumeBackupCreateUnconfirmed`, `VolumeBackupWriteNotApplied`, `VolumeBackupDisableUnconfirmed`, `VolumeBackupDrifted`, `VolumeBackupDeleteUnconfirmed`, `VolumeBackupRepairNeedsDeploy`, `VolumeBackupRenameUnsupported` and `VolumeBackupTypeChanged`. A network has its own: `InvalidNetworkProps`, `NetworkNameTaken`, `NetworkConfigMismatch`, `NetworkReplacementRefused`, `NetworkReplacementUnplanned`, `NetworkOwnershipChanged`, `NetworkOwnershipAmbiguous`, `NetworkInUse`, `NetworkDeleteUnconfirmed`, `NetworkRenameUnsupported` and `NetworkTypeChanged`. An application's sources add `ApplicationSshBuildsConcurrency` and `ApplicationConnectionNotConfigured`. An SSH key has its own: `SshKeyInvalidProps`, `SshKeyUnsupported`, `SshKeyOwnershipAmbiguous`, `SshKeyOwnershipChanged`, `SshKeyCreateUnconfirmed`, `SshKeyWriteNotApplied`, `SshKeyInUse`, `SshKeyMaterialChanged`, `SshKeyDeleteUnconfirmed`, `SshKeyRepairNeedsDeploy`, `SshKeyRenameUnsupported` and `SshKeyTypeChanged`. A certificate has its own: `CertificateInvalidProps`, `CertificateUnsupported`, `CertificateInUse`, `CertificateCoverageUnknown`, `CertificateOwnershipAmbiguous`, `CertificateOwnershipChanged`, `CertificateWriteNotApplied`, `CertificateDeleteUnconfirmed`, `CertificateRepairNeedsDeploy`, `CertificateRenameUnsupported` and `CertificateTypeChanged`. A notification has its own: `NotificationInvalidProps`, `NotificationUnsupported`, `NotificationOwnershipAmbiguous`, `NotificationOwnershipChanged`, `NotificationTypeMismatch`, `NotificationCreateUnconfirmed`, `NotificationWriteNotApplied`, `NotificationScrubFailed`, `NotificationDeleteUnconfirmed`, `NotificationRepairNeedsDeploy`, `NotificationRenameUnsupported` and `NotificationTypeChanged`. The Git connections share theirs: `GitConnectionInvalidProps`, `GitConnectionUnsupported`, `GitConnectionFailed`, `GitConnectionOwnershipAmbiguous`, `GitConnectionOwnershipChanged`, `GitConnectionCreateUnconfirmed`, `GitConnectionWriteNotApplied`, `GitConnectionInUse`, `GitConnectionAuthorityChanged`, `GitConnectionDeleteUnconfirmed`, `GitConnectionRepairNeedsDeploy`, `GitConnectionRenameUnsupported` and `GitConnectionTypeChanged`. A registry has `RegistryUnsupported`. A read of what uses an SSH key, Git connection or certificate that cannot see every application, Compose service, server or domain fails with `ReferenceInventoryIncomplete`. Each message says what to do by hand.
- Writes are sent once and never retried, since Dokploy has no idempotency key.
- SDK calls run with the log level raised to at least `Info`, so the SDK's debug lines, which carry payloads such as env strings, never reach the log.
- SDK calls run with tracing off, so no span the SDK or the HTTP client makes ends with Dokploy's text. Each call runs inside a span named for its operation, for example `Dokploy.project.update`, which ends with the provider's error.
- The HTTP client refuses redirects: `fetch` keeps the `x-api-key` header on a redirect to another origin.

## Limitations

- A rename is detected from the `renamedFrom` on the declaration, which the provider reads from the stack, an Alchemy field marked internal. State moved to another logical id by other means, such as editing the state store, reaches the provider as ordinary state, and nothing refuses it. A new declaration with `renamedFrom`, no former state and props known only during the deploy is refused during the deploy, before anything is written to Dokploy; the attempt it records in state is dropped by destroy.
- A replacement cleanup detaches the old link of a `ProjectTag` by its pair, since a link has no id of its own. That is why a pair the cleanup still holds is refused with `ProjectTagCleanupPending`, even when the old link was detached by hand.
- Application env values and pull passwords, database passwords, Compose files and env, given SSH private keys, certificate private keys, and notification and Git connection secrets sit in state, because the engine stores the props as they are; use a state store approved for secrets. Attributes hold only the random `envRevision` and `passwordRevision`.
- Dokploy shows an API key only the organizations its user belongs to, while every organization on the instance shares one Traefik. Check the domains of the others by hand before you rotate or delete a certificate.
- Traefik loads a certificate change only after a domain write, so a certificate that serves only Compose domains, or no domain, is loaded at the next write of any application domain.
- A Compose's named volumes outlive it. Destroy and nuke keep them, and nothing in the provider removes them. A Compose made again, by a replacement or drift repair, gets a new project name and so starts on new, empty volumes, which is why one with named volumes is never made again.
- A Compose deploys only raw `docker-compose` files of services that keep running, on a single-node Swarm. Existing Compose services cannot be adopted, and the provider never moves one to another environment.
- A database's data volume outlives it. Destroy and nuke keep it, and nothing in the provider removes it.
- A backup's dumps outlive it, in the bucket, and nothing in the provider deletes them. Destinations are read only: create, change and delete them in the dashboard.
- Registries are read only: create, change and delete them in the dashboard. A Docker login on Dokploy is server-wide: after any login to a host, from a registry row, a registry test or an application's own credentials, every application on the server can pull from that host until something logs out.
- A database write is sent once. When its answer is lost, the next read decides what happened, but Dokploy may still apply a request after the run gave up on it, such as a deploy that is still pulling. If the declaration changed or was removed in between, the late write is not noticed. This window is known and tracked; check the database in the dashboard after a run that failed on a lost answer.
- A database deploys only to a single-node Swarm, from the engine's official image, and never moves to a new major version or another environment.
- Applications take Docker images, with or without their own pull login, and Git repositories over `https`, over SSH with a `Dokploy.SshKey`, or through a Gitea, GitLab or GitHub connection. There is no Bitbucket source, `buildRegistryId` and `rollbackRegistryId` are refused, and Compose services take only an inline Compose file.
- A Git source deploys only to a single-node Swarm, builds on the Dokploy server, and builds the newest commit of its branch: there is no way to pin a commit. `commit` reports what was built when Dokploy recorded it.
- The provider serializes its own deploys of an application within one process, from the wait for earlier deploys to the verdict. External writers, such as the dashboard, another process or a git webhook, are not locked out: a deploy they send during a rollout fails it with `DeploymentAmbiguous`. The label merge reads the labels and writes them back whole, so a label someone adds in between is lost.
- A change to the published ports deploys twice and restarts the tasks twice.
- `replicas` must be at least 1, and only replicated mode is supported: global mode and scaling to zero are refused.
- `deploy` is the supported way to repair a resource deleted outside the stack: it plans a replacement and replans whatever uses the old id, which Alchemy's drift repair, rebuilding from the stored props, does not do.

## Development

Tool versions come from `mise.toml`: Node 24, Bun 1.3.13 and pnpm 12.23.0.

```sh
mise install
pnpm install
pnpm format        # rewrite files with oxfmt
pnpm format:check  # fail if any file is not formatted
pnpm lint          # oxlint with type-aware and Effect rules
pnpm build
```

`pnpm install` runs the `prepare` script, which calls `effect-tsgo patch --oxlint` from `@effect/tsgo`. It swaps the installed oxlint and tsgolint binaries for builds that include the Effect rules (`effecttsgo/*`), so run `pnpm install` again if `pnpm lint` reports an unknown `effecttsgo` plugin.

## Credentials

Credentials for the test instance go in `mise.local.toml`, which is gitignored. Never put a Dokploy key in `mise.toml` or in your global mise config.

```toml
# mise.local.toml
[env]
HETZNER_API_TOKEN = "..."
DOKPLOY_URL = "http://127.0.0.1:3000"
DOKPLOY_API_KEY = "..."
```

`HETZNER_API_TOKEN` is a Hetzner Cloud API token for the project that holds the test server. Alchemy's Hetzner provider reads `HCLOUD_TOKEN`, so `mise.toml` passes the value on under that name.

The test suite deletes what it creates. It must only ever run against a disposable Dokploy instance.

## Test instance

The suite runs against one disposable Dokploy instance on a Hetzner server. The scripts need `op` (the 1Password CLI), `jq`, `ssh` and `curl`.

```sh
pnpm infra:up            # create the server and its firewall, install Dokploy
pnpm infra:tunnel start  # the panel at http://127.0.0.1:13000, deployed apps through Traefik at http://127.0.0.1:13080, test ports 30080 to 30083 under their own numbers
pnpm bootstrap           # create the owner and an API key, fill in mise.local.toml
pnpm infra:down          # delete the server, which stops the billing
```

Run them in a shell where mise is active, or put `mise exec --` in front.

- The firewall is attached when the server is created. It allows ports 22, 80 and 443 from the address of the machine that ran `infra:up`, and nothing else. Run `infra:up` again if your address changes.
- Dokploy's panel listens on port 3000 over plain HTTP, and the first signup becomes the owner. That port is never opened. The panel is only reachable through the SSH tunnel.
- `infra/up.sh` installs Dokploy with the official installer, pinned to one Dokploy version and to the checksum of the installer script that was read. If the script changes upstream, the install stops until `INSTALLER_SHA256` in `infra/lib.sh` is updated.
- `pnpm bootstrap` writes `.alchemy/dokploy-test-target.json`. `test/guard.ts` refuses any URL and key that do not match that record, so the suite cannot run against another instance by accident.

Everything under `.alchemy/` is local and gitignored. It holds the Alchemy state for the server, an SSH key for it, and the made-up owner login. The state is not encrypted, so treat the folder as secret.

## Running the tests

```sh
mise exec -- pnpm test       # both suites
mise exec -- pnpm test:unit  # no instance needed
mise exec -- pnpm test:live  # against the test instance
```

The tests run on Node 24 with Vitest, in two projects.

- `unit` is every file under `test/` outside `test/live/`. These files send no request to a Dokploy instance and need no credentials, so the files run in parallel. CI runs them. Those that call the SDK get answers from `probes/fixtures/` through a fake HTTP client (`test/fakeDokploy.ts`). `test/Env.test.ts` checks the env format against `dotenv` 16.4.5, the parser Dokploy uses.
- `live` is `test/live/`. It needs the test instance and its tunnel (see above), `DOKPLOY_URL` and `DOKPLOY_API_KEY` in `mise.local.toml`, and the record `pnpm bootstrap` wrote. It runs after the unit project, and its files run one at a time, because they share the one instance.

In the live project:

- Before any live file runs, `test/live/setup.ts` calls `assertTestTarget` from `test/guard.ts` with `DOKPLOY_URL` and `DOKPLOY_API_KEY`. If the guard refuses, no live test runs and the command fails.
- Each live file gets its test API from `liveTest()` in `test/live/helpers.ts`. It checks the credentials the provider resolved once more, then removes every tag, project and backup destination whose name starts with `alchemy-test-`, and every ownership marker whose project is gone. Then it removes the registries, SSH keys, certificates, notifications and Git connections that a field shows as a test's (see `test/live/testRows.ts`) and that nothing uses. It does the same after the file's last test.
- Each test gets a scratch stack with fresh in-memory state, and the harness destroys that stack when the test ends.
- Tests only create made-up data, and every name starts with `alchemy-test-`. After a run the instance has no tags, no projects and no backup destinations.
- `test/live/Backup.test.ts` deploys a MinIO with the provider's own `Compose`, publishes its S3 port on 30080, and reads the bucket through `test/live/s3.ts`; its destination is created and removed through the API.

## Live API probes

`mise exec -- pnpm probes` runs `probes/run.ts` against the test instance. It checks what the research notes say about Dokploy's API, writes one response fixture per call to `probes/fixtures/` and a summary to `probes/RESULTS.md`, and removes everything it created. Fixtures keep only allowlisted response values; every other field is recorded by name and type.

## Operation coverage

`coverage/operations.tsv` lists every Dokploy API operation and how far this provider covers it. `mise exec -- pnpm coverage` prints the counts per router and per category; `node coverage/report.ts --check` validates the file. See `coverage/README.md`.

## Pinned versions

| Package | Version |
|---|---|
| `alchemy` | 2.0.0-beta.87 |
| `@distilled.cloud/dokploy` | 1.0.0-rc.20 |
| `effect` | 4.1.7 |

`alchemy` is a beta. Upgrade these together and run the build after each upgrade.
