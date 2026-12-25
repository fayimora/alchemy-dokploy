import * as DokployApplication from "@distilled.cloud/dokploy/application";
import { Data, Effect, Redacted, Schema, SchemaGetter } from "effect";
import { EnvironmentNotFound } from "./environment.ts";
import { RequestFailed } from "./errors.ts";
import { mutation, query, whenBadRequest, whenKnown, whenNotFound } from "./operation.ts";
import { PortRow } from "./port.ts";

/** No application with this id exists in the caller's organization. */
export class ApplicationNotFound extends Data.TaggedError("Dokploy.ApplicationNotFound")<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy has no application ${this.applicationId}.`;
  }
}

/**
 * Dokploy refused to delete the application while it deploys. Nothing of it
 * was deleted.
 */
export class ApplicationStillDeploying extends Data.TaggedError(
  "Dokploy.ApplicationStillDeploying",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy did not delete application ${this.applicationId}, because it is being deployed. Nothing was deleted. Wait for the deploy to finish, or stop it with Kill Build in the dashboard, then run the destroy again.`;
  }
}

// Dokploy returns an application's `env`, registry `password` and webhook
// `refreshToken` in plain text, and `application.one` nests the project and
// environment `env` too. Only the application's own `env` is decoded, straight
// into `Redacted`; the password is read as present or not, and nothing else.

/**
 * An application row as `application.create` returns it. Fixture:
 * `application.create.json`.
 */
export const ApplicationRow = Schema.Struct({
  applicationId: Schema.String,
  appName: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  environmentId: Schema.String,
});
export type ApplicationRow = typeof ApplicationRow.Type;

/** Whether a field Dokploy may leave null or empty holds anything; its value is not kept. */
export const Present = Schema.NullOr(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value !== null && value !== ""),
    encode: SchemaGetter.transform((present) => (present ? "set" : null)),
  }),
);

/** How the live row overrides the Swarm mode Dokploy derives from `replicas`. */
export type SwarmModeOverride = "replicated" | "global" | "other";

/** `modeSwarm`, `null` unless someone set it; only its kind is kept. */
export const SwarmMode = Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)).pipe(
  Schema.decodeTo(Schema.NullOr(Schema.Literals(["replicated", "global", "other"])), {
    decode: SchemaGetter.transform((mode): SwarmModeOverride | null => {
      if (mode === null) return null;
      const keys = Object.keys(mode);
      if (keys.length !== 1) return "other";
      return keys[0] === "Replicated" ? "replicated" : keys[0] === "Global" ? "global" : "other";
    }),
    encode: SchemaGetter.transform((kind) =>
      kind === null ? null : { [kind === "replicated" ? "Replicated" : "Global"]: {} },
    ),
  }),
);

/**
 * Whether `text` is a Git URL the provider accepts: `https:` with a host,
 * and no user info, query, fragment or whitespace. Credentials therefore
 * never sit in a URL the provider handles; Dokploy prints the clone URL in
 * the deploy log.
 */
export const isAcceptedGitUrl = (text: string): boolean => {
  if (/[\s?#]/.test(text) || !URL.canParse(text)) return false;
  const url = new URL(text);
  return (
    url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === ""
  );
};

// `ssh://user@host[:port]/path`, with no password, query or fragment.
const SSH_URL =
  /^ssh:\/\/[a-zA-Z0-9_][a-zA-Z0-9._-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?\/[a-zA-Z0-9._~][a-zA-Z0-9._~/-]*$/;
// `user@host:path`, the form scp uses.
const SCP_URL =
  /^[a-zA-Z0-9_][a-zA-Z0-9._-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*:[a-zA-Z0-9._~][a-zA-Z0-9._~/-]*$/;

/**
 * Whether `text` is an SSH Git URL the provider accepts:
 * `ssh://user@host[:port]/path` or `user@host:path`. Neither form has
 * room for a password, query or fragment.
 */
export const isAcceptedSshUrl = (text: string): boolean => SSH_URL.test(text) || SCP_URL.test(text);

/** A live `customGitUrl`: accepted, or rejected with its text dropped. */
export type LiveGitUrl =
  | { readonly _tag: "Accepted"; readonly url: string }
  | { readonly _tag: "Rejected" };

// The text of a rejected URL may hold a credential, so it is never kept
// where it could reach attributes, notes or errors.
const GitUrl = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(
    Schema.NullOr(
      Schema.Union([
        Schema.TaggedStruct("Accepted", { url: Schema.String }),
        Schema.TaggedStruct("Rejected", {}),
      ]),
    ),
    {
      decode: SchemaGetter.transform((text): LiveGitUrl | null =>
        text === null || text === ""
          ? null
          : isAcceptedGitUrl(text) || isAcceptedSshUrl(text)
            ? { _tag: "Accepted", url: text }
            : { _tag: "Rejected" },
      ),
      encode: SchemaGetter.transform((url) => (url?._tag === "Accepted" ? url.url : null)),
    },
  ),
);

// Only the number of entries is kept: a file mount holds its content.
const Count = Schema.Array(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((mounts) => mounts.length),
    encode: SchemaGetter.transform(() => []),
  }),
);

// Columns the older fixtures predate read as `null` when absent.
const NullOrString = Schema.NullOr(Schema.String).pipe(
  Schema.withDecodingDefault(Effect.succeed(null)),
);

/** A Swarm setting column, in Docker's spelling, or `null` for Dokploy's default. */
export const SwarmColumn = Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown));

