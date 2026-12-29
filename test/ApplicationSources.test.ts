import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import * as Nuke from "alchemy/Nuke";
import { Stack } from "alchemy/Stack";
import * as State from "alchemy/State";
import { Cause, Config, Context, Effect, Exit, Layer, Redacted } from "effect";
import type { ApplicationDetail } from "../src/api/application.ts";
import {
  Application,
  checkProps,
  checkSupported,
  type ApplicationProps,
} from "../src/Application.ts";
import type { Compose } from "../src/Compose.ts";
import { gitRollout, liveSource, refsOf, sourceChange } from "../src/internal/Source.ts";
import { Tag } from "../src/Tag.ts";
import { OTHER_SOURCE_COLUMNS } from "./fakeDokploy.ts";
import { instance, provide, providerOf, providersLayer } from "./providerHarness.ts";

// The sources an application builds or pulls from, as props are checked,
// as their columns are written, and as a live row is admitted.

const CANARY = "alchemy-test-password-canary-6f1d";
const IMAGE = "127.0.0.1:30081/alchemy-test-seed/whoami:v1.11";
const credentials = {
  registryUrl: "127.0.0.1:30081",
  username: "alchemy-test-user",
  password: Redacted.make(CANARY),
};
const build = { type: "dockerfile" } as const;

const desiredOf = (source: unknown) =>
  checkProps({ environmentId: "e1", source } as unknown as ApplicationProps);

/** What `checkProps` fails with for `source`. */
const refusedSource = (source: unknown) => Effect.flip(desiredOf(source));

