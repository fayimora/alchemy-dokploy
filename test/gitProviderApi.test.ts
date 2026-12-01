import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as GitProviderApi from "../src/api/gitProvider.ts";
import { failAgainst, fixtureReply } from "./fakeDokploy.ts";
import { fakeGitProvider, GIT_CANARY } from "./fakeGitProvider.ts";
import { secretTrail } from "./secretTrail.ts";

// Against the fake of `fakeGitProvider.ts`, which answers as the probes of
// `probes/fixtures/deps-b/providers/` show, the connections' secrets included.

const fake = fakeGitProvider();
const run = <A, E>(call: Effect.Effect<A, E, any>) =>
  Effect.provide(call, fake.layer) as Effect.Effect<A, E>;
const fixture = (name: string) => fixtureReply(`deps-b/providers/${name}`);

const secret = (label: string) => Redacted.make(`${label}-${GIT_CANARY}`);

const gitlab = {
  name: "alchemy-test-gitlab",
  gitlabUrl: "https://gitlab.alchemy-test.invalid",
  gitlabInternalUrl: null,
  applicationId: "alchemy-test-app",
  secret: secret("secret"),
  redirectUri: "https://dokploy.alchemy-test.invalid/api/providers/gitlab/callback",
  groupName: "alchemy-test",
};

const bitbucket = {
  name: "alchemy-test-bitbucket",
  bitbucketUsername: "alchemy-test",
  bitbucketEmail: "alchemy-test@example.invalid",
  bitbucketWorkspaceName: "alchemy-test",
  auth: { apiToken: secret("token") },
};

const gitea = {
  name: "alchemy-test-gitea",
  giteaUrl: "https://gitea.alchemy-test.invalid",
  giteaInternalUrl: "http://gitea:3000",
  accessToken: secret("token"),
};

describe("gitProvider", () => {
  it.effect("lists connections with their shared and typed ids, without secrets", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("gitea", "g1");
      fake.addConnection("gitlab", "l1");
      const rows = yield* run(GitProviderApi.all());
      expect(rows.map((row) => [row.gitProviderId, row.providerType])).toEqual([
        ["gp-l1", "gitlab"],
        ["gp-g1", "gitea"],
      ]);
      expect(rows[1]!.gitea).toEqual({
        giteaId: "g1",
        giteaUrl: "https://gitea.alchemy-test-depb.invalid",
        isConfigured: false,
      });
      expect(rows[0]!.gitlab).toMatchObject({ gitlabId: "l1", isConfigured: false });
      expect(JSON.stringify(rows)).not.toContain(GIT_CANARY);
    }),
  );

  it.effect("decodes the recorded getAll answer", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.provide(
        GitProviderApi.all(),
        fakeGitProvider({ "gitProvider.getAll": fixture("gitProvider.getAll") }).layer,
      );
      expect(rows[0]).toMatchObject({ providerType: "gitea", gitlab: null, github: null });
    }),
  );

  it.effect("removes a connection in use, which Dokploy unlinks from its services", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("gitea", "g1");
      fake.addApplication("a1", { sourceType: "gitea", giteaId: "g1" });
      fake.addCompose("c1", { sourceType: "gitea", giteaId: "g1" });
      expect(yield* run(GitProviderApi.remove("gp-g1"))).toBe("gp-g1");
      expect(fake.typed.gitea.size).toBe(0);
      expect(fake.applications.get("a1")!.giteaId).toBeNull();
      expect(fake.composes.get("c1")!.giteaId).toBeNull();
    }),
  );

  it.effect("never reads remove's 400 as absence", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "gitProvider.remove",
        fixture("gitProvider.remove.not-found"),
        GitProviderApi.remove("gone"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
    }),
  );
});

