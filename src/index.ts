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
  type ApplicationGiteaSource,
  type ApplicationGitHubSource,
  type ApplicationGitLabSource,
  type ApplicationGitSource,
  type ApplicationHealthCheck,
  type ApplicationLimits,
  type ApplicationLookup,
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
  type RolloutFingerprint,
  type UndeclaredValue,
} from "./Application.ts";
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
export { ProjectNotFound } from "./api/project.ts";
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
  ApplicationDeleteUnconfirmed,
  ApplicationIdChanged,
  ApplicationInvalidProps,
  ApplicationLabelConflict,
  ApplicationLiveSettingOverridesProps,
  ApplicationManagedElsewhere,
  ApplicationNotInEnvironment,
  ApplicationNotInOrganization,
  ApplicationOwnedElsewhere,
  ApplicationOwnershipAmbiguous,
  ApplicationOwnershipChanged,
  ApplicationRenameUnsupported,
  ApplicationReplacementRefused,
  ApplicationSingleNodeRequired,
  ApplicationSourceChanged,
  ApplicationSshBuildsConcurrency,
  ApplicationTypeChanged,
  ApplicationUnsupported,
} from "./Application.ts";
export { ApplicationNotFound } from "./api/application.ts";
export { PortCreateFailed, PortNotFound } from "./api/port.ts";
export { RolloutUnverifiable, ServiceOwnershipUnclear, ServiceUnverifiable } from "./api/docker.ts";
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
export {
  Domain,
  DomainAdoptionWithdrawn,
  DomainConflict,
  DomainIdChanged,
  DomainManagedElsewhere,
  DomainNotInApplication,
  DomainRenameUnsupported,
  DomainReplacementRefused,
  DomainTypeChanged,
  InvalidDomainProps,
  type DomainAttributes,
  type DomainLookup,
  type DomainProps,
} from "./Domain.ts";
export { DomainNotFound, DomainNotPermitted } from "./api/domain.ts";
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
export { DestinationNotFound } from "./api/destination.ts";
export {
  Backup,
  BackupCreateUnconfirmed,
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
  VolumeBackupNotMounted,
  VolumeBackupOwnershipAmbiguous,
  VolumeBackupOwnershipChanged,
  VolumeBackupRenameUnsupported,
  VolumeBackupRepairNeedsDeploy,
  VolumeBackupTypeChanged,
  VolumeBackupUnsupported,
  VolumeBackupVolumeRenamed,
  VolumeBackupVolumeUndeclared,
  VolumeBackupWriteNotApplied,
  type VolumeBackupAttributes,
  type VolumeBackupProps,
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
  DatabaseConfigChanged,
  DatabaseDataOutsideVolume,
  DatabaseDeleteUnconfirmed,
  DatabaseHasDependents,
  DatabaseIdChanged,
  DatabaseIdentityMismatch,
  DatabaseImageChangeRefused,
  DatabaseIncomplete,
  DatabaseInvalidProps,
  DatabaseManagedElsewhere,
  DatabaseNotInEnvironment,
  DatabaseNotInOrganization,
  DatabaseOwnedElsewhere,
  DatabaseOwnershipAmbiguous,
  DatabaseOwnershipChanged,
  DatabasePasswordUnconfirmed,
  DatabasePortUnpublished,
  DatabaseRenameUnsupported,
  DatabaseReplacementRefused,
  DatabaseServiceLeft,
  DatabaseSingleNodeRequired,
  DatabaseTypeChanged,
  DatabaseUnsupported,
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
  ComposeDeleteUnconfirmed,
  ComposeHasDependents,
  ComposeInvalidProps,
  ComposeOwnershipAmbiguous,
  ComposePanelContainerMissing,
  ComposeOwnershipChanged,
  ComposeProjectFilesAtRisk,
  ComposeRenameUnsupported,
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
  ScheduleOwnershipAmbiguous,
  ScheduleOwnershipChanged,
  ScheduleRenameUnsupported,
  ScheduleRepairNeedsDeploy,
  ScheduleTypeChanged,
  ScheduleUnsupported,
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
  NetworkRenameUnsupported,
  NetworkReplacementRefused,
  NetworkReplacementUnplanned,
  NetworkTypeChanged,
  type NetworkAttributes,
  type NetworkProps,
} from "./Network.ts";
export { NetworkInUse, NetworkNameTaken, NetworkNotFound } from "./api/network.ts";
export {
  SshKey,
  SshKeyCreateUnconfirmed,
  SshKeyDeleteUnconfirmed,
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
  Registry,
  RegistryUnsupported,
  type RegistryAttributes,
  type RegistryLookup,
} from "./Registry.ts";
export { RegistryNotFound } from "./api/registry.ts";
export {
  Certificate,
  CertificateCoverageUnknown,
  CertificateDeleteUnconfirmed,
  CertificateInUse,
  CertificateInvalidProps,
  CertificateOwnershipAmbiguous,
  CertificateOwnershipChanged,
  CertificateRenameUnsupported,
  CertificateRepairNeedsDeploy,
  CertificateTypeChanged,
  CertificateUnsupported,
  CertificateWriteNotApplied,
  type CertificateAttributes,
  type CertificateProps,
} from "./Certificate.ts";
export { CertificateInputRefused, CertificateNotFound } from "./api/certificate.ts";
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