/**
 * An application as `application.one` returns it, with only the fields the
 * provider reads. Fixtures: `deploy/application.one.with-port.json`,
 * `application.one.json`, `service/application.one.git-built.json`,
 * `extras/application.one.swarm-set.json`.
 */
export const ApplicationDetail = Schema.Struct({
  ...ApplicationRow.fields,
  environment: Schema.Struct({
    projectId: Schema.String,
    project: Schema.Struct({ organizationId: Schema.String }),
  }),
  applicationStatus: Schema.String,
  sourceType: Schema.String,
  dockerImage: Schema.NullOr(Schema.String),
  username: Schema.NullOr(Schema.String),
  registryUrl: Schema.NullOr(Schema.String),
  /** Whether a registry password is set. */
  hasPassword: Present,
  env: Schema.NullOr(Schema.RedactedFromValue(Schema.String)),
  command: Schema.NullOr(Schema.String),
  args: Schema.NullOr(Schema.Array(Schema.String)),
  replicas: Schema.Number,
  memoryLimit: Schema.NullOr(Schema.String),
  memoryReservation: Schema.NullOr(Schema.String),
  cpuLimit: Schema.NullOr(Schema.String),
  cpuReservation: Schema.NullOr(Schema.String),
  /** Since v0.31.5, a generated tmpfs outside the mount rows. */
  shmSize: Schema.optionalKey(Schema.NullOr(Schema.String)),
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  /** The kind of `modeSwarm`, or `null` when the row derives the mode from `replicas`. */
  modeSwarm: SwarmMode,
  /** Whether `endpointSpecSwarm` is set; Dokploy then ignores the port rows. */
  hasEndpointSpec: Present,
  serverId: Schema.NullOr(Schema.String),
  ports: Schema.Array(PortRow),
  customGitUrl: GitUrl,
  customGitBranch: Schema.NullOr(Schema.String),
  customGitBuildPath: Schema.NullOr(Schema.String),
  customGitSSHKeyId: Schema.NullOr(Schema.String),
  enableSubmodules: Schema.Boolean,
  giteaId: NullOrString,
  giteaOwner: NullOrString,
  giteaRepository: NullOrString,
  giteaBranch: NullOrString,
  giteaBuildPath: NullOrString,
  gitlabId: NullOrString,
  gitlabProjectId: Schema.NullOr(Schema.Number).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  gitlabPathNamespace: NullOrString,
  gitlabOwner: NullOrString,
  gitlabRepository: NullOrString,
  gitlabBranch: NullOrString,
  gitlabBuildPath: NullOrString,
  bitbucketId: NullOrString,
  bitbucketOwner: NullOrString,
  bitbucketRepository: NullOrString,
  bitbucketRepositorySlug: NullOrString,
  bitbucketBranch: NullOrString,
  bitbucketBuildPath: NullOrString,
  /** A build root inside an uploaded archive, for the drop source. */
  dropBuildPath: NullOrString,
  githubId: NullOrString,
  /** Whether Dokploy deploys on a push to the source. */
  autoDeploy: Schema.NullOr(Schema.Boolean).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** The GitHub source's columns. */
  owner: NullOrString,
  repository: NullOrString,
  branch: NullOrString,
  buildPath: NullOrString,
  buildType: Schema.String,
  dockerfile: Schema.NullOr(Schema.String),
  dockerContextPath: Schema.NullOr(Schema.String),
  dockerBuildStage: Schema.NullOr(Schema.String),
  herokuVersion: Schema.NullOr(Schema.String),
  railpackVersion: Schema.NullOr(Schema.String),
  publishDirectory: Schema.NullOr(Schema.String),
  isStaticSpa: Schema.NullOr(Schema.Boolean),
  /** Whether a Dockerfile build writes the env to `.env` next to the Dockerfile. */
  createEnvFile: Schema.Boolean,
  registryId: Schema.NullOr(Schema.String),
  buildRegistryId: Schema.NullOr(Schema.String),
  rollbackRegistryId: Schema.NullOr(Schema.String),
  buildServerId: Schema.NullOr(Schema.String),
  healthCheckSwarm: SwarmColumn,
  restartPolicySwarm: SwarmColumn,
  updateConfigSwarm: SwarmColumn,
  rollbackConfigSwarm: SwarmColumn,
  placementSwarm: SwarmColumn,
  /** Nanoseconds, or `null` for Docker's default. */
  stopGracePeriodSwarm: Schema.NullOr(Schema.Number),
  /** How many mounts the application has; nothing else about them is kept. */
  mountCount: Count,
}).pipe(
  Schema.encodeKeys({
    hasPassword: "password",
    hasEndpointSpec: "endpointSpecSwarm",
    mountCount: "mounts",
  }),
);
export type ApplicationDetail = typeof ApplicationDetail.Type;

