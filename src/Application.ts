import * as DokploySettings from "@distilled.cloud/dokploy/settings";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Duration, Effect, Option, Redacted, Schedule, Schema } from "effect";
import * as ApplicationApi from "./api/application.ts";
import * as DeploymentApi from "./api/deployment.ts";
import * as DockerApi from "./api/docker.ts";
import * as EnvironmentApi from "./api/environment.ts";
import * as GitProviderApi from "./api/gitProvider.ts";
import * as MountApi from "./api/mount.ts";
import { query } from "./api/operation.ts";
import * as PatchApi from "./api/patch.ts";
import * as PortApi from "./api/port.ts";
import * as ProjectApi from "./api/project.ts";
import * as RegistryApi from "./api/registry.ts";
import * as ServerApi from "./api/server.ts";
import * as SshKeyApi from "./api/sshKey.ts";
import { keptOnDestroy } from "./internal/Adoption.ts";
import { killedForMemory } from "./internal/BuildLog.ts";
import { finalClaim, recordedElsewhere, releaseClaim } from "./internal/Claim.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import {
  DEFAULT_QUEUE_TIMEOUT,
  DEFAULT_SETTLE,
  DEFAULT_TIMEOUT,
  dokployReads,
  drain,
  MAX_SETTLE,
  MAX_TIMEOUT,
  placedReads,
  rollout,
  withApplicationLock,
  DeploymentFailed,
  type RolloutSucceeded,
} from "./internal/Deploy.ts";
import { outcomeUnknown } from "./internal/DeployQueue.ts";
import {
  droppedEnvKeys,
  envChange,
  prepareEnv,
  sameEnv,
  swarmEnv,
  type EnvMap,
} from "./internal/Env.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import {
  ApplicationMountChanged,
  ApplicationMountConflict,
  MOUNT_KEY,
  mountPathProblem,
  mountsComponent,
  mountedVolumes,
  planMounts,
  resolveMounts,
  VOLUME_NAME,
  type DeclaredMount,
  type DesiredMount,
  type ManagedMount,
  type MountPlan,
  type MountUpdate,
} from "./internal/Mounts.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import {
  planPorts,
  PortConflict,
  portKey,
  portsComponent,
  toTuple,
  type DesiredPort,
  type ManagedPort,
} from "./internal/Ports.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { hostOf, hostRelative } from "./internal/RemoteDestination.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { serverPlacement, type ServerPlacement } from "./internal/ServerPlacement.ts";
import {
  ApplicationInvalidProps,
  checkCredentials,
  checkGit,
  checkImageRepository,
  checkKnownSource,
  gitRollout,
  inRepository,
  invalid,
  isBuildSource,
  liveGit,
  liveSource,
  publishesCheckout,
  refsOf,
  sourceChange,
  sourceChanged,
  type ApplicationSource,
  type DesiredCredentials,
  type DesiredGit,
  type DesiredSource,
  type GitRollout,
  type SourceInput,
  type SourceRefs,
} from "./internal/Source.ts";

export { ApplicationInvalidProps, ApplicationMountChanged, ApplicationMountConflict };
import {
  beginReconcile,
  checkpointAttempt,
  createIntent,
  duringReplacement,
  recordCreateIntent,
  failGone,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import {
  canonical,
  explicitMounts,
  revisionOf,
  samePlacement,
  SWARM,
  SWARM_KEYS,
  type SwarmKey,
  type SwarmSettings,
} from "./internal/Swarm.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import {
  isServiceAttemptName,
  matchesBase,
  MARKER_LABEL,
  markerLabel,
  readMarker,
  withMarker,
  withoutMarker,
  workloadMarker,
} from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Application";

/** A port Swarm publishes for the application. Its key is `published` with `protocol`. */
export interface ApplicationPortProps {
  /** The port on the server, 1 to 65535. One per protocol. */
  published: number;
  /** The port in the container, 1 to 65535. */
  target: number;
  /** Default `tcp`. */
  protocol?: "tcp" | "udp";
  /** Default `ingress`. */
  publishMode?: "ingress" | "host";
}

/**
 * A named Docker volume mounted whole on `mountPath`. The volume outlives
 * the mount and the application: destroy and dropping the key keep it.
 */
export interface ApplicationVolumeMountProps {
  type: "volume";
  /** An absolute, normalized path in the container, not `/`. */
  mountPath: string;
  /**
   * The Docker volume. Default `<appName>-<key>`. It cannot change for a
   * key: a new volume would be mounted empty in place of the old one.
   */
  volumeName?: string;
}

/**
 * A file Dokploy writes on the server and binds read-write on `mountPath`.
 * A change to the content deploys, so a process that reads the file only
 * at startup sees it too.
 */
export interface ApplicationFileMountProps {
  type: "file";
  /** An absolute, normalized path in the container, not `/`. */
  mountPath: string;
  /**
   * The file's content. `Redacted` keeps it out of the plan's display. The
   * attributes never hold it, but state stores the props as given, this
   * content included, in plain text, and Dokploy shows it in the dashboard.
   */
  content: string | Redacted.Redacted<string>;
}

export type ApplicationMountProps = ApplicationVolumeMountProps | ApplicationFileMountProps;

/** A mount this resource made and manages, without a file's content. */
export type ApplicationMount = ManagedMount;

/** Swarm resource limits. Each one omitted means no limit. */
export interface ApplicationResources {
  /** A whole number of bytes. */
  memoryLimitBytes?: number;
  /** A whole number of bytes. */
  memoryReservationBytes?: number;
  /** Cores, for example 0.5. Sent as NanoCPUs, so cores times 1e9 must be whole. */
  cpuLimit?: number;
  /** Cores, like `cpuLimit`. */
  cpuReservation?: number;
}

/** How long a rollout may take. Each is positive; `settle` is at most 5 minutes, the others 1 hour. */
export interface ApplicationRolloutProps {
  /** From the start of the wait for earlier deploys until this deploy's row is listed. Default 5 minutes. */
  queueTimeout?: Duration.Input;
  /** From this deploy's row until the new version runs and is stable. Default 10 minutes. */
  timeout?: Duration.Input;
  /** How long the new tasks must keep running unchanged. Default 10 seconds. */
  settle?: Duration.Input;
}

/**
 * How Dokploy builds a Git source. Each builder receives the application's
 * env; see `docs/reference/resources/application-sources.md` for how.
 */
export type ApplicationBuildProps =
  | {
      type: "dockerfile";
      /** The Dockerfile's path in the build path. Default `Dockerfile`. */
      dockerfile?: string;
      /** The build context. Default the Dockerfile's directory. */
      context?: string;
      /** The stage to build. Default the last one. */
      target?: string;
    }
  | {
      type: "nixpacks";
      /** A directory of the build to serve with nginx, as a static build serves it. */
      publishDirectory?: string;
    }
  | {
      type: "railpack";
      /** Default `0.15.4`. */
      version?: string;
    }
  | {
      type: "heroku";
      /** The `heroku/builder` tag. Default `24`. */
      version?: string;
    }
  | { type: "paketo" }
  | {
      type: "static";
      /** The directory to serve with nginx. Default the whole build path. */
      publishDirectory?: string;
      /** Serve `index.html` for every path that is no file. Default `false`. */
      spa?: boolean;
    };

/** What every source Dokploy clones and builds on its own server has. */
export interface ApplicationBuildSource {
  /** The branch, or tag, to clone. Every deploy builds its newest commit. */
  branch: string;
  /** The directory in the repository to build. Default `/`. */
  buildPath?: string;
  /** Clone submodules too. Default `false`. */
  submodules?: boolean;
  build: ApplicationBuildProps;
  /**
   * Opaque. Changing it deploys again with nothing else changed, which
   * builds the branch's newest commit.
   */
  revision?: string;
  /**
   * Push the built image to a registry made in the dashboard, such as
   * `{ registryId: Dokploy.Registry.lookup({ registryId }).registryId }`.
   * The service then runs the pushed image.
   */
  push?: { registryId: string };
}

/** A Git repository Dokploy clones by URL. */
export interface ApplicationGitSource extends ApplicationBuildSource {
  type: "git";
  /**
   * Without `sshKeyId`, an `https` URL with no user info, query or
   * fragment: credentials never belong in it. With it,
   * `ssh://user@host[:port]/path` or `user@host:path`.
   */
  url: string;
  /**
   * The SSH key Dokploy clones with, such as `key.sshKeyId` of a
   * `Dokploy.SshKey`. Dokploy writes every key to the same file for each
   * clone, so the `buildsConcurrency` web server setting must be 1.
   */
  sshKeyId?: string;
}

/** A repository of a `Dokploy.GiteaConnection`. */
export interface ApplicationGiteaSource extends ApplicationBuildSource {
  type: "gitea";
  giteaId: string;
  owner: string;
  repository: string;
}

/** A project of a `Dokploy.GitLabConnection` whose OAuth step is done. */
export interface ApplicationGitLabSource extends ApplicationBuildSource {
  type: "gitlab";
  gitlabId: string;
  /** GitLab's numeric project id. */
  projectId: number;
  /** The project's full path, such as `group/project`. */
  pathNamespace: string;
  owner: string;
  repository: string;
}

/** A repository of a GitHub App connection, from `Dokploy.GitHubConnection.lookup`. */
export interface ApplicationGitHubSource extends ApplicationBuildSource {
  type: "github";
  githubId: string;
  owner: string;
  repository: string;
}

/** A Docker image, optionally pulled with the application's own credentials. */
export interface ApplicationDockerSource {
  type: "docker";
  /** `managed`, the default: this resource writes the image and deploys it. */
  deployment?: "managed";
  image: string;
  /**
   * Credentials for a private image. Dokploy logs the whole server in to
   * `registryUrl` before it pulls, so the image's host must be
   * `registryUrl`, and the login stays for every application there.
   */
  credentials?: {
    /** A host or `host:port`, without a scheme. */
    registryUrl: string;
    username: string;
    password: Redacted.Redacted<string>;
  };
}

/**
 * A Docker image that CI writes and deploys. This resource manages the
 * rest of the application, but never writes its image or starts a rollout.
 * CI must deploy configuration changes, twice for a published port move.
 * The stored image must belong to `repository` or be unset before CI's
 * first deploy. Otherwise the provider refuses the next write with
 * `ApplicationImageOutsideRepository`.
 */
export interface ApplicationExternalDockerSource {
  type: "docker";
  deployment: "external";
  /**
   * The repository CI deploys from, such as `ghcr.io/acme/web`, with no
   * tag or digest: CI picks those.
   */
  repository: string;
  /** Pull credentials for a private repository, as {@link ApplicationDockerSource} takes them. */
  credentials?: ApplicationDockerSource["credentials"];
}

/** A Docker image, or a repository Dokploy builds. */
export type ApplicationSourceProps =
  | ApplicationDockerSource
  | ApplicationExternalDockerSource
  | ApplicationGitSource
  | ApplicationGiteaSource
  | ApplicationGitLabSource
  | ApplicationGitHubSource;

/** Swarm's health check of each task. Durations are sent as whole nanoseconds. */
export interface ApplicationHealthCheck {
  /** `["CMD", ...words]`, `["CMD-SHELL", command]` or `["NONE"]`. */
  test: readonly ["CMD", ...string[]] | readonly ["CMD-SHELL", string] | readonly ["NONE"];
  interval?: Duration.Input;
  timeout?: Duration.Input;
  startPeriod?: Duration.Input;
  retries?: number;
}

/** When Swarm restarts a task that stopped. */
export interface ApplicationRestartPolicy {
  condition?: "none" | "on-failure" | "any";
  delay?: Duration.Input;
  /** 0 means no limit. */
  maxAttempts?: number;
  window?: Duration.Input;
}

/** How Swarm replaces tasks when the service changes. */
export interface ApplicationUpdateConfig {
  /** Tasks replaced at a time; 0 means all at once. */
  parallelism: number;
  order: "stop-first" | "start-first";
  delay?: Duration.Input;
  failureAction?: "pause" | "continue" | "rollback";
  monitor?: Duration.Input;
  /** From 0 to 1. */
  maxFailureRatio?: number;
}

/** How Swarm rolls a failed update back. */
export interface ApplicationRollbackConfig extends Omit<ApplicationUpdateConfig, "failureAction"> {
  failureAction?: "pause" | "continue";
}

/** Which nodes Swarm may run the tasks on. */
export interface ApplicationPlacement {
  /** Such as `node.role==manager`. */
  constraints?: ReadonlyArray<string>;
  /** Spread the tasks over the values of a node label, such as `node.labels.zone`. */
  preferences?: ReadonlyArray<{ spread: string }>;
  /** Tasks per node; 0 means no limit. */
  maxReplicas?: number;
  platforms?: ReadonlyArray<{ architecture: string; os: string }>;
}

export interface ApplicationProps {
  /**
   * The environment the application belongs to. It cannot change: an
   * application never moves to another environment, so a deploy that would
   * move it fails the plan with `ApplicationReplacementRefused`.
   */
  environmentId: string;
  /**
   * The remote server the application runs on, such as `server.serverId`
   * of a `Dokploy.Server`. Omitted means the Dokploy host. It cannot
   * change: Dokploy moves no application between servers through its API,
   * so a deploy that would move it fails the plan with
   * `ApplicationReplacementRefused`. A Git source builds on that server.
   */
  serverId?: string;
  /** Display name. Defaults to the generated `appName` base. Changing it does not restart the app. */
  name?: string;
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The id of an existing application to adopt. Needs `adopt(true)`. The
   * first deploy only writes the ownership label; later deploys apply the
   * other props. Cannot change once deployed.
   */
  applicationId?: string;
  /**
   * A Docker image, with pull credentials for a private one, or a
   * repository Dokploy builds: by Git URL, over SSH with a key, or through
   * a Gitea, GitLab or GitHub connection. A change of source clears the
   * ids and credentials the old one set. With `deployment: "external"`,
   * CI writes and deploys the image, and this resource never does.
   */
  source: ApplicationSourceProps;
  /**
   * Whether a Dockerfile build writes the env to a `.env` file next to the
   * Dockerfile, where `COPY . .` puts it in the image. For an application
   * this resource creates, omitted means `false`; for an adopted one, the
   * live value stays. A static build, and Nixpacks with `publishDirectory`,
   * need it `false`. Changing it on a Docker image restarts nothing.
   */
  envFile?: boolean;
  /**
   * The application's env variables. Omitted leaves the live env alone;
   * given, it replaces the whole env. `${{...}}` references are refused.
   */
  env?: EnvMap;
  /**
   * The entrypoint, one word per element. Dokploy splits the stored command
   * on spaces, so no word may be empty or hold whitespace. Omitted means the
   * image's own.
   */
  command?: ReadonlyArray<string>;
  /** The arguments. Omitted means the image's own. */
  args?: ReadonlyArray<string>;
  /** Default 1. At least 1: replicated mode only. */
  replicas?: number;
  resources?: ApplicationResources;
  /**
   * The published ports this resource manages. Omitted leaves the live
   * ports alone. Given, the listed ports are made or updated and the ports
   * this resource made that are no longer listed are deleted. A live port
   * this resource did not make is never changed, and one on a key the props
   * list fails with `PortConflict`, as does one on a key an interrupted
   * deploy was writing, listed or not.
   */
  ports?: ReadonlyArray<ApplicationPortProps>;
  /**
   * The named volumes and files this resource mounts, by a stable key of
   * lowercase letters, digits and dashes. Omitted leaves the live mounts
   * alone. Given, the listed mounts are made or updated and the ones this
   * resource made that are no longer listed are deleted; their volumes
   * stay. A mount this resource did not make is never changed, and one on a
   * declared path, volume or file fails with `ApplicationMountConflict`.
   * Bind mounts of host paths are not supported. Mounts need a Swarm of one
   * node, where the volumes and files are, also while state still records
   * mounts the props omit. A gone application with volume mounts is never
   * replaced (`ApplicationReplacementRefused`).
   */
  mounts?: Readonly<Record<string, ApplicationMountProps>>;
  /**
   * Each Swarm setting below is written whole. Omitted leaves the live
   * setting alone; `null` puts back Dokploy's default. A change deploys.
   */
  healthCheck?: ApplicationHealthCheck | null;
  restartPolicy?: ApplicationRestartPolicy | null;
  updateConfig?: ApplicationUpdateConfig | null;
  rollbackConfig?: ApplicationRollbackConfig | null;
  /**
   * Dokploy's default pins an application with mounts to a manager, so an
   * application with mounts refuses a deploy that would run it under
   * another placement than its service has, from the props or saved in
   * Dokploy and not yet deployed.
   */
  placement?: ApplicationPlacement | null;
  /** How long Swarm waits for a task to stop before it kills it. Default 10 seconds. */
  stopGracePeriod?: Duration.Input | null;
  /**
   * The Swarm labels this resource manages, on the containers. Omitted
   * leaves every label alone; given, the listed labels are set and the ones
   * this resource set that are no longer listed are removed. A change
   * deploys. A label this resource did not set is never changed, and one on
   * a listed key fails with `ApplicationLabelConflict`. Keys starting
   * `traefik.`, `dokploy.` or `com.docker.`, and `run.alchemy.owner`, are
   * refused.
   */
  labels?: Readonly<Record<string, string>>;
  /** Deadlines of the rollout. They are not part of what is deployed. */
  rollout?: ApplicationRolloutProps;
}

/** A port row this resource made and manages. */
export interface ApplicationPort {
  readonly portId: string;
  readonly published: number;
  readonly target: number;
  readonly protocol: "tcp" | "udp";
  readonly publishMode: "ingress" | "host";
}

/** Swarm limits as Dokploy stores them: decimal bytes and NanoCPUs, or `null`. */
export interface ApplicationLimits {
  readonly memoryLimit: string | null;
  readonly memoryReservation: string | null;
  readonly cpuLimit: string | null;
  readonly cpuReservation: string | null;
}

/**
 * What the last successful rollout deployed, one component per input. A
 * component changes only when what it stands for does, so leaving `env` or
 * `ports` out keeps its last value and restarts nothing.
 */
export interface RolloutFingerprint {
  readonly image: string;
  /** One a claim found with another value than the props is only its revision. */
  readonly command: string | null | UndeclaredValue;
  readonly args: ReadonlyArray<string> | null | UndeclaredValue;
  readonly replicas: number;
  readonly resources: ApplicationLimits;
  /** An opaque revision of the env, or `unmanaged`. */
  readonly env: string;
  /** The managed ports, as sorted `published:target/protocol/mode`. */
  readonly ports: ReadonlyArray<string>;
  /** The managed mounts, as sorted `key=type:source:mountPath`; absent for none. */
  readonly mounts?: ReadonlyArray<string>;
  /** What a Git source built, absent for a Docker image. */
  readonly source?: GitRollout;
  /**
   * An opaque revision of each Swarm setting the props managed, and of the
   * managed labels: the SHA-256 of its canonical JSON in Dokploy's form.
   * Absent while they manage none.
   */
  readonly swarm?: Readonly<Record<string, string>>;
}

/**
 * A live value that is not the declared one, as the SHA-256 of its
 * canonical JSON. It may hold a secret, such as a token in a health check
 * set in the dashboard, so state never records the value itself.
 */
export interface UndeclaredValue {
  readonly revision: string;
}

/**
 * The Swarm settings the props manage, as the application row holds them,
 * in Docker's spelling; `null` is Dokploy's default. One the row holds
 * with another value than the props is only its revision.
 */
export type ApplicationSwarm = {
  readonly [K in SwarmKey]?: SwarmSettings[K] | UndeclaredValue;
};