describe("GitLab", () => {
  it.effect("creates from an empty answer and reads the row without secrets or tokens", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(GitProviderApi.createGitLab({ ...gitlab, authId: "u1" }));
      expect(fake.bodies("gitlab.create")).toEqual([
        { ...gitlab, secret: Redacted.value(gitlab.secret), authId: "u1" },
      ]);
      const row = yield* run(GitProviderApi.oneGitLab("gitlab1"));
      expect(row).toMatchObject({
        gitlabId: "gitlab1",
        gitlabUrl: gitlab.gitlabUrl,
        applicationId: "alchemy-test-app",
        hasAccessToken: false,
        gitProviderId: "gp-gitlab1",
        gitProvider: { name: "alchemy-test-gitlab", providerType: "gitlab" },
      });
    }),
  );

  it.effect("reports a stored token only as present", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("gitlab", "l1", { accessToken: GIT_CANARY, refreshToken: GIT_CANARY });
      const row = yield* run(GitProviderApi.oneGitLab("l1"));
      expect(row.hasAccessToken).toBe(true);
      expect(JSON.stringify(row)).not.toContain(GIT_CANARY);
    }),
  );

  it.effect("writes every field, the name on the shared row", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("gitlab", "l1");
      yield* run(
        GitProviderApi.updateGitLab({
          ...gitlab,
          name: "renamed",
          gitlabId: "l1",
          gitProviderId: "gp-l1",
        }),
      );
      expect(fake.shared.get("gp-l1")!.name).toBe("renamed");
      expect(fake.typed.gitlab.get("l1")!.secret).toBe(Redacted.value(gitlab.secret));
    }),
  );

  it.effect("reads a missing connection as GitConnectionNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "gitlab.one",
        fixture("gitlab.one.not-found"),
        GitProviderApi.oneGitLab("gone"),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionNotFound",
        provider: "gitlab",
        id: "gone",
      });
    }),
  );
});

describe("Bitbucket", () => {
  it.effect("creates with an API token and reads the row without credentials", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(GitProviderApi.createBitbucket({ ...bitbucket, authId: "u1" }));
      const { auth: _, ...fields } = bitbucket;
      expect(fake.bodies("bitbucket.create")).toEqual([
        { ...fields, apiToken: Redacted.value(bitbucket.auth.apiToken), authId: "u1" },
      ]);
      const row = yield* run(GitProviderApi.oneBitbucket("bitbucket1"));
      expect(row).toMatchObject({
        bitbucketId: "bitbucket1",
        bitbucketUsername: "alchemy-test",
        gitProvider: { providerType: "bitbucket" },
      });
      expect(JSON.stringify(row)).not.toContain(GIT_CANARY);
    }),
  );

  it.effect("sends an app password when that is the credential", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(
        GitProviderApi.createBitbucket({
          ...bitbucket,
          auth: { appPassword: secret("password") },
          authId: "u1",
        }),
      );
      const [body] = fake.bodies("bitbucket.create");
      expect(body.appPassword).toBe(`password-${GIT_CANARY}`);
      expect(body).not.toHaveProperty("apiToken");
    }),
  );

  it.effect("updates and drops the credentials from the answer", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("bitbucket", "b1");
      const row = yield* run(
        GitProviderApi.updateBitbucket({ ...bitbucket, bitbucketId: "b1", gitProviderId: "gp-b1" }),
      );
      expect(row).toEqual({
        bitbucketId: "b1",
        bitbucketUsername: "alchemy-test",
        bitbucketEmail: "alchemy-test@example.invalid",
        bitbucketWorkspaceName: "alchemy-test",
        gitProviderId: "gp-b1",
      });
    }),
  );

  it.effect("sends an update Dokploy answers with 500 No values to set only once", () =>
    Effect.gen(function* () {
      const answered = fakeGitProvider({
        "bitbucket.update": fixture("bitbucket.update.name-only"),
      });
      const error = yield* Effect.flip(
        Effect.provide(
          GitProviderApi.updateBitbucket({ ...bitbucket, bitbucketId: "b1", gitProviderId: "gp" }),
          answered.layer,
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "InternalServerError" });
      expect(answered.count("bitbucket.update")).toBe(1);
    }),
  );
});

