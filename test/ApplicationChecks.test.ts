import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Redacted } from "effect";
import type { ApplicationDetail } from "../src/api/application.ts";
import {
  checkProps,
  checkSupported,
  fingerprintOf,
  rolloutCount,
  type ApplicationProps,
  type RolloutFingerprint,
} from "../src/Application.ts";
import { matchesBase } from "../src/internal/WorkloadMarker.ts";
import { OTHER_SOURCE_COLUMNS } from "./fakeDokploy.ts";

const props: ApplicationProps = {
  environmentId: "e1",
  source: { type: "docker", image: "traefik/whoami:v1.10" },
};

describe("checkProps", () => {
  it.effect("fills in the defaults", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps({ ...props, ports: [{ published: 30080, target: 80 }] });
      expect(desired).toMatchObject({
        image: "traefik/whoami:v1.10",
        command: null,
        args: null,
        replicas: 1,
        resources: {
          memoryLimit: null,
          memoryReservation: null,
          cpuLimit: null,
          cpuReservation: null,
        },
        ports: [{ published: 30080, target: 80, protocol: "tcp", publishMode: "ingress" }],
      });
      expect(Duration.toSeconds(desired.settle)).toBe(10);
    }),
  );

  it.effect("stores command words joined by one space and limits as decimal strings", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps({
        ...props,
        command: ["sh", "-c"],
        resources: { memoryLimitBytes: 268435456, cpuLimit: 0.5 },
      });
      expect(desired.command).toBe("sh -c");
      expect(desired.resources).toMatchObject({ memoryLimit: "268435456", cpuLimit: "500000000" });
    }),
  );

  it.effect.each([
    ["source.type", { source: { type: "zip", image: "x" } as never }],
    ["source.image", { source: { type: "docker", image: "two words" } as const }],
    ["name", { name: " " }],
    ["command (word with spaces)", { command: ["echo hello"] }, "command"],
    ["command (empty word)", { command: [""] }, "command"],
    ["replicas (zero)", { replicas: 0 }, "replicas"],
    ["replicas (fractional)", { replicas: 1.5 }, "replicas"],
    ["env.A", { env: { A: "${{project.SECRET}}" } }],
    ["env.B", { env: { B: Redacted.make("x ${{environment.KEY}}") } }],
    ["resources.memoryLimitBytes", { resources: { memoryLimitBytes: 1.5 } }],
    ["resources.cpuLimit", { resources: { cpuLimit: 1e-10 } }],
    ["ports (zero published port)", { ports: [{ published: 0, target: 80 }] }, "ports"],
    ["ports (target port out of range)", { ports: [{ published: 30080, target: 70000 }] }, "ports"],
    [
      "ports (duplicate published port)",
      {
        ports: [
          { published: 30080, target: 80 },
          { published: 30080, target: 81, protocol: "tcp" as const },
        ],
      },
      "ports",
    ],
    ["rollout.settle", { rollout: { settle: "6 minutes" as const } }],
    ["rollout.timeout", { rollout: { timeout: 0 } }],
  ] as const)("refuses an invalid %s", ([title, change, field = title]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps({ ...props, ...change }));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
    }),
  );

  it.effect.each([
    [{ type: "dockerfile" }, { buildType: "dockerfile", dockerfile: "Dockerfile" }],
    [
      { type: "dockerfile", dockerfile: "docker/Dockerfile", context: "docker", target: "prod" },
      {
        buildType: "dockerfile",
        dockerfile: "docker/Dockerfile",
        dockerContextPath: "docker",
        dockerBuildStage: "prod",
      },
    ],
    [
      { type: "nixpacks", publishDirectory: "dist" },
      { buildType: "nixpacks", publishDirectory: "dist" },
    ],
    [{ type: "railpack" }, { buildType: "railpack", railpackVersion: "0.15.4" }],
    [{ type: "heroku" }, { buildType: "heroku_buildpacks", herokuVersion: "24" }],
    [{ type: "paketo" }, { buildType: "paketo_buildpacks" }],
    [
      { type: "static", spa: true },
      { buildType: "static", isStaticSpa: true },
    ],
  ] as const)("stores the build %o as Dokploy does", ([build, stored]) =>
    Effect.gen(function* () {
      const desired = yield* checkProps({
        ...props,
        source: { type: "git", url: "https://github.com/a/b.git", branch: "main", build },
      });
      expect(desired.image).toBe("");
      expect(desired.git).toMatchObject({
        repo: { type: "git", url: "https://github.com/a/b.git", sshKeyId: null },
        branch: "main",
        buildPath: "/",
        submodules: false,
        revision: null,
        build: stored,
      });
    }),
  );

  const git = { type: "git", url: "https://github.com/a/b.git", branch: "main" } as const;
  it.effect.each([
    ["source.url (plain HTTP)", { ...git, url: "http://github.com/a/b.git" }, "source.url"],
    [
      "source.url (embedded credentials)",
      { ...git, url: "https://user:token@github.com/a/b.git" },
      "source.url",
    ],
    ["source.url (SCP-style SSH)", { ...git, url: "git@github.com:a/b.git" }, "source.url"],
    ["source.branch", { ...git, branch: "main; rm -rf /" }],
    ["source.buildPath (parent traversal)", { ...git, buildPath: "../etc" }, "source.buildPath"],
    ["source.buildPath (leading dash)", { ...git, buildPath: "-x" }, "source.buildPath"],
    ["source.build.type", { ...git, build: { type: "buildpacks" } }],
    ["source.build.dockerfile", { ...git, build: { type: "dockerfile", dockerfile: "a/../b" } }],
    ["source.build.target", { ...git, build: { type: "dockerfile", target: "-x" } }],
    ["source.build.version", { ...git, build: { type: "railpack", version: "1 2" } }],
  ] as const)("refuses an invalid %s", ([title, source, field = title]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps({ ...props, source: source as never }));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
    }),
  );

  it.effect.each([{ type: "static" }, { type: "nixpacks", publishDirectory: "dist" }] as const)(
    "refuses envFile true for a build that publishes the checkout: %o",
    (build) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          checkProps({ ...props, envFile: true, source: { ...git, build } }),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field: "envFile" });
      }),
  );

  it.effect("stores each Swarm setting as Dokploy does, with only the fields given", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps({
        ...props,
        healthCheck: { test: ["CMD", "/healthcheck"], interval: "2 seconds", retries: 0 },
        restartPolicy: { condition: "on-failure", delay: 1500, maxAttempts: 3 },
        updateConfig: { parallelism: 2, order: "stop-first", failureAction: "rollback" },
        rollbackConfig: { parallelism: 0, order: "start-first", maxFailureRatio: 0.5 },
        placement: {
          constraints: ["node.role==manager"],
          preferences: [{ spread: "node.labels.zone" }],
          maxReplicas: 1,
          platforms: [{ architecture: "amd64", os: "linux" }],
        },
        stopGracePeriod: "5 seconds",
      });
      expect(desired.swarm).toEqual({
        healthCheck: { Test: ["CMD", "/healthcheck"], Interval: 2_000_000_000, Retries: 0 },
        restartPolicy: { Condition: "on-failure", Delay: 1_500_000_000, MaxAttempts: 3 },
        updateConfig: { Parallelism: 2, Order: "stop-first", FailureAction: "rollback" },
        rollbackConfig: { Parallelism: 0, Order: "start-first", MaxFailureRatio: 0.5 },
        placement: {
          Constraints: ["node.role==manager"],
          Preferences: [{ Spread: { SpreadDescriptor: "node.labels.zone" } }],
          MaxReplicas: 1,
          Platforms: [{ Architecture: "amd64", OS: "linux" }],
        },
        stopGracePeriod: 5_000_000_000,
      });
    }),
  );

  it.effect("keeps null as Dokploy's default and manages no setting the props leave out", () =>
    Effect.gen(function* () {
      expect((yield* checkProps(props)).swarm).toEqual({});
      const cleared = yield* checkProps({ ...props, healthCheck: null, stopGracePeriod: null });
      expect(cleared.swarm).toEqual({ healthCheck: null, stopGracePeriod: null });
    }),
  );

  it.effect.each([
    ["healthCheck", { healthCheck: "CMD true" as never }],
    [
      "healthCheck.test (CMD without a command)",
      { healthCheck: { test: ["CMD"] as never } },
      "healthCheck.test",
    ],
    [
      "healthCheck.test (lowercase mode)",
      { healthCheck: { test: ["cmd", "true"] as never } },
      "healthCheck.test",
    ],
    [
      "healthCheck.test (CMD-SHELL with extra arguments)",
      { healthCheck: { test: ["CMD-SHELL", "a", "b"] as never } },
      "healthCheck.test",
    ],
    [
      "healthCheck.test (NONE with an argument)",
      { healthCheck: { test: ["NONE", "x"] as never } },
      "healthCheck.test",
    ],
    [
      "healthCheck.test (missing mode)",
      { healthCheck: { test: ["true"] as never } },
      "healthCheck.test",
    ],
    ["healthCheck.interval", { healthCheck: { test: ["NONE"], interval: -1 } }],
    ["healthCheck.retries", { healthCheck: { test: ["NONE"], retries: 1.5 } }],
    ["restartPolicy.condition", { restartPolicy: { condition: "always" as never } }],
    ["restartPolicy.window", { restartPolicy: { window: "forever" as never } }],
    ["updateConfig.parallelism", { updateConfig: { order: "stop-first" } as never }],
    ["updateConfig.order", { updateConfig: { parallelism: 1 } as never }],
    [
      "updateConfig.maxFailureRatio",
      { updateConfig: { parallelism: 1, order: "stop-first", maxFailureRatio: 2 } as const },
    ],
    [
      "rollbackConfig.failureAction",
      {
        rollbackConfig: { parallelism: 1, order: "stop-first", failureAction: "rollback" as never },
      },
    ],
    ["placement.constraints", { placement: { constraints: [""] } }],
    ["placement.preferences", { placement: { preferences: [{ spread: 1 as never }] } }],
    ["placement.platforms", { placement: { platforms: [{ architecture: "arm64" } as never] } }],
    ["placement.maxReplicas", { placement: { maxReplicas: -1 } }],
    ["stopGracePeriod", { stopGracePeriod: "Infinity" as never }],
    // A misspelled field would be dropped and its Docker default written.
    ["healthCheck.command", { healthCheck: { test: ["NONE"], command: "x" } as never }],
    [
      "restartPolicy.maxAttempt",
      { restartPolicy: { condition: "on-failure", maxAttempt: 3 } as never },
    ],
    [
      "updateConfig.monitr",
      { updateConfig: { parallelism: 1, order: "stop-first", monitr: 1 } as never },
    ],
    [
      "rollbackConfig.failure_action",
      { rollbackConfig: { parallelism: 1, order: "stop-first", failure_action: "pause" } as never },
    ],
    ["placement.constraint", { placement: { constraint: ["node.role==manager"] } as never }],
    [
      "placement.preferences.Spread",
      { placement: { preferences: [{ spread: "node.labels.zone", Spread: "x" }] } as never },
    ],
    [
      "placement.platforms.variant",
      {
        placement: { platforms: [{ architecture: "arm64", os: "linux", variant: "v8" }] } as never,
      },
    ],
  ] as const)("refuses an invalid Swarm setting %s", ([title, change, field = title]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps({ ...props, ...change }));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
    }),
  );

  it.effect.each([
    ["labels.traefik.enable", { "traefik.enable": "true" }],
    [
      "labels. Traefik.http.routers.x.rule",
      { " Traefik.http.routers.x.rule": "Host(`a.invalid`)" },
    ],
    ["labels.TRAEFIK.ENABLE", { "TRAEFIK.ENABLE": "true" }],
    ["labels.run.alchemy.owner", { "run.alchemy.owner": "x" }],
    ["labels.dokploy.application.id", { "dokploy.application.id": "a2" }],
    ["labels.com.docker.stack.namespace", { "com.docker.stack.namespace": "x" }],
    ["labels. ", { " ": "x" }],
    ["labels.tier", { tier: 1 as never }],
    ["labels", "tier=1" as never],
  ] as const)("refuses the label %s", ([field, labels]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps({ ...props, labels }));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
    }),
  );

  it.effect("keeps the labels, and no labels when the props leave them out", () =>
    Effect.gen(function* () {
      expect((yield* checkProps(props)).labels).toBe(undefined);
      expect((yield* checkProps({ ...props, labels: { tier: "1" } })).labels).toEqual({
        tier: "1",
      });
    }),
  );

  it.effect("allows the same port number over two protocols", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps({
        ...props,
        ports: [
          { published: 30080, target: 80 },
          { published: 30080, target: 80, protocol: "udp" },
        ],
      });
      expect(desired.ports).toHaveLength(2);
    }),
  );
});