export interface ApplicationAttributes {
  applicationId: string;
  /** Dokploy's name for the Swarm service: the generated base plus six characters. */
  appName: string;
  name: string;
  description: string | null;
  environmentId: string;
  projectId: string;
  /** The remote server the application runs on. Absent for one on the Dokploy host. */
  serverId?: string;
  /**
   * The id of the server's one Swarm node, as a deploy last found it. Absent
   * for an application on the Dokploy host.
   */
  nodeId?: string;
  /** The image the application row holds; see `external`. */
  image: string | null;
  /**
   * Present while CI deploys the image: the repository its image must come
   * from. `image` then holds the row's image only when it is one of that
   * repository, and `rollout`, `deploymentId` and `serviceId` are absent.
   */
  external?: {
    readonly repository: string;
    /** A webhook still needs disabling, for example after marker-only adoption. */
    readonly autoDeploy?: true;
    /** A pull password may have changed during an unfinished update. */
    readonly credentialsPending?: true;
  };
  /** The source the application row holds. */
  source: ApplicationSource;
  /** Whether a Dockerfile build writes the env to a `.env` file. */
  envFile: boolean;
  /**
   * The command and args the application row holds; one with another value
   * than the props, or read without props, is only its revision.
   */
  command: string | null | UndeclaredValue;
  args: ReadonlyArray<string> | null | UndeclaredValue;
  replicas: number;
  resources: ApplicationLimits;
  /**
   * The Swarm settings the props manage, as the application row holds
   * them. The others may hold secrets, so state never records them.
   */
  swarm: ApplicationSwarm;
  /**
   * The labels in `labelKeys`, as the application row holds them; one with
   * another value than the props is only its revision. The others are
   * never recorded.
   */
  labels: Readonly<Record<string, string | UndeclaredValue>>;
  /**
   * The label keys this resource manages: the ones a read showed it set,
   * including those a reconcile part way through removes.
   */
  labelKeys?: ReadonlyArray<string>;
  /**
   * Listed label keys a reconcile was about to set, until a read shows the
   * row carries them. They are not managed: one the row does not hold is
   * dropped, and one it holds may be someone else's, so it is never
   * changed or removed.
   */
  labelsPending?: ReadonlyArray<string>;
  /**
   * Managed label keys a reconcile removed, until a rollout shows the
   * containers without them.
   */
  labelsUnsettled?: ReadonlyArray<string>;
  /**
   * An opaque, random revision of the env, present while `env` is managed
   * and applied. It changes whenever the env value does. It is not derived
   * from the values.
   */
  envRevision?: string;
  /** The port rows this resource made and manages. */
  ports: ReadonlyArray<ApplicationPort>;
  /** The mount rows this resource made and manages. A file's content is never in the attributes. */
  mounts?: ReadonlyArray<ApplicationMount>;
  /**
   * Mount paths a reconcile that writes mounts is still settling: a mount
   * it creates until state records its row, and a path it removes or moves
   * away from until its rollout succeeds. While a path is here, a live
   * mount state does not record on it fails the next deploy with
   * `ApplicationMountConflict`, and the rollout checks that the service
   * mounts nothing there unless the props list it.
   */
  mountsUnsettled?: ReadonlyArray<string>;
  /**
   * Named volumes a deploy of an unfinished reconcile verified the service
   * mounts, recorded as soon as its rollout succeeds. Until a reconcile
   * finishes, a deploy that finds the service gone requires each one it
   * mounts again to be listed, as it does those of `rollout`.
   */
  volumesVerified?: ReadonlyArray<string>;
  /**
   * Named volumes of managed mounts that an earlier rollout mounted and the
   * last one did not, as when a rollout that omits mounts finds a managed
   * row gone. Until the props drop the key, a deploy that mounts one again
   * on a service that does not mount it, or that is gone, requires it to be
   * listed.
   */
  volumesDetached?: ReadonlyArray<string>;
  /** What the last successful rollout deployed. */
  rollout?: RolloutFingerprint;
  /** The deployment row of the last successful rollout. */
  deploymentId?: string;
  /**
   * The commit the last successful rollout of a Git source checked out,
   * when Dokploy recorded it on the deployment by then.
   */
  commit?: string;
  /**
   * The full id of the Swarm service the last successful rollout ran on.
   * Only a hint for finding the service: it is checked every time.
   */
  serviceId?: string;
  /**
   * Set while a reconcile that deploys is part way through. The next
   * deploy then deploys and verifies again, even when nothing else changed.
   */
  rolloutPending?: boolean;
  /**
   * Set from the create until the first deploy is sent: this resource made
   * the application and has deployed nothing, so an application whose name
   * and tasks show no Swarm service has none.
   */
  neverDeployed?: true;
  /**
   * Set from a reconcile that moves published ports until both of its
   * deploys succeed. The next deploy then deploys twice, even when the
   * port rows already match.
   */
  portsPending?: boolean;
  /**
   * Keys, as `published/protocol`, that a reconcile that deploys is still
   * settling: a port it creates until state records its row, and a managed
   * port it removes until its rollout succeeds. While a key is here, a live
   * port state does not record on it fails the next deploy with
   * `PortConflict`, and the rollout checks that the service does not
   * publish it unless the props list it.
   */
  portsUnsettled?: ReadonlyArray<string>;
  /**
   * The exact ownership label value. Destroy and every write go ahead only
   * while the label still has it.
   */
  markerValue?: string;
  /**
   * The ids and credentials of the sources this resource wrote and has
   * not yet seen replaced: a deploy accepts a row still holding them, and
   * clears them when the source changes.
   */
  sourceRefs?: ReadonlyArray<SourceRefs>;
  /** The Dokploy instance and organization the application lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing application rather than creating it. */
  adopted: boolean;
  /**
   * Whether the claim is complete. An application found for adoption is
   * only a candidate until its first deploy writes the label. Destroy
   * keeps a candidate and removes only a label its interrupted claim wrote.
   */
  claimed: boolean;
}

/** Find an application this stack does not manage, by id. */
export type ApplicationLookup = { readonly applicationId: string };

export type Application = Resource<
  "Dokploy.Application",
  ApplicationProps,
  ApplicationAttributes,
  never,
  Providers,
  ApplicationLookup
>;

/**
 * A Dokploy application that runs a public Docker image as a Swarm service,
 * with the published ports it manages.
 *
 * A deploy writes the config, then the ports, then deploys and waits until
 * Swarm runs the new version and it stays up: a failure is a typed
 * `DeploymentFailed`, `DeploymentAmbiguous`, `DeploymentTimedOut` or
 * `DeploymentLost`, and the next deploy deploys again. It deploys only when
 * an input of the rollout changed since the last successful one, when it
 * had to rewrite one, or when the last deploy did not finish. A change to
 * the published ports deploys twice, because Swarm's ingress serves a moved
 * port only after a second update.
 *
 * Ownership is a Swarm label, `run.alchemy.owner`, that names the stack,
 * stage, logical id and the application's own id. After a create
 * interrupted before its state was saved, the application is found again
 * by its generated `appName`, which ends in this resource's instance id.
 *
 * Destroy deletes an application this stack created, with its ports,
 * domains and Swarm service, only while the label still has the value
 * state recorded. An adopted application is kept: destroy removes only the
 * label. An application never moves to another environment, and one that
 * was adopted or is declared by `applicationId` is never replaced.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const web = yield* Dokploy.Application("Web", {
 *   environmentId: project.defaultEnvironmentId,
 *   source: { type: "docker", image: "traefik/whoami:v1.10" },
 *   env: { WHOAMI_NAME: "web" },
 *   ports: [{ published: 8080, target: 80 }],
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a pull password that is not `Redacted`,
 * a registry URL that is not a host, or a Git URL with a password, query
 * or fragment makes it die with `ApplicationInvalidProps` before the plan
 * can print or record it.
 */
export const Application = guardDeclaration(Resource<Application>(TYPE), (props) =>
  checkSecrets(props),
);

/** More than one application could be this resource, so none is claimed. */
export class ApplicationOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.ApplicationOwnershipAmbiguous",
)<{
  readonly applicationIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy applications could belong to this resource: ${this.applicationIds.join(", ")}. Remove the extra ones or adopt one by id.`;
  }
}

/** The application's label names another stack, stage or logical id. */
export class ApplicationOwnedElsewhere extends Data.TaggedError(
  "Dokploy.ApplicationOwnedElsewhere",
)<{
  readonly applicationId: string;
  /** The other owner, as `<stack>/<stage>/<logical id>`. */
  readonly owner: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} is managed by ${this.owner}, so nothing was changed. Remove it from that stack before declaring it here.`;
  }
}

/** The ownership label no longer has the value state recorded. Nothing was changed. */
export class ApplicationOwnershipChanged extends Data.TaggedError(
  "Dokploy.ApplicationOwnershipChanged",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `The run.alchemy.owner label of Dokploy application ${this.applicationId} no longer proves it is this resource's, so nothing was changed. Check its Swarm labels in the dashboard.`;
  }
}

/** The application belongs to another environment than the one declared. */
export class ApplicationNotInEnvironment extends Data.TaggedError(
  "Dokploy.ApplicationNotInEnvironment",
)<{
  readonly applicationId: string;
  readonly environmentId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} does not belong to environment ${this.environmentId}.`;
  }
}

/** The application belongs to another organization than the target's. */
export class ApplicationNotInOrganization extends Data.TaggedError(
  "Dokploy.ApplicationNotInOrganization",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} belongs to another organization.`;
  }
}

/** Adopting with the given env would drop keys the live env has. It names the keys, never the values. */
export class ApplicationAdoptionWouldDropEnvKeys extends Data.TaggedError(
  "Dokploy.ApplicationAdoptionWouldDropEnvKeys",
)<{
  readonly applicationId: string;
  readonly keys: ReadonlyArray<string>;
}> {
  override get message() {
    return `The env of Dokploy application ${this.applicationId} has keys the props lack: ${this.keys.join(", ")}. Add them to the props or remove them in Dokploy first.`;
  }
}

/** An adoption by id never completed, and the declaration no longer names the application. */
export class ApplicationAdoptionWithdrawn extends Data.TaggedError(
  "Dokploy.ApplicationAdoptionWithdrawn",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Adopting Dokploy application ${this.applicationId} never completed, and the declaration no longer names it by applicationId, so it was not claimed. To finish the adoption, set applicationId to ${this.applicationId} again with adopt(true). Otherwise remove the resource from the stack and deploy, which leaves the application alone.`;
  }
}

/** The `applicationId` prop changed after the application was deployed. */
export class ApplicationIdChanged extends Data.TaggedError("Dokploy.ApplicationIdChanged")<{
  readonly from: string;
  readonly to: string;
}> {
  override get message() {
    return `This resource manages Dokploy application ${this.from}; it cannot switch to ${this.to}. Declare the other application under a new logical id.`;
  }
}

/**
 * The deploy would replace the application, which this resource never
 * does here: its `environmentId` changed or is not known yet
 * (`environment`), or its `serverId` did (`server`), which no
 * application allows, or it was adopted or is declared by `applicationId`
 * and no longer exists (`gone`). Or it no longer exists and state records
 * a volume mount, a deploy that did not finish may have made one, or the
 * props declare one (`gone-with-volumes`), or the props' mounts are not
 * known yet (`gone-mounts-unknown`): a new application gets a new
 * `appName`, so it could mount new, empty volumes in place of the data.
 * Nothing was changed.
 */
export class ApplicationReplacementRefused extends Data.TaggedError(
  "Dokploy.ApplicationReplacementRefused",
)<{
  readonly applicationId: string;
  readonly reason: "environment" | "server" | "gone" | "gone-with-volumes" | "gone-mounts-unknown";
}> {
  override get message() {
    if (this.reason === "gone") {
      return `Dokploy application ${this.applicationId} no longer exists. It was adopted or is declared by applicationId, so it is never replaced, and nothing was changed. Make the change by hand in Dokploy, or set the props back.`;
    }
    if (this.reason === "gone-with-volumes" || this.reason === "gone-mounts-unknown") {
      const why =
        this.reason === "gone-with-volumes"
          ? "it mounted named volumes, a deploy that did not finish may have made some, or the props declare some"
          : "its mounts are known only once the deploy runs, so they may declare named volumes";
      return `Dokploy application ${this.applicationId} no longer exists, and ${why}. A new application would get a new appName and could mount new, empty volumes while the old ones stay, so it was not made again, and nothing was changed. Remove the resource from the stack, or move the data and declare it under a new logical id.`;
    }
    return this.reason === "environment"
      ? `Dokploy application ${this.applicationId} would move to another environment, and an application never moves, so nothing was changed. Set environmentId back. To run it in the other environment, declare a new application there under another logical id, deploy, then remove this one.`
      : `Dokploy application ${this.applicationId} would move to another server, and an application never moves, so nothing was changed. Set serverId back. To run it on the other server, declare a new application there under another logical id, deploy, then remove this one.`;
  }
}

/**
 * The application runs on another server than the one declared or
 * recorded, or on the Dokploy host instead of a server, or the reverse.
 * Nothing was changed.
 */
export class ApplicationNotOnServer extends Data.TaggedError("Dokploy.ApplicationNotOnServer")<{
  readonly applicationId: string;
  /** The server declared or recorded, or `null` for the Dokploy host. */
  readonly serverId: string | null;
  /** The server the row names, or `null` for the Dokploy host. */
  readonly live: string | null;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy host" : `server ${serverId}`;
    return `Dokploy application ${this.applicationId} runs on ${place(this.live)}, not on ${place(this.serverId)}, so nothing was changed.`;
  }
}

/**
 * An application on a remote server has the name of an interrupted create
 * of this resource, but state records no create sent to that server with
 * the Swarm node checked for it, so this provider cannot tell the machine
 * it runs on from another that took the server's address. Nothing was
 * changed.
 */
export class ApplicationCreateUnrecorded extends Data.TaggedError(
  "Dokploy.ApplicationCreateUnrecorded",
)<{
  readonly applicationId: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} on server ${this.serverId} has the name of an interrupted create of this resource, but state records no create sent to that server with the Swarm node checked for it. Nothing was changed. Check the application in Dokploy, delete it there if it is this resource's, then run the deploy or destroy again.`;
  }
}

/**
 * A create on a remote server where state cannot record the server and
 * the Swarm node checked for it before it is sent, as in drift repair,
 * whose row is not in flight: a create whose answer is lost could not be
 * recovered on that machine alone. Nothing was created.
 */
export class ApplicationRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.ApplicationRepairNeedsDeploy",
)<{
  readonly serverId: string;
}> {
  override get message() {
    return `Drift repair does not create a Dokploy application on server ${this.serverId}: state cannot record the server and its Swarm node before the create is sent. Nothing was created. Run a deploy, which records them first.`;
  }
}

/**
 * State records the application on a remote server with one Swarm node,
 * and the server now reports another, so its address may reach another
 * machine while the application still runs on the old one. It is not
 * created again there. Nothing was created.
 */
export class ApplicationNodeChanged extends Data.TaggedError("Dokploy.ApplicationNodeChanged")<{
  /** The application state records. */
  readonly applicationId: string;
  readonly serverId: string;
  /** The node state records for the application. */
  readonly recordedNodeId: string;
  /** The node the server reports now. */
  readonly nodeId: string;
}> {
  override get message() {
    return `State records Dokploy application ${this.applicationId} on server ${this.serverId} with Swarm node ${this.recordedNodeId}, but the server now reports node ${this.nodeId}, so the application was not created again: the server's address may now reach another machine, and the old one may still run it. Nothing was created. Check the machine that ran node ${this.recordedNodeId} and remove the application there if it still runs, then run an ordinary deploy, not a drift repair.`;
  }
}

/** A live setting makes Dokploy ignore a prop this resource manages. Nothing was written. */
export class ApplicationLiveSettingOverridesProps extends Data.TaggedError(
  "Dokploy.ApplicationLiveSettingOverridesProps",
)<{
  readonly applicationId: string;
  readonly field: "modeSwarm";
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} has ${this.field} set, so Dokploy would ignore the replicas prop. Clear ${this.field} in the dashboard first. Nothing was written.`;
  }
}

/** The live application uses something this provider does not manage. Nothing was written. */
export class ApplicationUnsupported extends Data.TaggedError("Dokploy.ApplicationUnsupported")<{
  readonly applicationId: string;
  readonly field:
    | "sourceType"
    | "modeSwarm"
    | "endpointSpecSwarm"
    | "registry"
    | "customGitUrl"
    | "customGitSSHKeyId"
    | "gitConnection"
    | "buildServerId"
    | "createEnvFile"
    | "patches"
    | "placement"
    | "mounts";
}> {
  override get message() {
    const what = {
      sourceType: "is not built from a source the props declare",
      modeSwarm: "is not in replicated mode",
      endpointSpecSwarm: "sets endpointSpecSwarm, which overrides its ports",
      registry: "uses registry credentials or a registry the props do not declare",
      customGitUrl:
        "has a Git URL that is neither https with a host and no user info, query or fragment, nor an SSH URL with no password",
      customGitSSHKeyId: "clones with an SSH key the props do not declare",
      gitConnection: "names a Git connection the props do not declare",
      buildServerId:
        "builds on a separate build server, which pushes the image through a registry and keeps the build log where Dokploy's log read does not look",
      createEnvFile:
        "writes its env to a .env file in a build that publishes the checkout (set envFile to false)",
      patches: "has enabled patches, which change the checkout before the build",
      placement:
        "has mounts, whose data stays on the node that holds it, and the next deploy would run its tasks under another placement than the service has, from the props or saved in Dokploy",
      mounts:
        "has mounts this resource manages, whose volumes only its own deploys check, and its source says CI deploys the image (remove them with mounts: {} under a managed source first)",
    }[this.field];
    return `Dokploy application ${this.applicationId} ${what}, which this provider does not support, so nothing was written.`;
  }
}

/**
 * The application row holds an image outside the repository its source
 * says CI deploys from. The image is never quoted or recorded, and
 * nothing was written.
 */
export class ApplicationImageOutsideRepository extends Data.TaggedError(
  "Dokploy.ApplicationImageOutsideRepository",
)<{
  readonly applicationId: string;
  /** The declared repository. */
  readonly repository: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} has an image outside ${this.repository}. Set an image from that repository in CI or change source.repository, then try again.`;
  }
}

/**
 * A Git source with an SSH key clones with a key file Dokploy shares
 * between all clones, so it needs builds to run one at a time: the
 * `buildsConcurrency` web server setting must read 1. Nothing was written.
 */
export class ApplicationSshBuildsConcurrency extends Data.TaggedError(
  "Dokploy.ApplicationSshBuildsConcurrency",
)<{
  /** `undefined` for an application this resource has not created yet. */
  readonly applicationId: string | undefined;
  /** The setting's value, or `undefined` when it could not be read. */
  readonly buildsConcurrency: number | undefined;
  /** The remote server the application builds on, whose own setting counts; absent for the Dokploy host. */
  readonly serverId?: string;
}> {
  override get message() {
    const found =
      this.buildsConcurrency === undefined ? "could not be read" : `is ${this.buildsConcurrency}`;
    const application =
      this.applicationId === undefined
        ? "The Dokploy application"
        : `Dokploy application ${this.applicationId}`;
    const setting =
      this.serverId === undefined
        ? "the buildsConcurrency web server setting"
        : `the buildsConcurrency setting of server ${this.serverId}`;
    return `${application} clones with an SSH key, which Dokploy writes to the same file for every clone, so builds must run one at a time: ${setting} must be 1. It ${found}, so nothing was written.`;
  }
}

/** A connection a source names cannot clone yet. Nothing was written. */
export class ApplicationConnectionNotConfigured extends Data.TaggedError(
  "Dokploy.ApplicationConnectionNotConfigured",
)<{
  readonly provider: "gitlab" | "github";
  /** The typed id: `gitlabId` or `githubId`. */
  readonly id: string;
}> {
  override get message() {
    const missing =
      this.provider === "gitlab"
        ? "holds no OAuth tokens yet; complete its OAuth step in the dashboard"
        : "lacks its GitHub App's private key, app id or installation id";
    return `The ${this.provider} connection ${this.id} ${missing}, so nothing was written.`;
  }
}

/** Why a credential is not sent from a remote server. */
export type RemoteCredentialRefusal = "internal-url" | "not-https" | "host-relative";

/**
 * A Git connection or push registry whose credential Dokploy would send
 * from a remote server to an address that may reach another listener
 * there, or in clear. Nothing was written.
 */
export class ApplicationRemoteCredentialRefused extends Data.TaggedError(
  "Dokploy.ApplicationRemoteCredentialRefused",
)<{
  /** `undefined` for an application this resource has not created yet. */
  readonly applicationId: string | undefined;
  readonly serverId: string;
  readonly source: "gitea" | "gitlab" | "registry";
  /** The connection's typed id (`giteaId` or `gitlabId`), or the `registryId`. */
  readonly id: string;
  readonly reason: RemoteCredentialRefusal;
}> {
  override get message() {
    const application =
      this.applicationId === undefined
        ? "The Dokploy application"
        : `Dokploy application ${this.applicationId}`;
    const what =
      this.source === "registry"
        ? `push registry ${this.id}`
        : `${this.source} connection ${this.id}`;
    const why: Record<RemoteCredentialRefusal, string> = {
      "internal-url": `the ${what} has an internal URL, which Dokploy clones from on the server too, where it may reach another listener than from the Dokploy server`,
      "not-https": `the ${what} has a URL that is not https, so the server would send its token unencrypted`,
      "host-relative": `the ${what} names a host that is loopback, a private or link-local address, a single-label or local name, or no host at all, which may reach another listener from the server than from the Dokploy server`,
    };
    const fix =
      this.source === "registry"
        ? "Use a registry with a public host name"
        : "Clear its internal URL and give it an https URL with a public host name";
    return `${application} on server ${this.serverId} would send a credential from that server, but ${why[this.reason]}. Nothing was written. ${fix}, or leave serverId out.`;
  }
}

/**
 * A Git build leaves its image only on the node that built it, so a Git
 * source needs a Swarm of exactly one node. Nothing was written.
 */
export class ApplicationSingleNodeRequired extends Data.TaggedError(
  "Dokploy.ApplicationSingleNodeRequired",
)<{
  /** `undefined` for an application this resource has not created yet. */
  readonly applicationId: string | undefined;
  /** How many nodes Swarm lists, or `undefined` when the list could not be read. */
  readonly nodes: number | undefined;
}> {
  override get message() {
    const found =
      this.nodes === undefined
        ? "The Swarm node list could not be read"
        : `Swarm lists ${this.nodes} nodes`;
    const [application, withheld] =
      this.applicationId === undefined
        ? ["The Dokploy application", "it was not created"]
        : [`Dokploy application ${this.applicationId}`, "nothing was written"];
    return `${application} builds from Git, and its image stays on the node that built it, so it deploys only to a Swarm of exactly one node. ${found}, so ${withheld}.`;
  }
}

/**
 * A named volume and a managed file stay on the node that holds them, so
 * an application with mounts deploys only to a Swarm of exactly one node:
 * on another node its tasks would get an empty volume or no file. Nothing
 * was written.
 */
export class ApplicationMountsNeedSingleNode extends Data.TaggedError(
  "Dokploy.ApplicationMountsNeedSingleNode",
)<{
  readonly applicationId: string;
  /** How many nodes Swarm lists, or `undefined` when the list could not be read. */
  readonly nodes: number | undefined;
}> {
  override get message() {
    const found =
      this.nodes === undefined
        ? "The Swarm node list could not be read"
        : `Swarm lists ${this.nodes} nodes`;
    return `Dokploy application ${this.applicationId} declares mounts, whose volumes and files stay on the node that holds them, so it deploys only to a Swarm of exactly one node. ${found}, so nothing was written.`;
  }
}

/**
 * The application's Swarm service is gone, and Docker on its placement
 * does not show a named volume that its last rollout mounted and the next
 * deploy would mount again, or the volume listing could not be read.
 * Docker would make a missing volume again, empty, so nothing was written.
 */
export class ApplicationMountVolumeMissing extends Data.TaggedError(
  "Dokploy.ApplicationMountVolumeMissing",
)<{
  readonly applicationId: string;
  readonly key: string;
  readonly volumeName: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} has no Swarm service, and Docker on its node does not show volume ${this.volumeName} of mount ${this.key}, which its last deploy mounted, or the volume list could not be read. A deploy would mount a new, empty volume in its place, so nothing was written. Restore the volume, or declare the mount under a new key, and deploy again.`;
  }
}

/**
 * The file Dokploy wrote for a managed file mount does not hold the
 * declared content when read back from the server. The next deploy writes
 * it again.
 */
export class ApplicationMountContentUnverified extends Data.TaggedError(
  "Dokploy.ApplicationMountContentUnverified",
)<{
  readonly applicationId: string;
  readonly key: string;
  readonly mountId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} was sent the content of file mount ${this.key} (row ${this.mountId}), but the file on the server does not hold it. Deploy again; if it persists, check the server's disk and the file in the dashboard.`;
  }
}

/**
 * The source, the build settings or the env-file setting of the
 * application no longer is what this deploy wrote, or a patch was
 * enabled. The next deploy writes them again and deploys.
 */