describe("Gitea", () => {
  it.effect("creates and answers the typed id", () =>
    Effect.gen(function* () {
      fake.reset();
      expect(yield* run(GitProviderApi.createGitea(gitea))).toBe("gitea1");
      expect(fake.bodies("gitea.create")).toEqual([
        { ...gitea, accessToken: Redacted.value(gitea.accessToken) },
      ]);
      const row = yield* run(GitProviderApi.oneGitea("gitea1"));
      expect(row).toMatchObject({
        giteaId: "gitea1",
        giteaUrl: gitea.giteaUrl,
        giteaInternalUrl: "http://gitea:3000",
        clientId: null,
        gitProvider: { name: "alchemy-test-gitea" },
      });
      expect(JSON.stringify(row)).not.toContain(GIT_CANARY);
    }),
  );

  it.effect("decodes the recorded create answer", () =>
    Effect.gen(function* () {
      const created = yield* Effect.provide(
        GitProviderApi.createGitea(gitea),
        fakeGitProvider({ "gitea.create": fixture("gitea.create.gitea") }).layer,
      );
      expect(created).toEqual(expect.any(String));
    }),
  );

  it.effect("writes every field", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("gitea", "g1");
      yield* run(
        GitProviderApi.updateGitea({
          ...gitea,
          name: "renamed",
          giteaId: "g1",
          gitProviderId: "gp-g1",
        }),
      );
      expect(fake.shared.get("gp-g1")!.name).toBe("renamed");
      expect(fake.typed.gitea.get("g1")!.accessToken).toBe(Redacted.value(gitea.accessToken));
    }),
  );

  it.effect.each([
    ["unauthorized", "gitea/gitea.testConnection.wrong-token"],
    ["unreachable", "providers/gitea.testConnection.unreachable"],
  ] as const)("reads a failed connection test as GitConnectionFailed, %s", ([reason, name]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "gitea.testConnection",
        fixtureReply(`deps-b/${name}`),
        GitProviderApi.testGitea("g1"),
      );
      expect(error).toEqual(new GitProviderApi.GitConnectionFailed({ giteaId: "g1", reason }));
    }),
  );

  it.effect("passes a connection test that lists repositories", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("gitea", "g1");
      yield* run(GitProviderApi.testGitea("g1"));
      fake.gitState.giteaReach = "unauthorized";
      const error = yield* Effect.flip(run(GitProviderApi.testGitea("g1")));
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionFailed", reason: "unauthorized" });
    }),
  );
});

describe("GitHub", () => {
  it.effect("reads a connection without its app secrets", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("github", "h1");
      const row = yield* run(GitProviderApi.oneGitHub("h1"));
      expect(row).toMatchObject({
        githubId: "h1",
        githubAppName: "alchemy-test-app",
        githubAppId: 1,
        githubInstallationId: "1",
        githubUrl: "https://github.com",
        gitProviderId: "gp-h1",
      });
      expect(JSON.stringify(row)).not.toContain(GIT_CANARY);
    }),
  );

  it.effect("renames a connection", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("github", "h1");
      yield* run(
        GitProviderApi.updateGitHub({
          githubId: "h1",
          gitProviderId: "gp-h1",
          name: "renamed",
          githubAppName: "renamed-app",
        }),
      );
      expect(fake.shared.get("gp-h1")!.name).toBe("renamed");
      expect(fake.typed.github.get("h1")!.githubAppName).toBe("renamed-app");
    }),
  );

  it.effect.each([
    ["github.one", "github.one.not-found", GitProviderApi.oneGitHub("gone")],
    [
      "github.update",
      "github.update.not-found",
      GitProviderApi.updateGitHub({
        githubId: "gone",
        gitProviderId: "gp",
        name: "n",
        githubAppName: "a",
      }),
    ],
    ["bitbucket.one", "bitbucket.one.not-found", GitProviderApi.oneBitbucket("gone")],
    ["gitea.one", "gitea.one.not-found", GitProviderApi.oneGitea("gone")],
  ] as const)("reads %s's 404 as GitConnectionNotFound", ([procedure, name, call]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(procedure, fixture(name), call);
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionNotFound", id: "gone" });
    }),
  );
});

describe("Git connection secrets", () => {
  it.effect("leaves no secret in results, logs or spans", () =>
    Effect.gen(function* () {
      fake.reset();
      for (const type of ["gitlab", "bitbucket", "gitea", "github"] as const) {
        fake.addConnection(type, `${type}-seed`);
      }
      const trail = yield* secretTrail(fake.layer, [
        GitProviderApi.createGitLab({ ...gitlab, authId: "u1" }),
        GitProviderApi.createBitbucket({ ...bitbucket, authId: "u1" }),
        GitProviderApi.createGitea(gitea),
        GitProviderApi.oneGitLab("gitlab-seed"),
        GitProviderApi.oneBitbucket("bitbucket-seed"),
        GitProviderApi.oneGitea("gitea-seed"),
        GitProviderApi.oneGitHub("github-seed"),
        GitProviderApi.updateGitLab({ ...gitlab, gitlabId: "gitlab-seed", gitProviderId: "x" }),
        GitProviderApi.updateBitbucket({
          ...bitbucket,
          bitbucketId: "bitbucket-seed",
          gitProviderId: "x",
        }),
        GitProviderApi.updateGitea({ ...gitea, giteaId: "gitea-seed", gitProviderId: "x" }),
        GitProviderApi.all(),
        GitProviderApi.remove("gp-gitea-seed"),
      ]);
      expect(trail.exits.every((exit) => exit === "Success")).toBe(true);
      expect(trail.text).not.toContain(GIT_CANARY);
    }),
  );
});