/**
 * An application as `application.one` returns it, narrowed to what decides
 * whether a generated Service may own it and upload to it: where it runs,
 * its source and build columns, the env-file switch, delivery triggers, and
 * whether each Swarm override, mount, port or extra network is set. Every
 * v0.31.4 field is required. Later overrides are optional on older releases.
 * Columns that may hold secrets (`buildArgs`, `buildSecrets`, the registry
 * password and the source URLs) are read as
 * present or not; the env is decoded straight into `Redacted`. Fixture:
 * `runtime/dockerfile/application.one.after-uploads.json`.
 */
export const ServiceDetail = Schema.Struct({
  ...ApplicationRow.fields,
  environment: Schema.Struct({
    projectId: Schema.String,
    project: Schema.Struct({ organizationId: Schema.String }),
  }),
  serverId: Schema.NullOr(Schema.String),
  buildServerId: Schema.NullOr(Schema.String),
  applicationStatus: Schema.String,
  sourceType: Schema.String,
  /** A second build root inside the uploaded archive; empty or `null` builds the root. */
  dropBuildPath: Schema.NullOr(Schema.String),
  hasDockerImage: Present,
  hasCustomGitUrl: Present,
  hasRepository: Present,
  githubId: Schema.NullOr(Schema.String),
  gitlabId: Schema.NullOr(Schema.String),
  giteaId: Schema.NullOr(Schema.String),
  bitbucketId: Schema.NullOr(Schema.String),
  registryId: Schema.NullOr(Schema.String),
  buildRegistryId: Schema.NullOr(Schema.String),
  rollbackRegistryId: Schema.NullOr(Schema.String),
  buildType: Schema.String,
  dockerfile: Schema.NullOr(Schema.String),
  dockerContextPath: Schema.NullOr(Schema.String),
  dockerBuildStage: Schema.NullOr(Schema.String),
  publishDirectory: Schema.NullOr(Schema.String),
  /** Whether a Dockerfile build writes the env to `.env` next to the Dockerfile. */
  createEnvFile: Schema.Boolean,
  cleanCache: Schema.Boolean,
  hasBuildArgs: Present,
  hasBuildSecrets: Present,
  env: Schema.NullOr(Schema.RedactedFromValue(Schema.String)),
  command: Schema.NullOr(Schema.String),
  args: Schema.NullOr(Schema.Array(Schema.String)),
  autoDeploy: Schema.Boolean,
  triggerType: Schema.String,
  isPreviewDeploymentsActive: Schema.Boolean,
  rollbackActive: Schema.Boolean,
  replicas: Schema.Number,
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  hasHealthCheckSwarm: Present,
  hasRestartPolicySwarm: Present,
  hasPlacementSwarm: Present,
  hasUpdateConfigSwarm: Present,
  hasRollbackConfigSwarm: Present,
  hasModeSwarm: Present,
  hasNetworkSwarm: Present,
  hasStopGracePeriodSwarm: Present,
  hasEndpointSpecSwarm: Present,
  hasUlimitsSwarm: Present,
  hasShmSize: Schema.optionalKey(Present),
  hasLogDriverSwarm: Schema.optionalKey(Present),
  detachDokployNetwork: Schema.Boolean,
  /** How many extra networks, mounts and published ports; nothing else about them is kept. */
  networkCount: Count,
  mountCount: Count,
  portCount: Count,
}).pipe(
  Schema.encodeKeys({
    hasDockerImage: "dockerImage",
    hasCustomGitUrl: "customGitUrl",
    hasRepository: "repository",
    hasBuildArgs: "buildArgs",
    hasBuildSecrets: "buildSecrets",
    hasHealthCheckSwarm: "healthCheckSwarm",
    hasRestartPolicySwarm: "restartPolicySwarm",
    hasPlacementSwarm: "placementSwarm",
    hasUpdateConfigSwarm: "updateConfigSwarm",
    hasRollbackConfigSwarm: "rollbackConfigSwarm",
    hasModeSwarm: "modeSwarm",
    hasNetworkSwarm: "networkSwarm",
    hasStopGracePeriodSwarm: "stopGracePeriodSwarm",
    hasEndpointSpecSwarm: "endpointSpecSwarm",
    hasUlimitsSwarm: "ulimitsSwarm",
    hasShmSize: "shmSize",
    hasLogDriverSwarm: "logDriverSwarm",
    networkCount: "networkIds",
    mountCount: "mounts",
    portCount: "ports",
  }),
);
export type ServiceDetail = typeof ServiceDetail.Type;