export class ApplicationSourceChanged extends Data.TaggedError("Dokploy.ApplicationSourceChanged")<{
  readonly applicationId: string;
  /** `send` when the deploy was not sent, `success` when it ran but may have built something else. */
  readonly at: "send" | "success";
}> {
  override get message() {
    const tail =
      this.at === "send"
        ? "so the deploy was not sent"
        : "while the deploy ran, so what runs may be built from something else";
    return `The source, build settings, env-file setting or patches of Dokploy application ${this.applicationId} changed after this deploy wrote them, ${tail}. The next deploy writes them again and deploys.`;
  }
}

/**
 * A live label on a key the props list was not set by this resource, so it
 * is not taken over, even with the same value; or one on a key an
 * interrupted reconcile was about to set, which the props now change or
 * drop. Nothing was written.
 */
export class ApplicationLabelConflict extends Data.TaggedError("Dokploy.ApplicationLabelConflict")<{
  readonly applicationId: string;
  readonly key: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} has a Swarm label ${this.key} this resource did not set, or cannot show it set, so it was not changed and nothing was written. Remove the label in the dashboard, or, when the props list it, drop it from them.`;
  }
}

/** Another resource in this stack records the application, so it was not adopted. Nothing was changed. */
export class ApplicationManagedElsewhere extends Data.TaggedError(
  "Dokploy.ApplicationManagedElsewhere",
)<{
  readonly applicationId: string;
  /** The fqn of the resource that records it. */
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} is already managed by ${this.fqn} in this stack, so it was not adopted and nothing was changed. Keep it declared as ${this.fqn}.`;
  }
}

/** Dokploy answered the delete, but the application is still there. */
export class ApplicationDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.ApplicationDeleteUnconfirmed",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of application ${this.applicationId}, but still lists it. Run the destroy again.`;
  }
}

/**
 * The application's row is gone, but the Docker of its remote server was
 * not shown, within 30 seconds, to no longer run its Swarm service.
 * Dokploy deletes the row first and answers the delete even when it could
 * not remove the service over SSH. State keeps the application, and the
 * next destroy checks again.
 */
export class ApplicationServiceRemovalUnconfirmed extends Data.TaggedError(
  "Dokploy.ApplicationServiceRemovalUnconfirmed",
)<{
  readonly applicationId: string;
  readonly appName: string;
  readonly serverId: string;
  /** The server's Swarm node the service ran on. */
  readonly nodeId: string;
  /** The service's id, when state records it. */
  readonly serviceId?: string;
}> {
  override get message() {
    const id = this.serviceId === undefined ? "" : `the id ${this.serviceId}, `;
    return `Dokploy application ${this.applicationId} is deleted, but server ${this.serverId} could not be shown to no longer run its Swarm service ${this.appName}. Dokploy removes the service over SSH and answers the delete even when that failed. Check that Dokploy can reach the server. Remove a service on the server by hand only when all of these hold: \`docker info --format '{{.Swarm.NodeID}}'\` prints ${this.nodeId}, and \`docker service inspect --format '{{.ID}} {{.Spec.Name}} {{index .Spec.TaskTemplate.ContainerSpec.Labels "${DockerApi.OWNER_LABEL}"}}' ${this.appName}\` prints ${id}the name ${this.appName} and ${this.applicationId}. Never remove a service by its name alone. Then run the destroy again: it checks again and sends nothing more. For a server that is gone for good, see the provider's README.`;
  }
}

/**
 * The application's row is gone, and the Docker of its remote server runs
 * a Swarm service with the application's name that does not carry the
 * application's id in its `dokploy.application.id` label: not this
 * application's service, and while it holds the name, this application's
 * own cannot be shown gone. State keeps the application.
 */
export class ApplicationServiceNotOwned extends Data.TaggedError(
  "Dokploy.ApplicationServiceNotOwned",
)<{
  readonly applicationId: string;
  readonly appName: string;
  readonly serverId: string;
  readonly serviceId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} is deleted, but server ${this.serverId} runs a Swarm service named ${this.appName} (${this.serviceId}) that does not carry the label ${DockerApi.OWNER_LABEL}=${this.applicationId}, so it is not this application's: do not remove it for this destroy. While it holds the name, this application's own service cannot be shown gone, and state keeps the application. Find out what runs that service, then run the destroy again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ApplicationTypeChanged extends Data.TaggedError("Dokploy.ApplicationTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("application", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class ApplicationRenameUnsupported extends Data.TaggedError(
  "Dokploy.ApplicationRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("application", this.fqn, this.formerFqns);
  }
}

/** The props, checked and in the form Dokploy stores them. */
export interface DesiredApplication extends DesiredSource {
  /** `undefined` when the props leave the env-file setting to the default. */
  readonly envFile: boolean | undefined;
  readonly command: string | null;
  readonly args: ReadonlyArray<string> | null;
  readonly replicas: number;
  readonly resources: ApplicationLimits;
  /** `undefined` when the props leave ports alone. */
  readonly ports: ReadonlyArray<DesiredPort> | undefined;
  /** `undefined` when the props leave mounts alone. */
  readonly mounts: ReadonlyArray<DeclaredMount> | undefined;
  /** The Swarm settings the props manage, in Dokploy's form. */
  readonly swarm: SwarmSettings;
  /** `undefined` when the props leave labels alone. */
  readonly labels: Readonly<Record<string, string>> | undefined;
  readonly queueTimeout: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

const isPortNumber = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;

const checkDuration = (
  field: string,
  input: Duration.Input | undefined,
  fallback: Duration.Duration,
  max: Duration.Duration,
) => {
  if (input === undefined) return Effect.succeed(fallback);
  const duration = Duration.fromInput(input);
  return duration._tag === "Some" &&
    Duration.isPositive(duration.value) &&
    Duration.isLessThanOrEqualTo(duration.value, max)
    ? Effect.succeed(duration.value)
    : Effect.fail(invalid(field, `must be positive and at most ${Duration.format(max)}`));
};

const bytes = (field: string, value: number | undefined) => {
  if (value === undefined) return Effect.succeed(null);
  return Number.isSafeInteger(value) && value > 0
    ? Effect.succeed(String(value))
    : Effect.fail(invalid(field, "must be a whole, positive number of bytes"));
};

const nanoCpus = (field: string, cores: number | undefined) => {
  if (cores === undefined) return Effect.succeed(null);
  const nanos = cores * 1e9;
  return Number.isSafeInteger(nanos) && nanos > 0
    ? Effect.succeed(String(nanos))
    : Effect.fail(invalid(field, "must be a positive number of cores whose NanoCPUs are whole"));
};

const plain = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

/** A duration of zero or more in whole nanoseconds, as Docker takes it. */
const nanoseconds = (field: string, input: Duration.Input | undefined) => {
  if (input === undefined) return Effect.undefined;
  const nanos = Option.flatMap(Duration.fromInput(input), Duration.toNanos);
  return Option.isSome(nanos) && nanos.value >= 0n && nanos.value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Effect.succeed(Number(nanos.value))
    : Effect.fail(invalid(field, "must be a finite duration of zero or more"));
};

const wholeNumber = (field: string, value: unknown) => {
  if (value === undefined) return Effect.undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Effect.succeed(value)
    : Effect.fail(invalid(field, "must be a whole number of 0 or more"));
};

const oneOf = <A extends string>(field: string, value: unknown, options: ReadonlyArray<A>) => {
  if (value === undefined) return Effect.undefined;
  return options.includes(value as A)
    ? Effect.succeed(value as A)
    : Effect.fail(
        invalid(field, `must be ${options.slice(0, -1).join(", ")} or ${options.at(-1)}`),
      );
};

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Fail on a key of `value` that `keys` does not name. A setting is
 * projected onto its known fields, so a misspelled one would otherwise be
 * dropped and Docker's default written in its place.
 */
const knownFields = (field: string, value: object, keys: ReadonlyArray<string>) => {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  return unknown === undefined
    ? Effect.void
    : Effect.fail(invalid(`${field}.${unknown}`, "is not a known field"));
};

/** The fields that are not `undefined`, as Dokploy stores a Swarm setting. */
const columnOf = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

// Dokploy rewrites any other spelling of a health check test before it
// sends it to Docker, so only these forms are compared as they are stored.
const isCanonicalTest = (test: unknown) => {
  if (!Array.isArray(test) || !test.every((word) => typeof word === "string")) return false;
  const [instruction, ...rest] = test as ReadonlyArray<string>;
  return (
    (instruction === "CMD" && rest.some(isText)) ||
    (instruction === "CMD-SHELL" && rest.length === 1 && isText(rest[0])) ||
    (instruction === "NONE" && rest.length === 0)
  );
};

const checkHealthCheck = Effect.fn(function* (check: ApplicationHealthCheck) {
  yield* knownFields("healthCheck", check, [
    "test",
    "interval",
    "timeout",
    "startPeriod",
    "retries",
  ]);
  if (!isCanonicalTest(check.test)) {
    return yield* invalid(
      "healthCheck.test",
      'must be ["CMD", ...words], ["CMD-SHELL", command] or ["NONE"]',
    );
  }
  return columnOf({
    Test: [...check.test],
    Interval: yield* nanoseconds("healthCheck.interval", check.interval),
    Timeout: yield* nanoseconds("healthCheck.timeout", check.timeout),
    StartPeriod: yield* nanoseconds("healthCheck.startPeriod", check.startPeriod),
    Retries: yield* wholeNumber("healthCheck.retries", check.retries),
  });
});

const checkRestartPolicy = Effect.fn(function* (policy: ApplicationRestartPolicy) {
  yield* knownFields("restartPolicy", policy, ["condition", "delay", "maxAttempts", "window"]);
  return columnOf({
    Condition: yield* oneOf("restartPolicy.condition", policy.condition, [
      "none",
      "on-failure",
      "any",
    ]),
    Delay: yield* nanoseconds("restartPolicy.delay", policy.delay),
    MaxAttempts: yield* wholeNumber("restartPolicy.maxAttempts", policy.maxAttempts),
    Window: yield* nanoseconds("restartPolicy.window", policy.window),
  });
});

const checkUpdateConfig = Effect.fn(function* (
  field: "updateConfig" | "rollbackConfig",
  config: ApplicationUpdateConfig | ApplicationRollbackConfig,
) {
  yield* knownFields(field, config, [
    "parallelism",
    "order",
    "delay",
    "failureAction",
    "monitor",
    "maxFailureRatio",
  ]);
  const ratio = config.maxFailureRatio;
  if (ratio !== undefined && !(typeof ratio === "number" && ratio >= 0 && ratio <= 1)) {
    return yield* invalid(`${field}.maxFailureRatio`, "must be a number from 0 to 1");
  }
  const actions =
    field === "updateConfig"
      ? (["pause", "continue", "rollback"] as const)
      : (["pause", "continue"] as const);
  return columnOf({
    // Both are required: an absent one fails its check.
    Parallelism: yield* wholeNumber(`${field}.parallelism`, config.parallelism ?? Number.NaN),
    Delay: yield* nanoseconds(`${field}.delay`, config.delay),
    FailureAction: yield* oneOf(`${field}.failureAction`, config.failureAction, actions),
    Monitor: yield* nanoseconds(`${field}.monitor`, config.monitor),
    MaxFailureRatio: ratio,
    Order: yield* oneOf(`${field}.order`, config.order ?? "", ["stop-first", "start-first"]),
  });
});

const checkPlacementSetting = Effect.fn(function* (placement: ApplicationPlacement) {
  yield* knownFields("placement", placement, [
    "constraints",
    "preferences",
    "maxReplicas",
    "platforms",
  ]);
  const { constraints, preferences, platforms } = placement;
  if (constraints !== undefined && !(Array.isArray(constraints) && constraints.every(isText))) {
    return yield* invalid("placement.constraints", "must be a list of constraints");
  }
  if (
    preferences !== undefined &&
    !(Array.isArray(preferences) && preferences.every((item) => isText(item?.spread)))
  ) {
    return yield* invalid("placement.preferences", "must be a list of { spread } objects");
  }
  if (
    platforms !== undefined &&
    !(
      Array.isArray(platforms) &&
      platforms.every((item) => isText(item?.architecture) && isText(item?.os))
    )
  ) {
    return yield* invalid("placement.platforms", "must be a list of { architecture, os } objects");
  }
  for (const item of preferences ?? [])
    yield* knownFields("placement.preferences", item, ["spread"]);
  for (const item of platforms ?? []) {
    yield* knownFields("placement.platforms", item, ["architecture", "os"]);
  }
  return columnOf({
    Constraints: constraints && [...constraints],
    Preferences: preferences?.map((item) => ({ Spread: { SpreadDescriptor: item.spread } })),
    MaxReplicas: yield* wholeNumber("placement.maxReplicas", placement.maxReplicas),
    Platforms: platforms?.map((item) => ({ Architecture: item.architecture, OS: item.os })),
  });
});

/** The Swarm settings the props manage, in Dokploy's form: given, or `null` for Dokploy's default. */
const checkSwarm = Effect.fn(function* (props: ApplicationProps) {
  const settings: { -readonly [K in keyof SwarmSettings]: SwarmSettings[K] } = {};
  const column = <A>(field: string, value: A | null | undefined) =>
    value === undefined || value === null || isObject(value)
      ? Effect.succeed(value)
      : Effect.fail(invalid(field, "must be an object or null"));
  const healthCheck = yield* column("healthCheck", props.healthCheck);
  if (healthCheck !== undefined) {
    settings.healthCheck = healthCheck && (yield* checkHealthCheck(healthCheck));
  }
  const restartPolicy = yield* column("restartPolicy", props.restartPolicy);
  if (restartPolicy !== undefined) {
    settings.restartPolicy = restartPolicy && (yield* checkRestartPolicy(restartPolicy));
  }
  const updateConfig = yield* column("updateConfig", props.updateConfig);
  if (updateConfig !== undefined) {
    settings.updateConfig =
      updateConfig && (yield* checkUpdateConfig("updateConfig", updateConfig));
  }
  const rollbackConfig = yield* column("rollbackConfig", props.rollbackConfig);
  if (rollbackConfig !== undefined) {
    settings.rollbackConfig =
      rollbackConfig && (yield* checkUpdateConfig("rollbackConfig", rollbackConfig));
  }
  const placement = yield* column("placement", props.placement);
  if (placement !== undefined) {
    settings.placement = placement && (yield* checkPlacementSetting(placement));
  }
  if (props.stopGracePeriod !== undefined) {
    settings.stopGracePeriod =
      props.stopGracePeriod === null
        ? null
        : yield* nanoseconds("stopGracePeriod", props.stopGracePeriod);
  }
  return settings;
});

// Dokploy writes its own `dokploy.` labels and Docker its `com.docker.`
// ones. A `traefik.` label could route a host past `Domain`; Dokploy
// matches those keys trimmed and lowercased, and so does this check.
const RESERVED_LABEL = /^(traefik|dokploy|com\.docker)\./;

const checkLabels = Effect.fn(function* (labels: unknown) {
  if (labels === undefined) return undefined;
  if (!isObject(labels)) return yield* invalid("labels", "must be an object of strings");
  for (const [key, value] of Object.entries(labels)) {
    const normalized = key.trim().toLowerCase();
    if (normalized === "" || normalized === MARKER_LABEL || RESERVED_LABEL.test(normalized)) {
      return yield* invalid(
        `labels.${key}`,
        "must not be empty, run.alchemy.owner, or start with traefik., dokploy. or com.docker.",
      );
    }
    if (typeof value !== "string") return yield* invalid(`labels.${key}`, "must be a string");
  }
  return labels as Readonly<Record<string, string>>;
});

/** Check the mounts: stable keys, paths, volume names and contents. */
const checkMounts = Effect.fn(function* (mounts: ApplicationProps["mounts"]) {
  if (mounts === undefined) return undefined;
  if (!isObject(mounts)) return yield* invalid("mounts", "must be an object of mounts by key");
  const checked: Array<DeclaredMount> = [];
  for (const [key, mount] of Object.entries(mounts)) {
    const field = `mounts.${key}`;
    if (!MOUNT_KEY.test(key)) {
      return yield* invalid(
        field,
        "must have a key of 1 to 32 lowercase letters, digits and inner dashes",
      );
    }
    if (!isObject(mount)) return yield* invalid(field, "must be a volume or file mount");
    const problem = mountPathProblem(mount.mountPath);
    if (problem !== undefined) return yield* invalid(`${field}.mountPath`, problem);
    const mountPath = mount.mountPath as string;
    if (checked.some((other) => other.mountPath === mountPath)) {
      return yield* invalid(`${field}.mountPath`, `is mounted twice: ${mountPath}`);
    }
    if (mount.type === "volume") {
      yield* knownFields(field, mount, ["type", "mountPath", "volumeName"]);
      const volumeName = mount.volumeName;
      if (
        volumeName !== undefined &&
        (typeof volumeName !== "string" || !VOLUME_NAME.test(volumeName))
      ) {
        return yield* invalid(`${field}.volumeName`, "must be a Docker volume name");
      }
      if (
        volumeName !== undefined &&
        checked.some((other) => other.type === "volume" && other.volumeName === volumeName)
      ) {
        return yield* invalid(`${field}.volumeName`, `is mounted twice: ${volumeName}`);
      }
      checked.push({ key, type: "volume", mountPath, volumeName });
    } else if (mount.type === "file") {
      yield* knownFields(field, mount, ["type", "mountPath", "content"]);
      const content = mount.content;
      if (
        typeof content !== "string" &&
        !(Redacted.isRedacted(content) && typeof Redacted.value(content) === "string")
      ) {
        return yield* invalid(`${field}.content`, "must be a string or a Redacted string");
      }
      checked.push({
        key,
        type: "file",
        mountPath,
        content: Redacted.isRedacted(content) ? content : Redacted.make(content),
      });
    } else {
      return yield* invalid(
        `${field}.type`,
        "must be volume or file: bind mounts are not supported",
      );
    }
  }
  return checked;
});

/**
 * Check the props without any request, and put them in the form Dokploy
 * stores. Fails with {@link ApplicationInvalidProps} naming the field.
 */
export const checkProps = Effect.fn(function* (props: ApplicationProps) {
  if (props.serverId !== undefined && !isText(props.serverId)) {
    return yield* invalid("serverId", "must be a server id: a string that is not empty");
  }
  const source = props.source as unknown as SourceInput | undefined;
  let image = "";
  let credentials: DesiredCredentials | undefined;
  let git: DesiredGit | undefined;
  let external: DesiredApplication["external"];
  if (source?.type === "docker" && source.deployment === "external") {
    // CI picks the image, so the props name only its repository.
    if (source.image !== undefined) {
      return yield* invalid("source.image", "must be left out: CI writes the image");
    }
    const repository = yield* checkImageRepository(source.repository);
    credentials = yield* checkCredentials(repository, source.credentials);
    external = { repository };
    if (props.mounts !== undefined) {
      return yield* invalid(
        "mounts",
        "must be left out when CI deploys the image: only this resource's own deploys check the volumes",
      );
    }
  } else if (source?.type === "docker") {
    if (source.deployment !== undefined && source.deployment !== "managed") {
      return yield* invalid("source.deployment", "must be managed or external");
    }
    // Without `deployment: "external"` this resource deploys the image, so a
    // repository alone is never read as an image CI deploys.
    if (source.repository !== undefined) {
      return yield* invalid("source.repository", 'is only for deployment: "external"');
    }
    if (typeof source.image !== "string" || source.image === "" || /\s/.test(source.image)) {
      return yield* invalid("source.image", "must be an image name with no whitespace");
    }
    image = source.image;
    credentials = yield* checkCredentials(image, source.credentials);
  }
  if (source?.type === "docker") {
    if (source.push !== undefined) {
      return yield* invalid(
        "source.push",
        "is only for a source Dokploy builds: a pushed copy of an image changes nothing that runs",
      );
    }
  } else if (isBuildSource(source?.type)) {
    if (source!.deployment !== undefined) {
      return yield* invalid("source.deployment", "is only for a Docker image");
    }
    git = yield* checkGit(source!);
  } else {
    return yield* invalid("source.type", "must be docker, git, gitea, gitlab or github");
  }
  if (props.envFile !== undefined && typeof props.envFile !== "boolean") {
    return yield* invalid("envFile", "must be a boolean");
  }
  if (git !== undefined && publishesCheckout(git.build) && props.envFile === true) {
    return yield* invalid(
      "envFile",
      "must be false for a static build or a Nixpacks build with publishDirectory, which can publish the .env file",
    );
  }
  if (props.name !== undefined && props.name.trim() === "") {
    return yield* invalid("name", "must not be empty");
  }
  for (const word of props.command ?? []) {
    if (word === "" || /\s/.test(word)) {
      return yield* invalid("command", "must hold words that are not empty and have no whitespace");
    }
  }
  const replicas = props.replicas ?? 1;
  if (!Number.isInteger(replicas) || replicas < 1) {
    return yield* invalid("replicas", "must be a whole number of at least 1");
  }
  for (const [key, value] of Object.entries(props.env ?? {})) {
    if (plain(value).includes("${{")) {
      return yield* invalid(`env.${key}`, "must not hold a ${{...}} reference");
    }
  }
  const resources: ApplicationLimits = {
    memoryLimit: yield* bytes("resources.memoryLimitBytes", props.resources?.memoryLimitBytes),
    memoryReservation: yield* bytes(
      "resources.memoryReservationBytes",
      props.resources?.memoryReservationBytes,
    ),
    cpuLimit: yield* nanoCpus("resources.cpuLimit", props.resources?.cpuLimit),
    cpuReservation: yield* nanoCpus("resources.cpuReservation", props.resources?.cpuReservation),
  };
  let ports: Array<DesiredPort> | undefined;
  if (props.ports !== undefined) {
    ports = [];
    for (const port of props.ports) {
      if (!isPortNumber(port.published) || !isPortNumber(port.target)) {
        return yield* invalid("ports", "must hold whole port numbers from 1 to 65535");
      }
      const protocol = port.protocol ?? "tcp";
      const publishMode = port.publishMode ?? "ingress";
      if (protocol !== "tcp" && protocol !== "udp") {
        return yield* invalid("ports", "must have protocol tcp or udp");
      }
      if (publishMode !== "ingress" && publishMode !== "host") {
        return yield* invalid("ports", "must have publishMode ingress or host");
      }
      const desired = { published: port.published, target: port.target, protocol, publishMode };
      if (ports.some((other) => portKey(other) === portKey(desired))) {
        return yield* invalid("ports", `lists ${portKey(desired)} twice`);
      }
      ports.push(desired);
    }
  }
  return {
    image,
    credentials,
    git,
    ...(external === undefined ? {} : { external }),
    mounts: yield* checkMounts(props.mounts),
    envFile: props.envFile,
    command: props.command === undefined ? null : props.command.join(" "),
    args: props.args === undefined ? null : [...props.args],
    replicas,
    resources,
    ports,
    swarm: yield* checkSwarm(props),
    labels: yield* checkLabels(props.labels),
    queueTimeout: yield* checkDuration(
      "rollout.queueTimeout",
      props.rollout?.queueTimeout,
      DEFAULT_QUEUE_TIMEOUT,
      MAX_TIMEOUT,
    ),
    timeout: yield* checkDuration(
      "rollout.timeout",
      props.rollout?.timeout,
      DEFAULT_TIMEOUT,
      MAX_TIMEOUT,
    ),
    settle: yield* checkDuration(
      "rollout.settle",
      props.rollout?.settle,
      DEFAULT_SETTLE,
      MAX_SETTLE,
    ),
  } satisfies DesiredApplication;
});

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The fingerprint of what a rollout of `desired` deploys, given its env and
 * ports components, and what a Git source builds.
 */
export const fingerprintOf = (
  desired: Pick<RolloutFingerprint, "image" | "command" | "args" | "replicas" | "resources">,
  env: string,
  ports: ReadonlyArray<string>,
  source?: GitRollout,
  swarm?: Readonly<Record<string, string>>,
  mounts?: ReadonlyArray<string>,
): RolloutFingerprint => ({
  image: desired.image,
  command: desired.command,
  args: desired.args,
  replicas: desired.replicas,
  resources: desired.resources,
  env,
  ports,
  ...(mounts === undefined || mounts.length === 0 ? {} : { mounts }),
  ...(source === undefined ? {} : { source }),
  ...(swarm === undefined ? {} : { swarm }),
});

/**
 * The fingerprint's `swarm` component: each setting `swarm` manages and
 * the managed labels, and the last value of each one the props leave out,
 * so leaving one out restarts nothing. Labels count only while some are
 * managed.
 */
export const swarmComponent = (
  swarm: SwarmSettings,
  labels: Readonly<Record<string, string>> | undefined,
  previous: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined => {
  const values: Record<string, string | undefined> = {
    ...Object.fromEntries(
      SWARM_KEYS.map((key) => [
        key,
        swarm[key] === undefined ? previous?.[key] : revisionOf(swarm[key]),
      ]),
    ),
    labels:
      labels === undefined
        ? previous?.labels
        : Object.keys(labels).length > 0
          ? revisionOf(labels)
          : undefined,
  };
  const component = Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  );
  return Object.keys(component).length > 0 ? component : undefined;
};

/** Whether two fingerprints name the same rollout, component by component. */
export const sameFingerprint = (a: RolloutFingerprint, b: RolloutFingerprint) =>
  a.image === b.image &&
  a.command === b.command &&
  sameJson(a.args, b.args) &&
  a.replicas === b.replicas &&
  sameJson(a.resources, b.resources) &&
  a.env === b.env &&
  sameJson(a.ports, b.ports) &&
  sameJson(a.mounts ?? [], b.mounts ?? []) &&
  sameJson(a.source, b.source) &&
  sameJson(a.swarm, b.swarm);

/**
 * How many deploys a reconcile sends: none when what it would deploy is
 * what the last successful rollout deployed, nothing it deploys was
 * rewritten and the last reconcile finished; otherwise one, or two on a
 * service that already exists when the published ports move: they differ
 * from the last successful rollout's, this reconcile writes port rows, or
 * an earlier port move has not finished both deploys.
 */
export const rolloutCount = (input: {
  readonly desired: RolloutFingerprint;
  readonly previous: RolloutFingerprint | undefined;
  /** Whether this reconcile wrote an input of the rollout, ports included. */
  readonly wroteInputs: boolean;
  readonly wrotePorts: boolean;
  /** Whether the last reconcile stopped part way. */
  readonly pending: boolean;
  /** Whether an earlier port move stopped before both deploys succeeded. */
  readonly portsPending?: boolean;
  /** Whether Swarm already runs a service for the application. */
  readonly serviceExists: boolean;
}): 0 | 1 | 2 => {
  const { desired, previous } = input;
  const deploy =
    previous === undefined ||
    !sameFingerprint(desired, previous) ||
    input.wroteInputs ||
    input.wrotePorts ||
    input.pending;
  if (!deploy) return 0;
  const portsMove =
    input.wrotePorts ||
    input.portsPending === true ||
    !sameJson(desired.ports, previous?.ports ?? []);
  return input.serviceExists && portsMove ? 2 : 1;
};

/** A fresh opaque revision, unrelated to any value. */
const randomRevision = Effect.sync(() =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join(""),
);

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/**
 * The `appName` this resource sends to `application.create`. Dokploy adds
 * `-` and six characters, so the service name stays within Docker's 63.
 */
export const appNameBase = Effect.fn(function* (id: string, instanceId: string, external = false) {
  const name = yield* createPhysicalName({ id, instanceId, lowercase: true, maxLength: 48 });
  const base = name.replaceAll(/[^a-z0-9-]/g, "-");
  // Dokploy hides these service names. Until CI deploys, we need a reliable
  // absence check on every update, not just when the application is created.
  return external && base.startsWith("dokploy-") ? `x-${base}` : base;
});

const findApplication = (applicationId: string) =>
  ApplicationApi.one(applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );

export const environmentApplications = (environmentId: string) =>
  EnvironmentApi.applications(environmentId).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
  );