describe("source props", () => {
  it.effect("takes pull credentials whose registry is the image's host", () =>
    Effect.gen(function* () {
      const desired = yield* desiredOf({ type: "docker", image: IMAGE, credentials });
      expect(desired.credentials).toEqual(credentials);
      expect(desired.git).toBeUndefined();
    }),
  );

  it.effect.each([
    [
      "source.credentials.registryUrl (different host)",
      { ...credentials, registryUrl: "registry.invalid" },
      "source.credentials.registryUrl",
    ],
    [
      "source.credentials.registryUrl (includes scheme)",
      { ...credentials, registryUrl: "https://127.0.0.1:30081" },
      "source.credentials.registryUrl",
    ],
    ["source.credentials.username", { ...credentials, username: "" }],
    [
      "source.credentials.password (plain text)",
      { ...credentials, password: CANARY },
      "source.credentials.password",
    ],
    [
      "source.credentials.password (empty redacted value)",
      { ...credentials, password: Redacted.make("") },
      "source.credentials.password",
    ],
  ] as const)("refuses %s of pull credentials, quoting no value", ([title, value, field = title]) =>
    Effect.gen(function* () {
      const error = yield* refusedSource({ type: "docker", image: IMAGE, credentials: value });
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
      expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
    }),
  );

  it.effect("compares an image on Docker Hub with docker.io", () =>
    Effect.gen(function* () {
      const hub = { ...credentials, registryUrl: "docker.io" };
      yield* desiredOf({ type: "docker", image: "alchemy-test/private:1", credentials: hub });
      const error = yield* refusedSource({
        type: "docker",
        image: "alchemy-test/private:1",
        credentials,
      });
      expect(error).toMatchObject({ field: "source.credentials.registryUrl" });
    }),
  );

  it.effect("refuses a push registry on a Docker image", () =>
    Effect.gen(function* () {
      const error = yield* refusedSource({
        type: "docker",
        image: IMAGE,
        push: { registryId: "r1" },
      });
      expect(error).toMatchObject({ field: "source.push" });
    }),
  );

  it.effect.each([
    "ssh://git@gitea.invalid/alchemy-test/repo.git",
    "ssh://git@gitea.invalid:2222/alchemy-test/repo.git",
    "git@gitea.invalid:alchemy-test/repo.git",
  ])("clones %s with an SSH key", (url) =>
    Effect.gen(function* () {
      const desired = yield* desiredOf({ type: "git", url, sshKeyId: "k1", branch: "main", build });
      expect(desired.git?.repo).toEqual({ type: "git", url, sshKeyId: "k1" });
    }),
  );

  it.effect.each([
    ["an https URL", "https://gitea.invalid/alchemy-test/repo.git"],
    ["a password", "ssh://git:secret@gitea.invalid/alchemy-test/repo.git"],
    ["a query", "ssh://git@gitea.invalid/alchemy-test/repo.git?x=1"],
    ["a fragment", "git@gitea.invalid:alchemy-test/repo.git#x"],
    ["no user", "ssh://gitea.invalid/alchemy-test/repo.git"],
    ["an option for a user", "-oProxyCommand=x@gitea.invalid:repo.git"],
  ])("refuses an SSH key with %s", (_, url) =>
    Effect.gen(function* () {
      const error = yield* refusedSource({
        type: "git",
        url,
        sshKeyId: "k1",
        branch: "main",
        build,
      });
      expect(error).toMatchObject({ field: "source.url" });
    }),
  );

  it.effect("refuses an SSH URL without a key", () =>
    Effect.gen(function* () {
      const url = "git@gitea.invalid:alchemy-test/repo.git";
      const error = yield* refusedSource({ type: "git", url, branch: "main", build });
      expect(error).toMatchObject({ field: "source.url" });
    }),
  );

  it.effect("checks each provider source into its repository and push registry", () =>
    Effect.gen(function* () {
      const common = { branch: "main", build, push: { registryId: "r1" } };
      const gitea = yield* desiredOf({
        type: "gitea",
        giteaId: "g1",
        owner: "alchemy-test",
        repository: "repo",
        ...common,
      });
      expect(gitea.git).toMatchObject({
        repo: { type: "gitea", giteaId: "g1", owner: "alchemy-test", repository: "repo" },
        registryId: "r1",
      });
      const gitlab = yield* desiredOf({
        type: "gitlab",
        gitlabId: "l1",
        projectId: 7,
        pathNamespace: "alchemy-test/sub/repo",
        owner: "alchemy-test",
        repository: "repo",
        ...common,
      });
      expect(gitlab.git?.repo).toMatchObject({ type: "gitlab", projectId: 7 });
      const github = yield* desiredOf({
        type: "github",
        githubId: "h1",
        owner: "alchemy-test",
        repository: "repo",
        branch: "main",
        build,
      });
      expect(github.git).toMatchObject({ repo: { type: "github" }, registryId: null });
    }),
  );

  it.effect.each([
    ["source.type", { type: "bitbucket", owner: "o", repository: "r" }],
    ["source.giteaId", { type: "gitea", owner: "o", repository: "r" }],
    ["source.owner", { type: "gitea", giteaId: "g1", owner: "o/x", repository: "r" }],
    ["source.repository", { type: "github", githubId: "h1", owner: "o", repository: "" }],
    [
      "source.projectId",
      {
        type: "gitlab",
        gitlabId: "l1",
        projectId: 1.5,
        pathNamespace: "o/r",
        owner: "o",
        repository: "r",
      },
    ],
    [
      "source.pathNamespace",
      {
        type: "gitlab",
        gitlabId: "l1",
        projectId: 1,
        pathNamespace: "o r",
        owner: "o",
        repository: "r",
      },
    ],
    [
      "source.push.registryId",
      { type: "github", githubId: "h1", owner: "o", repository: "r", push: { registryId: "" } },
    ],
  ] as const)("refuses %s", ([field, source]) =>
    Effect.gen(function* () {
      const error = yield* refusedSource({ branch: "main", build, ...source });
      expect(error).toMatchObject({ field });
    }),
  );
});

/** A live row with every source column empty, as the provider reads it, with `change`. */
const row = (change: Partial<ApplicationDetail> = {}): ApplicationDetail =>
  ({
    applicationId: "a1",
    sourceType: "docker",
    dockerImage: IMAGE,
    username: null,
    registryUrl: null,
    hasPassword: false,
    customGitUrl: null,
    customGitBranch: null,
    customGitBuildPath: null,
    customGitSSHKeyId: null,
    enableSubmodules: false,
    giteaId: null,
    giteaOwner: null,
    giteaRepository: null,
    giteaBranch: null,
    giteaBuildPath: null,
    gitlabId: null,
    gitlabProjectId: null,
    gitlabPathNamespace: null,
    gitlabOwner: null,
    gitlabRepository: null,
    gitlabBranch: null,
    gitlabBuildPath: null,
    githubId: null,
    owner: null,
    repository: null,
    branch: null,
    buildPath: null,
    buildType: "nixpacks",
    dockerfile: null,
    dockerContextPath: null,
    dockerBuildStage: null,
    herokuVersion: null,
    railpackVersion: null,
    publishDirectory: null,
    isStaticSpa: false,
    createEnvFile: false,
    autoDeploy: false,
    registryId: null,
    buildRegistryId: null,
    rollbackRegistryId: null,
    ...change,
  }) as ApplicationDetail;