/** A domain of a service, as `application.one` and `compose.one` nest it, narrowed. */
export const DomainRef = Schema.Struct({
  domainId: Schema.String,
  host: Schema.String,
  https: Schema.Boolean,
  certificateType: Schema.String,
});
export type DomainRef = typeof DomainRef.Type;

/**
 * The columns of an application that name other rows, and its domains.
 * Fixtures: `deps-b/references/application.one.gitea.before.json`,
 * `deps-a/ssh-key/application.one.after-ssh-key-remove.json`,
 * `deps-a/registry/application.one.with-registry-id.json`.
 */
export const ApplicationReferences = Schema.Struct({
  applicationId: Schema.String,
  sourceType: Schema.String,
  customGitSSHKeyId: Schema.NullOr(Schema.String),
  registryId: Schema.NullOr(Schema.String),
  buildRegistryId: Schema.NullOr(Schema.String),
  rollbackRegistryId: Schema.NullOr(Schema.String),
  gitlabId: Schema.NullOr(Schema.String),
  bitbucketId: Schema.NullOr(Schema.String),
  giteaId: Schema.NullOr(Schema.String),
  githubId: Schema.NullOr(Schema.String),
  serverId: Schema.NullOr(Schema.String),
  buildServerId: Schema.NullOr(Schema.String),
  domains: Schema.Array(DomainRef),
});
export type ApplicationReferences = typeof ApplicationReferences.Type;

/**
 * An application narrowed to what the delete of a generated Service reads
 * last, right before it is sent: where the row is, its names and labels,
 * and the domains Dokploy would delete with it. Fixture:
 * `runtime/dockerfile/application.one.after-uploads.json`.
 */
export const ServiceDeleteDetail = Schema.Struct({
  ...ApplicationRow.fields,
  environment: Schema.Struct({
    projectId: Schema.String,
    project: Schema.Struct({ organizationId: Schema.String }),
  }),
  serverId: Schema.NullOr(Schema.String),
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  domains: Schema.Array(DomainRef),
});
export type ServiceDeleteDetail = typeof ServiceDeleteDetail.Type;

/** What `application.delete` returns, narrowed. Fixture: `application.delete.json`. */
export const DeletedApplication = Schema.Struct({
  applicationId: Schema.String,
  name: Schema.String,
});
export type DeletedApplication = typeof DeletedApplication.Type;

