import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Provider from "alchemy/Provider";
import { Random, RandomProvider } from "alchemy/Random";
import { Array, Layer } from "effect";
import { AiProvider, AiProviderProvider } from "./AiProvider.ts";
import { AiProviderAllowlist, AiProviderAllowlistProvider } from "./AiProviderAllowlist.ts";
import { ApiKey, ApiKeyProvider } from "./ApiKey.ts";
import { Application, ApplicationProvider } from "./Application.ts";
import { DokployAuth } from "./AuthProvider.ts";
import { Backup, BackupProvider } from "./Backup.ts";
import { BasicAuth, BasicAuthProvider } from "./BasicAuth.ts";
import { BitbucketConnection, BitbucketConnectionProvider } from "./BitbucketConnection.ts";
import { Certificate, CertificateProvider } from "./Certificate.ts";
import { Compose, ComposeProvider } from "./Compose.ts";
import { fromAuthProvider } from "./Credentials.ts";
import { Destination, DestinationProvider } from "./Destination.ts";
import { DnsProvider, DnsProviderProvider } from "./DnsProvider.ts";
import { Domain, DomainProvider } from "./Domain.ts";
import { Environment, EnvironmentProvider } from "./Environment.ts";
import { GiteaConnection, GiteaConnectionProvider } from "./GiteaConnection.ts";
import { GitHubConnection, GitHubConnectionProvider } from "./GitHubConnection.ts";
import { GitLabConnection, GitLabConnectionProvider } from "./GitLabConnection.ts";
import {
  InstanceMaintenancePolicy,
  InstanceMaintenancePolicyProvider,
} from "./InstanceMaintenancePolicy.ts";
import { InstancePanelSettings, InstancePanelSettingsProvider } from "./InstancePanelSettings.ts";
import { Target } from "./internal/Target.ts";
import { transport } from "./internal/Transport.ts";
import { LibSQL, LibSQLProvider } from "./LibSQL.ts";
import { MariaDB, MariaDBProvider } from "./MariaDB.ts";
import { Member, MemberProvider } from "./Member.ts";
import { Mongo, MongoProvider } from "./Mongo.ts";
import {
  MonitoringConfiguration,
  MonitoringConfigurationProvider,
} from "./MonitoringConfiguration.ts";
import { MySQL, MySQLProvider } from "./MySQL.ts";
import { Network, NetworkProvider } from "./Network.ts";
import { Notification, NotificationProvider } from "./Notification.ts";
import { Organization, OrganizationProvider } from "./Organization.ts";
import {
  OrganizationInvitation,
  OrganizationInvitationProvider,
} from "./OrganizationInvitation.ts";
import { Postgres, PostgresProvider } from "./Postgres.ts";
import { Project, ProjectProvider } from "./Project.ts";
import { ProjectTag, ProjectTagProvider } from "./ProjectTag.ts";
import { Redirect, RedirectProvider } from "./Redirect.ts";
import { Redis, RedisProvider } from "./Redis.ts";
import { Registry, RegistryProvider } from "./Registry.ts";
import { Schedule, ScheduleProvider } from "./Schedule.ts";
import { Server, ServerProvider } from "./Server.ts";
import { ServiceResource } from "./Service.ts";
import { ServicePlanBuildLive, ServiceProvider } from "./ServiceProvider.ts";
import { SshKey, SshKeyProvider } from "./SshKey.ts";
import { Tag, TagProvider } from "./Tag.ts";
import { TelemetryProvider, TelemetryProviderProvider } from "./TelemetryProvider.ts";
import { TraefikConfiguration, TraefikConfigurationProvider } from "./TraefikConfiguration.ts";
import { VaultProvider, VaultProviderProvider } from "./VaultProvider.ts";
import { VolumeBackup, VolumeBackupProvider } from "./VolumeBackup.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Dokploy") {}

export type ProviderRequirements = Layer.Services<ReturnType<typeof providers>>;