const DOCKERFILE = {
  buildType: "dockerfile",
  dockerfile: "Dockerfile",
  dockerContextPath: null,
  dockerBuildStage: null,
  herokuVersion: null,
  railpackVersion: null,
  publishDirectory: null,
  isStaticSpa: false,
};
const SSH_URL = "git@gitea.invalid:alchemy-test/repo.git";
const sshRow = row({
  sourceType: "git",
  dockerImage: null,
  customGitUrl: { _tag: "Accepted", url: SSH_URL },
  customGitBranch: "main",
  customGitBuildPath: "/",
  customGitSSHKeyId: "k1",
  registryId: "r1",
  ...DOCKERFILE,
});
const sshSource = {
  type: "git",
  url: SSH_URL,
  sshKeyId: "k1",
  branch: "main",
  build,
  push: { registryId: "r1" },
};

/** The columns a deploy of `source` writes to `live`. */
const change = (live: ApplicationDetail, source: unknown) =>
  Effect.map(desiredOf(source), (desired) => sourceChange(live, desired, false));

describe("sourceChange", () => {
  it.effect("adds pull credentials to the same image without writing the image", () =>
    Effect.gen(function* () {
      const written = yield* change(row(), { type: "docker", image: IMAGE, credentials });
      expect(written).toEqual(credentials);
    }),
  );

  it.effect("clears pull credentials the props drop", () =>
    Effect.gen(function* () {
      const live = row({
        username: "alchemy-test-user",
        registryUrl: "127.0.0.1:30081",
        hasPassword: true,
      });
      expect(yield* change(live, { type: "docker", image: IMAGE })).toEqual({
        username: null,
        registryUrl: null,
        password: null,
      });
    }),
  );

  it.effect("writes nothing while the row holds the source, a password included", () =>
    Effect.gen(function* () {
      const live = row({
        username: "alchemy-test-user",
        registryUrl: "127.0.0.1:30081",
        hasPassword: true,
      });
      expect(yield* change(live, { type: "docker", image: IMAGE, credentials })).toEqual({});
      expect(yield* change(sshRow, sshSource)).toEqual({});
    }),
  );

  it.effect("clears the SSH key and push registry of a Git source it switches away from", () =>
    Effect.gen(function* () {
      expect(yield* change(sshRow, { type: "docker", image: "traefik/whoami:v1.11" })).toEqual({
        sourceType: "docker",
        dockerImage: "traefik/whoami:v1.11",
        customGitSSHKeyId: null,
        registryId: null,
      });
    }),
  );

  it.effect("writes an SSH source whole, with its key and push registry", () =>
    Effect.gen(function* () {
      expect(yield* change(row(), sshSource)).toEqual({
        sourceType: "git",
        customGitUrl: SSH_URL,
        customGitBranch: "main",
        customGitBuildPath: "/",
        enableSubmodules: false,
        ...DOCKERFILE,
        createEnvFile: false,
        autoDeploy: false,
        customGitSSHKeyId: "k1",
        registryId: "r1",
      });
    }),
  );

  it.effect("writes a Gitea source whole and clears the pull credentials", () =>
    Effect.gen(function* () {
      const live = row({
        username: "alchemy-test-user",
        registryUrl: "127.0.0.1:30081",
        hasPassword: true,
      });
      const source = {
        type: "gitea",
        giteaId: "g1",
        owner: "o",
        repository: "r",
        branch: "main",
        build,
      };
      expect(yield* change(live, source)).toEqual({
        sourceType: "gitea",
        giteaId: "g1",
        giteaOwner: "o",
        giteaRepository: "r",
        giteaBranch: "main",
        giteaBuildPath: "/",
        enableSubmodules: false,
        ...DOCKERFILE,
        createEnvFile: false,
        autoDeploy: false,
        username: null,
        registryUrl: null,
        password: null,
      });
    }),
  );

  it.effect("writes GitLab and GitHub sources whole and clears another connection's id", () =>
    Effect.gen(function* () {
      const gitea = row({
        sourceType: "gitea",
        giteaId: "g1",
        giteaOwner: "o",
        giteaRepository: "r",
        giteaBranch: "main",
        giteaBuildPath: "/",
      });
      const gitlab = {
        type: "gitlab",
        gitlabId: "l1",
        projectId: 7,
        pathNamespace: "o/r",
        owner: "o",
        repository: "r",
        branch: "main",
        build,
      };
      expect(yield* change(gitea, gitlab)).toEqual({
        sourceType: "gitlab",
        gitlabId: "l1",
        gitlabProjectId: 7,
        gitlabPathNamespace: "o/r",
        gitlabOwner: "o",
        gitlabRepository: "r",
        gitlabBranch: "main",
        gitlabBuildPath: "/",
        enableSubmodules: false,
        ...DOCKERFILE,
        createEnvFile: false,
        autoDeploy: false,
        giteaId: null,
      });
      const github = {
        type: "github",
        githubId: "h1",
        owner: "o",
        repository: "r",
        branch: "main",
        build,
      };
      expect(yield* change(row(), github)).toEqual({
        sourceType: "github",
        githubId: "h1",
        owner: "o",
        repository: "r",
        branch: "main",
        buildPath: "/",
        enableSubmodules: false,
        ...DOCKERFILE,
        createEnvFile: false,
        autoDeploy: false,
      });
    }),
  );

  // Dokploy turns deploy on push on for a new row.
  const cases = [
    ["a Docker image", row(), { type: "docker", image: IMAGE }],
    [
      "a Git URL",
      row({
        sourceType: "git",
        dockerImage: null,
        customGitUrl: { _tag: "Accepted", url: "https://gitea.invalid/alchemy-test/repo.git" },
        customGitBranch: "main",
        customGitBuildPath: "/",
        ...DOCKERFILE,
      }),
      { type: "git", url: "https://gitea.invalid/alchemy-test/repo.git", branch: "main", build },
    ],
    [
      "a GitHub connection",
      row({
        sourceType: "github",
        githubId: "h1",
        owner: "o",
        repository: "r",
        branch: "main",
        buildPath: "/",
        ...DOCKERFILE,
      }),
      { type: "github", githubId: "h1", owner: "o", repository: "r", branch: "main", build },
    ],
  ] as const;
  for (const [title, live, source] of cases) {
    it.effect(`turns deploy on push off for ${title} the row already holds`, () =>
      Effect.gen(function* () {
        expect(yield* change({ ...live, autoDeploy: true }, source)).toMatchObject({
          autoDeploy: false,
        });
        expect(yield* change(live, source)).toEqual({});
      }),
    );
  }
});

