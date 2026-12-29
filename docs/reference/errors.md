# Errors

Every error that the provider raises is a tagged error class. The tag is `Dokploy.` followed by the class name, for example `Dokploy.RequestFailed`. `ServiceBundleError` and `ServiceStartupFailed` are the exceptions, and their tags have no prefix. The main entry exports the classes that a caller can catch or match by tag.

Each message says what to do by hand. The page of each resource explains when its errors occur, and names the errors that this page leaves out.

## Request errors

- **`RequestFailed`.** A request failed in a way that the provider does not recognize. The error carries the operation and the SDK's error tag, such as `BadRequest` or `NotFound`. It carries none of Dokploy's text, which can quote input or SQL. A refusal that the provider knows gets a `description` in the provider's own words.
- **`NotFoundOrNotPermitted`.** Dokploy answers some writes, such as `tag.update` and `tag.remove`, with the same 404 for "not found" and "not permitted". The provider never reads this error as absent.
- **`UnexpectedResponse`.** A successful response did not have the shape that the provider reads. The error names the operation and the path of the first field that failed, and never a value. A Dokploy release that this provider version does not support can cause it.
- **`RolloutUnverifiable`.** The API key may not read Docker state, so the provider cannot check a rollout. Dokploy allows that read only to owners, admins, and members with Docker access.
- **`DockerReadMisplaced`.** Dokploy answered a Docker read of a remote server with a listing that holds the Dokploy panel's own service. The read did not reach that server's Docker, so the provider concludes nothing from it. Check the server's address in Dokploy.

### What counts as Dokploy's refusal

A 400 or 404 counts as Dokploy's refusal only when its body is Dokploy's JSON refusal. The body must hold all of these:

- The code for its status.
- `data` with that code.
- `httpStatus` equal to the response status.
- `path` naming the operation.

The media type alone is not enough. Any other 400 or 404 did not come from Dokploy, so the provider never reads it as absent either. It fails as `RequestFailed` with reason `HttpClientError`. Destroy then fails and leaves the object.

### Fields that Dokploy refuses

Dokploy checks some fields before it writes. Each of these errors means that Dokploy refused the fields and wrote nothing.

| Error | Refused input |
|---|---|
| `DestinationInputRefused` | A destination with a missing field, or with an extra rclone flag that is not `--<name>[=<value>]`. |
| `BackupInputRefused` | A backup with a missing field, or with a `customName` that Dokploy does not accept. It is the only refusal of `backup.create` that proves no row was inserted. |
| `VolumeBackupInputRefused` | A volume backup with a field that is missing or not in Dokploy's format. |
| `SshKeyInputRefused` | An SSH key with a missing field, or with a public key that is neither `ssh-rsa` nor `ssh-ed25519`. |
| `CertificateInputRefused` | A certificate with a missing field. |
| `NotificationInputRefused` | A notification's fields. |

## Credential and target errors

| Error | Cause |
|---|---|
| `CredentialsRequired` | Alchemy could not resolve usable Dokploy credentials. Check the selected profile or set both `DOKPLOY_URL` and `DOKPLOY_API_KEY`. |
| `InvalidCredentials` | `DOKPLOY_URL` or `DOKPLOY_API_KEY` is missing or unusable. The error names the variable and the rule that it breaks, never the value. |
| `ProviderKeyRestricted` | The API key that the provider acts with has restricted access. The provider needs an API key with full access. Nothing was written. |
| `TargetMismatch` | The credentials reach another Dokploy instance or organization than the one that a resource's state records. The error names the part that differs. Use the credentials of the original target, from the selected profile or from `DOKPLOY_URL` and `DOKPLOY_API_KEY`. |
| `UnsupportedDokployVersion` | The instance does not run the one Dokploy release that this provider version supports, so the write was not sent. On an older release, upgrade Dokploy. On a newer one, upgrade the provider if a version supports it. For a newer release or a tag that is not a release, `DOKPLOY_ALLOW_UNTESTED_VERSION=1` sends the write anyway. |
| `NukeOriginMismatch` | `DOKPLOY_NUKE_ORIGIN` is not set, or names another origin than the credentials reach. The `origin` field and the message give the origin they reach. |

## Gone objects

