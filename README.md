# alchemy-dokploy

A [Dokploy](https://dokploy.com) provider for [Alchemy](https://alchemy.run), built on the `@distilled.cloud/dokploy` SDK. You declare Dokploy projects, applications, databases, servers, and settings in TypeScript, and Alchemy deploys them.

## Status

The provider is in beta and unstable. Any version may change props, attributes, and errors.

Each provider version supports one Dokploy release:

| Provider version | Dokploy release |
|---|---|
| 0.1.x | v0.31.4 |
| Next version, not released yet | v0.32.0 |

- A change of the supported Dokploy release bumps the provider's minor version.
- The provider refuses every write to another release. If you cannot upgrade Dokploy, pin the provider to the version for your release, such as `alchemy-dokploy@~0.1.0` for v0.31.4.
- `DOKPLOY_ALLOW_UNTESTED_VERSION=1` lets the provider write to a newer release, or to a tag that is not a release, such as `canary`. That is untested. The variable never allows an older release.
- Before you upgrade a panel, read [Upgrade to Dokploy v0.32.0](docs/README.md#upgrade-to-dokploy-v0320).
- `alchemy` 2.0.0-beta.88, `effect` 4.2, and `@effect/platform-node` 4 are peer dependencies.

Read the [limitations](docs/reference/limitations.md) before you manage an instance that matters.

## Quick start

You need a Dokploy instance, an API key of its owner or an admin, Node.js 24 or later, and pnpm.

1. Create a project, and install the package with its peer dependencies.

   ```sh
   mkdir hello && cd hello
   pnpm init
   pnpm add alchemy-dokploy alchemy@2.0.0-beta.88 effect@~4.2.0 @effect/platform-node@~4.2.0
   ```

2. Save the credentials in an Alchemy profile. The CLI asks for the URL of the instance, without `/api`, and the API key.

   ```sh
   pnpm exec alchemy profile edit --add Dokploy
   ```

   In CI, set `DOKPLOY_URL` and `DOKPLOY_API_KEY` instead. See [Set the credentials](docs/getting-started.md#2-set-the-credentials).

3. Create `alchemy.run.ts` in the `hello` folder.

   ```ts
   import * as Alchemy from "alchemy";
   import * as Dokploy from "alchemy-dokploy";
   import { Effect } from "effect";

   export default Alchemy.Stack(
     "Hello",
     { providers: Dokploy.providers(), state: Alchemy.localState() },
     Effect.gen(function* () {
       const project = yield* Dokploy.Project("App", { name: "hello" });
       const web = yield* Dokploy.Application("Web", {
         environmentId: project.defaultEnvironmentId,
         name: "web",
         source: { type: "docker", image: "traefik/whoami:v1.10" },
         ports: [{ published: 8080, target: 80 }],
       });
       return { projectId: project.projectId, applicationId: web.applicationId };
     }),
   );
   ```

4. Deploy the stack.

   ```sh
   pnpm exec alchemy deploy
   ```

The application answers on port 8080 of the Dokploy server. To remove it, run `pnpm exec alchemy destroy`.

[Getting started](docs/getting-started.md) goes through the same stack step by step.

## Resources

Each name links to its reference page. A resource marked "lookup" is made in the dashboard, and a stack only reads it.

| Area | Resources |
|---|---|
| Projects | [`Project`](docs/reference/resources/project.md), [`Environment`](docs/reference/resources/environment.md), [`Tag`](docs/reference/resources/tag.md), [`ProjectTag`](docs/reference/resources/project-tag.md) |
| Workloads | [`Application`](docs/reference/resources/application.md), [`Service`](docs/reference/resources/service.md), [`Compose`](docs/reference/resources/compose.md), [`Domain`](docs/reference/resources/domain.md), [`Redirect`](docs/reference/resources/redirect.md), [`BasicAuth`](docs/reference/resources/basic-auth.md), [`Schedule`](docs/reference/resources/schedule.md), [`Network`](docs/reference/resources/network.md) |
| Databases | [`Postgres`](docs/reference/resources/postgres.md), [`MySQL`](docs/reference/resources/mysql.md), [`MariaDB`](docs/reference/resources/mariadb.md), [`Mongo`](docs/reference/resources/mongo.md), [`Redis`](docs/reference/resources/redis.md), [`LibSQL`](docs/reference/resources/libsql.md) |
| Backups | [`Backup`](docs/reference/resources/backup.md), [`VolumeBackup`](docs/reference/resources/volume-backup.md), [`Destination`](docs/reference/resources/destination.md) (lookup) |
| Servers | [`Server`](docs/reference/resources/server.md) |
| Credentials and connections | [`SshKey`](docs/reference/resources/ssh-key.md), [`Certificate`](docs/reference/resources/certificate.md), [`Registry`](docs/reference/resources/registry.md) (lookup), [`GiteaConnection`](docs/reference/resources/gitea-connection.md), [`GitLabConnection`](docs/reference/resources/gitlab-connection.md), [`BitbucketConnection`](docs/reference/resources/bitbucket-connection.md), [`GitHubConnection`](docs/reference/resources/github-connection.md) (lookup) |
| Organization | [`Organization`](docs/reference/resources/organization.md), [`ApiKey`](docs/reference/resources/api-key.md), [`Member`](docs/reference/resources/member.md), [`OrganizationInvitation`](docs/reference/resources/organization-invitation.md), [`Notification`](docs/reference/resources/notification.md) |
| Integrations and instance settings | [`AiProvider`](docs/reference/resources/ai-provider.md), [`AiProviderAllowlist`](docs/reference/resources/ai-provider-allowlist.md) (lookup), [`DnsProvider`](docs/reference/resources/dns-provider.md), [`VaultProvider`](docs/reference/resources/vault-provider.md), [`TelemetryProvider`](docs/reference/resources/telemetry-provider.md), [`InstanceMaintenancePolicy`](docs/reference/resources/instance-maintenance-policy.md), [`InstancePanelSettings`](docs/reference/resources/instance-panel-settings.md) (lookup), [`TraefikConfiguration`](docs/reference/resources/traefik-configuration.md) (lookup), [`MonitoringConfiguration`](docs/reference/resources/monitoring-configuration.md) (lookup) |

## Documentation

- [Getting started](docs/getting-started.md) deploys a first application.
- [Preview deployments](docs/reference/preview-actions.md) shows how a CI job deploys a branch or an image tag beside the application.
- [Images deployed by CI](docs/reference/resources/application-sources.md#images-deployed-by-ci) shows how to manage application settings without changing the image or starting a deployment.
- Choose a storage prefix for [database dumps](docs/reference/resources/backup.md#folder) or [volume archives](docs/reference/resources/volume-backup.md#folder).
- [Guides](docs/README.md#guides) cover single tasks, such as adopting existing resources or deploying to a remote server.
- [Reference](docs/README.md#reference) describes every resource, action, error, and package export, including [runtime logs](docs/reference/runtime-logs.md).
- [Explanation](docs/README.md#explanation) covers ownership, secrets in state, lost answers, and remote servers.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers the tools, the test instance, and the test suites.

## License

[Apache-2.0](LICENSE)