/**
 * Whether the application exists, with a reported absence confirmed by its
 * environment's list. One that exists must run where `serverId` says, the
 * Dokploy host for `null`: a move in the dashboard keeps its id.
 */
const applicationExists = (
  target: TargetStamp,
  applicationId: string,
  environmentId: string,
  serverId: string | null,
) =>
  confirmedExists(
    "application",
    target,
    applicationId,
    Effect.flatMap(findApplication(applicationId), (live) =>
      live === undefined ? Effect.succeed(false) : Effect.as(onServer(live, serverId), true),
    ),
    Effect.map(environmentApplications(environmentId), (entries) =>
      entries.some((entry) => entry.applicationId === applicationId),
    ),
  );

const limitsOf = (live: ApplicationApi.ApplicationDetail): ApplicationLimits => ({
  memoryLimit: live.memoryLimit,
  memoryReservation: live.memoryReservation,
  cpuLimit: live.cpuLimit,
  cpuReservation: live.cpuReservation,
});

const LIMITS = ["memoryLimit", "memoryReservation", "cpuLimit", "cpuReservation"] as const;

/** The keys of the settings `swarm` manages. */
const managedKeys = (swarm: SwarmSettings): ReadonlyArray<SwarmKey> =>
  SWARM_KEYS.filter((key) => swarm[key] !== undefined);

/** The settings `keys` names, as the live row holds them. */
const swarmOf = (
  live: ApplicationApi.ApplicationDetail,
  keys: ReadonlyArray<SwarmKey>,
): SwarmSettings => Object.fromEntries(keys.map((key) => [key, live[SWARM[key].column]]));

/** `live` when it is the `declared` value, and otherwise only its revision. */
const verified = <A>(live: A, declared: unknown): A | UndeclaredValue =>
  canonical(live) === canonical(declared) ? live : { revision: revisionOf(live) };

/** Like {@link verified}, but an unset value, which holds nothing, stays `null`. */
const verifiedSet = <A>(live: A | null, declared: unknown): A | null | UndeclaredValue =>
  live === null ? null : verified(live, declared);

/** The managed Swarm settings in `swarm` that differ from `live`, each written whole. */
const changedSwarm = (live: SwarmSettings, swarm: SwarmSettings): ApplicationApi.UpdateBuild =>
  Object.fromEntries(
    SWARM_KEYS.flatMap((key) =>
      swarm[key] === undefined || canonical(swarm[key]) === canonical(live[key])
        ? []
        : [[SWARM[key].column, swarm[key]]],
    ),
  );

/** The limits in `desired` that differ from `live`. */
const changedLimits = (live: ApplicationLimits, desired: ApplicationLimits) => {
  const change: { -readonly [K in keyof ApplicationLimits]?: ApplicationLimits[K] } = {};
  for (const key of LIMITS) if (live[key] !== desired[key]) change[key] = desired[key];
  return change;
};

/** What attributes keep besides what the live row says. */
type Bookkeeping = Pick<
  ApplicationAttributes,
  | "nodeId"
  | "envRevision"
  | "ports"
  | "rollout"
  | "deploymentId"
  | "commit"
  | "serviceId"
  | "rolloutPending"
  | "neverDeployed"
  | "portsPending"
  | "portsUnsettled"
  | "mounts"
  | "mountsUnsettled"
  | "volumesVerified"
  | "volumesDetached"
  | "labelKeys"
  | "labelsPending"
  | "labelsUnsettled"
  | "markerValue"
  | "sourceRefs"
  | "external"
  | "target"
  | "adopted"
  | "claimed"
>;

const bookkeeping = (attributes: ApplicationAttributes): Bookkeeping => ({
  ...(attributes.nodeId === undefined ? {} : { nodeId: attributes.nodeId }),
  envRevision: attributes.envRevision,
  ports: attributes.ports,
  rollout: attributes.rollout,
  deploymentId: attributes.deploymentId,
  commit: attributes.commit,
  serviceId: attributes.serviceId,
  rolloutPending: attributes.rolloutPending,
  neverDeployed: attributes.neverDeployed,
  portsPending: attributes.portsPending,
  portsUnsettled: attributes.portsUnsettled,
  mounts: attributes.mounts,
  mountsUnsettled: attributes.mountsUnsettled,
  volumesVerified: attributes.volumesVerified,
  volumesDetached: attributes.volumesDetached,
  labelKeys: attributes.labelKeys,
  labelsPending: attributes.labelsPending,
  labelsUnsettled: attributes.labelsUnsettled,
  markerValue: attributes.markerValue,
  sourceRefs: attributes.sourceRefs,
  external: attributes.external,
  target: attributes.target,
  adopted: attributes.adopted,
  claimed: attributes.claimed,
});

/**
 * The image of `live` that state may record: for an image CI deploys from
 * `external`, only one of that repository, so another never reaches state.
 */
const recordedImage = (
  live: Pick<ApplicationApi.ApplicationDetail, "dockerImage">,
  external: Bookkeeping["external"],
) =>
  external === undefined ||
  live.dockerImage === null ||
  inRepository(live.dockerImage, external.repository)
    ? live.dockerImage
    : null;

/**
 * Fail with {@link ApplicationImageOutsideRepository} unless the row holds
 * no image or one of `external`'s repository. A stale image counts under
 * any source type: a deploy started in the dashboard would run it.
 */
const refuseForeignImage = (
  live: Pick<ApplicationApi.ApplicationDetail, "applicationId" | "dockerImage">,
  external: Bookkeeping["external"],
) =>
  external === undefined ||
  live.dockerImage === null ||
  live.dockerImage === "" ||
  inRepository(live.dockerImage, external.repository)
    ? Effect.void
    : Effect.fail(
        new ApplicationImageOutsideRepository({
          applicationId: live.applicationId,
          repository: external.repository,
        }),
      );

/**
 * The values a declaration sets, which state may record as the row holds
 * them. Without a command or args, those are recorded only as revisions.
 */
interface Declared {
  readonly command?: ApplicationAttributes["command"];
  readonly args?: ApplicationAttributes["args"];
  readonly swarm: ApplicationSwarm;
  readonly labels: ApplicationAttributes["labels"];
}

/**
 * The attributes of `live`, with only the Swarm settings `declared` sets
 * and the labels `book` manages: a health check or label may hold a
 * secret, so one this resource does not manage never reaches state, and
 * one the row holds with another value than `declared` reaches it only as
 * a revision. So do a command and args, which may hold a token too.
 */
const toAttributes = (
  live: ApplicationApi.ApplicationDetail,
  book: Bookkeeping,
  declared: Declared = { swarm: {}, labels: {} },
): ApplicationAttributes => ({
  applicationId: live.applicationId,
  appName: live.appName,
  name: live.name,
  description: live.description,
  environmentId: live.environmentId,
  projectId: live.environment.projectId,
  ...(live.serverId === null ? {} : { serverId: live.serverId }),
  image: recordedImage(live, book.external),
  source: liveSource(live),
  envFile: live.createEnvFile,
  command: verifiedSet(live.command, declared.command),
  args: verifiedSet(live.args, declared.args),
  replicas: live.replicas,
  resources: limitsOf(live),
  swarm: Object.fromEntries(
    SWARM_KEYS.flatMap((key) =>
      declared.swarm[key] === undefined
        ? []
        : [[key, verified(live[SWARM[key].column], declared.swarm[key])]],
    ),
  ),
  labels: Object.fromEntries(
    Object.entries(live.labelsSwarm ?? {}).flatMap(([key, value]) =>
      book.labelKeys?.includes(key) ? [[key, verified(value, declared.labels[key])]] : [],
    ),
  ),
  ...book,
  ...(book.external === undefined
    ? {}
    : {
        external: {
          repository: book.external.repository,
          ...(book.external.credentialsPending ? { credentialsPending: true } : {}),
          ...(live.autoDeploy === true ? { autoDeploy: true } : {}),
        },
      }),
});

/**
 * Fail with {@link ApplicationLabelConflict} when `live` holds a key
 * `labels` lists that `managed` does not record.
 */
const refuseForeignLabel = (
  applicationId: string,
  labels: Readonly<Record<string, string>> | undefined,
  managed: ReadonlyArray<string>,
  live: Readonly<Record<string, string>> | null,
) => {
  const key = Object.keys(labels ?? {}).find(
    (key) => Object.hasOwn(live ?? {}, key) && !managed.includes(key),
  );
  return key === undefined
    ? Effect.void
    : Effect.fail(new ApplicationLabelConflict({ applicationId, key }));
};

const nonEmpty = (keys: ReadonlyArray<string>) => (keys.length > 0 ? keys : undefined);

/** A candidate, adopted or looked up: nothing is managed yet. */
const unmanaged = (target: TargetStamp, adopted: boolean): Bookkeeping => ({
  ports: [],
  target,
  adopted,
  claimed: false,
});

/** Fail unless the live application is in the target's organization and the declared environment. */
const checkPlacement = (
  live: ApplicationApi.ApplicationDetail,
  environmentId: string,
  stamp: TargetStamp,
) => {
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return Effect.fail(new ApplicationNotInOrganization({ applicationId: live.applicationId }));
  }
  if (live.environmentId !== environmentId) {
    return Effect.fail(
      new ApplicationNotInEnvironment({ applicationId: live.applicationId, environmentId }),
    );
  }
  return Effect.void;
};

/**
 * `live`, or {@link ApplicationNotOnServer} unless it runs where
 * `serverId` says, the Dokploy host for `null`. Dokploy's transfer keeps
 * the application id and changes the server, so every read that a write,
 * a deploy, a delete or state follows is checked.
 */
const onServer = <L extends Pick<ApplicationApi.ApplicationDetail, "applicationId" | "serverId">>(
  live: L,
  serverId: string | null,
): Effect.Effect<L, ApplicationNotOnServer> =>
  live.serverId === serverId
    ? Effect.succeed(live)
    : Effect.fail(
        new ApplicationNotOnServer({
          applicationId: live.applicationId,
          serverId,
          live: live.serverId,
        }),
      );

/**
 * Fail unless the live application runs where `serverId` says, the
 * Dokploy host for `null`, and return the placement its Docker reads go
 * to. On a server, the server must take workloads and run one Swarm node:
 * `nodeId` when one was recorded.
 */
const placementOf = Effect.fn(function* (
  live: Pick<ApplicationApi.ApplicationDetail, "applicationId" | "serverId">,
  serverId: string | null,
  nodeId: string | undefined,
) {
  yield* onServer(live, serverId);
  return serverId === null ? DockerApi.LOCAL : yield* serverPlacement(serverId, nodeId);
});

/** The node id state records for `placement`: none on the Dokploy host. */
const nodeOf = (placement: DockerApi.Placement): Pick<Bookkeeping, "nodeId"> =>
  placement._tag === "Server" ? { nodeId: placement.nodeId } : {};

/** The source columns of an application row that say whether it holds a source yet. */
type SourceColumns = Pick<
  ApplicationApi.ApplicationDetail,
  | "sourceType"
  | "dockerImage"
  | "githubId"
  | "giteaId"
  | "gitlabId"
  | "owner"
  | "repository"
  | "branch"
  | "buildPath"
  | "giteaOwner"
  | "giteaRepository"
  | "giteaBranch"
  | "giteaBuildPath"
  | "gitlabProjectId"
  | "gitlabPathNamespace"
  | "gitlabOwner"
  | "gitlabRepository"
  | "gitlabBranch"
  | "gitlabBuildPath"
  | "customGitUrl"
  | "customGitBranch"
  | "customGitBuildPath"
  | "customGitSSHKeyId"
  | "enableSubmodules"
  | "bitbucketId"
  | "bitbucketOwner"
  | "bitbucketRepository"
  | "bitbucketRepositorySlug"
  | "bitbucketBranch"
  | "bitbucketBuildPath"
  | "dropBuildPath"
>;

const unset = (value: string | number | null) => value === null || value === "";

/**
 * Whether `live` holds exactly the source Dokploy gives a new application
 * and nothing set since: GitHub, with no connection, owner, repository,
 * branch, custom Git field, submodules, drop build root or Docker image,
 * and the default build paths. These are the column defaults for every
 * source in `P/db/schema/application.ts`, Dokploy v0.31.4: GitHub, GitLab
 * and Gitea at 138-156, Bitbucket at 158-162, Git at 169-178 with
 * `enableSubmodules` false, the drop build root at 183, and the
 * connections at 222-233 (`probes/fixtures/application.one.json`). The
 * registry account is left out: on a row this resource created, writing
 * the declared one back is the drift a deploy corrects.
 */
const blankSource = (live: SourceColumns) =>
  live.sourceType === "github" &&
  live.dockerImage === null &&
  live.customGitUrl === null &&
  !live.enableSubmodules &&
  [
    live.githubId,
    live.giteaId,
    live.gitlabId,
    live.owner,
    live.repository,
    live.branch,
    live.giteaOwner,
    live.giteaRepository,
    live.giteaBranch,
    live.gitlabProjectId,
    live.gitlabPathNamespace,
    live.gitlabOwner,
    live.gitlabRepository,
    live.gitlabBranch,
    live.customGitBranch,
    live.customGitBuildPath,
    live.customGitSSHKeyId,
    live.bitbucketId,
    live.bitbucketOwner,
    live.bitbucketRepository,
    live.bitbucketRepositorySlug,
    live.bitbucketBranch,
    live.dropBuildPath,
  ].every(unset) &&
  [live.buildPath, live.giteaBuildPath, live.gitlabBuildPath, live.bitbucketBuildPath].every(
    (path) => path === null || path === "/",
  );

const CONNECTION_IDS = ["giteaId", "gitlabId", "githubId"] as const;

/** The connection id column of each source that clones through a connection. */
const CONNECTION_OF: Readonly<Record<string, (typeof CONNECTION_IDS)[number]>> = {
  gitea: "giteaId",
  gitlab: "gitlabId",
  github: "githubId",
};

/**
 * Which live row a write may start from. `created`: one this resource
 * created and has not configured yet, which may still hold exactly the
 * source Dokploy gives a new application ({@link blankSource}). `claimed`:
 * one this resource is about to claim. `owned`: one this resource
 * manages. A created or claimed row with any other Gitea, GitLab or GitHub
 * source must hold a connection id `allowed` names for it: Dokploy
 * leaves the source with no connection when the connection is removed
 * (`P/db/schema/application.ts:222-230`, Dokploy v0.31.4), and such a
 * row is neither the blank one nor one this provider can build.
 */
export type Admission = "created" | "claimed" | "owned";

/**
 * Fail unless this provider can manage the live application: from a
 * Docker image, a Git URL it accepts or a source `allowed` names, with no
 * SSH key, Git connection, registry or registry credentials but those
 * `allowed` names, no Bitbucket connection, no build server, in replicated
 * mode derived from `replicas`, and with the port rows in effect.
 * `allowed` holds the refs the props set and those this resource wrote
 * last. `admission` says which row a write may start from.
 */
export const checkSupported = (
  live: Pick<
    ApplicationApi.ApplicationDetail,
    | "applicationId"
    | "modeSwarm"
    | "hasEndpointSpec"
    | "username"
    | "registryUrl"
    | "hasPassword"
    | "registryId"
    | "buildRegistryId"
    | "rollbackRegistryId"
    | "buildServerId"
  > &
    SourceColumns,
  admission: Admission,
  allowed: ReadonlyArray<SourceRefs> = [],
): Effect.Effect<void, ApplicationUnsupported | ApplicationLiveSettingOverridesProps> => {
  const { applicationId } = live;
  const unsupported = (field: ApplicationUnsupported["field"]) =>
    Effect.fail(new ApplicationUnsupported({ applicationId, field }));
  const fresh = admission === "created" && blankSource(live);
  if (
    live.sourceType !== "docker" &&
    live.sourceType !== "git" &&
    !fresh &&
    !allowed.some((refs) => refs.sourceType === live.sourceType)
  ) {
    return unsupported("sourceType");
  }
  // A write would overwrite or clear a connection id, so each one the row
  // holds, whatever its source, must be one the props or this resource set.
  if (
    CONNECTION_IDS.some(
      (key) => live[key] !== null && !allowed.some((refs) => refs[key] === live[key]),
    )
  ) {
    return unsupported("gitConnection");
  }
  const connection = CONNECTION_OF[live.sourceType];
  if (
    admission !== "owned" &&
    !fresh &&
    connection !== undefined &&
    (live[connection] === null ||
      !allowed.some(
        (refs) => refs.sourceType === live.sourceType && refs[connection] === live[connection],
      ))
  ) {
    return unsupported("gitConnection");
  }
  // No source this provider takes sets a Bitbucket connection.
  if (live.bitbucketId !== null) return unsupported("gitConnection");
  // A URL the provider does not accept may hold a credential: only the
  // field is named, and the text was dropped when the row was read.
  if (
    live.customGitUrl?._tag === "Rejected" ||
    (live.sourceType === "git" && live.customGitUrl === null)
  ) {
    return unsupported("customGitUrl");
  }
  if (
    live.customGitSSHKeyId !== null &&
    !allowed.some((refs) => refs.customGitSSHKeyId === live.customGitSSHKeyId)
  ) {
    return unsupported("customGitSSHKeyId");
  }
  if (live.buildServerId !== null) return unsupported("buildServerId");
  if (live.modeSwarm !== null && live.modeSwarm !== "replicated") return unsupported("modeSwarm");
  if (live.hasEndpointSpec) return unsupported("endpointSpecSwarm");
  // Any registry makes a build push its image, a rollback registry
  // included, and pull credentials log the server in; only the ones the
  // props or this resource set are taken. A password is only seen set.
  const username = (live.username ?? "") === "" ? null : live.username;
  const registryUrl = (live.registryUrl ?? "") === "" ? null : live.registryUrl;
  const ownCredentials = allowed.some(
    (refs) => refs.password && refs.username === username && refs.registryUrl === registryUrl,
  );
  if (
    ((username !== null || registryUrl !== null || live.hasPassword) && !ownCredentials) ||
    (live.registryId !== null && !allowed.some((refs) => refs.registryId === live.registryId)) ||
    live.buildRegistryId !== null ||
    live.rollbackRegistryId !== null
  ) {
    return unsupported("registry");
  }
  if (live.modeSwarm === "replicated") {
    return Effect.fail(
      new ApplicationLiveSettingOverridesProps({ applicationId, field: "modeSwarm" }),
    );
  }
  return Effect.void;
};