const supported = {
  ...OTHER_SOURCE_COLUMNS,
  customGitBranch: null,
  customGitBuildPath: null,
  enableSubmodules: false,
  applicationId: "a1",
  serverId: null,
  sourceType: "docker",
  dockerImage: "traefik/whoami:v1.10",
  modeSwarm: null,
  hasEndpointSpec: false,
  username: "",
  registryUrl: "",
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

describe("checkSupported", () => {
  it.effect("accepts an app on the server, from a public image, in replicated mode", () =>
    checkSupported(supported, "owned"),
  );

  it.effect("accepts the source Dokploy gives a new app only for one this resource made", () =>
    Effect.gen(function* () {
      const fresh = { ...supported, sourceType: "github", dockerImage: null };
      yield* checkSupported(fresh, "created");
      const error = yield* Effect.flip(checkSupported(fresh, "owned"));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "sourceType" });
    }),
  );

  it.effect.each([
    ["an owner", { owner: "someone" }],
    ["a branch", { branch: "main" }],
    ["a build path", { buildPath: "/app" }],
    ["a Git branch", { customGitBranch: "main" }],
    ["submodules", { enableSubmodules: true }],
  ] as const)("takes a GitHub row with %s for no new app's source", ([, change]) =>
    Effect.gen(function* () {
      const row = { ...supported, sourceType: "github", dockerImage: null, ...change };
      const error = yield* Effect.flip(checkSupported(row, "created"));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "sourceType" });
    }),
  );

  it.effect.each([
    ["sourceType", { sourceType: "gitlab" }],
    ["modeSwarm (global)", { modeSwarm: "global" }, "modeSwarm"],
    ["modeSwarm (unknown)", { modeSwarm: "other" }, "modeSwarm"],
    ["endpointSpecSwarm", { hasEndpointSpec: true }],
    ["registry (pull username)", { username: "me" }, "registry"],
    ["registry (pull host)", { registryUrl: "ghcr.io" }, "registry"],
    ["registry (pull password)", { hasPassword: true }, "registry"],
    ["registry (push registry)", { registryId: "r1" }, "registry"],
    ["registry (build registry)", { buildRegistryId: "r1" }, "registry"],
    ["registry (rollback registry)", { rollbackRegistryId: "r1" }, "registry"],
    [
      "customGitUrl (rejected)",
      { sourceType: "git", customGitUrl: { _tag: "Rejected" } },
      "customGitUrl",
    ],
    ["customGitUrl (missing)", { sourceType: "git", customGitUrl: null }, "customGitUrl"],
    ["customGitSSHKeyId", { customGitSSHKeyId: "k1" }],
    ["buildServerId", { buildServerId: "b1" }],
    ["gitConnection", { bitbucketId: "bb1" }],
  ] as const)(
    "refuses an app whose %s this provider does not manage",
    ([title, change, field = title]) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(checkSupported({ ...supported, ...change }, "created"));
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field });
      }),
  );

  it.effect("refuses a modeSwarm override, which would make Dokploy ignore replicas", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        checkSupported({ ...supported, modeSwarm: "replicated" }, "owned"),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationLiveSettingOverridesProps",
        field: "modeSwarm",
      });
    }),
  );
});