/** Every resource with the provider that manages it. */
const REGISTRATIONS = [
  [Tag, TagProvider],
  [Project, ProjectProvider],
  [ProjectTag, ProjectTagProvider],
  [Environment, EnvironmentProvider],
  [Application, ApplicationProvider],
  [ServiceResource, ServiceProvider],
  [Domain, DomainProvider],
  [Redirect, RedirectProvider],
  [BasicAuth, BasicAuthProvider],
  [Postgres, PostgresProvider],
  [MySQL, MySQLProvider],
  [MariaDB, MariaDBProvider],
  [Mongo, MongoProvider],
  [Redis, RedisProvider],
  [LibSQL, LibSQLProvider],
  [Compose, ComposeProvider],
  [Schedule, ScheduleProvider],
  [Destination, DestinationProvider],
  [Backup, BackupProvider],
  [VolumeBackup, VolumeBackupProvider],
  [Network, NetworkProvider],
  [SshKey, SshKeyProvider],
  [Server, ServerProvider],
  [Registry, RegistryProvider],
  [Certificate, CertificateProvider],
  [Notification, NotificationProvider],
  [GiteaConnection, GiteaConnectionProvider],
  [GitLabConnection, GitLabConnectionProvider],
  [BitbucketConnection, BitbucketConnectionProvider],
  [GitHubConnection, GitHubConnectionProvider],
  [Organization, OrganizationProvider],
  [ApiKey, ApiKeyProvider],
  [Member, MemberProvider],
  [OrganizationInvitation, OrganizationInvitationProvider],
  [AiProvider, AiProviderProvider],
  [AiProviderAllowlist, AiProviderAllowlistProvider],
  [InstanceMaintenancePolicy, InstanceMaintenancePolicyProvider],
  [InstancePanelSettings, InstancePanelSettingsProvider],
  [TraefikConfiguration, TraefikConfigurationProvider],
  [MonitoringConfiguration, MonitoringConfigurationProvider],
  [DnsProvider, DnsProviderProvider],
  [VaultProvider, VaultProviderProvider],
  [TelemetryProvider, TelemetryProviderProvider],
  // For database passwords and other secrets the stack makes itself.
  [Random, RandomProvider],
] as const;

/**
 * Everything a stack needs to manage Dokploy resources: the resource
 * providers, `Alchemy.Random`'s provider, the Dokploy auth provider, the resolved credentials, an HTTP
 * client and the target the credentials reach.
 *
 * @example
 * ```typescript
 * import * as Alchemy from "alchemy";
 * import * as Dokploy from "alchemy-dokploy";
 * import { Effect } from "effect";
 *
 * export default Alchemy.Stack(
 *   "MyStack",
 *   { providers: Dokploy.providers(), state: Alchemy.localState() },
 *   Effect.gen(function* () {
 *     const tag = yield* Dokploy.Tag("Team", { name: "team", color: "#336699" });
 *     return { tagId: tag.tagId };
 *   }),
 * );
 * ```
 */
export const providers = () =>
  Layer.effect(
    Providers,
    Provider.collection(Array.map(REGISTRATIONS, ([resource]) => resource)),
  ).pipe(
    Layer.provide(Layer.mergeAll(...Array.map(REGISTRATIONS, ([, provider]) => provider()))),
    // A Service's plan builds its code while the stack's program declares it.
    Layer.merge(ServicePlanBuildLive),
    Layer.provideMerge(apiClients()),
  );

/**
 * The services the API layer under `src/api/` needs, without the resource
 * providers: the credentials from the Dokploy auth provider, an HTTP client
 * that refuses redirects, and the target the credentials reach.
 * `providers()` includes it.
 */
export const apiClients = () =>
  Target.layer.pipe(
    Layer.provideMerge(fromAuthProvider()),
    Layer.provideMerge(transport),
    Layer.provideMerge(DokployAuth),
    Layer.provideMerge(ProfileStoreLive),
    Layer.provideMerge(CredentialsStoreLive),
    Layer.orDie,
  );
