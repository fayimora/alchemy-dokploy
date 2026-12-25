// The Dokploy provider for Alchemy. Only what is exported here is public.

// Resources.
export {
  Tag,
  TagAdoptionWithdrawn,
  TagChangedDuringAdoption,
  TagRenameUnsupported,
  TagReplacementRefused,
  TagTypeChanged,
  type TagAttributes,
  type TagLookup,
  type TagProps,
} from "./Tag.ts";
export {
  Project,
  type DefaultEnvironmentProps,
  type ProjectAttributes,
  type ProjectLookup,
  type ProjectProps,
} from "./Project.ts";
export {
  Environment,
  type EnvironmentAttributes,
  type EnvironmentLookup,
  type EnvironmentProps,
} from "./Environment.ts";
export { ProjectTag, type ProjectTagAttributes, type ProjectTagProps } from "./ProjectTag.ts";
export {
  Application,
  type ApplicationAttributes,
  type ApplicationBuildProps,
  type ApplicationBuildSource,
  type ApplicationDockerSource,
  type ApplicationExternalDockerSource,
  type ApplicationGiteaSource,
  type ApplicationGitHubSource,
  type ApplicationGitLabSource,
  type ApplicationGitSource,
  type ApplicationHealthCheck,
  type ApplicationFileMountProps,
  type ApplicationLimits,
  type ApplicationLookup,
  type ApplicationMount,
  type ApplicationMountProps,
  type ApplicationPlacement,
  type ApplicationPort,
  type ApplicationPortProps,
  type ApplicationProps,
  type ApplicationResources,
  type ApplicationRestartPolicy,
  type ApplicationRollbackConfig,
  type ApplicationRolloutProps,
  type ApplicationSourceProps,
  type ApplicationSwarm,
  type ApplicationUpdateConfig,
  type ApplicationVolumeMountProps,
  type RolloutFingerprint,
  type UndeclaredValue,
} from "./Application.ts";
export {
  Service,
  ServiceDeclarationUnsupported,
  ServiceInvalidProps,
  type ServiceAttributes,
  type ServiceDeclaration,
  type ServiceProps,
  type ServiceShape,
} from "./Service.ts";
export { ConnectPostgres, ConnectPostgresLive } from "./ConnectPostgres.ts";
export { ConnectMySQL, ConnectMySQLLive } from "./ConnectMySQL.ts";
export { ConnectMongo, ConnectMongoLive } from "./ConnectMongo.ts";
export { ConnectRedis, ConnectRedisLive } from "./ConnectRedis.ts";
export type { DatabaseConnection } from "./internal/Connect.ts";
export type { EnvMap } from "./internal/Env.ts";
export type { TargetStamp } from "./internal/Target.ts";

// Providers and auth.
export { providers, Providers } from "./Providers.ts";
export { DokployAuth } from "./AuthProvider.ts";