const supported = {
  ...OTHER_SOURCE_COLUMNS,
  customGitBranch: null,
  customGitBuildPath: null,
  enableSubmodules: false,
  applicationId: "a1",
  serverId: null,
  sourceType: "docker",
  dockerImage: IMAGE,
  modeSwarm: null,
  hasEndpointSpec: false,
  username: null,
  registryUrl: null,
  hasPassword: false,
  customGitUrl: null,
  customGitSSHKeyId: null,
  giteaId: null,
  gitlabId: null,
  githubId: null,
  registryId: null,
  buildRegistryId: null,
  rollbackRegistryId: null,
  buildServerId: null,
} as unknown as ApplicationDetail;

describe("gitRollout", () => {
  it.effect("records a Git URL's rollout in the shape it had before other sources", () =>
    Effect.gen(function* () {
      const url = "https://gitea.invalid/alchemy-test/repo.git";
      const desired = yield* desiredOf({ type: "git", url, branch: "main", build });
      const rollout = gitRollout(desired.git!, false, null);
      expect(rollout).toEqual({
        url,
        branch: "main",
        buildPath: "/",
        submodules: false,
        build: DOCKERFILE,
        envFile: false,
        revision: null,
      });
      expectTypeOf(rollout.branch).toEqualTypeOf<string>();
      expectTypeOf(rollout.envFile).toEqualTypeOf<boolean>();
      if (rollout.type === undefined) expectTypeOf(rollout.url).toEqualTypeOf<string>();
    }),
  );
});

