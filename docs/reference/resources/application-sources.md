# Application sources

The `source` prop of [`Dokploy.Application`](application.md) selects what the application runs. This page describes each source type and the rules that apply to it.

## Source types

`source.type` is one of five types.

- `{ type: "docker", image }` runs a Docker image. Add `credentials` for a private image.
- `{ type: "docker", deployment: "external", repository }` runs an image that your CI sets and deploys. See [Images deployed by CI](#images-deployed-by-ci).
- `{ type: "git", url, branch, build }` builds a Git repository that Dokploy clones. Add `sshKeyId` for a private repository over SSH.
- `{ type: "gitea", giteaId, owner, repository, branch, build }` builds a repository of a `Dokploy.GiteaConnection`.
- `{ type: "gitlab", gitlabId, projectId, pathNamespace, owner, repository }` builds a repository of a `Dokploy.GitLabConnection`. `projectId` is GitLab's numeric project id. `pathNamespace` is the project's full path, such as `group/project`.
- `{ type: "github", githubId, owner, repository }` builds a repository of a `Dokploy.GitHubConnection.lookup`.

The Gitea, GitLab, and GitHub sources take the same build props as the `git` source. There is no Bitbucket source. A `Dokploy.Compose` still takes only an inline Compose file.

The first example on the [`Dokploy.Application`](application.md) page shows a public image and a public repository. The next example shows the other cases.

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

Switching between source types is an ordinary update of the same application. The provider writes the change in one update.

## Images deployed by CI

Use an external deployment when your CI picks the image and deploys it, and Alchemy manages the rest of the application.

```ts
yield* Dokploy.Application("Web", {
  environmentId,
  source: {
    type: "docker",
    deployment: "external",
    repository: "ghcr.io/acme/web", // no tag or digest
    credentials, // optional, as for a managed image
  },
  env: { PORT: "8080" },
  ports: [{ published: 30080, target: 8080 }],
});
```

Alchemy still manages the env, ports, labels, replicas, resources, Swarm settings, pull credentials, and the source type. Declare domains with `Dokploy.Domain` as usual.

The provider never sets the image and never deploys:

- It does not write `dockerImage` on create, adoption, recovery, or update, not even to `null` or the same value.
- The provider saves configuration changes in Dokploy. CI must deploy to apply them to running containers.
- When you [move a published ingress port](application.md#ports), have CI deploy twice. Wait for the first deployment to finish before starting the second. Swarm needs the second update to serve the moved port.
- A new application has no image until CI sets one. The first deploy creates the row, sets the source type to `docker`, and starts nothing.
- A change of image by CI does not show as drift.
- The provider disables the deploy webhook with `autoDeploy: false`. Have CI call `application.update` with `applicationId` and `dockerImage`, then `application.deploy` with `applicationId`.

The provider checks that the row's image belongs to `repository`:

- Give a repository path with an optional registry host. Omit the scheme, tag, and digest. The provider rejects invalid values with `ApplicationInvalidProps` on `source.repository` without quoting the value.
- An image matches when it is the repository, or the repository with a tag, a digest, or both. `nginx`, `library/nginx`, and `docker.io/library/nginx` name the same repository.
- If the image belongs to a different repository, the provider stops before the next write or deletion. `ApplicationImageOutsideRepository` names the declared repository but not the image. Correct the image in CI or the dashboard, or change `repository`.
- The `image` attribute records the row's image only when it is inside the repository. Otherwise it is `null`.

Switching modes:

- Only `deployment: "external"` makes a deployment external. A `repository` without it fails with `ApplicationInvalidProps`. `image` with it fails the same way.
- Switching to external leaves the current image in place. The provider applies any configuration changes and clears its rollout record without deploying.
- Switching back to `{ type: "docker", image }` starts a deployment, even if CI already set that image.
- Adoption by `applicationId` checks the repository and writes only the ownership label. Run Alchemy again to disable an existing webhook and apply the other settings.

Not supported:

- `mounts`. The provider checks volumes only after its own deploys. Props with `mounts` fail with `ApplicationInvalidProps`. State that still records mounts, or an unfinished mount change, fails with `ApplicationUnsupported` (field `mounts`). Remove the mounts in managed mode first.
- `push`, and Git sources. `deployment` is refused on a Git source.

## Sources on a remote server

A remote server registered with [`Dokploy.Server`](server.md) supports Docker images with or without `credentials`, and every Git source and build type.

Dokploy v0.31.4 runs the whole deploy on the remote server over SSH:

- The remote server logs in and pulls Docker images through `buildRemoteDocker` in `utils/providers/docker.ts`.
- Dokploy clones a Git URL into `/etc/dokploy/applications/<appName>/code` through `cloneGitRepository` in `utils/providers/git.ts`.
- Dokploy builds there through `deployApplication` in `services/application.ts:188`. It creates the build log under `/etc/dokploy/logs/<appName>` through `createDeployment` in `services/deployment.ts:127-180`.

Nixpacks, `pack`, and Railpack must be on the remote server. Dokploy installs them during server setup in `setup/server-setup.ts`. The remote server must reach the Git host, the image's host, and any push registry.

The checks follow Dokploy v0.31.4's source, and most of their tests use a fake. The live tests in `test/live/remote/ApplicationSources.test.ts` passed on a real remote server with Dokploy v0.32.1. They build a pinned commit of a Git source there, and fail an image pull with wrong credentials. The other sources have not been tested on a remote server.

## Git source

- For a public repository, `url` must be `https`, with a host and no user info, query, or fragment. This form cannot hold a credential. Dokploy clones it with no key. [SSH](#ssh) describes the other URL forms.
- Dokploy clones `branch` at depth 1, so every deploy builds the branch's newest commit. A tag name works too.
- `buildPath` is the directory to build. The default is `/`.
- `submodules` clones submodules too. The default is `false`.
- Paths and names follow Dokploy's own rules for them. The provider refuses a path with a `..` part.
- Alchemy stores the props in state as given, so a URL that the provider refuses still sits in state. Never put a credential in a URL.

`build.type` selects the builder.

| `build.type` | Options |
|---|---|
| `dockerfile` | `dockerfile` (default `Dockerfile`), `context`, and `target`. |
| `nixpacks` | `publishDirectory`. |
| `railpack` | `version` (default `0.15.4`). |
| `heroku` | `version`, which is the `heroku/builder` tag (default `24`). |
| `paketo` | None. |
| `static` | `publishDirectory` and `spa`. |

### What deploys a Git source

- `revision` is opaque. Changing it deploys again with nothing else changed. Use it to build new commits on the branch.
- A change to anything else in `source`, or to `envFile`, deploys too.
- The provider writes the source, the build settings, and `envFile` in one update, and compares them all.
- The provider checks them again right before it sends the deploy, and once the deploy succeeds. A change by someone else in between fails the deploy with `ApplicationSourceChanged`. The next deploy writes them again.

### Single-node requirement

Dokploy builds on the server that runs the application. Without `push`, Dokploy keeps the image in that server's Docker. A Git source needs a Swarm of exactly one node. On the Dokploy server, a deploy fails with `ApplicationSingleNodeRequired` if the Swarm does not meet that condition. The check runs before the provider creates a new application.

The [remote server checks](application.md#remote-servers) already require one node, so a remote build does not read the Dokploy server's Swarm.

A Git source also refuses an application with an enabled patch, because a patch changes the checkout before the build.

## What a build receives

A Git build receives the application's env, with project and environment references resolved. The channel depends on the build type. This table describes Dokploy v0.31.4.

| Build type | What reaches the build |
|---|---|
| `dockerfile` | When `envFile` is on, a `.env` file with the env next to the Dockerfile. `COPY . .` puts the file in the image. The build also receives the row's build args and build secrets, which the provider does not manage. |
| `static` | The same Dockerfile step, with the row's build args and build secrets. |
| `nixpacks` | Every env variable as `--env`. With `publishDirectory`, the publish stage goes through the Dockerfile step with the row's build args and build secrets. |
| `heroku`, `paketo` | Every env variable as `pack build --env`. |
| `railpack` | Every env variable as `railpack prepare --env`, in the build shell, and as a BuildKit secret. The build also receives a SHA-256 of all `KEY=VALUE` pairs as the build argument `secrets-hash`. Someone can guess a short secret from that hash. Dokploy fetches Railpack's installer from `railpack.com` and runs it on the server that builds the image, on every build. |

Nixpacks, `pack`, and Railpack decide whether they keep env values in image layers. This provider does not check it.

## `envFile`

`envFile` controls whether the build writes the env to a `.env` file in the build path.

- The Dockerfile build puts the file next to the Dockerfile, where `COPY . .` copies it into the image.
- The provider turns `envFile` off on an application that it creates.
- On an adopted application, leaving `envFile` out keeps the live value.
- A static build, and Nixpacks with `publishDirectory`, serve files from the checkout. They therefore refuse `envFile: true` with `ApplicationInvalidProps`.
- An adopted application of those build types with the env file on fails with `ApplicationUnsupported` until you set `envFile: false`.
- On a Docker image, changing `envFile` writes the row and restarts nothing.
- A deploy that rolls out checks `envFile` right before the send and once the deploy succeeds, as it checks the image. If someone changed it, the deploy fails with `ApplicationSourceChanged`.

## Pull credentials

`credentials` are the application's own login, not a registry row's. Dokploy logs in with them before it pulls.

- `registryUrl` must be the image's host, with no scheme or path. Use `docker.io` for an image with no host.
- `password` must be a `Redacted`, non-empty string.
- A plain-text password, or a `registryUrl` that is not a host, fails with `ApplicationInvalidProps` at plan.

The declaration also checks both values early, so that neither reaches the printed plan:

- The declaration dies on either while other props wait on another resource.
- It does so when the props are given as an Effect, when the field is a `Config`, and when the constructor is taken with `yield* Dokploy.Application`.
- A `Config` is checked as the value that it resolves to.

Where the credentials are stored:

- The password sits in state as the `Redacted` prop that it is. It is plain text unless the state store encrypts it.
- Dokploy returns the password in every read of the application. The provider keeps only whether one is set, so it cannot tell that a password changed in the dashboard.
- When the application row holds a `registryUrl` that is not a host, the provider shows it as `null`, because it may hold a credential.

When the provider writes the credentials:

- The provider writes the credentials whenever the props change them, and deploys. The pull therefore checks them before the deploy succeeds.
- While a deploy is unfinished, every later deploy writes the declared credentials again. For example, a rotation's pull fails and you set the old password back. The next deploy writes the old password and pulls with it.

### Server-wide login

Dokploy logs in with the server's one Docker client. After one deploy with credentials, every application on the server can pull from that host. That access lasts until something logs out of the host, such as the delete of a registry row on the same host.

### Private images on a remote server

The same credential and state rules apply on a remote server. Dokploy uses only the application's username and password for a Docker source. It reads them through `getAuthConfig` in `utils/builders/index.ts:302-317`, not from a `Dokploy.Registry` row.

Before pulling, Dokploy runs the login command on the remote server. See `buildRemoteDocker` in `utils/providers/docker.ts` and `safeDockerLoginCommand` in `services/registry.ts:20-29`. Dokploy passes the same login to the service as registry auth through `getRemoteDocker(serverId)`. The login stays on the remote server's Docker client, just as it does on the Dokploy server.

If a login, pull, or push fails, even with wrong credentials, the deploy fails with `DeploymentFailed` and reports only the reason. The error never includes the password.

## Push registry

`push` takes a `Dokploy.Registry.lookup` or a `{ registryId }`. It works on Git, Gitea, GitLab, and GitHub sources only.

- Dokploy pushes each build to `<registryUrl>/<imagePrefix>/<appName>:latest`, and the service runs that image. `imagePrefix` defaults to the registry's lowercased username.
- Before it writes anything, the provider reads the registry. It fails with `RegistryNotFound` for a registry that does not exist or belongs to another organization.
- On a Docker source, `push` fails with `ApplicationInvalidProps`. Dokploy would push a copy of the pulled image and change nothing that runs.
- `push` does not give a pull login. A private image needs `credentials`.
- When the registry refuses the push of a first build, the built image stays under the application's name and no service exists. The next deploy or destroy reads the service as absent once Swarm's service listing shows none, and continues.

### Pushes from a remote server

With `push`, Dokploy logs the remote server in with the registry row's credentials. It tags and pushes the image from that server through `uploadImageRemoteCommand` in `utils/cluster/upload.ts`. The service pulls the pushed image with the same credentials. The login stays on the remote server's Docker client. For `push`, state holds only the registry id, not its credentials.

Dokploy ignores the registry row when pulling a Docker source. A Docker source still refuses `push`.

## SSH

With `sshKeyId`, `url` may be `ssh://user@host[:port]/path` or `user@host:path`.

- The URL must have a user and no password, query, or fragment.
- The provider refuses a URL in either form without `sshKeyId`.
- A Git URL with a password, query, or fragment fails at plan. It fails at declaration while other props wait on another resource.
- Before any write, the provider checks that the key exists in the organization. Otherwise it fails with `SshKeyNotFound`.

On the Dokploy server, Dokploy writes the key to the same file in its container for every clone. Two builds at once could clone with each other's key.

- An SSH source on the Dokploy server needs the `buildsConcurrency` web server setting at 1, which is Dokploy's default.
- The provider reads the setting before every deploy that writes or deploys an SSH source.
- When the setting is not 1 or the provider cannot read it, the provider fails with `ApplicationSshBuildsConcurrency` and writes nothing.
- The setting covers deploys only. For a Compose service with an SSH source, **Preview Compose** in the dashboard clones outside the build queue. The preview uses the same file for the key. Doing that during a deploy can clone with the wrong key.

### SSH sources on a remote server

Dokploy queues remote deploys separately from the Dokploy server's deploys. Each remote server's `buildsConcurrency` sets its queue size, as defined in `queues/concurrency.ts`. Dokploy writes the key to `/tmp/id_rsa` on the remote server for every clone.

For a remote SSH source, the remote server's `buildsConcurrency` must be 1. The provider reads it with `server.one` before every deploy that writes or deploys the source. If the setting is not 1 or the provider cannot read it, `ApplicationSshBuildsConcurrency` names the server and the provider writes nothing.

If the applications use SSH sources, do not register the same machine twice. Dokploy limits concurrent builds per server registration, not per machine. Builds through two registrations can run at the same time and clone with each other's key.

### SSH host keys

Dokploy does not verify Git host keys. Before every SSH clone, it adds whatever `ssh-keyscan` reports for the host to its `known_hosts`. A host key that changed is therefore trusted again. Someone who can intercept the connection to the Git host can serve another repository under its name.

## Connections

- Before any write, the provider looks the connection up in `gitProvider.getAll`. It fails with `GitConnectionNotFound` when the connection does not exist in the organization.
- For a Gitea connection, Gitea must list repositories with the connection's token. Otherwise the deploy fails with `GitConnectionFailed`.
- A GitLab or GitHub connection must be configured. Otherwise the deploy fails with `ApplicationConnectionNotConfigured`.
- A `Dokploy.GitLabConnection` is not configured until a person completes its OAuth step in the dashboard.
- The GitLab and GitHub sources have not been tested end to end against those services.

## Remote credential destinations

Dokploy sends Gitea and GitLab connection tokens and push registry passwords from the remote server. The remote server resolves the destination address. The Dokploy panel's connection test does not show what the remote server reaches.

Before any write, including an adoption label, the provider reads a Gitea connection with `gitea.one` or a GitLab connection with `gitlab.one`. A GitHub connection always clones over HTTPS.

The destination checks fail with `ApplicationRemoteCredentialRefused`:

| Reason | Condition |
|---|---|
| `internal-url` | The Gitea or GitLab connection has an internal URL. Dokploy clones from that URL instead of the connection's URL, including on a remote server. |
| `not-https` | The Gitea URL starts with `http://`, or the GitLab URL does not start with `https://`. |
| `host-relative` | The connection or push registry has no host or uses a host listed below. An empty registry URL means Docker Hub and passes this check. |

Dokploy uses HTTP for GitLab unless the URL starts with `https://`. For Gitea it uses HTTP only if the URL starts with `http://`. A scheme-less Gitea URL uses HTTPS. See `utils/providers/gitea.ts:172-180` and `utils/providers/gitlab.ts:110-123`.

The provider refuses these hosts:

- A loopback, private, shared, link-local, or unspecified address.
- A single-label name.
- A name under `.localhost`, `.local`, or `.internal`.

## Deploy on push

Dokploy turns deploy on push on for a new application. A push through a connection would then deploy without Alchemy. So would a call to the application's deploy webhook for a Docker image or a Git URL.

The provider writes `autoDeploy: false` with every source. It writes the value again when the row holds anything else.

## Switching sources

- A deploy writes the whole source in one update. It sets to null the SSH key, connection ids, push registry, and pull credentials that the new source does not use.
- A key or connection that the stack no longer declares can go in the same deploy. Its delete runs after the application stops using it.
- State records the keys, connection ids, registry, and login that the provider last wrote. The provider accepts a row that still holds one of them while the props move away from it.
- A value that the props do not declare and the provider did not write fails with `ApplicationUnsupported`. That includes a Gitea, GitLab, or GitHub connection id that the row holds under any source, which fails with field `gitConnection`.
- During adoption, a live Gitea, GitLab, or GitHub source must name the declared connection. Before the stack's own application first rolls out successfully, that source can also name the connection the provider last wrote.
- During those checks, a null or mismatched id for an allowed source type fails with `ApplicationUnsupported` and field `gitConnection`. The deploy writes nothing. Dokploy sets the id to null when someone deletes the connection, as defined in `packages/server/src/db/schema/application.ts:222-230`.
- The provider exempts only Dokploy's blank GitHub source from those connection id checks on a new application.
- `buildRegistryId` and `rollbackRegistryId` stay refused.

## Refused destroy

After a destroy that was refused part way, the next deploy resumes the application. If that deploy stops part way, state keeps the unfinished rollout. The following deploy writes and deploys again instead of counting the old rollout as done.

## What starts a deploy

With [external deployments](#images-deployed-by-ci), only CI starts a deployment. For managed deployments:

- A change to the image, the repository, the connection id, the SSH key, or the push registry starts a deployment.
- A change to the pull credentials writes them and starts a deployment.
- A connection's token and a key's material are not deploy inputs.
