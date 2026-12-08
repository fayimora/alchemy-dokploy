# Deploy private images and Git sources

Use this guide to run an application from a private image, or to build one from a Git repository. Each section stands alone.

[Application sources](../reference/resources/application-sources.md) holds the rules for every source type.

## Run a private image

1. Store the registry password in the environment, for example as `REGISTRY_PASSWORD`.
2. Add `credentials` to the Docker source. `registryUrl` is the image's host, with no scheme or path. Use `docker.io` for an image with no host.

   ```ts
   yield* Dokploy.Application("Api", {
     environmentId,
     source: {
       type: "docker",
       image: "registry.example.com/acme/api:1.4",
       credentials: {
         registryUrl: "registry.example.com",
         username: "deploy",
         password: yield* Config.Redacted("REGISTRY_PASSWORD"),
       },
     },
   });
   ```

3. Deploy. The pull checks the credentials before the deploy succeeds.

After one deploy with credentials, every application on the server can pull from that host. See [Server-wide login](../reference/resources/application-sources.md#server-wide-login).

## Build a public Git repository

A Git source needs a Swarm of exactly one node, because Dokploy builds on the server.

1. Declare a `git` source with an `https` URL, a branch, and a build type.

   ```ts
   yield* Dokploy.Application("Site", {
     environmentId,
     source: {
       type: "git",
       url: "https://github.com/mdn/beginner-html-site.git",
       branch: "main",
       build: { type: "static" },
       revision: "1",
     },
     ports: [{ published: 8081, target: 80 }],
   });
   ```

2. Deploy. Dokploy clones the branch and builds its newest commit.
3. To build a newer commit, change `revision` and deploy again. You cannot pin a commit.

## Build a private repository over SSH

Before you start, check that the `buildsConcurrency` setting of the instance is 1, which is Dokploy's default. Otherwise the deploy fails with `ApplicationSshBuildsConcurrency`.

1. Declare an SSH key and deploy it alone first.

   ```ts
   const key = yield* Dokploy.SshKey("DeployKey", {});
   ```

2. Add the key's public key to the Git host as a read-only deploy key. The `publicKey` attribute holds the key.
3. Declare the application with `sshKeyId` and an SSH URL.

   ```ts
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
   ```

4. Deploy.

Dokploy does not verify Git host keys. See [SSH host keys](../reference/resources/application-sources.md#ssh-host-keys).

## Build a repository through a Git connection

1. Declare the connection, or look it up.

   - For Gitea, declare a [`Dokploy.GiteaConnection`](../reference/resources/gitea-connection.md) with an access token.
   - For GitLab, declare a [`Dokploy.GitLabConnection`](../reference/resources/gitlab-connection.md). Then complete its OAuth step in the dashboard.
   - For GitHub, make the GitHub App connection in the dashboard and use [`Dokploy.GitHubConnection.lookup`](../reference/resources/github-connection.md).

2. Declare the application with the connection's source type.

   ```ts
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

3. Deploy.

There is no Bitbucket source. The GitLab and GitHub sources have not been tested end to end against those services.

## Push each build to a registry

1. Create the registry in the dashboard, and copy its id.
2. Add `push` to a Git, Gitea, GitLab, or GitHub source.

   ```ts
   const registry = Dokploy.Registry.lookup({ registryId: "Abc123" });
   yield* Dokploy.Application("Site", {
     environmentId,
     source: {
       type: "git",
       url: "https://github.com/acme/site.git",
       branch: "main",
       build: { type: "static" },
       push: registry,
     },
   });
   ```

3. Deploy. Dokploy pushes each build to `<registryUrl>/<imagePrefix>/<appName>:latest`, and the service runs that image.

`push` gives no pull login. A private image still needs `credentials`.

## Use these sources on a remote server

Every source in this guide also runs on a [remote server](deploy-to-a-remote-server.md). Dokploy runs the login, the pull, the clone, and the build on that server over SSH. Check these points before you deploy:

- **Reachability.** The remote server itself must reach the Git host, the image's host, and any push registry.
- **Private images.** Use the application's own `credentials`, as on the Dokploy server. No `Dokploy.Registry` provides the pull.
- **Gitea and GitLab connections.** The connection must have an https URL, no internal URL, and a public host. Otherwise the deploy fails with `ApplicationRemoteCredentialRefused` before anything is written.
- **Push registries.** The registry's host must be public too, or the deploy fails the same way.
- **SSH sources.** Set the server's own `buildsConcurrency` to 1. A higher value fails with `ApplicationSshBuildsConcurrency`, which names the server.
- **Build servers.** The provider refuses an application with a `buildServerId`, with `ApplicationUnsupported`.

[Application sources](../reference/resources/application-sources.md) and [`Dokploy.Application`](../reference/resources/application.md) give the full rules.

## Deploy on push stays off

The provider writes `autoDeploy: false` with every source. A push to the repository therefore does not deploy by itself. See [Deploy on push](../reference/resources/application-sources.md#deploy-on-push).
