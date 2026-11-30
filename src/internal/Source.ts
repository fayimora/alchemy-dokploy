import { Data, Effect } from "effect";
import { isAcceptedGitUrl, type ApplicationDetail, type UpdateBuild } from "../api/application.ts";
import type { ApplicationBuildProps, ApplicationGitSource } from "../Application.ts";

// Dokploy keeps an application's source and build in columns of its row.
// A Git source is the public `customGit` one: a URL, a branch, a build
// path and a build type with its settings. The provider writes every
// column of a Git source together, and compares them the same way. The
// props are checked here too, into that form.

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

/** A public Git source as Dokploy stores it. */
export interface GitSource {
  readonly url: string;
  readonly branch: string;
  readonly buildPath: string;
  readonly submodules: boolean;
  readonly build: ApplicationBuild;
}

/** What a Git rollout builds: the source, the env-file setting and the opaque revision. */
export interface GitRollout extends GitSource {
  /** Whether the build writes the env to a `.env` file. */
  readonly envFile: boolean;
  readonly revision: string | null;
}

/** A Git source, checked and in the form Dokploy stores it. */
export interface DesiredGit extends GitSource {
  readonly revision: string | null;
}

/** The source the props name: a Docker image, or a Git source with an empty image. */
export interface DesiredSource {
  /** The Docker image, or `""` for a Git source. */
  readonly image: string;
  /** The Git source, or `undefined` for a Docker image. */
  readonly git: DesiredGit | undefined;
}

/** The source of the live row, without the text of a URL the provider does not accept. */
export type ApplicationSource =
  | { readonly type: "docker" }
  | {
      readonly type: "git";
      /** `null` when the row has none, or one the provider does not accept. */
      readonly url: string | null;
      readonly branch: string | null;
      readonly buildPath: string | null;
      readonly submodules: boolean;
      readonly build: ApplicationBuild;
    }
  | { readonly type: "other" };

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

/** The Git source props, unchecked. */
export type GitInput = Omit<Partial<ApplicationGitSource>, "type">;

/** A Git source in the form Dokploy stores it, or the first invalid field. */
export const checkGit = Effect.fn(function* (source: GitInput) {
  if (typeof source.url !== "string" || !isAcceptedGitUrl(source.url)) {
    return yield* invalid(
      "source.url",
      "must be an https URL with a host and no user info, query, fragment or whitespace",
    );
  }
  if (typeof source.branch !== "string" || !BRANCH.test(source.branch)) {
    return yield* invalid("source.branch", "must be a branch of letters, digits and . _ - / #");
  }
  if (source.submodules !== undefined && typeof source.submodules !== "boolean") {
    return yield* invalid("source.submodules", "must be a boolean");
  }
  if (source.revision !== undefined && typeof source.revision !== "string") {
    return yield* invalid("source.revision", "must be a string");
  }
  return {
    url: source.url,
    branch: source.branch,
    buildPath: (yield* buildPath("source.buildPath", source.buildPath)) ?? "/",
    submodules: source.submodules ?? false,
    build: yield* checkBuild(source.build),
    revision: source.revision ?? null,
  } satisfies DesiredGit;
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

/** The source in the attributes' form. */
export const sourceOf = (git: GitSource): ApplicationSource => ({
  type: "git",
  url: git.url,
  branch: git.branch,
  buildPath: git.buildPath,
  submodules: git.submodules,
  build: buildOf(git.build),
});

/** The rollout component of a Git source. */
export const gitRollout = (
  git: GitSource,
  envFile: boolean,
  revision: string | null,
): GitRollout => ({
  url: git.url,
  branch: git.branch,
  buildPath: git.buildPath,
  submodules: git.submodules,
  build: buildOf(git.build),
  envFile,
  revision,
});

/** The live row's source. An unset `isStaticSpa` reads as `false`, as Dokploy builds it. */
export const liveSource = (live: ApplicationDetail): ApplicationSource => {
  if (live.sourceType === "docker") return { type: "docker" };
  if (live.sourceType !== "git") return { type: "other" };
  return {
    type: "git",
    url: live.customGitUrl?._tag === "Accepted" ? live.customGitUrl.url : null,
    branch: live.customGitBranch,
    buildPath: live.customGitBuildPath,
    submodules: live.enableSubmodules,
    build: buildOf({ ...live, isStaticSpa: live.isStaticSpa ?? false }),
  };
};

/** The live row's Git source, or `undefined` when it holds no complete one. */
export const liveGit = (live: ApplicationDetail): GitSource | undefined => {
  const source = liveSource(live);
  return source.type === "git" &&
    source.url !== null &&
    source.branch !== null &&
    source.buildPath !== null
    ? { ...source, url: source.url, branch: source.branch, buildPath: source.buildPath }
    : undefined;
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
 * The source, build and env-file columns to write so that the row holds
 * what `desired` names, or none when it already does. A Git source is
 * written whole, with the env-file setting, so the row never holds a
 * buildable source with another one.
 */
export const sourceChange = (
  live: ApplicationDetail,
  desired: DesiredSource,
  envFile: boolean,
): UpdateBuild => {
  const { git } = desired;
  if (git === undefined) {
    return live.sourceType === "docker" && live.dockerImage === desired.image
      ? {}
      : { sourceType: "docker", dockerImage: desired.image };
  }
  if (sameJson(liveSource(live), sourceOf(git)) && live.createEnvFile === envFile) return {};
  return {
    sourceType: "git",
    customGitUrl: git.url,
    customGitBranch: git.branch,
    customGitBuildPath: git.buildPath,
    enableSubmodules: git.submodules,
    ...git.build,
    createEnvFile: envFile,
  };
};

/**
 * Whether a deploy must write the source or roll it out again: state holds
 * another source, or, for a Git source, the last rollout built another one
 * or with another env-file setting.
 */
export const sourceChanged = (
  state: {
    readonly image: string | null;
    readonly source: ApplicationSource;
    readonly rollout: GitRollout | undefined;
  },
  desired: DesiredSource,
  envFile: boolean,
) =>
  desired.git === undefined
    ? desired.image !== state.image || !sameJson(state.source, { type: "docker" })
    : !sameJson(state.source, sourceOf(desired.git)) ||
      !sameJson(state.rollout, gitRollout(desired.git, envFile, desired.git.revision));
