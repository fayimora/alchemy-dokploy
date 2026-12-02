# README additions for Application sources

## In the `Dokploy.Application` section, after the Git source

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

- **Pull credentials.** `credentials` are the application's own, not a registry row's: Dokploy logs in with them before it pulls. `registryUrl` must be the image's host, `docker.io` for an image with no host, with no scheme or path. `password` must be a `Redacted`, non-empty string. A plain-text password fails with `ApplicationInvalidProps` at plan, and the declaration dies on one while other props wait on another resource, so the password never reaches the printed plan. The password sits in state as the `Redacted` prop it is, in plain text unless the state store encrypts it. Dokploy returns it in every read of the application, and the provider keeps only whether one is set. So the provider cannot tell a password changed in the dashboard. It writes the credentials whenever the props change them and deploys, so the pull checks them before the deploy succeeds.
- **Server-wide login.** Dokploy logs in with the server's one Docker client. After one deploy with credentials, every application on the server can pull from that host until something logs out of it, such as the delete of a registry row on the same host.
- **Push registry.** `push` takes a `Dokploy.Registry.lookup` or a `{ registryId }`, on Git, Gitea, GitLab and GitHub sources only. Dokploy then pushes each build to `<registryUrl>/<imagePrefix>/<appName>:latest`, where `imagePrefix` defaults to the registry's lowercased username, and the service runs that image. Before it writes anything, the provider reads the registry and fails with `RegistryNotFound` for one that does not exist or belongs to another organization. On a Docker source `push` fails with `ApplicationInvalidProps`: Dokploy would push a copy of the pulled image and change nothing that runs. `push` does not give a pull login. A private image needs `credentials`.
- **SSH.** With `sshKeyId`, `url` may be `ssh://user@host[:port]/path` or `user@host:path`. It must have a user and no password, query or fragment, and a URL in either form without `sshKeyId` is refused. Before any write the provider checks that the key exists in the organization, or fails with `SshKeyNotFound`. Dokploy writes the key to the same file in its container for every clone. Two builds at once could clone with each other's key, so an SSH source needs the `buildsConcurrency` web server setting at 1, Dokploy's default. The provider reads it before every deploy that writes or deploys an SSH source. It fails with `ApplicationSshBuildsConcurrency` when the setting is higher or cannot be read, and writes nothing. Dokploy trusts a Git host's SSH key the first time it connects (`accept-new`). If the host's key changes later, every clone fails until someone edits `known_hosts` in the Dokploy container.
- **Connections.** Before any write the provider looks the connection up in `gitProvider.getAll`. It fails with `GitConnectionNotFound` when the connection does not exist in the organization. For a Gitea connection, Gitea must list repositories with the connection's token, or the deploy fails with `GitConnectionFailed`. A GitLab or GitHub connection must be configured, or the deploy fails with `ApplicationConnectionNotConfigured`. A `Dokploy.GitLabConnection` is not configured until a person completes its OAuth step in the dashboard. The GitLab and GitHub sources have not been tested end to end against those services.
- **Switching sources.** A deploy writes the whole source in one update, and sets to null the SSH key, connection ids, push registry and pull credentials the new source does not use. A key or connection the stack no longer declares can go in the same deploy: its delete runs after the application stops using it. State records the keys, connection ids, registry and login the provider last wrote. A row that still holds one of them is accepted while the props move away from it. A value the props do not declare and the provider did not write fails with `ApplicationUnsupported`, as before. `buildRegistryId` and `rollbackRegistryId` stay refused.
- **What starts a deploy.** A change to the image, the repository, the connection id, the SSH key or the push registry deploys. A change to the pull credentials writes them and deploys. A connection's token or a key's material is not a deploy input.

## Errors

Add `ApplicationSshBuildsConcurrency` and `ApplicationConnectionNotConfigured` to the list of Application errors.

## Nuke

`alchemy unsafe nuke` deletes applications before SSH keys, certificates and Gitea, GitLab and Bitbucket connections, and Compose services before SSH keys and certificates, so no delete fails because a service still uses the key, certificate or connection.

## Exports for `src/index.ts`

```ts
export {
  ApplicationConnectionNotConfigured,
  ApplicationSshBuildsConcurrency,
  type ApplicationBuildSource,
  type ApplicationDockerSource,
  type ApplicationGitHubSource,
  type ApplicationGitLabSource,
  type ApplicationGiteaSource,
} from "./Application.ts";
```

## Live test helpers

`test/live/ApplicationSources.test.ts` uses the registry and Gitea fixtures one at a time, since both publish 30081. It removes its own registry rows, Git connections and SSH keys. A sweep of `alchemy-test-` registry rows, connections and keys in `removeLeftovers` is still the backstop the integration step adds.
