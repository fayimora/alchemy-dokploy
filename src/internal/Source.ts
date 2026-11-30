import type { ApplicationDetail } from "../api/application.ts";

// Dokploy keeps an application's source and build in columns of its row.
// A Git source is the public `customGit` one: a URL, a branch, a build
// path and a build type with its settings. The provider writes every
// column of a Git source together, and compares them the same way.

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
