import { isResolved } from "alchemy/Diff";
import { Data, Effect, Redacted } from "effect";
import {
  isAcceptedGitUrl,
  isAcceptedSshUrl,
  type ApplicationDetail,
  type UpdateBuild,
} from "../api/application.ts";
import type { ApplicationBuildProps } from "../Application.ts";

// Dokploy keeps an application's source and build in columns of its row.
// A build source is a Git URL, optionally cloned with an SSH key, or a
// repository of a Gitea, GitLab or GitHub connection, with a branch, a
// build path, a build type with its settings and, optionally, a registry
// the built image is pushed to. A Docker image may carry the
// application's own pull credentials. The provider writes every column of
// a source together, clears the ids and credentials another source left,
// and compares them the same way. The props are checked here too, into
// that form. An image CI deploys keeps only the source type and the
// pull credentials here: CI writes the image, and the provider never does.

/** A build as Dokploy stores it in the application row. */
export interface ApplicationBuild {
  /** `dockerfile`, `nixpacks`, `railpack`, `heroku_buildpacks`, `paketo_buildpacks` or `static`. */
  readonly buildType: string;
  readonly dockerfile: string | null;
  readonly dockerContextPath: string | null;
  readonly dockerBuildStage: string | null;
  readonly herokuVersion: string | null;
  readonly railpackVersion: string | null;
  readonly publishDirectory: string | null;
  readonly isStaticSpa: boolean;
}

/** Where a build source's code comes from. */
export type Repository =
  | { readonly type: "git"; readonly url: string; readonly sshKeyId: string | null }
  | {
      readonly type: "gitea";
      readonly giteaId: string;
      readonly owner: string;
      readonly repository: string;
    }
  | {
      readonly type: "gitlab";
      readonly gitlabId: string;
      readonly projectId: number;
      readonly pathNamespace: string;
      readonly owner: string;
      readonly repository: string;
    }
  | {
      readonly type: "github";
      readonly githubId: string;
      readonly owner: string;
      readonly repository: string;
    };

/** A source Dokploy builds, as it stores it. */
export interface GitSource {
  readonly repo: Repository;
  readonly branch: string;
  readonly buildPath: string;
  readonly submodules: boolean;
  readonly build: ApplicationBuild;
  /** The registry the built image is pushed to, or `null`. */
  readonly registryId: string | null;
}

/** What a rollout of any build source built besides its repository. */
interface RolloutBuild {
  readonly branch: string;
  readonly buildPath: string;
  readonly submodules: boolean;
  readonly build: ApplicationBuild;
  /** Whether the build writes the env to a `.env` file. */
  readonly envFile: boolean;
  readonly revision: string | null;
  /** Present only when the built image is pushed to a registry. */
  readonly registryId?: string;
}

/**
 * What a rollout of a build source built: the repository, branch, build
 * path, submodules, build, env-file setting and opaque revision, with the
 * push registry when set. A Git URL's has no `type`, as before other
 * sources were supported, and its SSH key only when set.
 */
export type GitRollout =
  | (RolloutBuild & { readonly type?: never; readonly url: string; readonly sshKeyId?: string })
  | (RolloutBuild & {
      readonly type: "gitea";
      readonly giteaId: string;
      readonly owner: string;
      readonly repository: string;
    })
  | (RolloutBuild & {
      readonly type: "gitlab";
      readonly gitlabId: string;
      readonly projectId: number;
      readonly pathNamespace: string;
      readonly owner: string;
      readonly repository: string;
    })
  | (RolloutBuild & {
      readonly type: "github";
      readonly githubId: string;
      readonly owner: string;
      readonly repository: string;
    });

/** A build source, checked and in the form Dokploy stores it. */
export interface DesiredGit extends GitSource {
  readonly revision: string | null;
}

/** The application's own credentials for pulling a private image. */
export interface DesiredCredentials {
  /** A host or `host:port`, the image's own host. */
  readonly registryUrl: string;
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
}

/** The source the props name: a Docker image, or a build source with an empty image. */
export interface DesiredSource {
  /** The Docker image, or `""` for a build source or an image CI deploys. */
  readonly image: string;
  /** The image's pull credentials, or `undefined`. */
  readonly credentials: DesiredCredentials | undefined;
  /** The build source, or `undefined` for a Docker image. */
  readonly git: DesiredGit | undefined;
  /**
   * For an image CI writes and deploys, the repository the image must come
   * from; `undefined` when this resource writes and deploys the image.
   */
  readonly external?: { readonly repository: string };
}