// Every procedure that takes an application id answers a missing one with a
// 404 and the message "Service not found" (`application.one.not-found.json`,
// `deploy/application.update.not-found.json`,
// `deploy/application.saveDockerProvider.not-found.json`,
// `deploy/application.deploy.not-found.json`,
// `deploy/application.delete.not-found.json`).
export const missingApplication = (applicationId: string) =>
  whenNotFound(/^Service not found$/, () => new ApplicationNotFound({ applicationId }));

/**
 * The refusals `application.create` sends only before it inserts the row,
 * by status and exact message, with the description the provider gives
 * each. In Dokploy v0.31.4 the procedure
 * (`apps/dokploy/server/api/routers/application.ts:93-151`) inserts the
 * row through `createApplication` at line 130, and each of these comes
 * before it:
 *
 * - 400 `Input validation failed`: `@dokploy/trpc-openapi` 0.0.18
 *   (`apps/dokploy/package.json:69`) checks the input against
 *   `apiCreateApplication` (router line 94) before the procedure runs.
 * - 404 `Project not found`: `findProjectById` (router line 98,
 *   `packages/server/src/services/project.ts:114-119`) and the project
 *   check of `checkServiceAccess` (router line 100,
 *   `packages/server/src/services/permission.ts:380,289-294`).
 * - 401 `You are not authorized to access this project`: the same check
 *   (`permission.ts:295-300`) and the router's own (lines 113-118).
 * - 401 `Invalid role`: `checkPermission` (`permission.ts:385,108-113`).
 * - 401 `You don't have access to this project`: `checkServiceAccess`
 *   (`permission.ts:389-394`).
 * - 401 `You don't have access to this environment`: from v0.32.0 on,
 *   `checkServiceCreationAccess`, right after `checkServiceAccess`.
 * - 401 `You need to use a server to create an application`: router lines
 *   103-111.
 * - 401 `You are not authorized to access this server`: router lines
 *   120-128, for a `serverId` the key's member may not use.
 * - 409 `Application with this 'AppName' already exists`:
 *   `createApplication` checks the generated name
 *   (`packages/server/src/services/application.ts:61-67`) before its
 *   insert transaction (line 69).
 */
const CREATE_REFUSALS = [
  ["BadRequest", /^Input validation failed$/, "the input failed validation"],
  ["NotFound", /^Project not found$/, "the environment's project was not found"],
  [
    "Unauthorized",
    /^You are not authorized to access this project$/,
    "the project is not in the key's organization",
  ],
  ["Unauthorized", /^Invalid role$/, "the key's member has no valid role"],
  [
    "Unauthorized",
    /^You don't have access to this project$/,
    "the key's member may not use the project",
  ],
  [
    "Unauthorized",
    /^You don't have access to this environment$/,
    "the key's member may not use the environment",
  ],
  [
    "Unauthorized",
    /^You need to use a server to create an application$/,
    "Dokploy creates applications only on remote servers",
  ],
  [
    "Unauthorized",
    /^You are not authorized to access this server$/,
    "the key's member may not use the server",
  ],
  [
    "Conflict",
    /^Application with this 'AppName' already exists$/,
    "another application has the generated appName",
  ],
] as const;

/**
 * Whether a failed {@link create} is a refusal Dokploy v0.31.4 sends only
 * before it inserts the row: a missing environment (router line 97,
 * `packages/server/src/services/environment.ts:195-200`), or one of
 * {@link CREATE_REFUSALS}.
 */
export const createRefused = (error: { readonly _tag: string }): boolean =>
  error instanceof EnvironmentNotFound ||
  (error instanceof RequestFailed &&
    error.operation === "application.create" &&
    CREATE_REFUSALS.some(
      ([tag, , description]) => error.reason === tag && error.description === description,
    ));

/**
 * Create an application. Dokploy appends `-` and six characters to
 * `appName` (`application.create.json`); a missing environment is a 404
 * (`deploy/application.create.not-found.json`). The refusals of
 * {@link CREATE_REFUSALS} carry their description. With `serverId` the
 * application runs on that remote server; the field is sent only then.
 * Dokploy refuses a server the API key may not see with a 401 `You are not
 * authorized to access this server`, after the checks above and before
 * the insert.
 */
export const create = ({
  serverId,
  ...input
}: {
  readonly name: string;
  readonly appName: string;
  readonly environmentId: string;
  readonly description?: string | null;
  readonly serverId?: string;
}) =>
  DokployApplication.createApplication(
    serverId === undefined ? input : { ...input, serverId },
  ).pipe(
    mutation(
      "application.create",
      ApplicationRow,
      whenNotFound(
        /^Environment not found$/,
        () => new EnvironmentNotFound({ environmentId: input.environmentId }),
      ),
      ...CREATE_REFUSALS.map(([tag, message, description]) => whenKnown(tag, message, description)),
    ),
  );