const deployed = (change: Partial<RolloutFingerprint> = {}): RolloutFingerprint => ({
  ...fingerprintOf(
    {
      image: "traefik/whoami:v1.10",
      command: null,
      args: null,
      replicas: 1,
      resources: {
        memoryLimit: null,
        memoryReservation: null,
        cpuLimit: null,
        cpuReservation: null,
      },
    },
    "rev-1",
    ["30080:80/tcp/ingress"],
  ),
  ...change,
});

const unchanged = {
  desired: deployed(),
  previous: deployed(),
  wroteInputs: false,
  wrotePorts: false,
  pending: false,
  serviceExists: true,
};

describe("rolloutCount", () => {
  it("deploys nothing when nothing changed since the last successful rollout", () => {
    expect(rolloutCount(unchanged)).toBe(0);
  });

  it.each([
    ["no rollout succeeded yet", { previous: undefined, serviceExists: false }],
    ["the image changed", { desired: deployed({ image: "traefik/whoami:v1.11" }) }],
    ["the env revision changed", { desired: deployed({ env: "rev-2" }) }],
    ["the args changed", { desired: deployed({ args: ["--port", "81"] }) }],
    ["this reconcile rewrote an input", { wroteInputs: true }],
    ["the last reconcile stopped part way", { pending: true }],
  ] as const)("deploys once when %s", (_, change) => {
    expect(rolloutCount({ ...unchanged, ...change })).toBe(1);
  });

  it("deploys twice when the published ports differ from the last successful rollout", () => {
    const moved = deployed({ ports: ["30081:80/tcp/ingress"] });
    expect(rolloutCount({ ...unchanged, desired: moved, wrotePorts: true })).toBe(2);
    // A failed first deploy does not store the fingerprint, so the next run deploys twice too.
    expect(rolloutCount({ ...unchanged, desired: moved, pending: true })).toBe(2);
  });

  it.each([
    ["this reconcile restores a port row moved outside the stack", { wrotePorts: true }],
    ["an earlier port move did not finish both deploys", { pending: true, portsPending: true }],
  ] as const)("deploys twice, with the same ports as the last rollout, when %s", (_, change) => {
    expect(rolloutCount({ ...unchanged, ...change })).toBe(2);
    expect(rolloutCount({ ...unchanged, ...change, serviceExists: false })).toBe(1);
  });

  it("deploys once when the ports change on an app Swarm runs no service for", () => {
    const moved = deployed({ ports: ["30081:80/tcp/ingress"] });
    expect(rolloutCount({ ...unchanged, desired: moved, serviceExists: false })).toBe(1);
  });
});

describe("matchesBase", () => {
  it("matches the base with exactly the six characters Dokploy appends", () => {
    expect(matchesBase("web-abc123-x9y8z7", "web-abc123")).toBe(true);
    expect(matchesBase("web-abc123-x9y8z", "web-abc123")).toBe(false);
    expect(matchesBase("web-abc123-X9Y8Z7", "web-abc123")).toBe(false);
    expect(matchesBase("web-abc123-x9y8z7-q", "web-abc123")).toBe(false);
    expect(matchesBase("other-abc123-x9y8z7", "web-abc123")).toBe(false);
  });
});