interface LiveBuild {
  readonly branch: string | null;
  readonly buildPath: string | null;
  readonly submodules: boolean;
  readonly build: ApplicationBuild;
  /** Present only when the row pushes to a registry. */
  readonly registryId?: string;
}

/**
 * The source of the live row, without the text of a URL the provider does
 * not accept and without any password. A provider source whose connection
 * id is gone counts as `other`.
 */
export type ApplicationSource =
  | {
      readonly type: "docker";
      /** Present only when the row holds pull credentials. */
      readonly credentials?: {
        /** `null` when the row has none, or one the provider does not accept. */
        readonly registryUrl: string | null;
        readonly username: string;
        readonly hasPassword: boolean;
      };
    }
  | (LiveBuild & {
      readonly type: "git";
      /** `null` when the row has none, or one the provider does not accept. */
      readonly url: string | null;
      /** Present only when the row clones with an SSH key. */
      readonly sshKeyId?: string;
    })
  | (LiveBuild & {
      readonly type: "gitea";
      readonly giteaId: string;
      readonly owner: string | null;
      readonly repository: string | null;
    })
  | (LiveBuild & {
      readonly type: "gitlab";
      readonly gitlabId: string;
      readonly projectId: number | null;
      readonly pathNamespace: string | null;
      readonly owner: string | null;
      readonly repository: string | null;
    })
  | (LiveBuild & {
      readonly type: "github";
      readonly githubId: string;
      readonly owner: string | null;
      readonly repository: string | null;
    })
  | { readonly type: "other" };

/**
 * The columns of a source that name other rows or hold credentials, as a
 * source sets them; the password only as present or not. Admission takes
 * a live row holding these values, and a write clears the others.
 */
export interface SourceRefs {
  readonly sourceType: string;
  readonly username: string | null;
  readonly registryUrl: string | null;
  readonly password: boolean;
  readonly customGitSSHKeyId: string | null;
  readonly registryId: string | null;
  readonly giteaId: string | null;
  readonly gitlabId: string | null;
  readonly githubId: string | null;
}

/** A prop is invalid. Nothing was written. */
export class ApplicationInvalidProps extends Data.TaggedError("Dokploy.ApplicationInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy application ${this.reason}. Nothing was written.`;
  }
}

/** An {@link ApplicationInvalidProps} naming `field`. */
export const invalid = (field: string, reason: string) =>
  new ApplicationInvalidProps({ field, reason });