export const one = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ApplicationDetail, missingApplication(applicationId)),
  );

/** Where an application runs: `serverId` is `null` on the Dokploy host. */
export const ApplicationServer = Schema.Struct({
  applicationId: Schema.String,
  appName: Schema.String,
  serverId: Schema.NullOr(Schema.String),
});
export type ApplicationServer = typeof ApplicationServer.Type;

/** An application narrowed to its app name and server. */
export const serverOf = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ApplicationServer, missingApplication(applicationId)),
  );

/** The text of a Traefik file, or `null`, which Dokploy answers for none. */
export const TraefikText = Schema.NullOr(Schema.String);

/**
 * The text of the application's route file in Traefik's dynamic
 * directory, or `null`. On a remote server Dokploy reads the file over
 * SSH and answers `null` for a missing file and for any SSH error alike,
 * so `null` proves nothing (`R/application.ts:930-947`,
 * `readRemoteConfig` in `P/utils/traefik/application.ts`,
 * `remote/main/application.readTraefikConfig.cut-one.json`).
 */
export const readTraefikConfig = (applicationId: string) =>
  DokployApplication.readApplicationTraefikConfig({ applicationId }).pipe(
    query("application.readTraefikConfig", TraefikText, missingApplication(applicationId)),
  );

/** An application narrowed to what a generated Service checks; see {@link ServiceDetail}. */
export const serviceDetail = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ServiceDetail, missingApplication(applicationId)),
  );

/** An application narrowed to what the delete of a generated Service reads last; see {@link ServiceDeleteDetail}. */
export const serviceDeleteDetail = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ServiceDeleteDetail, missingApplication(applicationId)),
  );

/** What an application uses: keys, registries, Git connections, servers, and its domains. */
export const referencesOf = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ApplicationReferences, missingApplication(applicationId)),
  );

type UpdateRequest = DokployApplication.UpdateApplicationRequest;

/**
 * The source, build and Swarm columns `application.update` also takes.
 * `dockerImage` with `sourceType: "docker"` is what `saveDockerProvider`
 * writes, and each source's columns what its own save call writes; one
 * update writes them with the build and the rest of the config, and sets
 * the ids and credentials of other sources to `null` in the same write.
 * The password is sent as given and never read back.
 */
export interface UpdateBuild {
  readonly sourceType?: "docker" | "git" | "gitea" | "gitlab" | "github";
  readonly username?: string | null;
  readonly password?: Redacted.Redacted<string> | null;
  readonly registryUrl?: string | null;
  readonly registryId?: string | null;
  readonly customGitUrl?: string | null;
  readonly customGitBranch?: string | null;
  readonly customGitBuildPath?: string | null;
  readonly customGitSSHKeyId?: string | null;
  readonly giteaId?: string | null;
  readonly giteaOwner?: string | null;
  readonly giteaRepository?: string | null;
  readonly giteaBranch?: string | null;
  readonly giteaBuildPath?: string | null;
  readonly gitlabId?: string | null;
  readonly gitlabProjectId?: number | null;
  readonly gitlabPathNamespace?: string | null;
  readonly gitlabOwner?: string | null;
  readonly gitlabRepository?: string | null;
  readonly gitlabBranch?: string | null;
  readonly gitlabBuildPath?: string | null;
  readonly githubId?: string | null;
  readonly owner?: string | null;
  readonly repository?: string | null;
  readonly branch?: string | null;
  readonly buildPath?: string | null;
  readonly enableSubmodules?: boolean;
  readonly dockerImage?: string;
  readonly buildType?: string;
  readonly dockerfile?: string | null;
  readonly dockerContextPath?: string | null;
  readonly dockerBuildStage?: string | null;
  readonly herokuVersion?: string | null;
  readonly railpackVersion?: string | null;
  readonly publishDirectory?: string | null;
  readonly isStaticSpa?: boolean;
  readonly createEnvFile?: boolean;
  readonly autoDeploy?: boolean;
  readonly healthCheckSwarm?: UpdateRequest["healthCheckSwarm"];
  readonly restartPolicySwarm?: UpdateRequest["restartPolicySwarm"];
  readonly updateConfigSwarm?: UpdateRequest["updateConfigSwarm"];
  readonly rollbackConfigSwarm?: UpdateRequest["rollbackConfigSwarm"];
  readonly placementSwarm?: UpdateRequest["placementSwarm"];
  readonly stopGracePeriodSwarm?: number | null;
}