describe("liveSource", () => {
  it("hides a registry URL a write would refuse, which may hold a credential", () => {
    const live = row({
      username: "alchemy-test-user",
      registryUrl: `alchemy-test:${CANARY}@127.0.0.1:30081`,
      hasPassword: true,
    });
    expect(liveSource(live)).toEqual({
      type: "docker",
      credentials: { registryUrl: null, username: "alchemy-test-user", hasPassword: true },
    });
    expect(liveSource(row({ ...live, registryUrl: "127.0.0.1:30081" }))).toMatchObject({
      credentials: { registryUrl: "127.0.0.1:30081" },
    });
  });
});

describe("checkSupported with refs", () => {
  const refsFor = (source: unknown) => Effect.map(desiredOf(source), refsOf);
  const field = (live: object, allowed: ReadonlyArray<ReturnType<typeof refsOf>>) =>
    Effect.map(
      Effect.flip(checkSupported({ ...supported, ...live }, "owned", allowed)),
      (error) => (error as { readonly field?: string }).field,
    );

  it.effect("takes the SSH key, push registry and credentials the props set, and no other", () =>
    Effect.gen(function* () {
      const ssh = yield* refsFor(sshSource);
      const live = {
        sourceType: "git",
        customGitUrl: { _tag: "Accepted", url: SSH_URL },
        customGitSSHKeyId: "k1",
        registryId: "r1",
      } as const;
      yield* checkSupported({ ...supported, ...live }, "owned", [ssh]);
      expect(yield* field(live, [])).toBe("customGitSSHKeyId");
      expect(yield* field({ ...live, customGitSSHKeyId: "k2" }, [ssh])).toBe("customGitSSHKeyId");
      expect(yield* field({ ...live, registryId: "r2" }, [ssh])).toBe("registry");

      const pull = yield* refsFor({ type: "docker", image: IMAGE, credentials });
      const own = {
        username: "alchemy-test-user",
        registryUrl: "127.0.0.1:30081",
        hasPassword: true,
      };
      yield* checkSupported({ ...supported, ...own }, "owned", [pull]);
      expect(yield* field(own, [])).toBe("registry");
      expect(yield* field({ ...own, username: "alchemy-test-other" }, [pull])).toBe("registry");
      expect(yield* field({ buildRegistryId: "r1" }, [pull])).toBe("registry");
    }),
  );

  it.effect("takes the refs this resource wrote last while the props switch away", () =>
    Effect.gen(function* () {
      const docker = yield* refsFor({ type: "docker", image: IMAGE });
      const ssh = yield* refsFor(sshSource);
      const live = {
        sourceType: "git",
        customGitUrl: { _tag: "Accepted", url: SSH_URL },
        customGitSSHKeyId: "k1",
        registryId: "r1",
      } as const;
      yield* checkSupported({ ...supported, ...live }, "owned", [docker, ssh]);
      expect(yield* field(live, [docker])).toBe("customGitSSHKeyId");
    }),
  );

  it.effect("takes a provider source type only when the props or this resource set it", () =>
    Effect.gen(function* () {
      const gitea = yield* refsFor({
        type: "gitea",
        giteaId: "g1",
        owner: "o",
        repository: "r",
        branch: "main",
        build,
      });
      yield* checkSupported({ ...supported, sourceType: "gitea" }, "owned", [gitea]);
      expect(yield* field({ sourceType: "gitea" }, [])).toBe("sourceType");
      expect(yield* field({ sourceType: "bitbucket" }, [gitea])).toBe("sourceType");
    }),
  );

  it.effect("takes a connection id only when the props or this resource set it", () =>
    Effect.gen(function* () {
      const repo = { owner: "o", repository: "r", branch: "main", build };
      const gitea = yield* refsFor({ type: "gitea", giteaId: "g1", ...repo });
      const docker = yield* refsFor({ type: "docker", image: IMAGE });
      const live = { sourceType: "gitea", giteaId: "g1" } as const;
      yield* checkSupported({ ...supported, ...live }, "owned", [gitea]);
      // Another connection of the same type.
      expect(yield* field({ ...live, giteaId: "g2" }, [gitea])).toBe("gitConnection");
      // Left by an earlier source the row no longer builds from.
      expect(yield* field({ gitlabId: "l1" }, [docker])).toBe("gitConnection");
      expect(yield* field({ githubId: "h1" }, [docker])).toBe("gitConnection");
      // Switching away from the one this resource recorded.
      yield* checkSupported({ ...supported, ...live }, "owned", [docker, gitea]);
      expect(yield* field(live, [docker])).toBe("sourceType");
    }),
  );
});