/**
 * What state records before a create is sent to a remote server: the
 * server and the Swarm node checked for it. A create whose answer is lost
 * is recovered only there, and only while that node runs the server.
 */
interface CreateIntent {
  readonly serverId: string;
  readonly nodeId: string;
}

/** The {@link CreateIntent} state records for the generation `instanceId` at `fqn`, or `undefined`. */
const recordedIntent = Effect.fn(function* (fqn: string, instanceId: string) {
  const intent = (yield* createIntent(fqn, TYPE, instanceId)) as Partial<CreateIntent> | undefined;
  return typeof intent?.serverId === "string" && typeof intent.nodeId === "string"
    ? { serverId: intent.serverId, nodeId: intent.nodeId }
    : undefined;
});

/**
 * The application an interrupted create of this resource made: in the
 * environment, with the intended name, an `appName` that is this
 * resource's base plus Dokploy's six characters, and no label but this
 * resource's own `created` marker. It must run on the server the create
 * was sent for, the Dokploy host when `serverId` is left out: one found
 * elsewhere fails with {@link ApplicationNotOnServer}, so it is neither
 * managed nor taken as a reason to create another.
 */
const findInterrupted = Effect.fn(function* (input: {
  readonly id: string;
  readonly instanceId: string;
  readonly environmentId: unknown;
  readonly serverId: unknown;
  readonly name: string | undefined;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
  readonly external?: Bookkeeping["external"];
  /** The server and node the create was sent for, as state records them before it. */
  readonly intent: CreateIntent | undefined;
}) {
  if (typeof input.environmentId !== "string") return undefined;
  if (input.serverId !== undefined && typeof input.serverId !== "string") return undefined;
  const base = yield* appNameBase(input.id, input.instanceId, input.external !== undefined);
  const name = input.name ?? base;
  const entries = (yield* environmentApplications(input.environmentId)).filter(
    (entry) => entry.name === name && matchesBase(entry.appName, base),
  );
  const found = yield* Effect.forEach(entries, (entry) => findApplication(entry.applicationId));
  const owned = found.filter((live): live is ApplicationApi.ApplicationDetail => {
    if (live === undefined) return false;
    const value = markerLabel(live.labelsSwarm);
    return (
      value === undefined || value === workloadMarker(input.owner, "created", live.applicationId)
    );
  });
  if (owned.length > 1) {
    return yield* new ApplicationOwnershipAmbiguous({
      applicationIds: owned.map((live) => live.applicationId),
    });
  }
  const [live] = owned;
  if (live === undefined) return undefined;
  // On a server, only where state says the create was sent, and with the
  // node checked for it, which every later Docker read and write requires.
  const { intent } = input;
  if (intent !== undefined) yield* onServer(live, intent.serverId);
  yield* onServer(live, input.serverId ?? null);
  if (live.serverId !== null && intent === undefined) {
    return yield* new ApplicationCreateUnrecorded({
      applicationId: live.applicationId,
      serverId: live.serverId,
    });
  }
  return toAttributes(live, {
    ...(intent === undefined ? {} : { nodeId: intent.nodeId }),
    external: input.external,
    ports: [],
    markerValue: markerLabel(live.labelsSwarm),
    target: input.stamp,
    adopted: false,
    claimed: true,
  });
});

/**
 * The fqn of another resource in this stack and stage that records the
 * application on this target, in any generation it still replaces.
 */
const managedElsewhere = (fqn: string, applicationId: string, stamp: TargetStamp) =>
  recordedElsewhere<ApplicationAttributes>(
    TYPE,
    fqn,
    stamp,
    (attr) => attr.applicationId === applicationId,
  );

/** The env revision to record: the last one while the env value is the same as last time, else a new one. */
const nextEnvRevision = Effect.fn(function* (
  prepared: { readonly text: Redacted.Redacted<string> } | undefined,
  olds: ApplicationProps | undefined,
  current: ApplicationAttributes,
) {
  if (prepared === undefined) return undefined;
  const previous = olds?.env === undefined ? undefined : yield* prepareEnv(olds.env);
  const same =
    current.envRevision !== undefined &&
    previous !== undefined &&
    Redacted.value(previous.text) === Redacted.value(prepared.text);
  return same ? current.envRevision : yield* randomRevision;
});

interface Converge {
  readonly fqn: string;
  readonly instanceId: string;
  readonly news: ApplicationProps;
  readonly olds: ApplicationProps | undefined;
  readonly current: ApplicationAttributes;
  readonly desired: DesiredApplication;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
  readonly session: { readonly note: (note: string) => Effect.Effect<void> };
}

/** What a read that authorizes a claim or a write checks besides the label and the server. */
interface Authorizing {
  /** The refs the row may hold, as {@link checkSupported} takes them. */
  readonly allowed: ReadonlyArray<SourceRefs>;
  /** Which row the write may start from, as {@link checkSupported} takes it. */
  readonly admission: Admission;
  /** Where the application runs: on a server, its Swarm is read again. */
  readonly placement: DockerApi.Placement;
  /** For an image CI deploys, the repository the row's image must still come from. */
  readonly external?: Bookkeeping["external"];
}

/**
 * Read the application again and fail, before anything more is sent,
 * unless its label is exactly `witness`, or still absent when that is
 * `undefined`, and it still runs where `serverId` says. Before a claim, a
 * write or a deploy (`authorizing` given), the row must also hold a
 * source and refs this provider manages, as {@link checkSupported} checks
 * them, since the dashboard can change them between two reads; and on a
 * server, the server's Swarm must still be the one ready manager node
 * recorded, since a node that joined it could run the service where the
 * image was not built or the volumes are not.
 */
const guardWitness = Effect.fn(function* (
  applicationId: string,
  witness: string | undefined,
  serverId: string | null,
  authorizing?: Authorizing,
) {
  const live = yield* ApplicationApi.one(applicationId);
  if (markerLabel(live.labelsSwarm) !== witness) {
    return yield* new ApplicationOwnershipChanged({ applicationId });
  }
  yield* onServer(live, serverId);
  if (authorizing !== undefined) {
    yield* checkSupported(live, authorizing.admission, authorizing.allowed);
    yield* refuseForeignImage(live, authorizing.external);
    const { placement } = authorizing;
    if (placement._tag === "Server") yield* serverPlacement(placement.serverId, placement.nodeId);
  }
  return live;
});

const readLive = (current: ApplicationAttributes, news: ApplicationProps) =>
  Effect.flatMap(findApplication(current.applicationId), (live) =>
    live === undefined
      ? Effect.fail(
          new ObjectGone({
            object: "application",
            id: current.applicationId,
            replaceable: !current.adopted && news.applicationId === undefined,
          }),
        )
      : Effect.succeed(live),
  );

/**
 * A Service's create leaves its row unmarked until a second write, and
 * finds it again by its name and `appName`; claimed, the Service could not
 * recover it.
 */
const refuseServiceAttempt = (live: ApplicationApi.ApplicationDetail) =>
  markerLabel(live.labelsSwarm) === undefined && isServiceAttemptName(live.name, live.appName)
    ? Effect.fail(
        new ApplicationOwnedElsewhere({
          applicationId: live.applicationId,
          owner: "a Dokploy Service whose create was interrupted",
        }),
      )
    : Effect.void;

/** The first reconcile of an adoption: checks, then the label and nothing else. */
const claim = Effect.fn(function* (input: Converge) {
  const { current, news, owner, stamp } = input;
  const live = yield* readLive(current, news);
  yield* checkPlacement(live, news.environmentId, stamp);
  yield* checkSupported(live, "claimed", [refsOf(input.desired)]);
  const { external } = input.desired;
  yield* refuseForeignImage(live, external);
  const placement = yield* placementOf(live, news.serverId ?? null, undefined);
  const reading = readMarker(markerLabel(live.labelsSwarm), live.applicationId, owner);
  if (reading.kind === "foreign") {
    return yield* new ApplicationOwnedElsewhere({
      applicationId: live.applicationId,
      owner: reading.owner,
    });
  }
  yield* refuseServiceAttempt(live);
  if (news.env !== undefined) {
    const keys = droppedEnvKeys(live.env ?? Redacted.make(""), news.env);
    if (keys.length > 0) {
      return yield* new ApplicationAdoptionWouldDropEnvKeys({
        applicationId: live.applicationId,
        keys,
      });
    }
  }
  // Adoption records no ports, so a live port on a declared key would
  // fail the next deploy. Refuse it now, before the label.
  const ports = planPorts(live.applicationId, input.desired.ports, [], live.ports);
  if (ports instanceof PortConflict) return yield* ports;
  // Nor mounts: a live mount on a declared path, volume or file is refused too.
  if (input.desired.mounts !== undefined) {
    const mounts = planMounts(
      live.applicationId,
      resolveMounts(live.appName, input.desired.mounts),
      [],
      yield* MountApi.ofApplication(live.applicationId),
    );
    if (mounts instanceof ApplicationMountConflict || mounts instanceof ApplicationMountChanged) {
      return yield* mounts;
    }
  }
  // Adoption records no labels either.
  yield* refuseForeignLabel(live.applicationId, input.desired.labels, [], live.labelsSwarm);
  // The service must be the application's own, or shown absent, and a Git
  // source buildable here, as before any later write: the declared one,
  // and the live one the claim leaves in place.
  const service = yield* findService(
    { applicationId: live.applicationId, appName: live.appName, neverDeployed: false },
    "writes",
    placement,
  );
  if (input.desired.git !== undefined) {
    yield* checkGitTarget(
      live.applicationId,
      input.desired.git,
      input.desired.envFile ?? live.createEnvFile,
      placement,
    );
  } else if (live.sourceType === "git") {
    yield* checkGitHost(live.applicationId, placement);
  }
  if (input.desired.git !== undefined && placement._tag === "Server") {
    yield* checkRemoteDestination(live.applicationId, input.desired.git, placement.serverId);
  }
  yield* checkMountedPlacement(live, input.desired.swarm.placement, service);
  // Another declaration may have claimed the same application in this
  // deploy since the plan offered it to both.
  const holder = yield* finalClaim<ApplicationAttributes>(
    TYPE,
    input.fqn,
    stamp,
    live.applicationId,
    (attr) => attr.applicationId,
  );
  if (holder !== undefined) {
    return yield* new ApplicationManagedElsewhere({
      applicationId: live.applicationId,
      fqn: holder,
    });
  }

  const value = workloadMarker(owner, "adopted", live.applicationId);
  const marker = markerLabel(live.labelsSwarm);
  if (marker !== value) {
    yield* (yield* Target).assertWritable;
    // Dokploy replaces the whole map, so it is built from the latest read,
    // which must not hold a listed key either.
    const fresh = yield* guardWitness(live.applicationId, marker, news.serverId ?? null, {
      allowed: [refsOf(input.desired)],
      admission: "claimed",
      placement,
      external,
    });
    yield* refuseServiceAttempt(fresh);
    yield* refuseForeignLabel(live.applicationId, input.desired.labels, [], fresh.labelsSwarm);
    yield* ApplicationApi.update({
      applicationId: live.applicationId,
      labelsSwarm: withMarker(fresh.labelsSwarm, value),
    });
  }
  // What runs now is the baseline: the claim deploys nothing. The env
  // revision stands for the live env, so it is recorded only when that is
  // the declared env. Otherwise the next deploy writes the env and deploys.
  const envRevision =
    news.env !== undefined && sameEnv(live.env ?? Redacted.make(""), news.env)
      ? yield* randomRevision
      : undefined;
  // A Git source counts as built at the declared revision, and the managed
  // Swarm settings as running what the row holds. A command or args the
  // props do not name may hold a token, so it counts only as its revision.
  // What CI deployed is never this resource's rollout.
  const git = liveGit(live);
  const swarmKeys = managedKeys(input.desired.swarm);
  const rollout =
    external === undefined
      ? fingerprintOf(
          {
            image: live.sourceType === "docker" ? (live.dockerImage ?? "") : "",
            command: verifiedSet(live.command, input.desired.command),
            args: verifiedSet(live.args, input.desired.args),
            replicas: live.replicas,
            resources: limitsOf(live),
          },
          envRevision ?? "unmanaged",
          [],
          git && gitRollout(git, live.createEnvFile, input.desired.git?.revision ?? null),
          swarmComponent(swarmOf(live, swarmKeys), undefined, undefined),
        )
      : undefined;
  return toAttributes(
    live,
    {
      ...nodeOf(placement),
      envRevision,
      ports: [],
      rollout,
      // Adoption writes only the marker. A password already on the row
      // cannot be compared with the one in the declaration.
      external:
        external && input.desired.credentials
          ? { ...external, credentialsPending: true }
          : external,
      markerValue: value,
      target: stamp,
      adopted: current.adopted,
      claimed: true,
    },
    {
      command: input.desired.command,
      args: input.desired.args,
      swarm: input.desired.swarm,
      labels: input.desired.labels ?? {},
    },
  );
});

