# Resources

Every resource is exported from `alchemy-dokploy` and used as `Dokploy.<Name>`. A managed resource is created, changed, and destroyed by a stack. A lookup-only resource is made in the dashboard, and a stack only reads it.

Two rules apply to every resource: [Renames](#renames) and [Unfinished destroys](#unfinished-destroys).

## Projects and environments

| Resource | What it manages |
|---|---|
| [`Dokploy.Project`](project.md) | A project, with its default `production` environment. |
| [`Dokploy.Environment`](environment.md) | An additional environment in a project. |
| [`Dokploy.Tag`](tag.md) | A tag. |
| [`Dokploy.ProjectTag`](project-tag.md) | A link that attaches a tag to a project. |

## Workloads

| Resource | What it manages |
|---|---|
| [`Dokploy.Application`](application.md) | An application that runs a Docker image, or an image built from a Git repository. See also [Application sources](application-sources.md). |
| [`Dokploy.Service`](service.md) | An Effect HTTP program that Dokploy builds and runs as one application. The page also covers the database bindings `Dokploy.ConnectPostgres`, `Dokploy.ConnectMySQL`, `Dokploy.ConnectMongo`, and `Dokploy.ConnectRedis`. |
| [`Dokploy.Compose`](compose.md) | A raw Docker Compose file, with the Traefik domains of its services. |
| [`Dokploy.Domain`](domain.md) | A host and path of an application, routed through Traefik. |
| [`Dokploy.Redirect`](redirect.md) | A regex redirect on an application's Traefik routers. |
| [`Dokploy.BasicAuth`](basic-auth.md) | A username and password that Traefik asks for before it forwards a request to an application. |
| [`Dokploy.Schedule`](schedule.md) | A cron job in a container of an application, a Compose service, or a database. |
| [`Dokploy.Network`](network.md) | A Docker network that Compose services in different projects share. |

## Databases

| Resource | What it manages |
|---|---|
| [`Dokploy.Postgres`](postgres.md) | A Postgres database, also with pgvector, PostGIS, or TimescaleDB. The page holds the rules that all five databases share. |
| [`Dokploy.MySQL`](mysql.md) | A MySQL database. |
| [`Dokploy.MariaDB`](mariadb.md) | A MariaDB database. |
| [`Dokploy.Mongo`](mongo.md) | A Mongo database. |
| [`Dokploy.Redis`](redis.md) | A Redis database. |
| [`Dokploy.LibSQL`](libsql.md) | A LibSQL (`sqld`) primary on the Dokploy server. A first release, with fewer props than the other databases. |

## Backups

| Resource | What it manages |
|---|---|
| [`Dokploy.Backup`](backup.md) | A scheduled dump of a database to an S3 destination. See also [Backup actions](../backup-actions.md). |
| [`Dokploy.VolumeBackup`](volume-backup.md) | A scheduled tar of a named volume of a Compose service. |
| [`Dokploy.Destination`](destination.md) | Lookup only. An S3 destination for backups. |

## Servers

| Resource | What it manages |
|---|---|
| [`Dokploy.Server`](server.md) | A remote server that Dokploy deploys workloads to over SSH. |

## Credentials and connections

| Resource | What it manages |
|---|---|
| [`Dokploy.SshKey`](ssh-key.md) | An SSH key pair for cloning private Git repositories and for connecting to a remote server. |
| [`Dokploy.Certificate`](certificate.md) | A TLS certificate and its private key. |
| [`Dokploy.Registry`](registry.md) | Lookup only. A container registry. |
| [`Dokploy.GiteaConnection`](gitea-connection.md) | A Gitea connection. |
| [`Dokploy.GitLabConnection`](gitlab-connection.md) | A GitLab connection. |
| [`Dokploy.BitbucketConnection`](bitbucket-connection.md) | A Bitbucket connection. |
| [`Dokploy.GitHubConnection`](github-connection.md) | Lookup only. A GitHub App connection. |

[Git connections](git-connections.md) holds the rules that the four connection types share.

## Organization

| Resource | What it manages |
|---|---|
| [`Dokploy.Organization`](organization.md) | An organization that the API key's user creates and owns. |
| [`Dokploy.ApiKey`](api-key.md) | An API key of the provider's user. |
| [`Dokploy.Member`](member.md) | A person's account and membership in the organization. |
| [`Dokploy.OrganizationInvitation`](organization-invitation.md) | An invitation to join the organization. |
| [`Dokploy.Notification`](notification.md) | Messages to one channel when chosen events happen. |

## Integrations and instance settings

| Resource | What it manages |
|---|---|
| [`Dokploy.AiProvider`](ai-provider.md) | The API URL, key, and model that Dokploy's AI features use. |
| [`Dokploy.AiProviderAllowlist`](ai-provider-allowlist.md) | Lookup only. The organization's list of allowed AI provider URLs. |
| [`Dokploy.DnsProvider`](dns-provider.md) | Credentials that Dokploy keeps for a DNS service. |
| [`Dokploy.VaultProvider`](vault-provider.md) | A connection to a secret store that Dokploy reads when it deploys. |
| [`Dokploy.TelemetryProvider`](telemetry-provider.md) | Where Dokploy's telemetry agent ships logs or metrics. |
| [`Dokploy.InstanceMaintenancePolicy`](instance-maintenance-policy.md) | The build limit, Docker cleanup, and log cleanup of a self-hosted instance. |
| [`Dokploy.InstancePanelSettings`](instance-panel-settings.md) | Lookup only. How the self-hosted Dokploy panel is reached. |
| [`Dokploy.TraefikConfiguration`](traefik-configuration.md) | Lookup only. Traefik on the self-hosted Dokploy server. |
| [`Dokploy.MonitoringConfiguration`](monitoring-configuration.md) | Lookup only. The local monitoring of the self-hosted Dokploy server. |

## Renames

No resource can move to another logical id.

- A declaration with `renamedFrom` fails the plan before the engine moves any state. Nothing in Dokploy or in state changes.
- The error is the resource's `...RenameUnsupported` error: `TagRenameUnsupported`, `ProjectRenameUnsupported`, `EnvironmentRenameUnsupported`, `ProjectTagRenameUnsupported`, `ApplicationRenameUnsupported`, `ServiceRenameUnsupported`, or `DatabaseRenameUnsupported`. [Errors](../errors.md) lists the others.
- The same applies after an interrupted create.

To fix the plan, remove `renamedFrom` and keep the old logical id.

## Unfinished destroys

A destroy that does not finish leaves the resource in state. The next deploy that declares the resource resumes it with the same id.

- That deploy records what it makes, such as an application port or a Compose domain, even when it fails later. A retry therefore still owns it.
- The deploy compares the env, the Compose file, and the password with the props that the resource last applied. What did not change gets no new revision and is not restarted.

A deploy before the destroy may have failed. State then holds props that the failed deploy may not have applied, so the provider compares nothing with them:

- The env, the Compose file, and the passwords get new revisions.
- The provider writes an application's pull credentials and a database's password again.
- The provider deploys the resource again.

### When the object is already gone

The object can be gone, as after a remove that went through and a later check that failed. These resources then fail with `DestroyUnfinished`, and the provider creates nothing in their place:

- An application, a Compose, a database, a domain, or a project.
- An AI, DNS, vault, or telemetry provider.

To recover:

1. Finish the destroy. Run it again, or deploy once without the declaration.
2. Declare the resource again.

### Changes that such a deploy refuses

The provider refuses these changes in a deploy that resumes a destroy:

- A schedule, backup, or volume backup that moves to another target.
- A network whose settings change.

The error says to finish the destroy, or to restore the declaration that the resource had, before you make the change.