describe("nuke order", () => {
  /** The order nuke deletes one row of each type in, the first type's delete taking a moment. */
  const nukeOrder = (
    first: { readonly nuke?: unknown },
    firstType: string,
    others: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const target = (providerId: string, provider: object) => ({
        key: providerId,
        providerId,
        displayName: providerId,
        attributes: {},
        provider: provider as never,
      });
      const record = (providerId: string) => Effect.sync(() => void order.push(providerId));
      yield* Nuke.destroy({
        targets: [
          target(firstType, {
            nuke: first.nuke,
            delete: () => Effect.sleep("20 millis").pipe(Effect.andThen(record(firstType))),
          }),
          ...others.map((other) => target(other, { delete: () => record(other) })),
        ],
        context: Context.empty() as Context.Context<never>,
        strategy: { type: "coordinated" },
      });
      return order;
    });

  it.live("deletes applications before the keys, certificates and connections they use", () =>
    Effect.gen(function* () {
      const provider = yield* providerOf<Application>("Dokploy.Application").pipe(
        provide(instance({})),
      );
      const others = [
        "Dokploy.SshKey",
        "Dokploy.Certificate",
        "Dokploy.GiteaConnection",
        "Dokploy.GitLabConnection",
        "Dokploy.BitbucketConnection",
      ];
      const order = yield* nukeOrder(provider, "Dokploy.Application", others);
      expect(order[0]).toBe("Dokploy.Application");
      expect(order).toHaveLength(6);
    }),
  );

  it.live("deletes Compose services before the keys and certificates they use", () =>
    Effect.gen(function* () {
      const provider = yield* providerOf<Compose>("Dokploy.Compose").pipe(provide(instance({})));
      const order = yield* nukeOrder(provider, "Dokploy.Compose", [
        "Dokploy.SshKey",
        "Dokploy.Certificate",
      ]);
      expect(order[0]).toBe("Dokploy.Compose");
      expect(order).toHaveLength(3);
    }),
  );
});

const planned = instance({ "tag.all": { status: 200, body: [] } });
const { test } = Test.make({
  providers: providersLayer().pipe(Layer.provideMerge(planned.layer)) as never,
});