/**
 * Update the listed fields of an application; omitted fields keep their
 * value. `env` is unwrapped only for the request. Sending `labelsSwarm`
 * replaces the whole map (probe 15). Answers `true` (`application.update.json`).
 */
export const update = ({
  env,
  ...input
}: {
  readonly applicationId: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly env?: Redacted.Redacted<string> | null;
  readonly command?: string | null;
  readonly args?: ReadonlyArray<string> | null;
  readonly replicas?: number;
  readonly memoryLimit?: string | null;
  readonly memoryReservation?: string | null;
  readonly cpuLimit?: string | null;
  readonly cpuReservation?: string | null;
  readonly labelsSwarm?: Readonly<Record<string, string>> | null;
} & UpdateBuild) =>
  DokployApplication.updateApplication({
    ...input,
    args: input.args === undefined || input.args === null ? input.args : [...input.args],
    labelsSwarm:
      input.labelsSwarm === undefined || input.labelsSwarm === null
        ? input.labelsSwarm
        : { ...input.labelsSwarm },
    ...(env === undefined ? {} : { env: env === null ? null : Redacted.value(env) }),
  }).pipe(
    mutation("application.update", Schema.Literal(true), missingApplication(input.applicationId)),
  );

/**
 * Point an application at a public Docker image, with no registry
 * credentials. It also sets `sourceType` to `docker`. Answers `true`.
 */
export const saveDockerProvider = (input: {
  readonly applicationId: string;
  readonly dockerImage: string;
}) =>
  DokployApplication.saveApplicationDockerProvider({
    ...input,
    username: null,
    password: null,
    registryUrl: null,
  }).pipe(
    mutation(
      "application.saveDockerProvider",
      Schema.Literal(true),
      missingApplication(input.applicationId),
    ),
  );

/**
 * Queue a deploy. Dokploy answers 200 with an empty body before the job
 * starts, so there is no deployment id (`deploy/application.deploy.json`);
 * the row carries `title` and `description` (probe 5). Sent once, never
 * retried.
 */
export const deploy = (input: {
  readonly applicationId: string;
  readonly title: string;
  readonly description: string;
}) =>
  DokployApplication.deployApplication(input).pipe(
    mutation("application.deploy", Schema.Unknown, missingApplication(input.applicationId)),
    Effect.asVoid,
  );

/**
 * Upload a ZIP archive as the application's code and queue its build.
 * Dokploy empties the stored code folder, unpacks the archive into it, sets
 * `sourceType` to `drop` and queues one job titled `Manual deployment`;
 * `true` means accepted, not built, and no deployment id comes back
 * (`runtime/request/application.dropDeployment.upload.json`). A refused
 * archive can leave the folder empty with no job queued
 * (`runtime/request/application.dropDeployment.bad-archive.json`). Sent as one
 * multipart request and never retried: the SDK would otherwise repeat a 500
 * eight more times, each repeat replacing the stored code again.
 */
export const dropDeployment = (input: {
  readonly applicationId: string;
  readonly zip: Uint8Array;
}) =>
  DokployApplication.dropApplicationDeployment({
    applicationId: input.applicationId,
    zip: input.zip,
  }).pipe(
    mutation(
      "application.dropDeployment",
      Schema.Literal(true),
      missingApplication(input.applicationId),
    ),
  );

/**
 * Delete an application with its ports, domains, deployment rows, queued
 * jobs and Swarm service. Dokploy swallows every cleanup error. From
 * v0.31.13 on it refuses first, before it deletes anything, while the
 * application's status is `running` (`R/application.ts` `delete`).
 */
export const remove = (applicationId: string) =>
  DokployApplication.deleteApplication({ applicationId }).pipe(
    mutation(
      "application.delete",
      DeletedApplication,
      missingApplication(applicationId),
      whenBadRequest(
        /^The application is being deployed\. /,
        () => new ApplicationStillDeploying({ applicationId }),
      ),
    ),
  );