// Errors a caller can catch or match by tag.
export {
  NotFoundOrNotPermitted,
  RequestFailed,
  UnexpectedResponse,
  type ApiError,
} from "./api/errors.ts";
export { TagAlreadyAssigned, TagNameTaken, TagNotFound } from "./api/tag.ts";
export { ProjectNotFound, ProjectOfAnotherOrganization } from "./api/project.ts";
export {
  DefaultEnvironmentProtected,
  EnvironmentNameReserved,
  EnvironmentNotEmpty,
  EnvironmentNotFound,
} from "./api/environment.ts";
export {
  ProjectAdoptionWithdrawn,
  ProjectAdoptionWouldDropEnvKeys,
  ProjectDeleteNotPermitted,
  ProjectIdChanged,
  ProjectIncomplete,
  ProjectNotEmpty,
  ProjectNotInOrganization,
  ProjectOwnedElsewhere,
  ProjectOwnershipAmbiguous,
  ProjectOwnershipChanged,
  ProjectRenameUnsupported,
  ProjectReplacementRefused,
  ProjectTypeChanged,
} from "./Project.ts";
export {
  DefaultEnvironmentRefused,
  EnvironmentAdoptionWithdrawn,
  EnvironmentAdoptionWouldDropEnvKeys,
  EnvironmentIdChanged,
  EnvironmentManagedElsewhere,
  EnvironmentNotInOrganization,
  EnvironmentNotInProject,
  EnvironmentOwnershipAmbiguous,
  EnvironmentRenameUnsupported,
  EnvironmentReplacementRefused,
  EnvironmentTypeChanged,
} from "./Environment.ts";
export {
  MarkerTagRefused,
  ProjectTagAssignFailed,
  ProjectTagCleanupPending,
  ProjectTagLinkExists,
  ProjectTagPairChanged,
  ProjectTagRenameUnsupported,
  ProjectTagReplacementRefused,
  ProjectTagTypeChanged,
} from "./ProjectTag.ts";
export {
  ApplicationAdoptionWithdrawn,
  ApplicationAdoptionWouldDropEnvKeys,
  ApplicationConnectionNotConfigured,
  ApplicationCreateUnrecorded,
  ApplicationDeleteUnconfirmed,
  ApplicationIdChanged,
  ApplicationImageOutsideRepository,
  ApplicationInvalidProps,
  ApplicationLabelConflict,
  ApplicationLiveSettingOverridesProps,
  ApplicationManagedElsewhere,
  ApplicationMountChanged,
  ApplicationMountConflict,
  ApplicationMountContentUnverified,
  ApplicationMountsNeedSingleNode,
  ApplicationMountVolumeMissing,
  ApplicationNotInEnvironment,
  ApplicationNotInOrganization,
  ApplicationNodeChanged,
  ApplicationNotOnServer,
  ApplicationOwnedElsewhere,
  ApplicationOwnershipAmbiguous,
  ApplicationOwnershipChanged,
  ApplicationRemoteCredentialRefused,
  ApplicationRenameUnsupported,
  ApplicationRepairNeedsDeploy,
  ApplicationReplacementRefused,
  ApplicationServiceNotOwned,
  ApplicationServiceRemovalUnconfirmed,
  ApplicationSingleNodeRequired,
  ApplicationSourceChanged,
  ApplicationSshBuildsConcurrency,
  ApplicationTypeChanged,
  ApplicationUnsupported,
} from "./Application.ts";
export { ApplicationNotFound, ApplicationStillDeploying } from "./api/application.ts";
export { MountNotFound } from "./api/mount.ts";
export {
  readApplicationLogs,
  readComposeLogs,
  RuntimeLogsInvalidOptions,
  RuntimeLogsUnavailable,
  type ComposeLogOptions,
  type ComposeLogs,
  type LogOptions,
  type RuntimeLogs,
  type RuntimeLogsReason,
} from "./RuntimeLogs.ts";
export {
  InvalidRedirectProps,
  Redirect,
  RedirectApplicationChanged,
  RedirectConflict,
  RedirectGone,
  RedirectRenameUnsupported,
  RedirectTypeChanged,
  type RedirectAttributes,
  type RedirectProps,
} from "./Redirect.ts";
export { RedirectNotFound } from "./api/redirect.ts";
export {
  BasicAuth,
  BasicAuthApplicationChanged,
  BasicAuthChangeOpen,
  BasicAuthGone,
  BasicAuthGuardConflict,
  BasicAuthGuardOpen,
  BasicAuthGuardRenamed,
  BasicAuthProtectionUnconfirmed,
  BasicAuthRenameOpen,
  BasicAuthRenameUnsupported,
  BasicAuthRevocationUnconfirmed,
  BasicAuthStrayUser,
  BasicAuthTypeChanged,
  BasicAuthUnverifiable,
  BasicAuthUpdateOpen,
  BasicAuthUpdateUnconfirmed,
  BasicAuthUsernameShared,
  BasicAuthUsernameTaken,
  BasicAuthUsernameUnrecorded,
  InvalidBasicAuthProps,
  type BasicAuthAttributes,
  type BasicAuthGuard,
  type BasicAuthProps,
} from "./BasicAuth.ts";
export { SecurityNotFound } from "./api/security.ts";
export {
  MiddlewareAbsenceNotConfirmed,
  MiddlewareAttemptOpen,
  MiddlewareAttemptUnreadable,
  MiddlewareCreateAmbiguous,
  MiddlewareCreateUnconfirmed,
  MiddlewareRemoteUnsupported,
  MiddlewareRepairNeedsDeploy,
  MiddlewareReplacementOpen,
  MiddlewareRowMismatch,
  type MiddlewareObject,
} from "./internal/ApplicationMiddleware.ts";
export { WorkloadServerUnusable } from "./internal/ServerPlacement.ts";
export {
  ServiceDrifted,
  ServiceDriftUnverified,
  ServicePlanStale,
  ServiceRenameUnsupported,
  ServiceRepairNeedsDeploy,
  ServiceReplacementRefused,
  ServiceNukeRemoteRefused,
  ServiceSingleNodeRequired,
  ServiceTypeChanged,
} from "./ServiceProvider.ts";
export {
  ServiceConfigChanged,
  ServiceCreateUnconfirmed,
  ServiceDeleteUnconfirmed,
  ServiceHasDomains,
  ServiceMoved,
  ServiceOwnedElsewhere,
  ServiceOwnershipAmbiguous,
  ServiceOwnershipChanged,
  ServiceReplacementUnproven,
  ServiceUnsupported,
} from "./internal/ServiceApplication.ts";
export {
  ServiceBuildFailed,
  ServiceContainersUnverified,
  ServiceRolloutFailed,
  ServiceUploadRefused,
  ServiceUploadUnconfirmed,
  ServiceWriterConflict,
} from "./internal/ServiceDeploy.ts";
export { ServiceBundleError } from "./internal/ServiceBundle.ts";
export { ServiceEnvRefused, ServiceProgramRefused } from "./internal/ServiceHost.ts";
export {
  ConnectionRefused,
  ConnectionRuntimeOnly,
  ConnectionUrlMissing,
} from "./internal/Connect.ts";
export { ServiceBindingRefused } from "./internal/ServiceBindings.ts";
export { PortCreateFailed, PortNotFound } from "./api/port.ts";
export {
  DockerReadMisplaced,
  RolloutUnverifiable,
  ServiceOwnershipUnclear,
  ServiceUnverifiable,
} from "./api/docker.ts";
export { PortConflict } from "./internal/Ports.ts";
export {
  DeploymentAmbiguous,
  DeploymentFailed,
  DeploymentLost,
  DeploymentTimedOut,
  InvalidRollout,
} from "./internal/Deploy.ts";
export { InvalidEnvKey, UnrepresentableEnvValue } from "./internal/Env.ts";
export { InvalidCredentials } from "./internal/InstanceUrl.ts";
export { NukeOriginMismatch } from "./internal/NukeOrigin.ts";
export { AbsenceNotConfirmed, ObjectGone } from "./internal/Gone.ts";
export { DestroyUnfinished } from "./internal/StateRow.ts";
export { TargetMismatch, UntestedDokployVersion } from "./internal/Target.ts";
export { DokployReleaseRequired, type ReleaseFeature } from "./internal/Release.ts";
export {
  Domain,
  DomainAdoptionWithdrawn,
  DomainApplicationMoved,
  DomainConflict,
  DomainIdChanged,
  DomainManagedElsewhere,
  DomainNotInApplication,
  DomainRenameUnsupported,
  DomainReplacementRefused,
  DomainReadRefused,
  DomainRepairNeedsDeploy,
  DomainRouteNotWritten,
  DomainRouteRemovalUnconfirmed,
  DomainRoutesLost,
  DomainServerUnreachable,
  DomainTypeChanged,
  InvalidDomainProps,
  type DomainAttributes,
  type DomainLookup,
  type DomainRouteFile,
  type DomainProps,
} from "./Domain.ts";
export { DomainNotFound, DomainNotPermitted } from "./api/domain.ts";
export { TraefikFileNotRead } from "./api/settings.ts";
export {
  Postgres,
  type PostgresAttributes,
  type PostgresLookup,
  type PostgresProps,
} from "./Postgres.ts";
export { MySQL, type MySQLAttributes, type MySQLLookup, type MySQLProps } from "./MySQL.ts";
export {
  MariaDB,
  type MariaDBAttributes,
  type MariaDBLookup,
  type MariaDBProps,
} from "./MariaDB.ts";
export { Mongo, type MongoAttributes, type MongoLookup, type MongoProps } from "./Mongo.ts";
export { Redis, type RedisAttributes, type RedisLookup, type RedisProps } from "./Redis.ts";
export { LibSQL, type LibSQLAttributes, type LibSQLProps } from "./LibSQL.ts";
export {
  LibSQLAbsenceUnconfirmed,
  LibSQLChangeUnsupported,
  LibSQLCreateUnconfirmed,
  LibSQLRowLost,
} from "./internal/LibSQLChecks.ts";
export type { DatabaseRollout } from "./internal/Database.ts";
export {
  Compose,
  type ComposeAttributes,
  type ComposeDomain,
  type ComposeDomainProps,
  type ComposeLookup,
  type ComposeProps,
  type ComposeRolloutProps,
} from "./Compose.ts";
export {
  Schedule,
  type ScheduleAttributes,
  type ScheduleProps,
  type ScheduleWorkload,
} from "./Schedule.ts";
export {
  Destination,
  DestinationUnsupported,
  type DestinationAttributes,
  type DestinationLookup,
} from "./Destination.ts";
export { DestinationInputRefused, DestinationNotFound } from "./api/destination.ts";
export {
  Backup,
  BackupCreateUnconfirmed,
  BackupDatabaseMoved,
  BackupDatabaseUnplaced,
  BackupDeleteUnconfirmed,
  BackupFolderAtRisk,
  BackupInvalidProps,
  BackupOwnershipAmbiguous,
  BackupOwnershipChanged,
  BackupRenameUnsupported,
  BackupRepairNeedsDeploy,
  BackupTypeChanged,
  BackupUnsupported,
  BackupWriteNotApplied,
  type BackupAttributes,
  type BackupDatabase,
  type BackupProps,
} from "./Backup.ts";
export {
  deployPreview,
  PreviewDataAtRisk,
  PreviewFailed,
  PreviewInvalidOptions,
  PreviewSourceMismatch,
  PreviewTimedOut,
  PreviewUnconfirmed,
  type PreviewDeployment,
  type PreviewOptions,
  type PreviewSource,
} from "./PreviewActions.ts";
export {
  PreviewBeingCreated,
  PreviewLimitReached,
  PreviewNotFound,
} from "./api/previewDeployment.ts";
export {
  BackupListingUnconfirmed,
  BackupRunUnconfirmed,
  listBackupFiles,
  runBackup,
  type BackupRun,
} from "./BackupActions.ts";
export {
  BackupInputRefused,
  BackupNotFound,
  BackupRunFailed,
  type BackupFile,
} from "./api/backup.ts";
export { BackupInventoryIncomplete } from "./internal/BackupInventory.ts";
export {
  VolumeBackup,
  VolumeBackupCreateUnconfirmed,
  VolumeBackupDeleteUnconfirmed,
  VolumeBackupDisableUnconfirmed,
  VolumeBackupDrifted,
  VolumeBackupFolderAtRisk,
  VolumeBackupInvalidProps,
  VolumeBackupMountUnverifiable,
  VolumeBackupNotMounted,
  VolumeBackupOwnershipAmbiguous,
  VolumeBackupOwnershipChanged,
  VolumeBackupRenameUnsupported,
  VolumeBackupRepairNeedsDeploy,
  VolumeBackupRunFailed,
  VolumeBackupRunUnconfirmed,
  VolumeBackupServerChanged,
  VolumeBackupTypeChanged,
  VolumeBackupUnsupported,
  VolumeBackupVolumeRenamed,
  VolumeBackupVolumeUndeclared,
  VolumeBackupWriteNotApplied,
  runVolumeBackup,
  type VolumeBackupAttributes,
  type VolumeBackupProps,
  type VolumeBackupRun,
} from "./VolumeBackup.ts";
export {
  VolumeBackupInputRefused,
  VolumeBackupNotFound,
  VolumeBackupTargetRefused,
  VolumeNotOwnedByService,
} from "./api/volumeBackup.ts";
export type { DatabaseProps } from "./internal/DatabaseChecks.ts";
export {
  DatabaseAdoptionWithdrawn,
  DatabaseAdoptionWouldDropEnvKeys,
  DatabaseAppNameChanged,
  DatabaseConfigChanged,
  DatabaseCreateUnrecorded,
  DatabaseDataOutsideVolume,
  DatabaseDeleteUnconfirmed,
  DatabaseHasDependents,
  DatabaseIdChanged,
  DatabaseIdentityMismatch,
  DatabaseImageChangeRefused,
  DatabaseIncomplete,
  DatabaseInvalidProps,
  DatabaseManagedElsewhere,
  DatabaseNodeChanged,
  DatabaseNodeUnverified,
  DatabaseNukeRefused,
  DatabaseNotInEnvironment,
  DatabaseNotInOrganization,
  DatabaseNotOnServer,
  DatabaseOwnedElsewhere,
  DatabaseOwnershipAmbiguous,
  DatabaseOwnershipChanged,
  DatabasePasswordUnconfirmed,
  DatabasePasswordUnsettled,
  DatabasePortStillPublished,
  DatabasePortUnknown,
  DatabasePortUnpublished,
  DatabaseRenameUnsupported,
  DatabaseRepairNeedsDeploy,
  DatabaseReplacementRefused,
  DatabaseServiceLeft,
  DatabaseServiceRemains,
  DatabaseServiceRemovalUnconfirmed,
  DatabaseServiceRollingOut,
  DatabaseServicesRemain,
  DatabaseSingleNodeRequired,
  DatabaseStillDeploying,
  DatabaseTypeChanged,
  DatabaseUnsupported,
  DatabaseVolumeMissing,
} from "./internal/DatabaseChecks.ts";
export {
  DatabaseDeployFailed,
  DatabaseDeployAmbiguous,
  DatabaseDeployTimedOut,
  DatabaseServiceUnsupported,
} from "./internal/DatabaseDeploy.ts";
export {
  DatabaseExternalPortInUse,
  DatabaseNotFound,
  DatabaseNotRunning,
  DatabasePasswordChangeFailed,
  DatabaseDeployStepFailed,
} from "./api/database.ts";
export {
  ComposeConfigChanged,
  ComposeContainersLeft,
  ComposeCreateUnrecorded,
  ComposeDeleteUnconfirmed,
  ComposeHasDependents,
  ComposeInvalidProps,
  ComposeNodeChanged,
  ComposeNotOnServer,
  ComposeNukeRemoteRefused,
  ComposeOwnershipAmbiguous,
  ComposePanelContainerMissing,
  ComposeOwnershipChanged,
  ComposeProjectFilesAtRisk,
  ComposeRemoteCredentialRefused,
  ComposeRenameUnsupported,
  ComposeRepairNeedsDeploy,
  ComposeReplacementRefused,
  ComposeSingleNodeRequired,
  ComposeTypeChanged,
  ComposeUnmanagedDomain,
  ComposeUnsupported,
  ComposeVolumeBackupsAtRisk,
} from "./Compose.ts";
export { ComposeNotFound } from "./api/compose.ts";
export { ComposeFileInvalid } from "./internal/ComposeFile.ts";
export {
  ComposeContainersUnverifiable,
  ComposeDeploymentAmbiguous,
  ComposeDeploymentFailed,
  ComposeDeploymentLost,
  ComposeDeploymentTimedOut,
} from "./internal/ComposeDeploy.ts";
export {
  ScheduleDeleteUnconfirmed,
  ScheduleInvalidProps,
  ScheduleNukeRemoteRefused,
  ScheduleOwnershipAmbiguous,
  ScheduleAttemptUnidentifiable,
  ScheduleOwnershipChanged,
  ScheduleRenameUnsupported,
  ScheduleRepairNeedsDeploy,
  ScheduleServerOverridden,
  ScheduleTypeChanged,
  ScheduleUnsupported,
  ScheduleWorkloadMoved,
  ScheduleWriteNotApplied,
} from "./Schedule.ts";
export { ScheduleNotFound } from "./api/schedule.ts";
export {
  InvalidNetworkProps,
  Network,
  NetworkConfigMismatch,
  NetworkDeleteUnconfirmed,
  NetworkOwnershipAmbiguous,
  NetworkOwnershipChanged,
  NetworkReadUnframed,
  NetworkRemovalUnconfirmed,
  NetworkRenameUnsupported,
  NetworkReplacementRefused,
  NetworkReplacementUnplanned,
  NetworkTypeChanged,
  type NetworkAttributes,
  type NetworkProps,
} from "./Network.ts";
export {
  DockerNetworkMissing,
  NetworkInUse,
  NetworkNameTaken,
  NetworkNotFound,
} from "./api/network.ts";
export { NetworkOnOtherServer } from "./internal/NetworkPlacement.ts";
export {
  SshKey,
  SshKeyCreateUnconfirmed,
  SshKeyDeleteUnconfirmed,
  SshKeyGenerationFailed,
  SshKeyInUse,
  SshKeyInvalidProps,
  SshKeyMaterialChanged,
  SshKeyOwnershipAmbiguous,
  SshKeyOwnershipChanged,
  SshKeyRenameUnsupported,
  SshKeyRepairNeedsDeploy,
  SshKeyTypeChanged,
  SshKeyUnsupported,
  SshKeyWriteNotApplied,
  type SshKeyAttributes,
  type SshKeyMaterial,
  type SshKeyProps,
} from "./SshKey.ts";
export { SshKeyInputRefused, SshKeyNotFound } from "./api/sshKey.ts";
export {
  Server,
  ServerChangeRefused,
  ServerAttemptUnidentifiable,
  ServerCreateUnconfirmed,
  ServerInvalidProps,
  ServerMarkerBlocked,
  ServerNodeChanged,
  ServerNotVerified,
  ServerOwnershipAmbiguous,
  ServerOwnershipChanged,
  ServerRegistrationChanged,
  ServerRenameBlocked,
  ServerRenameUnsupported,
  ServerRepairNeedsDeploy,
  ServerSetupFailed,
  ServerSetupRefused,
  ServerSetupRunning,
  ServerSshKeyNotFound,
  ServerTypeChanged,
  ServerUnusable,
  ServerWriteNotApplied,
  type ServerAttributes,
  type ServerLookup,
  type ServerProps,
  type ServerRequirement,
} from "./Server.ts";
export {
  ServerAccessDenied,
  ServerCreateRefused,
  ServerHasServices,
  ServerInputRefused,
  ServerNotFound,
  ServerUnreachable,
} from "./api/server.ts";
export {
  Registry,
  RegistryUnsupported,
  type RegistryAttributes,
  type RegistryLookup,
} from "./Registry.ts";
export { RegistryNotFound } from "./api/registry.ts";
export {
  Certificate,
  CertificateChangedDuringCheck,
  CertificateCoverageUnknown,
  CertificateCreateUnsettled,
  CertificateDeleteUnconfirmed,
  CertificateFilesNotWritten,
  CertificateInUse,
  CertificateInvalidProps,
  CertificateNotOnServer,
  CertificateOwnershipAmbiguous,
  CertificateOwnershipChanged,
  CertificateNukeRemoteRefused,
  CertificateRemovalUnconfirmed,
  CertificateRenameUnsupported,
  CertificateRepairNeedsDeploy,
  CertificateServerChanged,
  CertificateTypeChanged,
  CertificateUnsupported,
  CertificateWriteNotApplied,
  type CertificateAttributes,
  type CertificateProps,
} from "./Certificate.ts";
export { CertificateInputRefused, CertificateNotFound } from "./api/certificate.ts";
export { PreviewDomainUnlinked } from "./internal/CertificateCoverage.ts";
export {
  Notification,
  NotificationCreateUnconfirmed,
  NotificationDeleteUnconfirmed,
  NotificationInvalidProps,
  NotificationOwnershipAmbiguous,
  NotificationOwnershipChanged,
  NotificationRenameUnsupported,
  NotificationRepairNeedsDeploy,
  NotificationScrubFailed,
  NotificationTypeChanged,
  NotificationUnsupported,
  NotificationWriteNotApplied,
  type CustomChannel,
  type DiscordChannel,
  type EmailChannel,
  type GotifyChannel,
  type LarkChannel,
  type MattermostChannel,
  type NotificationAttributes,
  type NotificationChannel,
  type NotificationEvent,
  type NotificationProps,
  type NtfyChannel,
  type PushoverChannel,
  type ResendChannel,
  type SlackChannel,
  type TeamsChannel,
  type TelegramChannel,
} from "./Notification.ts";
export {
  NotificationInputRefused,
  NotificationNotFound,
  NotificationProjectsNotFound,
  NotificationTypeMismatch,
} from "./api/notification.ts";
export {
  GiteaConnection,
  type GiteaConnectionAttributes,
  type GiteaConnectionProps,
} from "./GiteaConnection.ts";
export {
  GitLabConnection,
  type GitLabConnectionAttributes,
  type GitLabConnectionProps,
} from "./GitLabConnection.ts";
export {
  BitbucketConnection,
  type BitbucketAuth,
  type BitbucketConnectionAttributes,
  type BitbucketConnectionProps,
} from "./BitbucketConnection.ts";
export {
  GitHubConnection,
  type GitHubConnectionAttributes,
  type GitHubConnectionLookup,
} from "./GitHubConnection.ts";
export {
  GitConnectionAuthorityChanged,
  GitConnectionCreateUnconfirmed,
  GitConnectionDeleteUnconfirmed,
  GitConnectionInUse,
  GitConnectionInvalidProps,
  GitConnectionOwnershipAmbiguous,
  GitConnectionOwnershipChanged,
  GitConnectionRenameUnsupported,
  GitConnectionRepairNeedsDeploy,
  GitConnectionTypeChanged,
  GitConnectionUnsupported,
  GitConnectionWriteNotApplied,
} from "./internal/GitConnection.ts";
export { GitConnectionFailed, GitConnectionNotFound } from "./api/gitProvider.ts";
export { ReferenceInventoryIncomplete } from "./internal/References.ts";
export {
  Organization,
  OrganizationCreateUnconfirmed,
  OrganizationInvalidProps,
  OrganizationNotReachable,
  OrganizationOwnerChanged,
  OrganizationOwnershipAmbiguous,
  OrganizationRenameUnsupported,
  OrganizationRepairNeedsDeploy,
  OrganizationRoleNotAllowed,
  OrganizationTypeChanged,
  OrganizationUnsupported,
  OrganizationWriteNotApplied,
  type DefaultRole,
  type OrganizationAttributes,
  type OrganizationLookup,
  type OrganizationProps,
} from "./Organization.ts";
export {
  InvitationNotFound,
  OrganizationIsCredentialScope,
  OrganizationNotFound,
  OrganizationCreateDenied,
  OrganizationNotJoined,
} from "./api/organization.ts";
export {
  ApiKey,
  ApiKeyAccessNotApplied,
  ApiKeyCreateLost,
  ApiKeyDeleteUnconfirmed,
  ApiKeyGone,
  ApiKeyIdentityChanged,
  ApiKeyInvalidProps,
  ApiKeyIsCredential,
  ApiKeyIssuerChanged,
  ApiKeyOrganizationNotJoined,
  ApiKeyPropsChanged,
  ApiKeyRenameUnsupported,
  ApiKeyRepairNeedsDeploy,
  ApiKeyTypeChanged,
  ApiKeyUnsupported,
  type ApiKeyAccess,
  type ApiKeyAttributes,
  type ApiKeyCapabilities,
  type ApiKeyProps,
  type ApiKeyRateLimit,
  type ApiKeyResources,
} from "./ApiKey.ts";
export {
  AccountExists,
  ApiKeyNotFound,
  ApiKeyOfAnotherUser,
  ApiKeyResourcesRefused,
  ApiKeyRoleRefused,
  NotAMember,
  ProviderKeyRestricted,
} from "./api/user.ts";
export {
  Member,
  MemberAccountExists,
  MemberCreateUnconfirmed,
  MemberInvalidProps,
  MemberInvitationPending,
  MemberIsCredentialUser,
  MemberIsOwner,
  MemberNotAdmitted,
  MemberNotFound,
  MemberOwnershipChanged,
  MemberPermissionsNotAllowed,
  MemberRenameUnsupported,
  MemberRepairNeedsDeploy,
  MemberReplacementRefused,
  MemberTypeChanged,
  MemberUnsupported,
  MemberWriteNotApplied,
  type AdoptedMemberProps,
  type CreatedMemberProps,
  type MemberAttributes,
  type MemberPermissions,
  type MemberProps,
  type MemberRole,
} from "./Member.ts";
export {
  AlreadyMember,
  InvitationAlreadyPending,
  InvitationChannelNotEmail,
  InvitationChannelNotFound,
  InvitationCreateUnconfirmed,
  InvitationDeleteUnconfirmed,
  InvitationIdentityUnresolved,
  InvitationInvalidProps,
  InvitationNotDelivered,
  InvitationRenameUnsupported,
  InvitationRepairNeedsDeploy,
  InvitationReplacementRefused,
  InvitationReplacementWithdrawn,
  InvitationRevisionLowered,
  InvitationTypeChanged,
  InvitationUnsupported,
  OrganizationInvitation,
  type InvitationStatus,
  type OrganizationInvitationAttributes,
  type OrganizationInvitationProps,
} from "./OrganizationInvitation.ts";
export {
  AiProvider,
  AiProviderCreateUnconfirmed,
  AiProviderCredentialAtNewUrl,
  AiProviderDeleteUnconfirmed,
  AiProviderInvalidProps,
  AiProviderKeyUnrecorded,
  AiProviderOwnershipAmbiguous,
  AiProviderOwnershipChanged,
  AiProviderRenameUnsupported,
  AiProviderRepairNeedsDeploy,
  AiProviderTypeChanged,
  AiProviderUnsupported,
  AiProviderWriteNotApplied,
  type AiProviderAttributes,
  type AiProviderProps,
} from "./AiProvider.ts";
export { AiProviderNotFound, AiProviderUrlNotAllowed } from "./api/ai.ts";
export {
  AiProviderAllowlist,
  AiProviderAllowlistUnsupported,
  type AiProviderAllowlistAttributes,
  type AiProviderAllowlistLookup,
  type AllowedAiProvider,
} from "./AiProviderAllowlist.ts";
export {
  InstanceMaintenancePolicy,
  InstanceMaintenancePolicyClaimRequired,
  InstanceMaintenancePolicyConflict,
  InstanceMaintenancePolicyInvalidProps,
  InstanceMaintenancePolicyRenameUnsupported,
  InstanceMaintenancePolicySshBuildsUnacknowledged,
  InstanceMaintenancePolicyStateInvalid,
  InstanceMaintenancePolicyTypeChanged,
  InstanceMaintenancePolicyUnsupported,
  InstanceMaintenancePolicyWriteUnconfirmed,
  InstanceMaintenancePolicyWrongAddress,
  type InstanceMaintenancePolicyAttributes,
  type InstanceMaintenancePolicyLookup,
  type InstanceMaintenancePolicyProps,
} from "./InstanceMaintenancePolicy.ts";
export {
  InstancePanelSettings,
  type InstancePanelSettingsAttributes,
  type InstancePanelSettingsLookup,
} from "./InstancePanelSettings.ts";
export {
  TraefikConfiguration,
  type TraefikConfigurationAttributes,
  type TraefikConfigurationLookup,
  type TraefikPort,
} from "./TraefikConfiguration.ts";
export {
  MonitoringConfiguration,
  type MonitoringConfigurationAttributes,
  type MonitoringConfigurationLookup,
} from "./MonitoringConfiguration.ts";
export {
  InstanceLookupUnsupported,
  type InstanceLookupResource,
} from "./internal/InstanceLookup.ts";
export {
  DnsProvider,
  DnsProviderCreateUnconfirmed,
  DnsProviderDeleteUnconfirmed,
  DnsProviderInvalidProps,
  DnsProviderOwnershipChanged,
  DnsProviderRenameUnsupported,
  DnsProviderRepairNeedsDeploy,
  DnsProviderTypeChanged,
  DnsProviderUnsupported,
  DnsProviderWriteNotApplied,
  type DnsProviderAttributes,
  type DnsProviderConfig,
  type DnsProviderProps,
  type DnsProviderType,
  type OvhEndpoint,
} from "./DnsProvider.ts";
export { DnsProviderNotFound, DnsProviderOfAnotherOrganization } from "./api/dnsProvider.ts";
export {
  VaultInventoryIncomplete,
  VaultProvider,
  VaultProviderCreateUnconfirmed,
  VaultProviderCredentialReused,
  VaultProviderDeleteUnconfirmed,
  VaultProviderInvalidProps,
  VaultProviderNameChanged,
  VaultProviderNameTaken,
  VaultProviderOwnershipChanged,
  VaultProviderRenameUnsupported,
  VaultProviderRepairNeedsDeploy,
  VaultProviderStillReferenced,
  VaultProviderTypeChanged,
  VaultProviderUnsafeUrl,
  VaultProviderUnsupported,
  VaultProviderWriteNotApplied,
  type VaultAssignment,
  type VaultConfig,
  type VaultProviderAttributes,
  type VaultProviderProps,
  type VaultUser,
} from "./VaultProvider.ts";
export {
  VaultAssignmentRefused,
  VaultProviderNotFound,
  VaultProviderOfAnotherOrganization,
} from "./api/vaultProvider.ts";
export {
  TelemetryAgentsNotReapplied,
  TelemetryFieldsMissing,
  TelemetryProvider,
  TelemetryProviderCreateUnconfirmed,
  TelemetryProviderCredentialAtNewUrl,
  TelemetryProviderDeleteUnconfirmed,
  TelemetryProviderInUse,
  TelemetryProviderInvalidProps,
  TelemetryProviderKeyUnrecorded,
  TelemetryProviderOwnershipAmbiguous,
  TelemetryProviderOwnershipChanged,
  TelemetryProviderRenameUnsupported,
  TelemetryProviderRepairNeedsDeploy,
  TelemetryProviderTypeChanged,
  TelemetryProviderUnsupported,
  TelemetryProviderWriteNotApplied,
  type TelemetryProviderAttributes,
  type TelemetryProviderProps,
  type TelemetrySignal,
  type TelemetryType,
} from "./TelemetryProvider.ts";
export {
  TelemetryProviderNotFound,
  TelemetryProviderOfAnotherOrganization,
} from "./api/telemetryProvider.ts";