describe("declaration", () => {
  test.provider(
    "refuses a plain pull password of a new app whose environment waits on another resource",
    (stack) =>
      Effect.gen(function* () {
        // The environment is an output of a tag this plan creates too.
        const declare = (password: unknown) =>
          Effect.gen(function* () {
            const tag = yield* Tag("Team", { name: "alchemy-test-team", color: "#336699" });
            return yield* Application("Web", {
              environmentId: tag.tagId,
              source: { type: "docker", image: IMAGE, credentials: { ...credentials, password } },
            } as never);
          });
        expect(JSON.stringify(yield* stack.plan(declare(credentials.password)))).toContain("Web");
        const exit = yield* Effect.exit(stack.plan(declare(CANARY)));
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error;
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationInvalidProps",
          field: "source.credentials.password",
        });
        expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
      }),
  );

  for (const [title, source, field] of [
    [
      "a registry URL with a credential",
      {
        type: "docker",
        image: IMAGE,
        credentials: { ...credentials, registryUrl: `alchemy-test:${CANARY}@127.0.0.1:30081` },
      },
      "source.credentials.registryUrl",
    ],
    [
      "an SSH URL with a password",
      {
        type: "git",
        url: `ssh://git:${CANARY}@gitea.invalid/alchemy-test/repo.git`,
        sshKeyId: "k1",
        branch: "main",
        build,
      },
      "source.url",
    ],
  ] as const) {
    test.provider(
      `refuses ${title} of a new app whose environment waits on another resource`,
      (stack) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            stack.plan(
              Effect.gen(function* () {
                const tag = yield* Tag("Team", { name: "alchemy-test-team", color: "#336699" });
                return yield* Application("Web", { environmentId: tag.tagId, source } as never);
              }),
            ),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error;
          expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
          expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
        }),
    );
  }

  for (const [title, source, field] of [
    [
      "a registry URL with a credential",
      {
        type: "docker",
        image: IMAGE,
        credentials: {
          ...credentials,
          registryUrl: Config.succeed(`alchemy-test:${CANARY}@127.0.0.1:30081`),
        },
      },
      "source.credentials.registryUrl",
    ],
    [
      "a Git URL with a password",
      {
        type: "git",
        url: Config.succeed(`https://git:${CANARY}@gitea.invalid/alchemy-test/repo.git`),
        branch: "main",
        build,
      },
      "source.url",
    ],
  ] as const) {
    test.provider(
      `refuses ${title} given as a Config, keeping it out of the plan and state`,
      (stack) =>
        Effect.gen(function* () {
          // The environment is an output of a tag this plan creates too.
          const declare = Effect.gen(function* () {
            const tag = yield* Tag("Team", { name: "alchemy-test-team", color: "#336699" });
            return yield* Application("Web", { environmentId: tag.tagId, source } as never);
          });
          for (const run of [stack.plan(declare), stack.deploy(declare)]) {
            const exit = yield* Effect.exit(run as Effect.Effect<unknown, unknown>);
            expect(Exit.isFailure(exit)).toBe(true);
            const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error;
            expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
            expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
          }
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Web" });
          expect(JSON.stringify(row === undefined ? null : State.encodeState(row))).not.toContain(
            CANARY,
          );
        }),
    );
  }

  test.provider(
    "refuses a plain pull password given to the constructor yielding Application gives",
    (stack) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          stack.plan(
            Effect.gen(function* () {
              const tag = yield* Tag("Team", { name: "alchemy-test-team", color: "#336699" });
              const declare = yield* Application;
              return yield* declare("Web", {
                environmentId: tag.tagId,
                source: {
                  type: "docker",
                  image: IMAGE,
                  credentials: { ...credentials, password: CANARY },
                },
              } as never);
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error;
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationInvalidProps",
          field: "source.credentials.password",
        });
        expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
      }),
  );

  test.provider("registers no app whose props the declaration refuses", (stack) =>
    Effect.gen(function* () {
      let registered: ReadonlyArray<string> = [];
      yield* stack.plan(
        Effect.gen(function* () {
          const tag = yield* Tag("Team", { name: "alchemy-test-team", color: "#336699" });
          const exit = yield* Effect.exit(
            Application("Web", {
              environmentId: tag.tagId,
              source: {
                type: "docker",
                image: IMAGE,
                credentials: { ...credentials, password: CANARY },
              },
            } as never),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          registered = Object.keys((yield* Stack).resources);
        }),
      );
      expect(registered).toEqual(["Team"]);
    }),
  );

  test.provider(
    "refuses a plain pull password in props given as an Effect, keeping it out of the plan and state",
    (stack) =>
      Effect.gen(function* () {
        // The props are an Effect, and the environment an output of a tag
        // this plan creates too.
        const declare = (password: unknown) =>
          Effect.gen(function* () {
            const tag = yield* Tag("Team", { name: "alchemy-test-team", color: "#336699" });
            return yield* Application(
              "Web",
              Effect.succeed({
                environmentId: tag.tagId,
                source: {
                  type: "docker",
                  image: IMAGE,
                  credentials: { ...credentials, password },
                },
              }) as never,
            );
          });
        expect(JSON.stringify(yield* stack.plan(declare(credentials.password)))).toContain("Web");
        const runs: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
          stack.plan(declare(CANARY)),
          stack.deploy(declare(CANARY)),
        ];
        for (const run of runs) {
          const exit = yield* Effect.exit(run);
          expect(Exit.isFailure(exit)).toBe(true);
          const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error;
          expect(error).toMatchObject({
            _tag: "Dokploy.ApplicationInvalidProps",
            field: "source.credentials.password",
          });
          expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
        }
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Web" });
        expect(JSON.stringify(row === undefined ? null : State.encodeState(row))).not.toContain(
          CANARY,
        );
      }),
  );
});