// Dokploy's own rules for these fields (v0.31.4): `application.update`
// takes them as plain strings and checks them only at build time.
const BRANCH = /^[a-zA-Z0-9._\-/#]+$/;
const BUILD_PATH = /^[a-zA-Z0-9._@+/][a-zA-Z0-9._@+/-]*$/;
const BUILD_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
// An owner or repository name; a GitLab namespace may hold `/` too.
const NAME = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/;
const NAMESPACE = /^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/;
// A registry host or `host:port`, without a scheme, as Docker logs in to it.
const REGISTRY_HOST = /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?(:[0-9]{1,5})?$/;

/** A path Dokploy builds from: letters, digits and `. _ - @ + /`, with no `..` part. */
const buildPath = (field: string, value: unknown) => {
  if (value === undefined) return Effect.succeed(null);
  return typeof value === "string" && BUILD_PATH.test(value) && !value.split("/").includes("..")
    ? Effect.succeed(value)
    : Effect.fail(
        invalid(field, "must be a path of letters, digits and . _ - @ + /, with no .. part"),
      );
};

/** A word Dokploy passes to a builder: letters, digits and `. _ -`. */
const buildToken = (field: string, value: unknown) => {
  if (value === undefined) return Effect.succeed(null);
  return typeof value === "string" && BUILD_TOKEN.test(value)
    ? Effect.succeed(value)
    : Effect.fail(
        invalid(
          field,
          "must be letters, digits, dots, underscores and hyphens, from a letter or digit",
        ),
      );
};

/** A build type's settings as Dokploy stores them, with the row's defaults. */
const checkBuild = Effect.fn(function* (build: ApplicationBuildProps | undefined) {
  const unused = {
    dockerfile: "Dockerfile",
    dockerContextPath: null,
    dockerBuildStage: null,
    herokuVersion: null,
    railpackVersion: null,
    publishDirectory: null,
    isStaticSpa: false,
  };
  switch (build?.type) {
    case "dockerfile":
      return {
        ...unused,
        buildType: "dockerfile",
        dockerfile: (yield* buildPath("source.build.dockerfile", build.dockerfile)) ?? "Dockerfile",
        dockerContextPath: yield* buildPath("source.build.context", build.context),
        dockerBuildStage: yield* buildToken("source.build.target", build.target),
      } satisfies ApplicationBuild;
    case "nixpacks":
      return {
        ...unused,
        buildType: "nixpacks",
        publishDirectory: yield* buildPath("source.build.publishDirectory", build.publishDirectory),
      } satisfies ApplicationBuild;
    case "railpack":
      return {
        ...unused,
        buildType: "railpack",
        railpackVersion: (yield* buildToken("source.build.version", build.version)) ?? "0.15.4",
      } satisfies ApplicationBuild;
    case "heroku":
      return {
        ...unused,
        buildType: "heroku_buildpacks",
        herokuVersion: (yield* buildToken("source.build.version", build.version)) ?? "24",
      } satisfies ApplicationBuild;
    case "paketo":
      return { ...unused, buildType: "paketo_buildpacks" } satisfies ApplicationBuild;
    case "static":
      if (build.spa !== undefined && typeof build.spa !== "boolean") {
        return yield* invalid("source.build.spa", "must be a boolean");
      }
      return {
        ...unused,
        buildType: "static",
        publishDirectory: yield* buildPath("source.build.publishDirectory", build.publishDirectory),
        isStaticSpa: build.spa ?? false,
      } satisfies ApplicationBuild;
    default:
      return yield* invalid(
        "source.build.type",
        "must be dockerfile, nixpacks, railpack, heroku, paketo or static",
      );
  }
});

/** An id another row is known by: a non-empty string with no whitespace. */
const checkId = (field: string, value: unknown) =>
  typeof value === "string" && value !== "" && !/\s/.test(value)
    ? Effect.succeed(value)
    : Effect.fail(invalid(field, "must be a non-empty id with no whitespace"));

/** A name of letters, digits and `. _ -`, or of a namespace, which may hold `/` too. */
const checkName = (field: string, value: unknown, pattern = NAME) =>
  typeof value === "string" && pattern.test(value)
    ? Effect.succeed(value)
    : Effect.fail(
        invalid(
          field,
          pattern === NAME
            ? "must be a name of letters, digits and . _ -"
            : "must be a path of letters, digits and . _ - /",
        ),
      );

/** A source's props, unchecked. */
export type SourceInput = { readonly type?: unknown } & Readonly<Record<string, unknown>>;

/** Where the source's code comes from, or the first invalid field. */
const checkRepository = Effect.fn(function* (source: SourceInput) {
  switch (source.type) {
    case "git": {
      const sshKeyId =
        source.sshKeyId === undefined ? null : yield* checkId("source.sshKeyId", source.sshKeyId);
      const url = source.url;
      if (sshKeyId === null && (typeof url !== "string" || !isAcceptedGitUrl(url))) {
        return yield* invalid(
          "source.url",
          "must be an https URL with a host and no user info, query, fragment or whitespace",
        );
      }
      if (sshKeyId !== null && (typeof url !== "string" || !isAcceptedSshUrl(url))) {
        return yield* invalid(
          "source.url",
          "must be an SSH URL, ssh://user@host[:port]/path or user@host:path, with no password, query, fragment or whitespace, when sshKeyId is set",
        );
      }
      return { type: "git", url: url as string, sshKeyId } satisfies Repository;
    }
    case "gitea":
      return {
        type: "gitea",
        giteaId: yield* checkId("source.giteaId", source.giteaId),
        owner: yield* checkName("source.owner", source.owner),
        repository: yield* checkName("source.repository", source.repository),
      } satisfies Repository;
    case "gitlab": {
      const gitlabId = yield* checkId("source.gitlabId", source.gitlabId);
      const projectId = source.projectId;
      if (typeof projectId !== "number" || !Number.isSafeInteger(projectId) || projectId < 1) {
        return yield* invalid("source.projectId", "must be a whole number of at least 1");
      }
      return {
        type: "gitlab",
        gitlabId,
        projectId,
        pathNamespace: yield* checkName("source.pathNamespace", source.pathNamespace, NAMESPACE),
        owner: yield* checkName("source.owner", source.owner, NAMESPACE),
        repository: yield* checkName("source.repository", source.repository),
      } satisfies Repository;
    }
    case "github":
      return {
        type: "github",
        githubId: yield* checkId("source.githubId", source.githubId),
        owner: yield* checkName("source.owner", source.owner),
        repository: yield* checkName("source.repository", source.repository),
      } satisfies Repository;
    default:
      return yield* invalid("source.type", "must be docker, git, gitea, gitlab or github");
  }
});

/** Whether `type` names a source Dokploy builds. */
export const isBuildSource = (type: unknown) =>
  type === "git" || type === "gitea" || type === "gitlab" || type === "github";

/** A build source in the form Dokploy stores it, or the first invalid field. */
export const checkGit = Effect.fn(function* (source: SourceInput) {
  const repo = yield* checkRepository(source);
  if (typeof source.branch !== "string" || !BRANCH.test(source.branch)) {
    return yield* invalid("source.branch", "must be a branch of letters, digits and . _ - / #");
  }
  if (source.submodules !== undefined && typeof source.submodules !== "boolean") {
    return yield* invalid("source.submodules", "must be a boolean");
  }
  if (source.revision !== undefined && typeof source.revision !== "string") {
    return yield* invalid("source.revision", "must be a string");
  }
  let registryId: string | null = null;
  if (source.push !== undefined) {
    const push = source.push as { readonly registryId?: unknown } | null;
    if (typeof push !== "object" || push === null) {
      return yield* invalid("source.push", "must be an object with a registryId");
    }
    registryId = yield* checkId("source.push.registryId", push.registryId);
  }
  return {
    repo,
    branch: source.branch,
    buildPath: (yield* buildPath("source.buildPath", source.buildPath)) ?? "/",
    submodules: source.submodules ?? false,
    build: yield* checkBuild(source.build as ApplicationBuildProps | undefined),
    registryId,
    revision: source.revision ?? null,
  } satisfies DesiredGit;
});

/**
 * Fail unless `value` is a `Redacted`, non-empty string. A password given
 * as plain text would reach the plan and state in clear.
 */
export const checkPassword = (value: unknown) =>
  Redacted.isRedacted(value) &&
  typeof Redacted.value(value) === "string" &&
  Redacted.value(value) !== ""
    ? Effect.succeed(value as Redacted.Redacted<string>)
    : Effect.fail(invalid("source.credentials.password", "must be a Redacted, non-empty string"));

const REGISTRY_URL_REASON = "must be a registry host or host:port, without a scheme";

/** Fail unless `value` is a registry host or `host:port`, which has no room for a credential. */
const checkRegistryUrl = (value: unknown) =>
  typeof value === "string" && REGISTRY_HOST.test(value)
    ? Effect.succeed(value)
    : Effect.fail(invalid("source.credentials.registryUrl", REGISTRY_URL_REASON));

/** The registry host Docker pulls `image` from, and the rest of its name. */
const splitImage = (image: string) => {
  const slash = image.indexOf("/");
  const first = slash < 0 ? "" : image.slice(0, slash);
  return first.includes(".") || first.includes(":") || first === "localhost"
    ? { host: first, path: image.slice(slash + 1) }
    : { host: "docker.io", path: image };
};

/** The registry host Docker pulls `image` from. */
const imageHost = (image: string) => splitImage(image).host;

// Docker's grammar for a repository's path components, a tag and a digest.
const PATH_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const REPOSITORY_PATH = new RegExp(`^${PATH_COMPONENT}(?:/${PATH_COMPONENT})*$`);
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[a-fA-F0-9]{32,}$/;

/** `repository` as Docker resolves it: Docker Hub's spellings of one repository are one. */
const normalRepository = (repository: string) => {
  const { host, path } = splitImage(repository);
  if (host !== "docker.io" && host !== "index.docker.io") return `${host}/${path}`;
  return `docker.io/${path.includes("/") ? path : `library/${path}`}`;
};

/**
 * Fail unless `value` is a repository with no tag or digest: an optional
 * registry host, then lowercase path components. CI picks the tag, and
 * the form has no room for a scheme or a credential.
 */
export const checkImageRepository = (value: unknown) => {
  const field = "source.repository";
  if (typeof value !== "string") {
    return Effect.fail(invalid(field, "must be a repository such as ghcr.io/acme/web"));
  }
  if (value.includes("@")) {
    return Effect.fail(invalid(field, "must have no digest or user info: CI picks the image"));
  }
  const { host, path } = splitImage(value);
  if (path.includes(":")) {
    return Effect.fail(invalid(field, "must have no tag: CI picks the image"));
  }
  return REGISTRY_HOST.test(host) && REPOSITORY_PATH.test(path)
    ? Effect.succeed(value)
    : Effect.fail(
        invalid(
          field,
          "must be a repository such as ghcr.io/acme/web: an optional registry host, then lowercase path components, with no scheme",
        ),
      );
};

/**
 * Whether `image` names an image of `repository`: the repository itself,
 * with a tag, a digest or both. Docker Hub's spellings of one repository
 * match each other; anything else must match exactly.
 */
export const inRepository = (image: string, repository: string) => {
  const at = image.indexOf("@");
  if (at >= 0 && !DIGEST.test(image.slice(at + 1))) return false;
  const named = at < 0 ? image : image.slice(0, at);
  const colon = named.lastIndexOf(":");
  const tagged = colon > named.lastIndexOf("/");
  if (tagged && !TAG.test(named.slice(colon + 1))) return false;
  const name = tagged ? named.slice(0, colon) : named;
  return name !== "" && normalRepository(name) === normalRepository(repository);
};

/**
 * An image's pull credentials, or the first invalid field. Dokploy logs in
 * to `registryUrl`, then pulls the image by its own name, so the image's
 * host must be `registryUrl`.
 */
export const checkCredentials = Effect.fn(function* (image: string, value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    return yield* invalid(
      "source.credentials",
      "must be an object with registryUrl, username and password",
    );
  }
  const credentials = value as Readonly<Record<string, unknown>>;
  const password = yield* checkPassword(credentials.password);
  const registryUrl = yield* checkRegistryUrl(credentials.registryUrl);
  const { username } = credentials;
  if (typeof username !== "string" || username === "" || /\s/.test(username)) {
    return yield* invalid(
      "source.credentials.username",
      "must be a non-empty name with no whitespace",
    );
  }
  if (imageHost(image) !== registryUrl) {
    return yield* invalid(
      "source.credentials.registryUrl",
      "must be the host of the image, which Dokploy pulls by its own name after it logs in",
    );
  }
  return { registryUrl, username, password } satisfies DesiredCredentials;
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Fail on the first value of the source props, among those known
 * already, that could put a credential in the plan or state in clear: a
 * pull password that is not `Redacted`, a registry URL that is not a
 * host, a repository that is not one, or a Git URL that is neither an
 * accepted https URL nor an SSH URL with no password. A value not known
 * yet is checked once it is.
 */
export const checkKnownSource = Effect.fn(function* (source: unknown) {
  if (!isRecord(source)) return;
  const { credentials, url, repository } = source;
  if (source.type === "docker" && repository !== undefined && isResolved(repository)) {
    yield* checkImageRepository(repository);
  }
  if (isRecord(credentials)) {
    if (isResolved(credentials.password)) yield* checkPassword(credentials.password);
    if (credentials.registryUrl !== undefined && isResolved(credentials.registryUrl)) {
      yield* checkRegistryUrl(credentials.registryUrl);
    }
  }
  if (
    source.type === "git" &&
    url !== undefined &&
    isResolved(url) &&
    !(typeof url === "string" && (isAcceptedGitUrl(url) || isAcceptedSshUrl(url)))
  ) {
    return yield* invalid(
      "source.url",
      "must be an https URL with no user info, or an SSH URL with no password, and no query, fragment or whitespace",
    );
  }
});

// Each object is built with its keys in one order, so equal values give
// equal JSON, also after state stores them.

const buildOf = (build: ApplicationBuild): ApplicationBuild => ({
  buildType: build.buildType,
  dockerfile: build.dockerfile,
  dockerContextPath: build.dockerContextPath,
  dockerBuildStage: build.dockerBuildStage,
  herokuVersion: build.herokuVersion,
  railpackVersion: build.railpackVersion,
  publishDirectory: build.publishDirectory,
  isStaticSpa: build.isStaticSpa,
});

/** The keys of a repository besides its type and SSH key, in one order. */
const repoKeys = (repo: Repository) => {
  switch (repo.type) {
    case "git":
      return { url: repo.url };
    case "gitea":
      return { giteaId: repo.giteaId, owner: repo.owner, repository: repo.repository };
    case "gitlab":
      return {
        gitlabId: repo.gitlabId,
        projectId: repo.projectId,
        pathNamespace: repo.pathNamespace,
        owner: repo.owner,
        repository: repo.repository,
      };
    case "github":
      return { githubId: repo.githubId, owner: repo.owner, repository: repo.repository };
  }
};

const sshKeyOf = (repo: Repository) =>
  repo.type === "git" && repo.sshKeyId !== null ? { sshKeyId: repo.sshKeyId } : {};

const registryOf = (registryId: string | null) => (registryId === null ? {} : { registryId });

/** The source in the attributes' form. */
export const sourceOf = (git: GitSource): ApplicationSource =>
  ({
    type: git.repo.type,
    ...repoKeys(git.repo),
    branch: git.branch,
    buildPath: git.buildPath,
    submodules: git.submodules,
    build: buildOf(git.build),
    ...registryOf(git.registryId),
    ...sshKeyOf(git.repo),
  }) as ApplicationSource;

/** A Docker source in the attributes' form. */
const dockerSourceOf = (credentials: DesiredCredentials | undefined): ApplicationSource =>
  credentials === undefined
    ? { type: "docker" }
    : {
        type: "docker",
        credentials: {
          registryUrl: credentials.registryUrl,
          username: credentials.username,
          hasPassword: true,
        },
      };

/** The rollout component of a build source. */
export const gitRollout = (git: GitSource, envFile: boolean, revision: string | null): GitRollout =>
  ({
    ...(git.repo.type === "git" ? {} : { type: git.repo.type }),
    ...repoKeys(git.repo),
    branch: git.branch,
    buildPath: git.buildPath,
    submodules: git.submodules,
    build: buildOf(git.build),
    envFile,
    revision,
    ...sshKeyOf(git.repo),
    ...registryOf(git.registryId),
  }) as GitRollout;

const OTHER: ApplicationSource = { type: "other" };

/** `null` for an empty text, which Dokploy stores for a cleared field. */
const blank = (value: string | null) => (value === "" ? null : value);

/** The branch, build path, submodules, build and push registry of the live row. */
const liveBuild = (
  live: ApplicationDetail,
  branch: string | null,
  buildPath: string | null,
): LiveBuild => ({
  branch,
  buildPath,
  submodules: live.enableSubmodules,
  // An unset `isStaticSpa` reads as `false`, as Dokploy builds it.
  build: buildOf({ ...live, isStaticSpa: live.isStaticSpa ?? false }),
  ...registryOf(live.registryId),
});

/** The live row's source. */
export const liveSource = (live: ApplicationDetail): ApplicationSource => {
  switch (live.sourceType) {
    case "docker": {
      const username = blank(live.username);
      const registryUrl = blank(live.registryUrl);
      if (username === null && registryUrl === null && !live.hasPassword) return { type: "docker" };
      return {
        type: "docker",
        credentials: {
          // Dokploy stores any text here, which may hold a credential: only
          // a host is kept.
          registryUrl: registryUrl !== null && REGISTRY_HOST.test(registryUrl) ? registryUrl : null,
          username: username ?? "",
          hasPassword: live.hasPassword,
        },
      };
    }
    case "git":
      return {
        type: "git",
        url: live.customGitUrl?._tag === "Accepted" ? live.customGitUrl.url : null,
        ...liveBuild(live, live.customGitBranch, live.customGitBuildPath),
        ...(live.customGitSSHKeyId === null ? {} : { sshKeyId: live.customGitSSHKeyId }),
      };
    case "gitea":
      return live.giteaId === null
        ? OTHER
        : {
            type: "gitea",
            giteaId: live.giteaId,
            owner: live.giteaOwner,
            repository: live.giteaRepository,
            ...liveBuild(live, live.giteaBranch, live.giteaBuildPath),
          };
    case "gitlab":
      return live.gitlabId === null
        ? OTHER
        : {
            type: "gitlab",
            gitlabId: live.gitlabId,
            projectId: live.gitlabProjectId,
            pathNamespace: live.gitlabPathNamespace,
            owner: live.gitlabOwner,
            repository: live.gitlabRepository,
            ...liveBuild(live, live.gitlabBranch, live.gitlabBuildPath),
          };
    case "github":
      return live.githubId === null
        ? OTHER
        : {
            type: "github",
            githubId: live.githubId,
            owner: live.owner,
            repository: live.repository,
            ...liveBuild(live, live.branch, live.buildPath),
          };
    default:
      return OTHER;
  }
};

/** The live row's build source, or `undefined` when it holds no complete one. */
export const liveGit = (live: ApplicationDetail): GitSource | undefined => {
  const source = liveSource(live);
  if (source.type === "docker" || source.type === "other") return undefined;
  if (source.branch === null || source.buildPath === null) return undefined;
  const base = {
    branch: source.branch,
    buildPath: source.buildPath,
    submodules: source.submodules,
    build: source.build,
    registryId: source.registryId ?? null,
  };
  switch (source.type) {
    case "git":
      return source.url === null
        ? undefined
        : { ...base, repo: { type: "git", url: source.url, sshKeyId: source.sshKeyId ?? null } };
    case "gitea":
      return source.owner === null || source.repository === null
        ? undefined
        : {
            ...base,
            repo: {
              type: "gitea",
              giteaId: source.giteaId,
              owner: source.owner,
              repository: source.repository,
            },
          };
    case "gitlab":
      return source.projectId === null ||
        source.pathNamespace === null ||
        source.owner === null ||
        source.repository === null
        ? undefined
        : {
            ...base,
            repo: {
              type: "gitlab",
              gitlabId: source.gitlabId,
              projectId: source.projectId,
              pathNamespace: source.pathNamespace,
              owner: source.owner,
              repository: source.repository,
            },
          };
    case "github":
      return source.owner === null || source.repository === null
        ? undefined
        : {
            ...base,
            repo: {
              type: "github",
              githubId: source.githubId,
              owner: source.owner,
              repository: source.repository,
            },
          };
  }
};

/** The refs `desired` sets. */
export const refsOf = (desired: DesiredSource): SourceRefs => {
  const repo = desired.git?.repo;
  return {
    sourceType: repo?.type ?? "docker",
    username: desired.credentials?.username ?? null,
    registryUrl: desired.credentials?.registryUrl ?? null,
    password: desired.credentials !== undefined,
    customGitSSHKeyId: repo?.type === "git" ? repo.sshKeyId : null,
    registryId: desired.git?.registryId ?? null,
    giteaId: repo?.type === "gitea" ? repo.giteaId : null,
    gitlabId: repo?.type === "gitlab" ? repo.gitlabId : null,
    githubId: repo?.type === "github" ? repo.githubId : null,
  };
};

/** The refs the live row holds. */
const liveRefs = (live: ApplicationDetail): SourceRefs => ({
  sourceType: live.sourceType,
  username: blank(live.username),
  registryUrl: blank(live.registryUrl),
  password: live.hasPassword,
  customGitSSHKeyId: live.customGitSSHKeyId,
  registryId: live.registryId,
  giteaId: live.giteaId,
  gitlabId: live.gitlabId,
  githubId: live.githubId,
});

const REF_COLUMNS = [
  "username",
  "registryUrl",
  "customGitSSHKeyId",
  "registryId",
  "giteaId",
  "gitlabId",
  "githubId",
] as const;

/**
 * The ref columns to write so that the row holds the refs `desired` sets:
 * each one that differs, with `null` for one another source left, and
 * the password when whether one is set differs.
 */
const refsChange = (live: ApplicationDetail, desired: DesiredSource): UpdateBuild => {
  const want = refsOf(desired);
  const have = liveRefs(live);
  const change: Record<string, unknown> = {};
  for (const key of REF_COLUMNS) {
    if (want[key] !== have[key]) change[key] = want[key];
  }
  if (want.password !== have.password) change.password = desired.credentials?.password ?? null;
  return change as UpdateBuild;
};

/** The columns of a build source's repository, branch and build path. */
const repoColumns = ({ repo, branch, buildPath }: GitSource): UpdateBuild => {
  switch (repo.type) {
    case "git":
      return { customGitUrl: repo.url, customGitBranch: branch, customGitBuildPath: buildPath };
    case "gitea":
      return {
        giteaId: repo.giteaId,
        giteaOwner: repo.owner,
        giteaRepository: repo.repository,
        giteaBranch: branch,
        giteaBuildPath: buildPath,
      };
    case "gitlab":
      return {
        gitlabId: repo.gitlabId,
        gitlabProjectId: repo.projectId,
        gitlabPathNamespace: repo.pathNamespace,
        gitlabOwner: repo.owner,
        gitlabRepository: repo.repository,
        gitlabBranch: branch,
        gitlabBuildPath: buildPath,
      };
    case "github":
      return {
        githubId: repo.githubId,
        owner: repo.owner,
        repository: repo.repository,
        branch,
        buildPath,
      };
  }
};

/**
 * Whether the build copies the checkout, or a directory of it, into the
 * image as it is: a static build, or Nixpacks with a publish directory. A
 * `.env` file there could be served, so the env file must be off.
 */
export const publishesCheckout = (build: ApplicationBuild) =>
  build.buildType === "static" ||
  (build.buildType === "nixpacks" && build.publishDirectory !== null);

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The source, build, ref and env-file columns to write so that the row
 * holds what `desired` names, or none when it already does. A build
 * source is written whole, with the env-file setting, so the row never
 * holds a buildable source with another one. A password is written only
 * when whether one is set differs; a changed one is the caller's to add.
 */
export const sourceChange = (
  live: ApplicationDetail,
  desired: DesiredSource,
  envFile: boolean,
): UpdateBuild => {
  const refs = refsChange(live, desired);
  // Dokploy deploys any source on a push or a call to its webhook while
  // `autoDeploy` is on, as it is for a new row, so it is kept off.
  const autoDeploy = live.autoDeploy === false ? {} : { autoDeploy: false };
  const { git } = desired;
  // CI writes the image of an external deployment, so it is never written
  // here, not even as `null` or the value the row holds.
  if (desired.external !== undefined) {
    const type = live.sourceType === "docker" ? {} : { sourceType: "docker" as const };
    return { ...type, ...autoDeploy, ...refs };
  }
  if (git === undefined) {
    const image =
      live.sourceType === "docker" && live.dockerImage === desired.image
        ? {}
        : { sourceType: "docker" as const, dockerImage: desired.image };
    return { ...image, ...autoDeploy, ...refs };
  }
  if (
    sameJson(liveSource(live), sourceOf(git)) &&
    live.createEnvFile === envFile &&
    Object.keys(refs).length === 0 &&
    live.autoDeploy === false
  ) {
    return {};
  }
  return {
    sourceType: git.repo.type,
    ...repoColumns(git),
    enableSubmodules: git.submodules,
    ...git.build,
    createEnvFile: envFile,
    autoDeploy: false,
    ...refs,
  };
};

/**
 * Whether a deploy must write the source or roll it out again: state holds
 * another source, or, for a build source, the last rollout built another
 * one or with another env-file setting. For an image CI deploys, only the
 * source type and the pull credentials count: the image is CI's.
 */
export const sourceChanged = (
  state: {
    readonly image: string | null;
    readonly source: ApplicationSource;
    readonly rollout: GitRollout | undefined;
  },
  desired: DesiredSource,
  envFile: boolean,
) => {
  if (desired.git !== undefined) {
    return (
      !sameJson(state.source, sourceOf(desired.git)) ||
      !sameJson(state.rollout, gitRollout(desired.git, envFile, desired.git.revision))
    );
  }
  return (
    (desired.external === undefined && desired.image !== state.image) ||
    !sameJson(state.source, dockerSourceOf(desired.credentials))
  );
};