- **`AbsenceNotConfirmed`.** Before a deploy plans a replacement for a tag, project, or environment that a read reports gone, a listing that cannot answer 404 must agree. Those listings are `tag.all`, `project.all`, and the project's environment list. When the listing still shows the object, the plan fails with this error.
- The provider keeps each answer for the rest of the run, so every part of one plan sees the same answer. The next run reads again.
- **`ObjectGone`.** An object went between the plan and its write. Deploy again, and the plan makes the object again.
- **`DestroyUnfinished`.** A deploy resumed a destroy that did not finish, and the object is already gone. See [Unfinished destroys](resources/README.md#unfinished-destroys).
- **`ProjectTagPairChanged`.** A deploy resumed a destroy that did not finish, and the link is declared with another pair.
- **`ReferenceInventoryIncomplete`.** The provider reads what uses an SSH key, Git connection, or certificate. This error means that the read cannot see every application, Compose service, server, or domain.

### Not found errors

Each of these errors means that Dokploy has no object with the id that the provider sent. The error names the id, with one exception in the table.

| Error | Missing object |
|---|---|
| `TagNotFound` | A tag in the caller's organization. |
| `ApplicationNotFound` | An application in the caller's organization. |
| `PortNotFound` | A port. |
| `DomainNotFound` | A domain on the instance. |
| `DatabaseNotFound` | A database of the named engine in the caller's organization. |
| `ComposeNotFound` | A Compose service in the caller's organization. |
| `ScheduleNotFound` | A schedule in the caller's organization. |
| `DestinationNotFound` | A destination. |
| `BackupNotFound` | A backup. |
| `VolumeBackupNotFound` | A volume backup. |
| `NetworkNotFound` | A network row in the caller's organization. |
| `CertificateNotFound` | A certificate in the caller's organization. |
| `NotificationNotFound` | A notification in the caller's organization. |
| `InvitationNotFound` | An invitation. The error names only a digest of the id. |
| `ApiKeyNotFound` | An API key of the caller's user. |
| `AiProviderNotFound` | An AI provider in the caller's organization. |
| `DnsProviderNotFound` | A DNS provider. |
| `VaultProviderNotFound` | A vault provider. |
| `TelemetryProviderNotFound` | A telemetry provider. |
| `MountNotFound` | A mount of an application. |
| `RedirectNotFound` | A redirect on the instance. |
| `SecurityNotFound` | A BasicAuth entry on the instance. |

## Refusals shared by the core resources

These refusals keep a deploy from changing something that is not the stack's to change. Each one is typed and changes nothing.

| Case | Errors |
|---|---|
| A replacement of an adopted or id-named resource, or a move of an application or domain. | `TagReplacementRefused`, `ProjectReplacementRefused`, `EnvironmentReplacementRefused`, `ProjectTagReplacementRefused`, `ApplicationReplacementRefused`, `DomainReplacementRefused` |
| A declaration with `renamedFrom`. | `TagRenameUnsupported`, `ProjectRenameUnsupported`, `EnvironmentRenameUnsupported`, `ProjectTagRenameUnsupported`, `ApplicationRenameUnsupported`, `DomainRenameUnsupported` |
| A logical id whose state records another resource type. | `TagTypeChanged`, `ProjectTypeChanged`, `EnvironmentTypeChanged`, `ProjectTagTypeChanged`, `ApplicationTypeChanged`, `DomainTypeChanged` |
| An unfinished adoption that the declaration no longer names. | `TagAdoptionWithdrawn`, `ProjectAdoptionWithdrawn`, `EnvironmentAdoptionWithdrawn`, `ApplicationAdoptionWithdrawn`, `DomainAdoptionWithdrawn` |
| An unfinished adoption whose tag was renamed in Dokploy. | `TagChangedDuringAdoption` |
| An adoption of something that another resource manages. | `ProjectOwnedElsewhere`, `EnvironmentManagedElsewhere`, `ApplicationOwnedElsewhere`, `ApplicationManagedElsewhere`, `DomainManagedElsewhere` |
| An application, port, label, or domain that the provider cannot prove it may change. | `ApplicationOwnershipChanged`, `ApplicationImageOutsideRepository`, `ApplicationUnsupported`, `ApplicationSingleNodeRequired`, `ApplicationLiveSettingOverridesProps`, `PortConflict`, `ApplicationLabelConflict`, `DomainConflict` |

An application's sources add `ApplicationSshBuildsConcurrency` and `ApplicationConnectionNotConfigured`. See [Application sources](resources/application-sources.md).

An application on a remote server adds these errors. See [`Dokploy.Application`](resources/application.md).

`ApplicationRemoteCredentialRefused`, `ApplicationNotOnServer`, `ApplicationCreateUnrecorded`, `ApplicationRepairNeedsDeploy`, `ApplicationNodeChanged`, `ApplicationServiceRemovalUnconfirmed`, `ApplicationServiceNotOwned`, `WorkloadServerUnusable`

An application's `mounts` add these errors. See [Mounts](resources/application.md#mounts).

`ApplicationMountChanged`, `ApplicationMountConflict`, `ApplicationMountContentUnverified`, `ApplicationMountsNeedSingleNode`, `ApplicationMountVolumeMissing`

The domains of an application on a remote server add these errors. See [`Dokploy.Domain`](resources/domain.md).

`DomainServerUnreachable`, `DomainRouteNotWritten`, `DomainRouteRemovalUnconfirmed`, `DomainRoutesLost`, `DomainRepairNeedsDeploy`, `DomainReadRefused`, `DomainApplicationMoved`

### More errors of the core resources

| Error | Cause |
|---|---|
| `ProjectIdChanged`, `EnvironmentIdChanged`, `DomainIdChanged` | The `projectId`, `environmentId`, or `domainId` prop changed after the deploy. Declare the other object under a new logical id. |
| `ProjectOfAnotherOrganization` | The project belongs to another organization. Dokploy answers such an id with a 401. |
| `ProjectNotInOrganization`, `EnvironmentNotInOrganization` | The project or environment belongs to another organization than the target's. |
| `ProjectOwnershipAmbiguous`, `EnvironmentOwnershipAmbiguous` | More than one project or environment could be the resource, so the provider claims none. Remove the extra ones, or adopt one by id. |
| `ProjectIncomplete` | The project has no default environment, for example after an interrupted create. The provider leaves the project alone. Inspect it in the dashboard and remove it by hand. |
| `TagNameTaken` | Another tag in the organization already has the name. |
| `TagAlreadyAssigned` | Dokploy refused to link a tag to a project. The answer does not say which constraint failed, so it does not prove that the pair is linked. |
| `MarkerTagRefused` | The tag is a project's ownership marker, which only `Dokploy.Project` manages. A `Dokploy.ProjectTag` cannot attach it. |
| `EnvironmentNameReserved` | Dokploy reserves the name `production` for a project's default environment. |
| `DefaultEnvironmentProtected` | Dokploy refuses to rename or remove a project's default environment. The `change` field is `rename` or `remove`. |
| `ApplicationStillDeploying` | Dokploy refused to delete an application or Service while it deploys. Nothing was deleted. Wait for the deploy or stop it, then run the destroy again. |
| `ApplicationDeleteUnconfirmed` | Dokploy answered the delete but still lists the application. Run the destroy again. |
| `PortCreateFailed` | Dokploy refused to add a port to an application. It gives the same answer when the application is missing or not permitted. |
| `InvalidRollout` | The rollout asks for something that the provider cannot verify. `replicas` must be a whole number of at least 1. `queueTimeout` and `timeout` must be positive and at most 1 hour. `settle` must be positive and at most 5 minutes. |
| `InvalidEnvKey` | An env key is not a variable name. A key starts with a letter or `_` and continues with letters, digits, or `_`. |
| `DomainNotPermitted` | Dokploy refused the domain with a 403. The role of the API key restricts domains, and either the host is outside the allowed patterns or the role requires HTTPS. |
| `TraefikFileNotRead` | Dokploy could not read a file in the Traefik directory of a remote server. The file is missing or unreadable, and Dokploy's answer does not say which. |

## Errors by resource

### Databases

The five database resources share these errors. See [`Dokploy.Postgres`](resources/postgres.md).

`DatabaseReplacementRefused`, `DatabaseImageChangeRefused`, `DatabaseRenameUnsupported`, `DatabaseTypeChanged`, `DatabaseAdoptionWithdrawn`, `DatabaseOwnedElsewhere`, `DatabaseManagedElsewhere`, `DatabaseOwnershipChanged`, `DatabaseUnsupported`, `DatabaseDataOutsideVolume`, `DatabaseSingleNodeRequired`, `DatabaseConfigChanged`, `DatabasePortUnpublished`, `DatabasePortStillPublished`, `DatabaseVolumeMissing`, `DatabaseServiceRollingOut`

`DatabaseInvalidProps` names the prop in `field`. A field of `image` means that the provider does not run that image. See the [accepted images](resources/postgres.md#image). `DatabaseImageChangeRefused` gives a `reason` of `repository`, `series`, `variant`, `downgrade`, or `unparsed`. See [Image changes](resources/postgres.md#image-changes).

A database on a remote server adds `DatabaseNotOnServer`, `DatabaseCreateUnrecorded`, `DatabaseRepairNeedsDeploy`, `DatabaseNodeChanged`, `DatabaseNodeUnverified`, `DatabaseServiceRemovalUnconfirmed`, and `WorkloadServerUnusable`.

Nuke adds `DatabaseServicesRemain`, and `DatabaseNukeRefused` for a database on a remote server.

Deploys and deletes add these errors. Each one names the engine and the database id.

- **`DatabaseIncomplete`.** The database has no data volume mount, so a deploy would keep the data in the container. The provider deploys nothing. Remove the database in the dashboard and deploy again.
- **`DatabaseServiceUnsupported`.** The Swarm service is in a state that the provider does not deploy over, and the provider sends nothing. The `reason` field says why:
  - `stopped` means that the service is stopped, and a deploy would start it.
  - `replicas` means that the service does not run exactly one replica in replicated mode.
  - `update-order` means that the update order is not stop-first, so an update would run two copies on one data volume.
  - `tasks-unlisted` means that a found LibSQL service listed no tasks in three tries, so failed older tasks could not be told apart from the deploy's own. Nothing was sent. Run again once task listings work.
- **`DatabaseDeployStepFailed`.** Dokploy answered a deploy with a failure at a step that the provider recognizes. The `step` field names the step:
  - `pull` means that Docker could not pull the image, so Dokploy did not update the Swarm service. The row may name an image that never ran.
  - `convergence` means that Dokploy updated the Swarm service, then stopped waiting for its task to run. The update may still finish.
- **`DatabaseDeployTimedOut`.** The deadline passed, counted from just before the provider sent the deploy. The provider does not deploy again in that run, and the next run deploys once more. The `phase` field says how far the deploy got:
  - `not-applied` means that the provider saw no new generation of the service.
  - `verifying` means that the provider saw a new generation that did not settle.
- **`DatabaseDeployAmbiguous`.** The provider cannot tell that what runs is this deploy's result. Check the database and deploy again. The `cause` field says why:
  - `service-replaced` means that the Swarm service was removed and made again while the deploy ran.
  - `competing-deploy` means that another deploy of the database updated its service while this one ran.
  - `outcome-unknown` means that the service runs the expected spec, but the deploy request never answered.
- **`DatabaseNotRunning`.** The database has no running container, so Dokploy could not change its password. Deploy the database, then run again.
- **`DatabaseHasDependents`.** The database still has backups, volume backups, or schedules, which Dokploy would delete with it. Nothing was deleted. The error names their ids. Destroy them, or delete them in the dashboard, first. Nuke [cannot find schedules](../guides/run-alchemy-nuke-safely.md#remove-the-blockers).
- **`DatabaseDeleteUnconfirmed`.** Dokploy answered the delete but still lists the database. Run the destroy again.

### `Dokploy.LibSQL`

See [`Dokploy.LibSQL`](resources/libsql.md). LibSQL raises the shared database errors that apply to it, and adds these:

`LibSQLChangeUnsupported`, `LibSQLCreateUnconfirmed`, `LibSQLRowLost`, `LibSQLAbsenceUnconfirmed`

### `Dokploy.Redirect` and `Dokploy.BasicAuth`

See [`Dokploy.Redirect`](resources/redirect.md) and [`Dokploy.BasicAuth`](resources/basic-auth.md).

- Redirect: `InvalidRedirectProps`, `RedirectConflict`, `RedirectGone`, `RedirectApplicationChanged`, `RedirectRenameUnsupported`, `RedirectTypeChanged`
- BasicAuth: `InvalidBasicAuthProps`, `BasicAuthUsernameTaken`, `BasicAuthUsernameShared`, `BasicAuthGone`, `BasicAuthApplicationChanged`, `BasicAuthUpdateUnconfirmed`, `BasicAuthRenameUnsupported`, `BasicAuthTypeChanged`, `BasicAuthUsernameUnrecorded`
- BasicAuth's checks of the Dokploy host's Traefik files: `BasicAuthUnverifiable`, `BasicAuthProtectionUnconfirmed`, `BasicAuthRevocationUnconfirmed`, `BasicAuthStrayUser`, `BasicAuthGuardConflict`, `BasicAuthGuardRenamed`, `BasicAuthGuardOpen`, `BasicAuthRenameOpen`, `BasicAuthUpdateOpen`, `BasicAuthChangeOpen`. They need an admin API key. See [Traefik checks](resources/basic-auth.md#traefik-checks).

Both share these errors about their rows and create attempts. The `object` field says `redirect` or `BasicAuth entry`.

| Error | Cause |
|---|---|
| `MiddlewareRowMismatch` | Dokploy answered a stored id with a row of another application, or another id. Nothing was read into state, changed, or deleted. |
| `MiddlewareAbsenceNotConfirmed` | A read said a stored row is gone while its application still lists it. Nothing was planned. |
| `MiddlewareCreateUnconfirmed` | A create was sent, and the application lists no new row with the attempt's marker. State keeps the attempt, and the next deploy or destroy looks for it again. |
| `MiddlewareCreateAmbiguous` | Several new rows carry the attempt's marker, so none was claimed. |
| `MiddlewareAttemptOpen` | State records a create of this resource that Dokploy did not refuse, and the application it was sent to, the declared one or another, shows no row with its marker yet. The row may still land, so the plan, deploy, and destroy fail and send nothing. If the application lists a row with the marker, run again to claim it. If none shows, rule out in Dokploy's logs that the create is still in flight, then add a row with exactly the marker in the dashboard and deploy, which claims it and finishes any replacement. Never delete the record from state: during a replacement it also holds the older row. |
| `MiddlewareReplacementOpen` | A destroy or cleanup of an older generation found that the replacement's create has no recorded outcome. Deleting the old row would make Alchemy drop the only record of that create, so nothing was deleted. Deploy again with the declaration that made the replacement, then destroy. If that deploy fails with `MiddlewareAttemptOpen`, follow its steps. |
| `MiddlewareAttemptUnreadable` | State records a create attempt without the target, application, or marker it was sent with. Nothing was read, claimed, or sent. |
| `MiddlewareRepairNeedsDeploy` | State could not record a step before the write that needs it, as in drift repair. `step` says which: `create`, the attempt, so no create was sent; `proof`, the new row's id, so the row keeps its marker; `guard`, a BasicAuth guard user or its id, so the entry was not changed and any guard sent stays; `rename`, the new BasicAuth username, so no rename was sent; `update`, the recovery name of a BasicAuth change that keeps the username, so no change was sent; `settle`, that a BasicAuth change ended, so nothing more was sent and a later run may take it for one still in flight. Run a deploy. |
| `MiddlewareRemoteUnsupported` | The application runs on a remote server, where no API read shows the middlewares file. Creates and changes of either object, and every BasicAuth write, fail before anything is sent. |

A create attempt recorded on another Dokploy instance or organization than the credentials reach fails with `TargetMismatch` before any read.

### Runtime logs

See [Runtime logs](runtime-logs.md). `readApplicationLogs` and `readComposeLogs` add `RuntimeLogsInvalidOptions` and `RuntimeLogsUnavailable`.

### Preview action

See [Preview action](preview-actions.md). `deployPreview` adds these errors:

`PreviewInvalidOptions`, `PreviewSourceMismatch`, `PreviewDataAtRisk`, `PreviewLimitReached`, `PreviewBeingCreated`, `PreviewFailed`, `PreviewTimedOut`, `PreviewUnconfirmed`, `PreviewNotFound`

### `Dokploy.Service`

See [`Dokploy.Service`](resources/service.md).

`ServiceInvalidProps`, `ServiceDeclarationUnsupported`, `ServiceProgramRefused`, `ServiceEnvRefused`, `ServiceBundleError`, `ServicePlanStale`, `ServiceDrifted`, `ServiceDriftUnverified`, `ServiceRepairNeedsDeploy`, `ServiceMoved`, `ServiceSingleNodeRequired`, `ServiceCreateUnconfirmed`, `ServiceOwnershipAmbiguous`, `ServiceOwnershipChanged`, `ServiceOwnedElsewhere`, `ServiceUnsupported`, `ServiceConfigChanged`, `ServiceBuildFailed`, `ServiceRolloutFailed`, `ServiceUploadRefused`, `ServiceUploadUnconfirmed`, `ServiceWriterConflict`, `ServiceHasDomains`, `ServiceDeleteUnconfirmed`, `ServiceReplacementRefused`, `ServiceRenameUnsupported`, `ServiceTypeChanged`, `ServiceBindingRefused`

A Service on a remote server adds `ServiceContainersUnverified`, `ServiceReplacementUnproven`, `ServiceNukeRemoteRefused`, and `WorkloadServerUnusable`.

The database bindings add `ConnectionRefused`, `ConnectionUrlMissing`, and `ConnectionRuntimeOnly`.

### `Dokploy.Compose`

See [`Dokploy.Compose`](resources/compose.md).

`ComposeInvalidProps`, `ComposeFileInvalid`, `ComposeUnsupported`, `ComposeSingleNodeRequired`, `ComposePanelContainerMissing`, `ComposeOwnershipAmbiguous`, `ComposeOwnershipChanged`, `ComposeReplacementRefused`, `ComposeUnmanagedDomain`, `ComposeConfigChanged`, `ComposeContainersUnverifiable`, `ComposeHasDependents`, `ComposeProjectFilesAtRisk`, `ComposeDeleteUnconfirmed`, `ComposeContainersLeft`, `ComposeVolumeBackupsAtRisk`, `ComposeRenameUnsupported`, `ComposeTypeChanged`

A Compose on a remote server adds `ComposeNotOnServer`, `ComposeCreateUnrecorded`, `ComposeRepairNeedsDeploy`, `ComposeNodeChanged`, `ComposeNukeRemoteRefused`, and `WorkloadServerUnusable`.

A Compose that joins a network on another server has `NetworkOnOtherServer`.

### `Dokploy.Schedule`

See [`Dokploy.Schedule`](resources/schedule.md).

`ScheduleInvalidProps`, `ScheduleUnsupported`, `ScheduleOwnershipAmbiguous`, `ScheduleAttemptUnidentifiable`, `ScheduleOwnershipChanged`, `ScheduleWriteNotApplied`, `ScheduleDeleteUnconfirmed`, `ScheduleRepairNeedsDeploy`, `ScheduleRenameUnsupported`, `ScheduleTypeChanged`

A schedule in a workload on a remote server adds `ScheduleWorkloadMoved`, `ScheduleServerOverridden`, and `WorkloadServerUnusable`.

### `Dokploy.Backup`

See [`Dokploy.Backup`](resources/backup.md) and [Backup actions](backup-actions.md).

`BackupInvalidProps`, `BackupUnsupported`, `BackupDatabaseMoved`, `BackupDatabaseUnplaced`, `BackupFolderAtRisk`, `BackupInventoryIncomplete`, `BackupOwnershipAmbiguous`, `BackupOwnershipChanged`, `BackupCreateUnconfirmed`, `BackupWriteNotApplied`, `BackupDeleteUnconfirmed`, `BackupRepairNeedsDeploy`, `BackupRenameUnsupported`, `BackupTypeChanged`, `BackupRunFailed`, `BackupRunUnconfirmed`, `BackupListingUnconfirmed`, `DestinationUnsupported`

### `Dokploy.VolumeBackup`

See [`Dokploy.VolumeBackup`](resources/volume-backup.md).

`VolumeBackupInvalidProps`, `VolumeBackupUnsupported`, `VolumeBackupVolumeUndeclared`, `VolumeBackupVolumeRenamed`, `VolumeBackupNotMounted`, `VolumeBackupMountUnverifiable`, `VolumeBackupServerChanged`, `VolumeBackupFolderAtRisk`, `VolumeBackupOwnershipAmbiguous`, `VolumeBackupOwnershipChanged`, `VolumeBackupCreateUnconfirmed`, `VolumeBackupWriteNotApplied`, `VolumeBackupDisableUnconfirmed`, `VolumeBackupDrifted`, `VolumeBackupDeleteUnconfirmed`, `VolumeBackupRepairNeedsDeploy`, `VolumeBackupRenameUnsupported`, `VolumeBackupTypeChanged`, `VolumeBackupRunFailed`, `VolumeBackupRunUnconfirmed`

A volume backup of a Compose on a remote server adds `WorkloadServerUnusable`.

Dokploy refuses two creates before it writes anything. `VolumeBackupTargetRefused` means that the volume backup does not name exactly one service. `VolumeNotOwnedByService` means that Dokploy ties no volume of that name to the service.

### `Dokploy.Network`

See [`Dokploy.Network`](resources/network.md).

`InvalidNetworkProps`, `NetworkNameTaken`, `NetworkConfigMismatch`, `NetworkReplacementRefused`, `NetworkReplacementUnplanned`, `NetworkOwnershipChanged`, `NetworkOwnershipAmbiguous`, `NetworkInUse`, `NetworkDeleteUnconfirmed`, `NetworkRenameUnsupported`, `NetworkTypeChanged`

A network on a remote server adds `NetworkReadUnframed`, `NetworkRemovalUnconfirmed`, and `WorkloadServerUnusable`.

`DockerNetworkMissing` means that the row exists, but Docker on the row's server has no network with its name.

### `Dokploy.SshKey`

See [`Dokploy.SshKey`](resources/ssh-key.md).

`SshKeyInvalidProps`, `SshKeyUnsupported`, `SshKeyOwnershipAmbiguous`, `SshKeyOwnershipChanged`, `SshKeyCreateUnconfirmed`, `SshKeyWriteNotApplied`, `SshKeyInUse`, `SshKeyMaterialChanged`, `SshKeyDeleteUnconfirmed`, `SshKeyRepairNeedsDeploy`, `SshKeyRenameUnsupported`, `SshKeyTypeChanged`

### `Dokploy.Server`

See [`Dokploy.Server`](resources/server.md).

`ServerInvalidProps`, `ServerSshKeyNotFound`, `ServerChangeRefused`, `ServerRegistrationChanged`, `ServerUnusable`, `ServerNotVerified`, `ServerSetupFailed`, `ServerSetupRunning`, `ServerSetupRefused`, `ServerNodeChanged`, `ServerOwnershipAmbiguous`, `ServerOwnershipChanged`, `ServerCreateUnconfirmed`, `ServerAttemptUnidentifiable`, `ServerRenameBlocked`, `ServerWriteNotApplied`, `ServerRepairNeedsDeploy`, `ServerRenameUnsupported`, `ServerTypeChanged`

The API layer adds `ServerAccessDenied`, `ServerUnreachable`, `ServerHasServices`, `ServerInputRefused`, `ServerCreateRefused`, and `ServerNotFound`.

### `Dokploy.Certificate`

See [`Dokploy.Certificate`](resources/certificate.md).

`CertificateInvalidProps`, `CertificateUnsupported`, `CertificateInUse`, `CertificateCoverageUnknown`, `CertificateOwnershipAmbiguous`, `CertificateOwnershipChanged`, `CertificateChangedDuringCheck`, `CertificateWriteNotApplied`, `CertificateDeleteUnconfirmed`, `CertificateRepairNeedsDeploy`, `CertificateRenameUnsupported`, `CertificateTypeChanged`

A certificate on a remote server adds `CertificateServerChanged`, `CertificateNotOnServer`, `CertificateFilesNotWritten`, `CertificateRemovalUnconfirmed`, `CertificateCreateUnsettled`, `CertificateNukeRemoteRefused`, and `WorkloadServerUnusable`.

`PreviewDomainUnlinked` means that a preview deployment of an application links no domain. The certificate's coverage check reports that case as `CertificateCoverageUnknown` (reason `preview`).

### `Dokploy.Notification`

See [`Dokploy.Notification`](resources/notification.md).

`NotificationInvalidProps`, `NotificationUnsupported`, `NotificationOwnershipAmbiguous`, `NotificationOwnershipChanged`, `NotificationTypeMismatch`, `NotificationCreateUnconfirmed`, `NotificationProjectsNotFound`, `NotificationWriteNotApplied`, `NotificationScrubFailed`, `NotificationDeleteUnconfirmed`, `NotificationRepairNeedsDeploy`, `NotificationRenameUnsupported`, `NotificationTypeChanged`

### Git connections

The Git connections share these errors. See [Git connections](resources/git-connections.md).

`GitConnectionInvalidProps`, `GitConnectionUnsupported`, `GitConnectionFailed`, `GitConnectionOwnershipAmbiguous`, `GitConnectionOwnershipChanged`, `GitConnectionCreateUnconfirmed`, `GitConnectionWriteNotApplied`, `GitConnectionInUse`, `GitConnectionAuthorityChanged`, `GitConnectionDeleteUnconfirmed`, `GitConnectionRepairNeedsDeploy`, `GitConnectionRenameUnsupported`, `GitConnectionTypeChanged`

### `Dokploy.Registry`

See [`Dokploy.Registry`](resources/registry.md).

`RegistryUnsupported`

### `Dokploy.Organization`

See [`Dokploy.Organization`](resources/organization.md).

`OrganizationInvalidProps`, `OrganizationUnsupported`, `OrganizationRoleNotAllowed`, `OrganizationOwnershipAmbiguous`, `OrganizationOwnerChanged`, `OrganizationCreateUnconfirmed`, `OrganizationNotReachable`, `OrganizationWriteNotApplied`, `OrganizationRepairNeedsDeploy`, `OrganizationRenameUnsupported`, `OrganizationTypeChanged`

The API layer adds `OrganizationIsCredentialScope`, `OrganizationNotFound`, and `OrganizationNotJoined`.

### `Dokploy.ApiKey`

See [`Dokploy.ApiKey`](resources/api-key.md).

`ApiKeyInvalidProps`, `ApiKeyUnsupported`, `ApiKeyOrganizationNotJoined`, `ApiKeyIssuerChanged`, `ApiKeyCreateLost`, `ApiKeyAccessNotApplied`, `ApiKeyRoleRefused`, `ApiKeyResourcesRefused`, `ApiKeyIdentityChanged`, `ApiKeyIsCredential`, `ApiKeyDeleteUnconfirmed`, `ApiKeyPropsChanged`, `ApiKeyGone`, `ApiKeyRepairNeedsDeploy`, `ApiKeyRenameUnsupported`, `ApiKeyTypeChanged`

The API layer adds `ApiKeyOfAnotherUser` and `NotAMember`.

### `Dokploy.Member`

See [`Dokploy.Member`](resources/member.md).

`MemberInvalidProps`, `MemberUnsupported`, `MemberPermissionsNotAllowed`, `MemberAccountExists`, `MemberInvitationPending`, `MemberIsCredentialUser`, `MemberIsOwner`, `MemberCreateUnconfirmed`, `MemberNotAdmitted`, `MemberNotFound`, `MemberOwnershipChanged`, `MemberWriteNotApplied`, `MemberReplacementRefused`, `MemberRepairNeedsDeploy`, `MemberRenameUnsupported`, `MemberTypeChanged`

The API layer adds `AccountExists`, which means that the email already belongs to an account. The provider reports it as `MemberAccountExists` (`where: "instance"`).

### `Dokploy.OrganizationInvitation`

See [`Dokploy.OrganizationInvitation`](resources/organization-invitation.md).

`InvitationInvalidProps`, `InvitationUnsupported`, `AlreadyMember`, `InvitationAlreadyPending`, `InvitationChannelNotEmail`, `InvitationChannelNotFound`, `InvitationRevisionLowered`, `InvitationCreateUnconfirmed`, `InvitationNotDelivered`, `InvitationIdentityUnresolved`, `InvitationReplacementRefused`, `InvitationReplacementWithdrawn`, `InvitationDeleteUnconfirmed`, `InvitationRepairNeedsDeploy`, `InvitationRenameUnsupported`, `InvitationTypeChanged`

### `Dokploy.AiProvider`

See [`Dokploy.AiProvider`](resources/ai-provider.md).

`AiProviderInvalidProps`, `AiProviderUnsupported`, `AiProviderUrlNotAllowed`, `AiProviderCredentialAtNewUrl`, `AiProviderOwnershipAmbiguous`, `AiProviderOwnershipChanged`, `AiProviderCreateUnconfirmed`, `AiProviderWriteNotApplied`, `AiProviderDeleteUnconfirmed`, `AiProviderRepairNeedsDeploy`, `AiProviderKeyUnrecorded`, `AiProviderRenameUnsupported`, `AiProviderTypeChanged`

[`Dokploy.AiProviderAllowlist`](resources/ai-provider-allowlist.md) has `AiProviderAllowlistUnsupported`.

### `Dokploy.DnsProvider`

See [`Dokploy.DnsProvider`](resources/dns-provider.md).

`DnsProviderInvalidProps`, `DnsProviderUnsupported`, `DnsProviderOwnershipChanged`, `DnsProviderCreateUnconfirmed`, `DnsProviderWriteNotApplied`, `DnsProviderDeleteUnconfirmed`, `DnsProviderRepairNeedsDeploy`, `DnsProviderRenameUnsupported`, `DnsProviderTypeChanged`

The API layer adds `DnsProviderOfAnotherOrganization`.

### `Dokploy.VaultProvider`

See [`Dokploy.VaultProvider`](resources/vault-provider.md).

`VaultProviderInvalidProps`, `VaultProviderUnsupported`, `VaultProviderNameTaken`, `VaultProviderStillReferenced`, `VaultInventoryIncomplete`, `VaultProviderCredentialReused`, `VaultProviderOwnershipChanged`, `VaultProviderNameChanged`, `VaultProviderUnsafeUrl`, `VaultProviderCreateUnconfirmed`, `VaultProviderWriteNotApplied`, `VaultProviderDeleteUnconfirmed`, `VaultProviderRepairNeedsDeploy`, `VaultProviderRenameUnsupported`, `VaultProviderTypeChanged`

The API layer adds `VaultAssignmentRefused` and `VaultProviderOfAnotherOrganization`.

### `Dokploy.TelemetryProvider`

See [`Dokploy.TelemetryProvider`](resources/telemetry-provider.md).

`TelemetryProviderInvalidProps`, `TelemetryFieldsMissing`, `TelemetryProviderUnsupported`, `TelemetryProviderOwnershipAmbiguous`, `TelemetryProviderOwnershipChanged`, `TelemetryProviderCredentialAtNewUrl`, `TelemetryProviderCreateUnconfirmed`, `TelemetryProviderWriteNotApplied`, `TelemetryProviderDeleteUnconfirmed`, `TelemetryProviderRepairNeedsDeploy`, `TelemetryProviderKeyUnrecorded`, `TelemetryProviderInUse`, `TelemetryAgentsNotReapplied`, `TelemetryProviderRenameUnsupported`, `TelemetryProviderTypeChanged`

The API layer adds `TelemetryProviderOfAnotherOrganization`.

### `Dokploy.InstanceMaintenancePolicy`

See [`Dokploy.InstanceMaintenancePolicy`](resources/instance-maintenance-policy.md).

`InstanceMaintenancePolicyInvalidProps`, `InstanceMaintenancePolicySshBuildsUnacknowledged`, `InstanceMaintenancePolicyUnsupported`, `InstanceMaintenancePolicyWrongAddress`, `InstanceMaintenancePolicyClaimRequired`, `InstanceMaintenancePolicyStateInvalid`, `InstanceMaintenancePolicyWriteUnconfirmed`, `InstanceMaintenancePolicyConflict`, `InstanceMaintenancePolicyRenameUnsupported`, `InstanceMaintenancePolicyTypeChanged`

### Instance lookups

[`Dokploy.InstancePanelSettings`](resources/instance-panel-settings.md), [`Dokploy.TraefikConfiguration`](resources/traefik-configuration.md), and [`Dokploy.MonitoringConfiguration`](resources/monitoring-configuration.md) share `InstanceLookupUnsupported`.

## How the provider sends requests

- The provider sends each write once and never retries it, because Dokploy has no idempotency key.
- SDK calls run with the log level raised to at least `Info`. The SDK's debug lines carry payloads such as env strings, and they therefore never reach the log.
- SDK calls run with tracing off, so no span that the SDK or the HTTP client makes ends with Dokploy's text.
- Each call runs inside a span named for its operation, for example `Dokploy.project.update`. That span ends with the provider's error.
- A Docker inspection's span ends with its value redacted, because a health check command, labels, and settings can hold a credential. The provider reads the value once the span has ended.
- The provider refuses redirects so it never sends the request body or API key to a redirected URL.