/** Every later reconcile: config, then ports, then the rollout, under the application's lock. */
const converge = Effect.fn(function* (input: Converge) {
  const { current, desired, news, owner, stamp, session } = input;
  const applicationId = current.applicationId;
  const swarmKeys = managedKeys(desired.swarm);
  // A managed label the props leave out is compared with the value state
  // last recorded, which was a declared one.
  const declared = {
    command: desired.command,
    args: desired.args,
    swarm: desired.swarm,
    labels: { ...current.labels, ...desired.labels },
  };
  const attributes = (row: ApplicationApi.ApplicationDetail, book: Bookkeeping) =>
    toAttributes(row, book, declared);
  const target = yield* Target;
  yield* readLive(current, news);
  // Earlier deploys finish before anything is written, so none of them
  // reads half-written config or passes for this deploy.
  const drained = yield* drain(dokployReads, { applicationId, queueTimeout: desired.queueTimeout });
  const live = yield* readLive(current, news);
  yield* checkPlacement(live, news.environmentId, stamp);
  // Only an application this resource created and has not deployed yet
  // may still hold the source Dokploy gives a new one, and only until this
  // reconcile writes its own. Until then any other connection source it
  // holds must name the connection the props or this resource set.
  let admission: Admission =
    !current.adopted && current.rollout === undefined ? "created" : "owned";
  const placement = yield* placementOf(live, news.serverId ?? null, current.nodeId);
  // The row may still hold the refs this resource wrote last, which the
  // source write below clears when the props no longer set them.
  const ownRefs = refsOf(desired);
  yield* checkSupported(live, admission, [ownRefs, ...(current.sourceRefs ?? [])]);
  // CI deploys the image of an external deployment: this reconcile writes
  // the config, never the image, and deploys nothing. Only this resource's
  // own rollouts check managed volumes, so it must manage none.
  const { external } = desired;
  yield* refuseForeignImage(live, external);
  if (
    external !== undefined &&
    [
      current.mounts,
      current.mountsUnsettled,
      current.volumesVerified,
      current.volumesDetached,
    ].some((recorded) => (recorded ?? []).length > 0)
  ) {
    return yield* new ApplicationUnsupported({ applicationId, field: "mounts" });
  }
  const envFile = desired.envFile ?? (current.adopted ? live.createEnvFile : false);
  if (desired.git !== undefined) {
    yield* checkGitTarget(applicationId, desired.git, envFile, placement);
  }

  // The label is the ownership witness, checked again on every write.
  const liveMarker = markerLabel(live.labelsSwarm);
  const reading = readMarker(liveMarker, applicationId, owner);
  if (reading.kind === "foreign") {
    return yield* new ApplicationOwnedElsewhere({ applicationId, owner: reading.owner });
  }
  // Only an application this resource just created or found after an
  // interrupted create has no recorded value; its label is then absent or
  // already this resource's.
  const expected = workloadMarker(owner, current.adopted ? "adopted" : "created", applicationId);
  const witnessed =
    current.markerValue === undefined
      ? liveMarker === undefined || liveMarker === expected
      : current.markerValue === expected && liveMarker === expected;
  if (!witnessed) return yield* new ApplicationOwnershipChanged({ applicationId });

  // Everything is planned before the first write.
  const unsettled = current.portsUnsettled ?? [];
  const portPlan = planPorts(applicationId, desired.ports, current.ports, live.ports, unsettled);
  if (portPlan instanceof PortConflict) return yield* portPlan;
  // Mounts are owned per key, like ports, and read only when the props
  // manage them, state records some, or an interrupted reconcile left
  // paths to settle. Props that omit mounts still deploy the recorded
  // ones, so those must still hold what this resource wrote.
  const declaredMounts = desired.mounts && resolveMounts(live.appName, desired.mounts);
  const recordedMounts = current.mounts ?? [];
  const mountsUnsettled = current.mountsUnsettled ?? [];
  const liveMounts =
    declaredMounts !== undefined || recordedMounts.length + mountsUnsettled.length > 0
      ? yield* MountApi.ofApplication(applicationId)
      : undefined;
  const planned =
    liveMounts &&
    planMounts(applicationId, declaredMounts, recordedMounts, liveMounts, mountsUnsettled);
  if (planned instanceof ApplicationMountConflict || planned instanceof ApplicationMountChanged) {
    return yield* planned;
  }
  const mountPlan = planned && (yield* checkFilesOnDisk(planned, declaredMounts ?? []));
  // Labels are owned per key, like ports.
  const labelKeys = current.labelKeys ?? [];
  const labelsUnsettled = current.labelsUnsettled ?? [];
  yield* refuseForeignLabel(applicationId, desired.labels, labelKeys, live.labelsSwarm);
  // A key an interrupted reconcile was about to set is not managed. The
  // row holding it does not show who set it, so it is never changed or
  // removed, and is kept recorded while labels are left alone; one the row
  // does not hold is dropped.
  const occupied = (current.labelsPending ?? []).filter((key) =>
    Object.hasOwn(live.labelsSwarm ?? {}, key),
  );
  if (desired.labels !== undefined && occupied.length > 0) {
    return yield* new ApplicationLabelConflict({ applicationId, key: occupied[0]! });
  }
  const labelsPending = desired.labels === undefined ? occupied : [];
  // Every label this resource did not set, the listed ones and the marker.
  const labelled = (labels: Readonly<Record<string, string>> | null) => {
    if (desired.labels === undefined) return withMarker(labels, expected);
    const own = new Set([...labelKeys, ...labelsUnsettled]);
    const kept = Object.entries(labels ?? {}).filter(([key]) => !own.has(key));
    return withMarker({ ...Object.fromEntries(kept), ...desired.labels }, expected);
  };
  const wroteLabels =
    canonical(withoutMarker(labelled(live.labelsSwarm))) !==
    canonical(withoutMarker(live.labelsSwarm));
  // Managed keys the containers must not carry: the ones the props drop,
  // or, when they leave labels alone, the removed ones the row no longer
  // holds.
  const removedLabels =
    desired.labels === undefined
      ? labelsUnsettled.filter((key) => !Object.hasOwn(live.labelsSwarm ?? {}, key))
      : [...new Set([...labelKeys, ...labelsUnsettled])].filter(
          (key) => !Object.hasOwn(desired.labels ?? {}, key),
        );
  const env = yield* prepareEnv(news.env);
  const name = news.name ?? current.name;
  const inputs = {
    ...envChange(env, live.env ?? Redacted.make("")),
    ...(live.command === desired.command ? {} : { command: desired.command }),
    ...(sameJson(live.args, desired.args) ? {} : { args: desired.args }),
    ...(live.replicas === desired.replicas ? {} : { replicas: desired.replicas }),
    ...changedLimits(limitsOf(live), desired.resources),
    ...sourceChange(live, desired, envFile),
    // Dokploy does not return the password. Reapply credentials after an
    // interrupted write even if the props reverted to their previous value.
    ...(desired.credentials !== undefined &&
    (current.rolloutPending === true ||
      current.external?.credentialsPending === true ||
      !sameCredentials(input.olds?.source, desired.credentials))
      ? { ...desired.credentials }
      : {}),
    ...changedSwarm(swarmOf(live, swarmKeys), desired.swarm),
  };
  const config = {
    ...(live.name === name ? {} : { name }),
    ...(news.description === undefined || news.description === live.description
      ? {}
      : { description: news.description }),
    // A Docker image is not built, so the env-file setting is not part of
    // what it runs.
    ...(desired.git === undefined && live.createEnvFile !== envFile
      ? { createEnvFile: envFile }
      : {}),
    ...inputs,
  };
  const relabel = liveMarker !== expected || wroteLabels;
  const wrotePorts = portPlan.update.length + portPlan.create.length + portPlan.remove.length > 0;
  // A managed port the props drop must be gone from the service too, unless
  // a port this resource does not manage holds its key now, and so must an
  // unsettled key the props do not list. Props that omit ports leave every
  // live row alone, recorded ones included.
  const left =
    desired.ports === undefined
      ? live.ports
          .filter((row) => current.ports.some((own) => own.portId === row.portId))
          .map((row) => portKey({ published: row.publishedPort, protocol: row.protocol }))
      : [];
  const kept = new Set([...(desired.ports ?? []).map(portKey), ...portPlan.siblings, ...left]);
  const dropped = desired.ports === undefined ? [] : current.ports.map(portKey);
  const removedPorts = [...new Set([...dropped, ...unsettled])].filter((key) => !kept.has(key));
  // Likewise a path a managed mount left, unless a mount this resource
  // does not manage is on it now.
  const recordedMountIds = new Set(recordedMounts.map((mount) => mount.mountId));
  const keptPaths = new Set(
    declaredMounts === undefined
      ? (liveMounts ?? []).map((row) => row.mountPath)
      : [
          ...declaredMounts.map((mount) => mount.mountPath),
          ...(liveMounts ?? [])
            .filter((row) => !recordedMountIds.has(row.mountId))
            .map((row) => row.mountPath),
        ],
  );
  const leftPaths =
    declaredMounts === undefined ? [] : recordedMounts.map((mount) => mount.mountPath);
  // An unfinished change of this resource made the only mounts, after a
  // rollout that deployed none: the service may still run Dokploy's
  // placement for no mounts until the pending deploy pins it.
  const firstMount =
    current.rolloutPending === true &&
    (current.rollout?.mounts ?? []).length === 0 &&
    (liveMounts ?? []).every((row) => recordedMountIds.has(row.mountId));
  const removedMounts = [...new Set([...leftPaths, ...mountsUnsettled])].filter(
    (path) => !keptPaths.has(path),
  );
  // Any mount write deploys: a new path takes effect only then, and a
  // process may read a file only at startup. Neither the content nor a
  // digest of it is recorded, so the rollout stays pending in state from
  // before the write until the deploy succeeds.
  const wroteMounts =
    mountPlan !== undefined &&
    mountPlan.create.length + mountPlan.update.length + mountPlan.remove.length > 0;
  // The mounts the service must run after a deploy: the declared ones, or
  // when the props omit mounts, the recorded rows that are still live.
  const keptMounts =
    declaredMounts ??
    recordedMounts.filter((mount) => liveMounts?.some((row) => row.mountId === mount.mountId));
  const mountCount =
    liveMounts === undefined || mountPlan === undefined
      ? live.mountCount
      : liveMounts.length - mountPlan.remove.length + mountPlan.create.length;
  const envRevision = yield* nextEnvRevision(env, input.olds, current);
  const fingerprintWith = (mounts: ReadonlyArray<string> | undefined) =>
    fingerprintOf(
      desired,
      envRevision ?? current.rollout?.env ?? "unmanaged",
      desired.ports === undefined ? (current.rollout?.ports ?? []) : portsComponent(desired.ports),
      desired.git && gitRollout(desired.git, envFile, desired.git.revision),
      swarmComponent(desired.swarm, desired.labels, current.rollout?.swarm),
      mounts,
    );
  // Props that omit mounts leave the mounts component as the last rollout
  // recorded it, so omitting them deploys nothing. A successful rollout
  // records what it verified it mounts, `keptMounts`, even then.
  const fingerprint = fingerprintWith(
    declaredMounts === undefined ? current.rollout?.mounts : mountsComponent(declaredMounts),
  );
  const keptComponent = mountsComponent(keptMounts);
  // A file whose content the props change deploys even when Dokploy
  // already holds it, as after an edit in the dashboard: the running
  // process may have read the old one. The content is only compared.
  const filesChanged = (declaredMounts ?? []).some(
    (mount) =>
      mount.type === "file" &&
      previousContent(input.olds, mount.key) !== Redacted.value(mount.content),
  );
  const wroteInputs = Object.keys(inputs).length > 0 || wroteLabels || wroteMounts || filesChanged;
  const writes = relabel || Object.keys(config).length > 0 || wrotePorts || wroteMounts;
  const rollouts = (serviceExists: boolean) =>
    external !== undefined
      ? 0
      : rolloutCount({
          desired: fingerprint,
          previous: current.rollout,
          wroteInputs,
          wrotePorts,
          pending: current.rolloutPending === true,
          portsPending: current.portsPending === true,
          serviceExists,
        });
  // The service is found, or shown absent, before anything is written: it
  // must be the application's own, and it decides how many deploys a port
  // move takes.
  const service =
    writes || rollouts(false) > 0
      ? yield* findService(
          {
            applicationId,
            appName: live.appName,
            serviceId: current.serviceId,
            // CI may have deployed an external one since.
            neverDeployed: external === undefined && current.neverDeployed === true,
          },
          "writes",
          placement,
        )
      : undefined;
  const deploying = rollouts(service !== undefined);
  const unpinned = yield* checkMountedPlacement(live, desired.swarm.placement, service, firstMount);
  // A service gone since a rollout mounted a volume, or one that no longer
  // mounts it, would mount an empty one: Docker creates a missing named
  // volume. Each volume of `deployedVolumes` this deploy mounts again must
  // be listed on the placement; a listing that fails or is empty proves
  // nothing.
  const requireVolumes = (deployedVolumes: ReadonlySet<string>) =>
    Effect.gen(function* () {
      for (const mount of keptMounts) {
        if (mount.type !== "volume" || !deployedVolumes.has(mount.volumeName)) continue;
        if (!(yield* DockerApi.volumeListed(mount.volumeName, placement))) {
          return yield* new ApplicationMountVolumeMissing({
            applicationId,
            key: mount.key,
            volumeName: mount.volumeName,
          });
        }
      }
    });
  // The volumes the last successful rollout mounted, those a rollout of an
  // unfinished reconcile verified, this one's rounds included, and those
  // an earlier rollout mounted for a key still managed.
  const lastVolumes = (state: Pick<Bookkeeping, "neverDeployed" | "volumesVerified">) =>
    new Set([
      ...(state.neverDeployed === true ? [] : mountedVolumes(current.rollout?.mounts ?? [])),
      ...(state.volumesVerified ?? []),
      ...(current.volumesDetached ?? []),
    ]);
  // Of those, all when the service `seen` is gone, or else the ones of a
  // key `state` manages that it no longer mounts, such as one a rollout
  // that omitted mounts left off after its row was deleted, or one this
  // reconcile made that the service lost after an earlier round.
  const unmounted = (
    seen: { readonly mounts: ReadonlyArray<DockerApi.ServiceMount> } | undefined,
    state: Pick<Bookkeeping, "neverDeployed" | "volumesVerified" | "mounts">,
  ) =>
    new Set(
      [...lastVolumes(state)].filter(
        (name) =>
          seen === undefined ||
          ((state.mounts ?? []).some(
            (mount) => mount.type === "volume" && mount.volumeName === name,
          ) &&
            !seen.mounts.some((mount) => mount.type === "volume" && mount.source === name)),
      ),
    );
  // Checked before any write, and again on each round's own baseline below.
  if (deploying > 0) yield* requireVolumes(unmounted(service, current));
  // A server's placement already holds one node, the one checked for it,
  // and the node state recorded. Mounts the props omit still deploy.
  if (
    (keptMounts.length > 0 || unpinned) &&
    (writes || deploying > 0) &&
    placement._tag === "Local"
  ) {
    const nodes = yield* DockerApi.nodes(placement);
    if (nodes?.length !== 1) {
      return yield* new ApplicationMountsNeedSingleNode({ applicationId, nodes: nodes?.length });
    }
  }
  // What the source names must be usable before it is written or built.
  const pushed =
    writes || deploying > 0
      ? yield* admitSource(applicationId, desired, stamp, live.serverId)
      : undefined;

  // State records the marker the row carries now; the new one only once
  // the row is seen to carry it. An external deployment records no rollout
  // of this resource, as CI's runs: so the next managed reconcile deploys.
  let book: Bookkeeping = {
    ...bookkeeping(current),
    ...nodeOf(placement),
    markerValue: liveMarker,
    external,
    ...(external === undefined
      ? {}
      : {
          rollout: undefined,
          deploymentId: undefined,
          serviceId: undefined,
          rolloutPending: undefined,
          portsPending: undefined,
          neverDeployed: undefined,
        }),
  };
  // Every write and deploy goes out only while the row still carries it.
  let witness = liveMarker;
  const allowed = [ownRefs, ...(current.sourceRefs ?? [])];
  const guard = Effect.suspend(() =>
    guardWitness(applicationId, witness, news.serverId ?? null, {
      allowed,
      admission,
      placement,
      external,
    }),
  );
  if (writes || deploying > 0) {
    yield* target.assertWritable;
    // Until this reconcile returns, the state row records the marker, and
    // when it deploys, that a rollout is due, so a run that stops part way
    // deploys again next time, twice when the ports move. A reconcile that
    // writes only the name, description or label deploys nothing, then or
    // next time. The port keys it creates or removes stay unsettled until
    // then too.
    const settling = [...new Set([...removedPorts, ...portPlan.create.map(portKey)])];
    if (external !== undefined) {
      // No rollout follows, but a port create whose answer is lost must
      // still fail the next reconcile, as it does after a deploy.
      book = {
        ...book,
        portsUnsettled: nonEmpty(settling),
        // Dokploy reports only the presence of a password. A retry must
        // rewrite it even if the caller reverted to the last applied props.
        external:
          "password" in config && desired.credentials
            ? { ...external, credentialsPending: true }
            : external,
      };
    } else if (deploying > 0) {
      const settlingMounts = [
        ...new Set([
          ...removedMounts,
          ...(mountPlan?.create ?? []).map((mount) => mount.mountPath),
        ]),
      ];
      book = {
        ...book,
        rolloutPending: true,
        portsPending: deploying === 2 || undefined,
        portsUnsettled: settling.length > 0 ? settling : undefined,
        mountsUnsettled: nonEmpty(settlingMounts),
      };
    }
    // Until this reconcile returns, the refs it writes count as its own
    // too, with the ones it may still have to clear.
    const refs = [...(current.sourceRefs ?? []), ownRefs];
    book = {
      ...book,
      sourceRefs: refs.filter(
        (one, index) => refs.findIndex((other) => sameJson(one, other)) === index,
      ),
    };
    yield* checkpointAttempt(input.fqn, TYPE, input.instanceId, attributes(live, book));
  }
  if (relabel) {
    // Dokploy replaces the whole map, so it is built from the latest read,
    // which must not hold a listed key this resource did not set either.
    const fresh = yield* guard;
    yield* refuseForeignLabel(applicationId, desired.labels, labelKeys, fresh.labelsSwarm);
    // Until a read shows the row carries them, the keys this write adds are
    // only pending; until a rollout succeeds, the removed ones stay managed.
    const adding = Object.keys(desired.labels ?? {}).filter((key) => !labelKeys.includes(key));
    if (wroteLabels) {
      book = {
        ...book,
        labelsPending: nonEmpty([...new Set([...labelsPending, ...adding])]),
        labelsUnsettled: nonEmpty(removedLabels),
      };
      yield* checkpointAttempt(input.fqn, TYPE, input.instanceId, attributes(live, book));
    }
    yield* ApplicationApi.update({ applicationId, labelsSwarm: labelled(fresh.labelsSwarm) });
    witness = expected;
    const labeled = yield* guard;
    const set = adding.filter((key) => labeled.labelsSwarm?.[key] === desired.labels?.[key]);
    book = {
      ...book,
      markerValue: expected,
      labelKeys: nonEmpty([...labelKeys, ...set]),
      labelsPending: nonEmpty((book.labelsPending ?? []).filter((key) => !set.includes(key))),
    };
    yield* checkpointAttempt(input.fqn, TYPE, input.instanceId, attributes(labeled, book));
  }
  // One write holds the source, the build, the env-file setting and the
  // rest of the config, so no deploy ever builds or runs half of them.
  if (Object.keys(config).length > 0) {
    yield* guard;
    yield* ApplicationApi.update({ applicationId, ...config });
    if ("sourceType" in config) admission = "owned";
  }

  let ports: ReadonlyArray<ManagedPort> = current.ports;
  if (desired.ports !== undefined) {
    for (const portId of portPlan.remove) {
      yield* guard;
      yield* PortApi.remove(portId).pipe(
        Effect.catchTag("Dokploy.PortNotFound", () => Effect.void),
      );
    }
    for (const port of portPlan.update) {
      yield* guard;
      yield* PortApi.update({ portId: port.portId, ...toTuple(port) });
    }
    ports = [...portPlan.keep, ...portPlan.update];
    for (const port of portPlan.create) {
      yield* guard;
      const row = yield* PortApi.create({ applicationId, ...toTuple(port) });
      ports = [...ports, { ...port, portId: row.portId }];
      book = {
        ...book,
        ports,
        portsUnsettled: book.portsUnsettled?.filter((key) => key !== portKey(port)),
      };
      yield* checkpointAttempt(input.fqn, TYPE, input.instanceId, attributes(live, book));
    }
  }
  if (portPlan.siblings.length > 0) {
    yield* session.note(
      `Application ${live.name} also publishes ${portPlan.siblings.join(", ")}, which it does not manage.`,
    );
  }

  let mounts: ReadonlyArray<ManagedMount> = recordedMounts;
  if (mountPlan !== undefined && declaredMounts !== undefined) {
    // Removing a row keeps its volume; a file goes with its row.
    for (const mount of mountPlan.remove) {
      yield* guard;
      yield* MountApi.remove(mount.mountId).pipe(
        Effect.catchTag("Dokploy.MountNotFound", () => Effect.void),
      );
    }
    for (const change of mountPlan.update) {
      yield* guard;
      yield* MountApi.update({
        mountId: change.mount.mountId,
        ...(change.mountPath === undefined ? {} : { mountPath: change.mountPath }),
        ...(change.content === undefined ? {} : { content: change.content }),
      });
      if (change.content !== undefined) {
        yield* checkFileContent(applicationId, change.mount, change.content);
      }
    }
    mounts = [...mountPlan.keep, ...mountPlan.update.map((change) => change.mount)];
    for (const mount of mountPlan.create) {
      yield* guard;
      const row = yield* MountApi.create(
        mount.type === "volume"
          ? {
              applicationId,
              type: "volume",
              mountPath: mount.mountPath,
              volumeName: mount.volumeName,
            }
          : {
              applicationId,
              type: "file",
              mountPath: mount.mountPath,
              filePath: mount.filePath,
              content: mount.content,
            },
      );
      const managed: ManagedMount =
        mount.type === "volume"
          ? { ...mount, mountId: row.mountId }
          : {
              key: mount.key,
              mountId: row.mountId,
              type: "file",
              mountPath: mount.mountPath,
              filePath: mount.filePath,
            };
      mounts = [...mounts, managed];
      // A recorded key still waiting to be made again stays recorded, with
      // its gone row, until its new row is: a run that stops before then
      // must keep the volume an earlier rollout mounted for it known.
      const waiting = recordedMounts.filter(
        (own) =>
          mountPlan.create.some((next) => next.key === own.key) &&
          !mounts.some((made) => made.key === own.key),
      );
      book = {
        ...book,
        mounts: [...mounts, ...waiting],
        mountsUnsettled: nonEmpty(
          (book.mountsUnsettled ?? []).filter((path) => path !== mount.mountPath),
        ),
      };
      yield* checkpointAttempt(input.fqn, TYPE, input.instanceId, attributes(live, book));
      if (mount.type === "file") yield* checkFileContent(applicationId, managed, mount.content);
    }
  }
  if (declaredMounts !== undefined && (mountPlan?.siblings.length ?? 0) > 0) {
    yield* session.note(
      `Application ${live.name} also mounts ${mountPlan!.siblings.join(", ")}, which it does not manage.`,
    );
  }

  let deployed: RolloutSucceeded | undefined;
  if (deploying > 0) {
    // Swarm's ingress serves moved ports only after a second update of an
    // existing service, so a port change deploys twice.
    for (let round = 0; round < deploying; round++) {
      const ready =
        round === 0
          ? drained
          : yield* drain(dokployReads, { applicationId, queueTimeout: desired.queueTimeout });
      // Once the first deploy is sent, state no longer says there was none.
      const sending =
        book.neverDeployed === true
          ? Effect.suspend(() => {
              book = { ...book, neverDeployed: undefined };
              return checkpointAttempt(input.fqn, TYPE, input.instanceId, attributes(live, book));
            })
          : Effect.void;
      const sendChecked = Effect.andThen(
        Effect.flatMap(guard, (fresh) => checkBuilt(fresh, desired, envFile, "send")),
        sending,
      );
      // Both checks run before the send, so they share one error type.
      type Admission = typeof sendChecked | ReturnType<typeof requireVolumes>;
      const afterBaseline: Effect.Effect<
        void,
        Effect.Error<Admission>,
        Effect.Services<Admission>
      > = sendChecked;
      deployed = yield* rollout(placedReads(placement), ready, {
        applicationId,
        appName: live.appName,
        // Each round starts from the service the one before it verified.
        serviceId: deployed?.serviceId ?? service?.id,
        neverDeployed: book.neverDeployed === true,
        logicalId: input.fqn,
        // Every build tags this image, or the registry's name for it.
        image:
          desired.git === undefined
            ? desired.image
            : pushed === undefined
              ? `${live.appName}:latest`
              : pushedImage(pushed, live.appName),
        replicas: desired.replicas,
        config: {
          command: desired.command,
          args: desired.args,
          resources: desired.resources,
          env: env === undefined ? undefined : swarmEnv(env.text),
          ports: desired.ports,
          removedPorts,
          swarm: { settings: desired.swarm, mountCount },
          labels: { present: desired.labels ?? {}, absent: removedLabels },
          ...(keptMounts.length + removedMounts.length === 0
            ? {}
            : {
                mounts: {
                  appName: live.appName,
                  present: keptMounts,
                  absent: removedMounts,
                },
              }),
        },
        timeout: desired.timeout,
        settle: desired.settle,
        // The service may be gone since admission or the round before.
        checkBaseline: ({ service: seen }) => requireVolumes(unmounted(seen, book)),
        afterBaseline,
      }).pipe(
        Effect.catchTag("Dokploy.DeploymentFailed", (failed) =>
          desired.git === undefined ? Effect.fail(failed) : buildFailure(failed, placement),
        ),
      );
      // Recorded before anything else can fail, so a later round or a retry
      // that finds the service gone checks these volumes too.
      const verified = new Set([...(book.volumesVerified ?? []), ...mountedVolumes(keptComponent)]);
      if (verified.size > (book.volumesVerified?.length ?? 0)) {
        book = { ...book, volumesVerified: [...verified] };
        yield* checkpointAttempt(input.fqn, TYPE, input.instanceId, attributes(live, book));
      }
      yield* Effect.flatMap(guard, (fresh) => checkBuilt(fresh, desired, envFile, "success"));
    }
  }

  const after = writes
    ? yield* Effect.flatMap(ApplicationApi.one(applicationId), (row) =>
        onServer(row, news.serverId ?? null),
      )
    : live;
  // A volume a rollout mounted stays known while its key stays managed,
  // even when this rollout left it off; the props dropping the key forget it.
  const mountedNow = mountedVolumes(
    (deployed === undefined ? current.rollout?.mounts : keptComponent) ?? [],
  );
  const volumesDetached = [...lastVolumes(current)].filter(
    (name) =>
      !mountedNow.has(name) &&
      mounts.some((mount) => mount.type === "volume" && mount.volumeName === name),
  );
  return attributes(after, {
    ...book,
    external,
    envRevision,
    ports,
    rollout: deployed === undefined ? book.rollout : fingerprintWith(keptComponent),
    deploymentId: deployed?.deploymentId ?? book.deploymentId,
    serviceId: deployed?.serviceId ?? book.serviceId,
    commit:
      desired.git === undefined
        ? undefined
        : deployed === undefined
          ? current.commit
          : deployed.commit,
    rolloutPending: undefined,
    portsPending: undefined,
    portsUnsettled: undefined,
    mounts: declaredMounts === undefined ? current.mounts : mounts,
    mountsUnsettled: undefined,
    volumesVerified: undefined,
    volumesDetached: nonEmpty(volumesDetached),
    labelKeys: nonEmpty(
      desired.labels === undefined
        ? labelKeys.filter((key) => !removedLabels.includes(key))
        : Object.keys(desired.labels),
    ),
    labelsPending: nonEmpty(labelsPending),
    labelsUnsettled: undefined,
    sourceRefs: writes || deploying > 0 ? [ownRefs] : current.sourceRefs,
  });
});

/**
 * `plan` with the content of each file mount it would not write, kept or
 * only moved, written again when the file on the server does not hold the
 * declared content or cannot be read. Dokploy's row can match while the
 * file does not.
 */
