import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Provider from "alchemy/Provider";
import { Layer } from "effect";
import { Application, ApplicationProvider } from "./Application.ts";
import { DokployAuth } from "./AuthProvider.ts";
import { Backup, BackupProvider } from "./Backup.ts";
import { BitbucketConnection, BitbucketConnectionProvider } from "./BitbucketConnection.ts";
import { Certificate, CertificateProvider } from "./Certificate.ts";
import { Compose, ComposeProvider } from "./Compose.ts";
import { fromAuthProvider } from "./Credentials.ts";
import { Destination, DestinationProvider } from "./Destination.ts";
import { Domain, DomainProvider } from "./Domain.ts";
import { Environment, EnvironmentProvider } from "./Environment.ts";
import { GiteaConnection, GiteaConnectionProvider } from "./GiteaConnection.ts";
import { GitHubConnection, GitHubConnectionProvider } from "./GitHubConnection.ts";
import { GitLabConnection, GitLabConnectionProvider } from "./GitLabConnection.ts";
import { Target } from "./internal/Target.ts";
import { transport } from "./internal/Transport.ts";
import { MariaDB, MariaDBProvider } from "./MariaDB.ts";
import { Mongo, MongoProvider } from "./Mongo.ts";
import { MySQL, MySQLProvider } from "./MySQL.ts";
import { Network, NetworkProvider } from "./Network.ts";
import { Notification, NotificationProvider } from "./Notification.ts";
import { Postgres, PostgresProvider } from "./Postgres.ts";
import { Project, ProjectProvider } from "./Project.ts";
import { ProjectTag, ProjectTagProvider } from "./ProjectTag.ts";
import { Redis, RedisProvider } from "./Redis.ts";
import { Registry, RegistryProvider } from "./Registry.ts";
import { Schedule, ScheduleProvider } from "./Schedule.ts";
import { SshKey, SshKeyProvider } from "./SshKey.ts";
import { Tag, TagProvider } from "./Tag.ts";
import { VolumeBackup, VolumeBackupProvider } from "./VolumeBackup.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Dokploy") {}

export type ProviderRequirements = Layer.Services<ReturnType<typeof providers>>;

/**
 * Everything a stack needs to manage Dokploy resources: the resource
 * providers, the Dokploy auth provider, the resolved credentials, an HTTP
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
    Provider.collection([
      Tag,
      Project,
      ProjectTag,
      Environment,
      Application,
      Domain,
      Postgres,
      MySQL,
      MariaDB,
      Mongo,
      Redis,
      Compose,
      Schedule,
      Destination,
      Backup,
      VolumeBackup,
      Network,
      SshKey,
      Registry,
      Certificate,
      Notification,
      GiteaConnection,
      GitLabConnection,
      BitbucketConnection,
      GitHubConnection,
    ]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        TagProvider(),
        ProjectProvider(),
        ProjectTagProvider(),
        EnvironmentProvider(),
        ApplicationProvider(),
        DomainProvider(),
        PostgresProvider(),
        MySQLProvider(),
        MariaDBProvider(),
        MongoProvider(),
        RedisProvider(),
        ComposeProvider(),
        ScheduleProvider(),
        DestinationProvider(),
        BackupProvider(),
        VolumeBackupProvider(),
        NetworkProvider(),
        SshKeyProvider(),
        RegistryProvider(),
        CertificateProvider(),
        NotificationProvider(),
        GiteaConnectionProvider(),
        GitLabConnectionProvider(),
        BitbucketConnectionProvider(),
        GitHubConnectionProvider(),
      ),
    ),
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