const checkFilesOnDisk = Effect.fn(function* (
  plan: MountPlan,
  declared: ReadonlyArray<DesiredMount>,
) {
  /** The declared content when the file on the server does not hold it, or `undefined`. */
  const stale = Effect.fn(function* (mount: ManagedMount) {
    const wanted = declared.find((other) => other.key === mount.key);
    if (mount.type !== "file" || wanted?.type !== "file") return undefined;
    const seen = yield* MountApi.readFileContent(mount.mountId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    return seen !== undefined && Redacted.value(seen) === Redacted.value(wanted.content)
      ? undefined
      : wanted.content;
  });
  const keep: Array<ManagedMount> = [];
  const update: Array<MountUpdate> = [];
  for (const change of plan.update) {
    const content = change.content ?? (yield* stale(change.mount));
    update.push(content === undefined ? change : { ...change, content });
  }
  for (const mount of plan.keep) {
    const content = yield* stale(mount);
    if (content === undefined) keep.push(mount);
    else update.push({ mount, content });
  }
  return { ...plan, keep, update } satisfies MountPlan;
});

/**
 * Fail with {@link ApplicationMountContentUnverified} unless the file of
 * `mount` on the server holds `content`. The content is only compared.
 */
const checkFileContent = Effect.fn(function* (
  applicationId: string,
  mount: ManagedMount,
  content: Redacted.Redacted<string>,
) {
  const seen = yield* MountApi.readFileContent(mount.mountId);
  if (Redacted.value(seen) !== Redacted.value(content)) {
    return yield* new ApplicationMountContentUnverified({
      applicationId,
      key: mount.key,
      mountId: mount.mountId,
    });
  }
});

/**
 * Fail before anything is written unless a Git source can be built and
 * deployed on `placement`: the env file off when the build publishes the
 * checkout, a Swarm of exactly one node, since the image stays where it
 * was built, and no enabled patch, since one changes the checkout before
 * the build.
 */
const checkGitTarget = Effect.fn(function* (
  applicationId: string,
  git: DesiredGit,
  envFile: boolean,
  placement: DockerApi.Placement,
) {
  if (envFile && publishesCheckout(git.build)) {
    return yield* new ApplicationUnsupported({ applicationId, field: "createEnvFile" });
  }
  yield* checkGitHost(applicationId, placement);
});

/**
 * Fail with {@link ApplicationReplacementRefused} unless a gone application
 * that `recorded` describes may be made again for `props`. A new one gets
 * a new `appName`, so a default volume name would name a new, empty
 * volume, and Docker keeps the old one. So it is refused while the
 * attributes record a volume mount or unsettled mount paths, or the props
 * declare a volume mount or their mounts are not known yet.
 */
const checkReplaceable = Effect.fn(function* (
  applicationId: string,
  recorded: Partial<Pick<ApplicationAttributes, "mounts" | "mountsUnsettled">>,
  props: unknown,
) {
  const refuse = (reason: ApplicationReplacementRefused["reason"]) =>
    new ApplicationReplacementRefused({ applicationId, reason });
  const mounts = Array.isArray(recorded.mounts) ? recorded.mounts : [];
  const unsettled = Array.isArray(recorded.mountsUnsettled) ? recorded.mountsUnsettled : [];
  if (unsettled.length > 0 || mounts.some((mount) => mount.type === "volume")) {
    return yield* refuse("gone-with-volumes");
  }
  const declared = (props as { readonly mounts?: unknown } | undefined)?.mounts;
  if (declared === undefined) return;
  // Only the type of each mount matters; a file's content may wait.
  const plain = (value: unknown): value is Record<string, unknown> =>
    isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const types = plain(declared)
    ? Object.values(declared).map((mount) => (plain(mount) ? mount.type : mount))
    : undefined;
  if (types === undefined || !types.every((type) => isResolved(type))) {
    return yield* refuse("gone-mounts-unknown");
  }
  if (types.includes("volume")) return yield* refuse("gone-with-volumes");
});

/**
 * The attributes of each generation the state row at `fqn` still records,
 * newest first: the row's own, as drift repair keeps it, and each one a
 * replacement replaces.
 */
const recordedGenerations = Effect.fn(function* (fqn: string) {
  const found: Array<Partial<ApplicationAttributes> & { readonly applicationId: string }> = [];
  let row: unknown = yield* stateRow(fqn, TYPE);
  while (isObject(row)) {
    const attr = row.attr;
    if (isObject(attr) && typeof attr.applicationId === "string") {
      found.push(attr as Partial<ApplicationAttributes> & { readonly applicationId: string });
    }
    row = row.old;
  }
  return found;
});

/**
 * Whether the live mount rows or files differ from what `declared` and
 * state record, so that a reconcile would write, deploy or refuse: a
 * managed row gone, moved, or holding another volume or file, a row on a
 * declared or unsettled path that state does not record, or a file on the
 * server that does not hold the declared content. Props that omit mounts
 * check only the recorded rows. The content is only compared.
 */
const mountsDrifted = Effect.fn(function* (
  output: ApplicationAttributes,
  declared: ReadonlyArray<DesiredMount> | undefined,
) {
  const recorded = output.mounts ?? [];
  const unsettled = output.mountsUnsettled ?? [];
  if (declared === undefined && recorded.length + unsettled.length === 0) return false;
  const live = yield* MountApi.ofApplication(output.applicationId);
  const plan = planMounts(output.applicationId, declared, recorded, live, unsettled);
  if (plan instanceof ApplicationMountConflict || plan instanceof ApplicationMountChanged) {
    return true;
  }
  if (plan.create.length + plan.update.length + plan.remove.length > 0) return true;
  if (declared === undefined) return false;
  return (yield* checkFilesOnDisk(plan, declared)).update.length > 0;
});

/** The content the props `olds` gave file mount `key`, or `undefined`. */
const previousContent = (olds: unknown, key: string) => {
  const mount = (olds as { readonly mounts?: Record<string, unknown> } | undefined)?.mounts?.[key];
  if (!isObject(mount) || mount.type !== "file") return undefined;
  const content = mount.content;
  return Redacted.isRedacted(content) ? Redacted.value(content) : content;
};

/** Whether the source props `olds` held give the same credentials as `desired`. */
const sameCredentials = (olds: unknown, desired: DesiredCredentials) => {
  const credentials = (olds as { readonly credentials?: Partial<DesiredCredentials> } | undefined)
    ?.credentials;
  return (
    credentials?.registryUrl === desired.registryUrl &&
    credentials.username === desired.username &&
    Redacted.isRedacted(credentials.password) &&
    Redacted.value(credentials.password) === Redacted.value(desired.password)
  );
};

/**
 * Fail on a known source value that would put a credential in the plan or
 * state in clear, before either can hold it. A value not known yet is
 * checked later.
 */
const checkSecrets = (props: unknown) =>
  checkKnownSource((props as { readonly source?: unknown } | undefined)?.source);

/** The web server's `buildsConcurrency`, or `undefined` when it cannot be read. */
const buildsConcurrency = DokploySettings.getWebServerSettings({}).pipe(
  query(
    "settings.getWebServerSettings",
    Schema.NullOr(
      Schema.Struct({ buildsConcurrency: Schema.optional(Schema.NullOr(Schema.Number)) }),
    ),
  ),
  // Dokploy builds one at a time when the column is null.
  Effect.map((settings) =>
    settings === null || settings.buildsConcurrency === undefined
      ? undefined
      : (settings.buildsConcurrency ?? 1),
  ),
  Effect.orElseSucceed(() => undefined),
);

/** The name the service runs a build pushed to `registry` under, as Dokploy tags it. */
const pushedImage = (registry: RegistryApi.RegistryRow, appName: string) => {
  const prefix = (registry.imagePrefix || registry.username).toLowerCase();
  const name = `${prefix}/${appName}:latest`;
  return registry.registryUrl === "" ? name : `${registry.registryUrl}/${name}`;
};

/**
 * Fail before anything is written unless what the source names is
 * usable: an SSH key in the organization, with builds running one at a
 * time where the application builds, the Dokploy host or `serverId`; a
 * connection that exists and can clone; a push registry in the
 * organization, which it answers.
 */
const admitSource = Effect.fn(function* (
  applicationId: string | undefined,
  desired: DesiredSource,
  stamp: TargetStamp,
  serverId: string | null | undefined,
) {
  const { git } = desired;
  if (git === undefined) return undefined;
  const { repo } = git;
  if (repo.type === "git" && repo.sshKeyId !== null) {
    const sshKeyId = repo.sshKeyId;
    if (!(yield* SshKeyApi.all()).some((key) => key.sshKeyId === sshKeyId)) {
      return yield* new SshKeyApi.SshKeyNotFound({ sshKeyId });
    }
    // Dokploy queues a deploy on the server it builds on, and that
    // server's own setting sizes the queue: the web server's for the
    // Dokploy host, the server row's for a remote server.
    const concurrency =
      serverId === undefined || serverId === null
        ? yield* buildsConcurrency
        : yield* ServerApi.buildsConcurrency(serverId).pipe(Effect.orElseSucceed(() => undefined));
    if (concurrency !== 1) {
      return yield* new ApplicationSshBuildsConcurrency({
        applicationId,
        buildsConcurrency: concurrency,
        ...(serverId === undefined || serverId === null ? {} : { serverId }),
      });
    }
  }
  if (repo.type !== "git") {
    const id =
      repo.type === "gitea" ? repo.giteaId : repo.type === "gitlab" ? repo.gitlabId : repo.githubId;
    const row = (yield* GitProviderApi.all()).find(
      (item) =>
        item.organizationId === stamp.organizationId &&
        (item.gitea?.giteaId ?? item.gitlab?.gitlabId ?? item.github?.githubId) === id &&
        item.providerType === repo.type,
    );
    if (row === undefined) {
      return yield* new GitProviderApi.GitConnectionNotFound({ provider: repo.type, id });
    }
    if (serverId !== undefined && serverId !== null && repo.type !== "github") {
      yield* checkRemoteConnection(applicationId, serverId, repo.type, id);
    }
    // Dokploy's own readiness flag wants a Gitea refresh token, which a
    // token connection has not, so Gitea is asked to list repositories.
    if (repo.type === "gitea") yield* GitProviderApi.testGitea(id);
    else if (!(row.gitlab?.isConfigured ?? row.github?.isConfigured ?? false)) {
      return yield* new ApplicationConnectionNotConfigured({ provider: repo.type, id });
    }
  }
  if (git.registryId === null) return undefined;
  const registry = yield* RegistryApi.one(git.registryId);
  if (registry.organizationId !== stamp.organizationId) {
    return yield* new RegistryApi.RegistryNotFound({ registryId: git.registryId });
  }
  if (serverId !== undefined && serverId !== null) {
    yield* checkRemoteRegistry(applicationId, serverId, git.registryId, registry.registryUrl);
  }
  return registry;
});

/**
 * Fail unless a Git source's connection and push registry are reached
 * from `serverId` where the panel would reach them, as
 * {@link admitSource} checks them before a create or a write. A claim
 * writes only the label, but a claimed application builds there next.
 */
const checkRemoteDestination = Effect.fn(function* (
  applicationId: string,
  git: DesiredGit,
  serverId: string,
) {
  const { repo } = git;
  if (repo.type === "gitea")
    yield* checkRemoteConnection(applicationId, serverId, "gitea", repo.giteaId);
  if (repo.type === "gitlab") {
    yield* checkRemoteConnection(applicationId, serverId, "gitlab", repo.gitlabId);
  }
  if (git.registryId !== null) {
    const registry = yield* RegistryApi.one(git.registryId);
    yield* checkRemoteRegistry(applicationId, serverId, git.registryId, registry.registryUrl);
  }
});

/**
 * Fail unless the server reaches the push registry at `registryUrl` where
 * the panel would: the server logs in and pushes to the registry's host
 * as it resolves it there (`getRegistryCommands` in
 * `utils/cluster/upload.ts:117-139`). An empty URL is Docker Hub.
 */
const checkRemoteRegistry = (
  applicationId: string | undefined,
  serverId: string,
  registryId: string,
  registryUrl: string,
) => {
  if (registryUrl === "") return Effect.void;
  const host = hostOf(registryUrl);
  return host === undefined || hostRelative(host)
    ? Effect.fail(
        new ApplicationRemoteCredentialRefused({
          applicationId,
          serverId,
          source: "registry",
          id: registryId,
          reason: "host-relative",
        }),
      )
    : Effect.void;
};

/**
 * Fail unless a Gitea or GitLab connection clones from a remote server
 * where the panel would: Dokploy clones from its internal URL when set,
 * else its URL, with the token in a header (`cloneGiteaRepository` in
 * `utils/providers/gitea.ts:172-180`, `getGitlabCloneUrl` in
 * `utils/providers/gitlab.ts:110-123`), over http unless the URL says
 * https (Gitea takes a URL with no scheme as https). So the connection
 * must have no internal URL, and an https URL whose host means the same
 * machine from anywhere. A GitHub clone always goes to an https URL
 * (`normalizeGithubUrl` in `utils/providers/github.ts:54-57`).
 */
const checkRemoteConnection = Effect.fn(function* (
  applicationId: string | undefined,
  serverId: string,
  source: "gitea" | "gitlab",
  id: string,
) {
  const { url, internalUrl } =
    source === "gitea"
      ? yield* Effect.map(GitProviderApi.oneGitea(id), (row) => ({
          url: row.giteaUrl,
          internalUrl: row.giteaInternalUrl,
        }))
      : yield* Effect.map(GitProviderApi.oneGitLab(id), (row) => ({
          url: row.gitlabUrl,
          internalUrl: row.gitlabInternalUrl,
        }));
  const host = hostOf(url);
  const reason: RemoteCredentialRefusal | undefined =
    (internalUrl ?? "") !== ""
      ? "internal-url"
      : (source === "gitea" ? url.startsWith("http://") : !url.startsWith("https://"))
        ? "not-https"
        : host === undefined || hostRelative(host)
          ? "host-relative"
          : undefined;
  if (reason !== undefined) {
    return yield* new ApplicationRemoteCredentialRefused({
      applicationId,
      serverId,
      source,
      id,
      reason,
    });
  }
});

/**
 * Fail unless the application's Git source builds on one node, with no
 * enabled patch. A server's placement already holds one node, the one
 * checked for it.
 */
const checkGitHost = Effect.fn(function* (applicationId: string, placement: DockerApi.Placement) {
  if (placement._tag === "Local") yield* checkSingleNode(applicationId, placement);
  if ((yield* PatchApi.enabledCount(applicationId)) > 0) {
    return yield* new ApplicationUnsupported({ applicationId, field: "patches" });
  }
});

/**
 * Swarm runs a task with a mount on the node that holds its data, which
 * Dokploy's default placement keeps on a manager. The next deploy applies
 * the declared placement, or else the row's, which may never have been
 * deployed, so fail unless it is the one `service` runs, or with no
 * service, the row's.
 *
 * With `firstMount`, the mounts come from an unfinished change of this
 * resource after a rollout that deployed none, so a service that mounts
 * nothing and runs Dokploy's default for no mounts passes too, when the
 * next deploy applies Dokploy's default. Then the answer is `true`, and
 * the deploy must still check that the Swarm has one node.
 */
const checkMountedPlacement = (
  live: ApplicationApi.ApplicationDetail,
  declared: SwarmSettings["placement"],
  service: DockerApi.Service | undefined,
  firstMount = false,
): Effect.Effect<boolean, ApplicationUnsupported> => {
  if (live.mountCount === 0) return Effect.succeed(false);
  const next = declared === undefined ? live.placementSwarm : declared;
  const stays =
    service === undefined
      ? samePlacement(next, live.placementSwarm, live.mountCount)
      : SWARM.placement.runs(next, service.settings.placement, live.mountCount);
  if (stays) return Effect.succeed(false);
  const unpinned =
    firstMount &&
    next === null &&
    service !== undefined &&
    explicitMounts(service.mounts, live.shmSize).length === 0 &&
    SWARM.placement.runs(null, service.settings.placement, 0);
  return unpinned
    ? Effect.succeed(true)
    : Effect.fail(
        new ApplicationUnsupported({ applicationId: live.applicationId, field: "placement" }),
      );
};

/** Fail unless Swarm lists exactly one node, where a Git build's image stays. */
const checkSingleNode = Effect.fn(function* (
  applicationId: string | undefined,
  placement: DockerApi.Placement,
) {
  const nodes = yield* DockerApi.nodes(placement);
  if (nodes?.length !== 1) {
    return yield* new ApplicationSingleNodeRequired({ applicationId, nodes: nodes?.length });
  }
});

/** How many lines of a failed build's log are read for {@link killedForMemory}. */
const BUILD_LOG_TAIL = 200;

/** How long the build log diagnostic may hold up a failure that is already known. */
const BUILD_LOG_BUDGET = Duration.seconds(10);

/**
 * Fail unless the application still runs on `placement`: on the same
 * server, whose Swarm is still the one node recorded. Dokploy reads a
 * deployment's log on the application's current server
 * (`routers/deployment.ts:297-319`), since an application's deployment
 * row keeps no server of its own (`services/deployment.ts:164-176`).
 */
const stillPlaced = Effect.fn(function* (applicationId: string, placement: DockerApi.Placement) {
  const live = yield* ApplicationApi.one(applicationId);
  yield* onServer(live, placement._tag === "Server" ? placement.serverId : null);
  if (placement._tag === "Server") yield* serverPlacement(placement.serverId, placement.nodeId);
});

/**
 * Fail with `failed`, marked `likelyOutOfMemory` when Dokploy marked a
 * Git build's deployment as failed and the end of its log shows a kill in
 * the build step that failed ({@link killedForMemory}). The log is read
 * only between two reads that show the application still on `placement`,
 * where it was built, and within {@link BUILD_LOG_BUDGET}. A log that
 * cannot be read in time or there leaves `failed` unmarked. The log is
 * only tested, never kept.
 */
const buildFailure = Effect.fn(function* (
  failed: DeploymentFailed,
  placement: DockerApi.Placement,
) {
  if (failed.reason !== "deployment-error") return yield* failed;
  const killed = yield* Effect.gen(function* () {
    yield* stillPlaced(failed.applicationId, placement);
    const log = yield* DeploymentApi.readLogs(failed.deploymentId, BUILD_LOG_TAIL);
    const shown = killedForMemory(log);
    yield* stillPlaced(failed.applicationId, placement);
    return shown;
  }).pipe(
    Effect.timeout(BUILD_LOG_BUDGET),
    Effect.orElseSucceed(() => false),
  );
  if (!killed) return yield* failed;
  return yield* new DeploymentFailed({
    applicationId: failed.applicationId,
    deploymentId: failed.deploymentId,
    status: failed.status,
    reason: failed.reason,
    ...(failed.failures === undefined ? {} : { failures: failed.failures }),
    ...(failed.exitCode === undefined ? {} : { exitCode: failed.exitCode }),
    likelyOutOfMemory: true,
  });
});

/**
 * Fail with {@link ApplicationSourceChanged} unless the row still holds the
 * source, build and env-file setting this deploy wrote, with nothing this
 * provider refuses and, for a Git source, no enabled patch. Run on the
 * read right before the deploy is sent and again before it counts as done.
 */
const checkBuilt = Effect.fn(function* (
  live: ApplicationApi.ApplicationDetail,
  desired: DesiredApplication,
  envFile: boolean,
  at: ApplicationSourceChanged["at"],
) {
  const refused =
    (yield* Effect.result(checkSupported(live, "owned", [refsOf(desired)])))._tag === "Failure";
  const changed =
    refused ||
    Object.keys(sourceChange(live, desired, envFile)).length > 0 ||
    live.createEnvFile !== envFile ||
    (desired.git !== undefined && (yield* PatchApi.enabledCount(live.applicationId)) > 0);
  if (changed) {
    return yield* new ApplicationSourceChanged({ applicationId: live.applicationId, at });
  }
});

/**
 * The application's Swarm service on the Docker of `placement`, or
 * `undefined` when it has none. One that can be neither found nor shown
 * absent fails before `withheld` is done.
 */
export const findService = Effect.fn(function* (
  query: DockerApi.ServiceQuery,
  withheld: DockerApi.ServiceUnverifiable["withheld"],
  placement: DockerApi.Placement = DockerApi.LOCAL,
) {
  const resolved = yield* DockerApi.resolveService(query, placement);
  if (resolved._tag === "Unverifiable") {
    return yield* new DockerApi.ServiceUnverifiable({
      applicationId: query.applicationId,
      appName: query.appName,
      reason: resolved.reason,
      withheld,
    });
  }
  return resolved._tag === "Found" ? resolved.service : undefined;
});

/** Fail unless `labels` still carry exactly `value`. */
const checkWitness = (live: ApplicationApi.ApplicationDetail, value: string | undefined) =>
  value !== undefined && markerLabel(live.labelsSwarm) === value
    ? Effect.void
    : Effect.fail(new ApplicationOwnershipChanged({ applicationId: live.applicationId }));

/** How many seconds destroy waits for a deleted application's tasks to stop. */
const TASKS_GONE_WITHIN = 30;

/** Wait until the deleted application's service runs no task, or note what is left. */
export const awaitTasksGone = Effect.fn(function* (
  appName: string,
  session: { readonly note: (note: string) => Effect.Effect<void> },
) {
  for (let second = 0; second < TASKS_GONE_WITHIN; second++) {
    const tasks = yield* DockerApi.tasks(appName, DockerApi.LOCAL).pipe(
      Effect.catchTag("Dokploy.RolloutUnverifiable", () => Effect.succeed(undefined)),
    );
    if (tasks === undefined) break;
    if (!tasks.some((task) => task.desired === "running")) return;
    yield* Effect.sleep(Duration.seconds(1));
  }
  yield* session.note(`Swarm service ${appName} may still have running tasks.`);
});

/**
 * Wait until the deleted application's service is shown gone from its
 * server, or fail with {@link ApplicationServiceRemovalUnconfirmed}.
 * Dokploy removes it over SSH and answers the delete even when that
 * failed (`remote/main/application.delete.ssh-cut.json`), and an empty
 * task list from a server proves nothing, so only the absence proof
 * counts: a service found, or one neither found nor shown absent, keeps
 * the wait going.
 */
export const awaitServiceGone = Effect.fn(function* (
  query: Pick<DockerApi.ServiceQuery, "applicationId" | "appName"> & {
    readonly serviceId?: string | undefined;
  },
  placement: ServerPlacement,
) {
  const { applicationId, appName } = query;
  // A service with the name but without the application's label is
  // another's, and ends the wait.
  const shown = DockerApi.resolveService(
    { applicationId, appName, neverDeployed: false },
    placement,
  ).pipe(
    Effect.map((resolved) => (resolved._tag === "Absent" ? ("absent" as const) : undefined)),
    Effect.catchTag("Dokploy.ServiceOwnershipUnclear", (unclear) =>
      Effect.succeed({ foreign: unclear.serviceId }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const seen = yield* shown.pipe(
    Effect.repeat({
      until: (result) => result !== undefined,
      schedule: Schedule.spaced("1 second"),
    }),
    Effect.timeoutOption(Duration.seconds(TASKS_GONE_WITHIN)),
  );
  const result = Option.getOrUndefined(seen);
  if (result === "absent") return;
  if (result !== undefined) {
    return yield* new ApplicationServiceNotOwned({
      applicationId,
      appName,
      serverId: placement.serverId,
      serviceId: result.foreign,
    });
  }
  return yield* new ApplicationServiceRemovalUnconfirmed({
    applicationId,
    appName,
    serverId: placement.serverId,
    nodeId: placement.nodeId,
    ...(query.serviceId === undefined || query.serviceId === ""
      ? {}
      : { serviceId: query.serviceId }),
  });
});

/**
 * {@link awaitServiceGone} for an application on a server whose row is
 * already gone, as after a destroy whose delete answered but whose proof
 * failed, on the server and node state recorded. Nothing is deleted by
 * name.
 */
const recordedServiceGone = Effect.fn(function* (
  output: Pick<
    ApplicationAttributes,
    "applicationId" | "appName" | "serverId" | "nodeId" | "serviceId"
  >,
) {
  if (output.serverId === undefined) return;
  const placement =
    output.nodeId === undefined
      ? yield* serverPlacement(output.serverId, undefined)
      : (DockerApi.onServer(output.serverId, output.nodeId) as ServerPlacement);
  yield* awaitServiceGone(output, placement);
});

export const ApplicationProvider = () =>
  Provider.succeed(Application, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["applicationId", "appName"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ApplicationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      yield* checkSecrets(news);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const applicationId = (news as { readonly applicationId?: unknown }).applicationId;
      // A string is a resolved id; an unresolved one is checked in reconcile.
      if (typeof applicationId === "string" && applicationId !== output.applicationId) {
        return yield* new ApplicationIdChanged({ from: output.applicationId, to: applicationId });
      }
      const refuse = (reason: ApplicationReplacementRefused["reason"]) =>
        new ApplicationReplacementRefused({ applicationId: output.applicationId, reason });
      // An application never moves to another environment: a replacement
      // would delete the working one before its replacement could be
      // checked. One whose environment is not known yet is refused too.
      const environmentId = (news as { readonly environmentId?: unknown }).environmentId;
      if (!isResolved(environmentId) || environmentId !== output.environmentId) {
        if (output.claimed !== true && typeof environmentId === "string") {
          return yield* new ApplicationNotInEnvironment({
            applicationId: output.applicationId,
            environmentId,
          });
        }
        return yield* refuse("environment");
      }
      // Nor to another server: Dokploy cannot move one through its API. One
      // whose server is not known yet is refused too.
      const serverId = (news as { readonly serverId?: unknown }).serverId;
      if (!isResolved(serverId) || serverId !== output.serverId) {
        if (output.claimed !== true && isResolved(serverId)) {
          return yield* new ApplicationNotOnServer({
            applicationId: output.applicationId,
            serverId: typeof serverId === "string" ? serverId : null,
            live: output.serverId ?? null,
          });
        }
        return yield* refuse("server");
      }
      // The application id is stable, so one that is gone is replaced, not
      // made again by an update; there is nothing left to delete first.
      // Every diff in this deploy plan gets the same answer. An application
      // adopted or named by id is not this stack's to replace.
      const exists = yield* applicationExists(
        output.target,
        output.applicationId,
        output.environmentId,
        output.serverId ?? null,
      );
      if (!exists) {
        if (output.adopted || applicationId !== undefined) return yield* refuse("gone");
        // A new application gets a new appName, so its volumes could be new and empty.
        yield* checkReplaceable(output.applicationId, output, news);
        return { action: "replace" as const };
      }
      if (output.rolloutPending === true) return { action: "update" as const };
      if (!isResolved(news)) return undefined;
      const desired = yield* checkProps(news);
      const env = yield* prepareEnv(news.env);
      const previousEnv = olds?.env === undefined ? undefined : yield* prepareEnv(olds.env);
      const envChanged =
        env !== undefined &&
        (output.envRevision === undefined ||
          previousEnv === undefined ||
          Redacted.value(previousEnv.text) !== Redacted.value(env.text));
      const portsChanged =
        desired.ports !== undefined &&
        !sameJson(
          portsComponent(desired.ports),
          portsComponent(output.ports.map(({ portId: _, ...port }) => port)),
        );
      // The attributes never hold a file's content, so a change shows
      // against the last props here, and against the file on the server below.
      const mountsChanged =
        desired.mounts !== undefined &&
        (!sameJson(
          mountsComponent(resolveMounts(output.appName, desired.mounts)),
          mountsComponent(output.mounts ?? []),
        ) ||
          (output.mountsUnsettled ?? []).length > 0 ||
          desired.mounts.some(
            (mount) =>
              mount.type === "file" &&
              previousContent(olds, mount.key) !== Redacted.value(mount.content),
          ));
      const envFile = desired.envFile ?? (output.adopted ? output.envFile : false);
      // A managed Swarm setting changed when the row holds another value,
      // or the last rollout deployed another one. CI deploys an external
      // image, so there only the row counts.
      const { external } = desired;
      const swarmChanged =
        SWARM_KEYS.some(
          (key) =>
            desired.swarm[key] !== undefined &&
            canonical(desired.swarm[key]) !== canonical(output.swarm?.[key]),
        ) ||
        (external === undefined &&
          !sameJson(
            swarmComponent(desired.swarm, desired.labels, output.rollout?.swarm),
            output.rollout?.swarm,
          ));
      // Managed labels changed when the row holds another value of a listed
      // one, or still holds one the props drop.
      const labels = desired.labels;
      const labelsChanged =
        labels !== undefined &&
        (Object.entries(labels).some(([key, value]) => output.labels?.[key] !== value) ||
          (output.labelKeys ?? []).some(
            (key) => !Object.hasOwn(labels, key) && output.labels?.[key] !== undefined,
          ));
      const changed =
        // Switching to or from an external deployment, or its repository.
        output.external?.repository !== external?.repository ||
        output.external?.credentialsPending === true ||
        output.external?.autoDeploy === true ||
        (news.name !== undefined && news.name !== output.name) ||
        (news.description !== undefined && news.description !== output.description) ||
        sourceChanged(
          { image: output.image, source: output.source, rollout: output.rollout?.source },
          desired,
          envFile,
        ) ||
        (desired.credentials !== undefined &&
          !sameCredentials(olds?.source, desired.credentials)) ||
        output.envFile !== envFile ||
        desired.command !== output.command ||
        !sameJson(desired.args, output.args) ||
        desired.replicas !== output.replicas ||
        !sameJson(desired.resources, output.resources) ||
        envChanged ||
        portsChanged ||
        mountsChanged ||
        swarmChanged ||
        labelsChanged;
      if (changed) return { action: "update" as const };
      // State holds no file content, so an unchanged plan reads the rows
      // and files: one changed in the dashboard or on the server is put
      // back, and a row the reconcile would refuse fails it there.
      const declaredMounts = desired.mounts && resolveMounts(output.appName, desired.mounts);
      return (yield* mountsDrifted(output, declaredMounts))
        ? { action: "update" as const }
        : undefined;
    }),

    read: Effect.fn(function* ({ id, fqn, instanceId, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ApplicationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findApplication(output.applicationId);
        // Drift repair makes a resource read as gone again from its stored
        // props, without a diff, so the diff's refusal holds here too.
        if (live === undefined) {
          yield* checkReplaceable(output.applicationId, output, olds);
          return undefined;
        }
        // An application moved in the dashboard is not recorded on its new server.
        yield* onServer(live, output.serverId ?? null);
        // State records a raw value only when it was the declared one.
        return toAttributes(live, bookkeeping(output), {
          command: output.command,
          args: output.args,
          swarm: output.swarm ?? {},
          labels: output.labels,
        });
      }
      if (olds === undefined) return undefined;
      yield* checkSecrets(olds);
      const owner = yield* currentOwner(fqn);
      // A recovered row can already hold an image set by CI. Do not put a
      // foreign image in state, even when the create lost its answer.
      const external =
        olds.source?.type === "docker" && olds.source.deployment === "external"
          ? { repository: yield* checkImageRepository(olds.source.repository) }
          : undefined;

      if (olds.applicationId !== undefined) {
        // A replacement never takes over an existing application, not even
        // one that names this resource; its reconcile then fails on the id.
        if (yield* duringReplacement(fqn, TYPE, previous)) return undefined;
        const elsewhere = yield* managedElsewhere(fqn, olds.applicationId, stamp);
        if (elsewhere !== undefined) {
          return yield* new ApplicationManagedElsewhere({
            applicationId: olds.applicationId,
            fqn: elsewhere,
          });
        }
        const live = yield* findApplication(olds.applicationId);
        // A fresh declaration cannot create an application it names by id,
        // so a missing one fails the plan before anything is applied. An
        // attempt the state records is just gone.
        if (live === undefined) {
          if ((yield* stateRow(fqn, TYPE)) !== undefined) return undefined;
          return yield* new ApplicationApi.ApplicationNotFound({
            applicationId: olds.applicationId,
          });
        }
        // The declaration names the application, so this resource's own
        // marker proves it is this resource's, as after lost state.
        const reading = readMarker(markerLabel(live.labelsSwarm), live.applicationId, owner);
        if (
          reading.kind === "own" &&
          live.environment.project.organizationId === stamp.organizationId &&
          live.environmentId === olds.environmentId &&
          live.serverId === (olds.serverId ?? null)
        ) {
          return toAttributes(live, {
            ports: [],
            markerValue: reading.value,
            target: stamp,
            adopted: reading.origin === "adopted",
            claimed: true,
            external,
          });
        }
        // Anything else is a candidate, unless this provider cannot manage
        // it. Reconcile refuses another organization, environment or owner
        // before it writes anything.
        const declared = yield* Effect.option(checkProps(olds));
        yield* checkSupported(
          live,
          "claimed",
          Option.isSome(declared) ? [refsOf(declared.value)] : [],
        );
        yield* refuseServiceAttempt(live);
        return Unowned(toAttributes(live, { ...unmanaged(stamp, true), external }));
      }

      return yield* findInterrupted({
        id,
        instanceId,
        environmentId: olds.environmentId,
        serverId: olds.serverId,
        name: olds.name,
        owner,
        stamp,
        external,
        intent: yield* recordedIntent(fqn, instanceId),
      });
    }),

    lookup: Effect.fn(function* ({ applicationId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* findApplication(applicationId);
      if (live === undefined) return undefined;
      if (live.environment.project.organizationId !== stamp.organizationId) {
        return yield* new ApplicationNotInOrganization({ applicationId });
      }
      return toAttributes(live, unmanaged(stamp, false));
    }),

    /**
     * Every application an Alchemy stack created on the target, from any
     * stack and stage: those whose label is a `created` marker naming the
     * application's own id. Adopted ones are left out. Refuses unless
     * `DOKPLOY_NUKE_ORIGIN` is the origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
      const entries = (yield* Effect.forEach(environments, (environment) =>
        environmentApplications(environment.environmentId),
      )).flat();
      const found = yield* Effect.forEach(entries, (entry) => findApplication(entry.applicationId));
      return found.flatMap((live) => {
        if (live === undefined) return [];
        const value = markerLabel(live.labelsSwarm);
        const marker = value === undefined ? undefined : decodeMarker(value);
        if (marker?.origin !== "created" || marker.projectId !== live.applicationId) return [];
        return [
          toAttributes(live, {
            ports: [],
            markerValue: value,
            target: stamp,
            adopted: false,
            claimed: true,
          }),
        ];
      });
    }),

    // Applications go before the environments and projects that hold them,
    // and before the keys and connections they clone with and the
    // certificates their domains serve.
    nuke: {
      dependsOn: [
        "Dokploy.Project",
        "Dokploy.Environment",
        "Dokploy.SshKey",
        "Dokploy.Certificate",
        "Dokploy.GiteaConnection",
        "Dokploy.GitLabConnection",
        "Dokploy.BitbucketConnection",
      ],
    },

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, session, ...given }) {
      const { olds, output } = yield* beginReconcile(
        fqn,
        TYPE,
        instanceId,
        given.olds,
        given.output,
      );
      yield* refuseRename(
        fqn,
        (formerFqns) => new ApplicationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* checkProps(news);
      yield* prepareEnv(news.env);
      // The ids cannot change in place. Checked against the resolved props
      // before anything is written.
      if (output !== undefined) {
        if (news.applicationId !== undefined && news.applicationId !== output.applicationId) {
          return yield* new ApplicationIdChanged({
            from: output.applicationId,
            to: news.applicationId,
          });
        }
        if (news.environmentId !== output.environmentId) {
          return yield* new ApplicationReplacementRefused({
            applicationId: output.applicationId,
            reason: "environment",
          });
        }
        if (output.claimed === true && news.serverId !== output.serverId) {
          return yield* new ApplicationReplacementRefused({
            applicationId: output.applicationId,
            reason: "server",
          });
        }
        // A candidate found by id is claimed only while the declaration
        // still names it. The engine does not pass the adoption policy to
        // reconcile, so naming the id is all that can be checked.
        if (output.claimed !== true && output.adopted && news.applicationId === undefined) {
          return yield* new ApplicationAdoptionWithdrawn({ applicationId: output.applicationId });
        }
      }
      const owner = yield* currentOwner(fqn);

      let current = output;
      if (current === undefined) {
        if (news.applicationId !== undefined) {
          return yield* new ApplicationApi.ApplicationNotFound({
            applicationId: news.applicationId,
          });
        }
        // Props that were unresolved during the plan skip `read`, so the
        // lookup for an interrupted create runs here too.
        current = yield* findInterrupted({
          id,
          instanceId,
          environmentId: news.environmentId,
          serverId: news.serverId,
          name: news.name,
          owner,
          stamp,
          external: desired.external,
          intent: yield* recordedIntent(fqn, instanceId),
        });
      }
      if (current === undefined) {
        // Drift repair and a replacement hand reconcile no output, but the
        // state row still records the earlier generations, whose volumes a
        // new appName could swap for new, empty ones.
        for (const earlier of yield* recordedGenerations(fqn)) {
          yield* checkReplaceable(earlier.applicationId, earlier, news);
        }
        // An application runs on a server only when the server can take
        // it. A Git source needs one node, so none is created on another
        // Swarm, nor for a source that names something unusable.
        const placement =
          news.serverId === undefined
            ? DockerApi.LOCAL
            : yield* serverPlacement(news.serverId, undefined);
        if (desired.git !== undefined && placement._tag === "Local") {
          yield* checkSingleNode(undefined, placement);
        }
        yield* admitSource(undefined, desired, stamp, news.serverId);
        const base = yield* appNameBase(id, instanceId, desired.external !== undefined);
        // A create whose answer is lost may still have made the
        // application. State records the server and node checked above
        // before the create is sent, and a later process recovers it only
        // there; this one, still running, recovers it with the same node.
        const intent =
          placement._tag === "Server"
            ? { serverId: placement.serverId, nodeId: placement.nodeId }
            : undefined;
        if (intent !== undefined) {
          // Drift repair hands reconcile no output, but its row still
          // records the node the application ran on, which a create on
          // another machine would replace.
          const recorded = (yield* stateRow(fqn, TYPE))?.attr as
            | Partial<ApplicationAttributes>
            | undefined;
          if (
            recorded?.serverId === intent.serverId &&
            typeof recorded.applicationId === "string" &&
            typeof recorded.nodeId === "string" &&
            recorded.nodeId !== intent.nodeId
          ) {
            return yield* new ApplicationNodeChanged({
              applicationId: recorded.applicationId,
              serverId: intent.serverId,
              recordedNodeId: recorded.nodeId,
              nodeId: intent.nodeId,
            });
          }
          // An earlier attempt whose create found no row made nothing, so
          // its intent gives way to this one, on the machine the server
          // names now.
          const earlier = yield* recordedIntent(fqn, instanceId);
          if (!(yield* recordCreateIntent(fqn, TYPE, instanceId, intent))) {
            return yield* new ApplicationRepairNeedsDeploy({ serverId: intent.serverId });
          }
          if (
            earlier !== undefined &&
            (earlier.serverId !== intent.serverId || earlier.nodeId !== intent.nodeId)
          ) {
            yield* session.note(
              `Replaced an earlier create intent for server ${earlier.serverId} with node ${earlier.nodeId}: no application of it was found, so the create goes to server ${intent.serverId} with node ${intent.nodeId}.`,
            );
          }
        }
        yield* target.assertWritable;
        const createdId = yield* ApplicationApi.create({
          name: news.name ?? base,
          appName: base,
          environmentId: news.environmentId,
          description: news.description,
          ...(news.serverId === undefined ? {} : { serverId: news.serverId }),
        }).pipe(
          Effect.map((row) => row.applicationId),
          Effect.catchIf(
            (error) => news.serverId !== undefined && outcomeUnknown(error),
            (lost) =>
              Effect.flatMap(
                findInterrupted({
                  id,
                  instanceId,
                  environmentId: news.environmentId,
                  serverId: news.serverId,
                  name: news.name,
                  owner,
                  stamp,
                  external: desired.external,
                  intent,
                }),
                (found) =>
                  found === undefined ? Effect.fail(lost) : Effect.succeed(found.applicationId),
              ),
          ),
        );
        // State records the row only once it is where the create was sent.
        const live = yield* ApplicationApi.one(createdId);
        yield* checkPlacement(live, news.environmentId, stamp);
        yield* onServer(live, news.serverId ?? null);
        current = toAttributes(live, {
          ...nodeOf(placement),
          external: desired.external,
          ports: [],
          target: stamp,
          adopted: false,
          claimed: true,
          neverDeployed: true,
        });
        yield* checkpointAttempt(fqn, TYPE, instanceId, { ...current, rolloutPending: true });
      }
      const input: Converge = {
        fqn,
        instanceId,
        news,
        olds,
        current,
        desired,
        owner,
        stamp,
        session,
      };
      const claimed = current.claimed === true;
      return yield* Effect.gen(function* () {
        return claimed ? yield* converge(input) : yield* claim(input);
      }).pipe(
        withApplicationLock(stamp.origin, current.applicationId),
        Effect.catchTag("Dokploy.ObjectGone", (gone) => failGone(fqn, TYPE, instanceId, gone)),
      );
    }),

    delete: Effect.fn(function* ({ id, fqn, instanceId, output, session, force }) {
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      yield* releaseClaim(TYPE, fqn, output.target, output.applicationId);
      const kept = keptOnDestroy(output);
      yield* Effect.gen(function* () {
        const live = yield* findApplication(output.applicationId);
        if (live === undefined) {
          // Dokploy deletes the row before the service, so on a server an
          // application this stack created is shown gone from there before
          // state lets it go, even when an earlier destroy deleted the row.
          if (kept === undefined) yield* recordedServiceGone(output);
          return;
        }
        if (kept === "unclaimed") {
          // An adoption interrupted after its label write leaves the label
          // with no state to prove it. Only that exact label goes, and the
          // application stays.
          const owner = yield* currentOwner(fqn);
          const left = workloadMarker(owner, "adopted", live.applicationId);
          if (markerLabel(live.labelsSwarm) === left) {
            yield* refuseForeignImage(live, output.external);
            yield* onServer(live, output.serverId ?? null);
            yield* target.assertDeletable;
            yield* ApplicationApi.update({
              applicationId: live.applicationId,
              labelsSwarm: withoutMarker(live.labelsSwarm),
            });
          }
          yield* session.note(
            `Left application ${output.name} alone: its adoption never completed.`,
          );
          return;
        }
        if (kept === "adopted") {
          // Only the label goes, and only while it is the one this
          // resource wrote.
          if (markerLabel(live.labelsSwarm) === undefined) return;
          yield* checkWitness(live, output.markerValue);
          yield* refuseForeignImage(live, output.external);
          yield* onServer(live, output.serverId ?? null);
          yield* target.assertDeletable;
          yield* ApplicationApi.update({
            applicationId: live.applicationId,
            labelsSwarm: withoutMarker(live.labelsSwarm),
          });
          yield* session.note(`Kept adopted application ${output.name} and removed its label.`);
          return;
        }
        // The label this resource must find on the row, or `undefined` for
        // a create interrupted before its label.
        let witness: string | undefined;
        if (force === true) {
          // Nuke passes what `list` saw: a created marker naming this id.
          const listed =
            output.markerValue === undefined ? undefined : decodeMarker(output.markerValue);
          if (listed?.origin !== "created" || listed.projectId !== live.applicationId) {
            return yield* new ApplicationOwnershipChanged({ applicationId: live.applicationId });
          }
          yield* checkWitness(live, output.markerValue);
          witness = output.markerValue;
        } else if (
          output.markerValue !== undefined ||
          markerLabel(live.labelsSwarm) !== undefined
        ) {
          const owner = yield* currentOwner(fqn);
          const expected = workloadMarker(owner, "created", live.applicationId);
          if (output.markerValue !== undefined && output.markerValue !== expected) {
            return yield* new ApplicationOwnershipChanged({ applicationId: live.applicationId });
          }
          yield* checkWitness(live, expected);
          witness = expected;
        } else if (
          !matchesBase(
            live.appName,
            yield* appNameBase(id, instanceId, output.external !== undefined),
          )
        ) {
          // A create interrupted before its label leaves no witness but the
          // generated name.
          return yield* new ApplicationOwnershipChanged({ applicationId: live.applicationId });
        }
        yield* refuseForeignImage(live, output.external);
        // Its Docker reads go to the server it runs on, which must still be
        // the machine recorded.
        const placement = yield* placementOf(live, output.serverId ?? null, output.nodeId);
        yield* target.assertDeletable;
        // A deploy still queued or running would recreate the service after
        // the delete, so it finishes first. A drain that times out leaves
        // the application and its service.
        const present = yield* drain(placedReads(placement), {
          applicationId: live.applicationId,
        }).pipe(
          Effect.andThen(guardWitness(live.applicationId, witness, output.serverId ?? null)),
          Effect.flatMap((fresh) => refuseForeignImage(fresh, output.external)),
          Effect.as(true),
          Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed(false)),
        );
        if (!present) {
          if (placement._tag === "Server") {
            yield* awaitServiceGone({ ...live, serviceId: output.serviceId }, placement);
          }
          return;
        }
        // Dokploy removes the service by name, so the delete goes ahead only
        // when a service of that name is the application's own, or none is.
        yield* findService(
          {
            applicationId: live.applicationId,
            appName: live.appName,
            serviceId: output.serviceId,
            neverDeployed: output.neverDeployed === true,
          },
          "delete",
          placement,
        );
        // CI may have changed the application during the Swarm reads.
        if (output.external !== undefined) {
          const fresh = yield* guardWitness(live.applicationId, witness, output.serverId ?? null);
          yield* refuseForeignImage(fresh, output.external);
        }
        yield* ApplicationApi.remove(live.applicationId).pipe(
          Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
        );
        if ((yield* findApplication(live.applicationId)) !== undefined) {
          return yield* new ApplicationDeleteUnconfirmed({ applicationId: live.applicationId });
        }
        if (placement._tag === "Server") {
          yield* awaitServiceGone({ ...live, serviceId: output.serviceId }, placement);
        } else {
          yield* awaitTasksGone(live.appName, session);
        }
      }).pipe(withApplicationLock(output.target.origin, output.applicationId));
    }),
  });
