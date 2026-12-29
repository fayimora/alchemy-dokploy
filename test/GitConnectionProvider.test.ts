import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import {
  Cause,
  Config,
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Logger,
  Redacted,
  References,
} from "effect";
import {
  BitbucketConnection,
  BitbucketConnectionProvider,
  type BitbucketConnectionProps,
} from "../src/BitbucketConnection.ts";
import {
  GiteaConnection,
  GiteaConnectionProvider,
  type GiteaConnectionAttributes,
  type GiteaConnectionProps,
} from "../src/GiteaConnection.ts";
import { GitHubConnection, GitHubConnectionProvider } from "../src/GitHubConnection.ts";
import {
  GitLabConnection,
  GitLabConnectionProvider,
  type GitLabConnectionProps,
} from "../src/GitLabConnection.ts";
import { HIDDEN_URL } from "../src/internal/GitConnection.ts";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import { refusal } from "./fakeDokploy.ts";
import { fakeGitProvider, GIT_CANARY, lost, type Intercept } from "./fakeGitProvider.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// The Git connection providers driven by the Alchemy engine, against a fake
// Dokploy that keeps connections, and the applications and Compose services
// that use them, in memory, with a secret canary wherever Dokploy sends one.

/** Whether the fake answers as Dokploy Cloud. */
const target = { cloud: false };

const fake = fakeGitProvider({
  // The caller's user id, which the GitLab and Bitbucket creates require.
  "user.get": () => ok({ organizationId: "org-1", userId: "u1", role: fake.serviceState.role }),
  "settings.isCloud": () => ok(target.cloud),
});

const layer = () =>
  Layer.effect(
    Providers,
    Provider.collection([GiteaConnection, GitLabConnection, BitbucketConnection, GitHubConnection]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        GiteaConnectionProvider(),
        GitLabConnectionProvider(),
        BitbucketConnectionProvider(),
        GitHubConnectionProvider(),
      ),
    ),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const TOKEN_CANARY = `token-${GIT_CANARY}`;
const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

const gitea = (change: Partial<GiteaConnectionProps> = {}): GiteaConnectionProps => ({
  url: "https://gitea.alchemy-test.invalid",
  internalUrl: "http://alchemy-test-gitea:3000",
  accessToken: Redacted.make(TOKEN_CANARY),
  ...change,
});

const declare = (change: Partial<GiteaConnectionProps> = {}) =>
  GiteaConnection("Git", gitea(change));

const gitlab = (change: Partial<GitLabConnectionProps> = {}): GitLabConnectionProps => ({
  url: "https://gitlab.alchemy-test.invalid",
  applicationId: "alchemy-test-app",
  secret: Redacted.make(`secret-${GIT_CANARY}`),
  redirectUri: "https://dokploy.alchemy-test.invalid/api/providers/gitlab/callback",
  ...change,
});

const bitbucket = (change: Partial<BitbucketConnectionProps> = {}): BitbucketConnectionProps => ({
  username: "alchemy-test",
  email: "alchemy-test@example.invalid",
  auth: { apiToken: Redacted.make(`api-${GIT_CANARY}`) },
  ...change,
});

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `fqn`. */
const recorded = (stack: ScratchStack, fqn = "Git") =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn })) as unknown as
      | Row
      | undefined;
  });

const markerOf = (stack: ScratchStack, gitProviderId: string, fqn = "Git") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: fqn },
    "created",
    gitProviderId,
  );

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The error the first failed delete of a destroy failed with. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const attemptOf = (token: string) => `alchemy-create-attempt/v1/${token}`;

describe("GiteaConnection create, update and destroy", () => {
  test.provider("creates with a token, writes every field and the marker, and verifies", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["gitea.create", "gitea.update"]);
      const [create] = fake.bodies("gitea.create");
      expect(create.name).toMatch(TOKEN);
      expect(create).toMatchObject({ accessToken: TOKEN_CANARY });
      expect(Object.keys(create).sort()).toEqual(
        ["accessToken", "giteaInternalUrl", "giteaUrl", "name"].sort(),
      );
      expect(fake.bodies("gitea.update")).toEqual([
        {
          giteaId: "gitea1",
          gitProviderId: "gp-gitea1",
          name: markerOf(stack, "gp-gitea1"),
          giteaUrl: "https://gitea.alchemy-test.invalid",
          giteaInternalUrl: "http://alchemy-test-gitea:3000",
          accessToken: TOKEN_CANARY,
        },
      ]);
      expect(fake.count("gitea.testConnection")).toBe(1);
      expect(created).toEqual({
        gitProviderId: "gp-gitea1",
        giteaId: "gitea1",
        url: "https://gitea.alchemy-test.invalid",
        internalUrl: "http://alchemy-test-gitea:3000",
        target: stamp,
        markerValue: markerOf(stack, "gp-gitea1"),
        attempt: expect.any(String),
      });
      expect(fake.shared.get("gp-gitea1")!.name).toBe(markerOf(stack, "gp-gitea1"));

      // Unchanged props write nothing.
      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(2);

      // A new token is written in full, in place, and verified again.
      const rotated = `rotated-${GIT_CANARY}`;
      yield* stack.deploy(declare({ accessToken: Redacted.make(rotated), internalUrl: undefined }));
      expect(fake.writes().slice(2)).toEqual(["gitea.update"]);
      expect(fake.bodies("gitea.update").at(-1)).toMatchObject({
        accessToken: rotated,
        giteaInternalUrl: null,
      });
      expect(fake.count("gitea.testConnection")).toBe(2);

      yield* stack.destroy();
      expect(fake.writes().slice(3)).toEqual(["gitProvider.remove"]);
      expect(fake.typed.gitea.size).toBe(0);
      expect(fake.count("gitProvider.remove")).toBe(1);
    }),
  );

  test.provider("writes back a connection changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.typed.gitea.get("gitea1")!.giteaUrl = "https://elsewhere.alchemy-test.invalid";
      yield* stack.deploy(declare());
      expect(fake.typed.gitea.get("gitea1")!.giteaUrl).toBe("https://gitea.alchemy-test.invalid");
      expect(fake.writes()).toEqual(["gitea.create", "gitea.update", "gitea.update"]);
    }),
  );

  test.provider("fails a token Gitea refuses, then writes and verifies again", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.gitState.giteaReach = "unauthorized";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionFailed",
        giteaId: "gitea1",
        reason: "unauthorized",
      });
      // The row is recorded, and the next run writes it again before it
      // verifies: the same props may need their token written back.
      expect((yield* recorded(stack))!.attr).toMatchObject({ giteaId: "gitea1" });
      fake.gitState.giteaReach = "ok";
      yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["gitea.create", "gitea.update", "gitea.update"]);
      expect(fake.count("gitea.testConnection")).toBe(2);
    }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("gitea.update", (body, url, real) => {
        const reply = real();
        fake.typed.gitea.get("gitea1")!.giteaInternalUrl = null;
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionWriteNotApplied",
        fields: ["internalUrl"],
      });
      expect(fake.count("gitea.testConnection")).toBe(0);
    }),
  );

  test.provider("writes nothing to a connection renamed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.shared.get("gp-gitea1")!.name = "alchemy-test-renamed";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionOwnershipChanged",
        reason: "name",
      });
      expect(fake.writes()).toEqual(["gitea.create", "gitea.update"]);
      fake.shared.get("gp-gitea1")!.name = markerOf(stack, "gp-gitea1");
    }),
  );

  test.provider("writes nothing to a connection whose identity changed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      // The typed row now joins another shared row.
      fake.intercepts["gitea.one"] = (body, url, real) => {
        const reply = real();
        const row = reply.body as any;
        return {
          ...reply,
          body: {
            ...row,
            gitProviderId: "gp-other",
            gitProvider: { ...row.gitProvider, gitProviderId: "gp-other" },
          },
        };
      };
      const error = yield* Effect.flip(stack.deploy(declare({ url: "https://b.invalid" })));
      delete fake.intercepts["gitea.one"];
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionOwnershipChanged",
        reason: "identity",
      });
      expect(fake.writes()).toEqual(["gitea.create", "gitea.update"]);
    }),
  );

  test.provider("replaces a connection deleted outside the stack", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.typed.gitea.clear();
      fake.shared.clear();
      const again = yield* stack.deploy(declare());
      expect(again.giteaId).toBe("gitea2");
    }),
  );
});

describe("GiteaConnection interruptions", () => {
  test.provider("keeps the token in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      let held: Row | undefined;
      // The state row as it is while the create request is open.
      once(
        "gitea.create",
        () =>
          recorded(stack).pipe(
            Effect.provide(stack.state),
            Effect.map((row) => {
              held = row;
              return lost;
            }),
          ) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error._tag).toBe("Dokploy.GitConnectionCreateUnconfirmed");
      const attr = held!.attr;
      expect(attr).toEqual({ attempt: attr.attempt, target: stamp });
      expect(attemptOf(attr.attempt)).toMatch(TOKEN);
      expect((yield* recorded(stack))!.attr).toEqual(attr);
      yield* stack.deploy(declare());
      expect(fake.bodies("gitea.create").map((body) => body.name)).toEqual([
        attemptOf(attr.attempt),
        attemptOf(attr.attempt),
      ]);
    }),
  );

  test.provider("fails with Dokploy's refusal of a create, which inserted nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("gitea.create", () => refusal("gitea.create", 400, "alchemy-test refusal"));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.typed.gitea.size).toBe(0);
    }),
  );

  test.provider("claims the connection a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      // Another connection with a name like ours is never claimed.
      fake.addConnection("gitea", "theirs", {}, "alchemy-create-attempt/v1/theirs");
      // The create was applied, its answer was lost, and the lookup after it
      // failed: the run stops with the token in state and the row made.
      once("gitea.create", (body, url, real) => {
        real();
        once("gitProvider.getAll", () => refusal("gitProvider.getAll", 400, "stopped"));
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.shared.get("gp-gitea1")!.name).toMatch(TOKEN);
      const created = yield* stack.deploy(declare());
      expect(created.giteaId).toBe("gitea1");
      expect(fake.count("gitea.create")).toBe(1);
      expect(fake.shared.get("gp-theirs")!.name).toBe("alchemy-create-attempt/v1/theirs");
      expect(fake.shared.get("gp-gitea1")!.name).toBe(markerOf(stack, "gp-gitea1"));
    }),
  );

  test.provider("records the ids of a connection it claims by token before renaming it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("gitea.create", (body, url, real) => {
        real();
        once("gitProvider.getAll", () => refusal("gitProvider.getAll", 400, "stopped"));
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      // Claimed and renamed, then the check of the token fails.
      fake.gitState.giteaReach = "unreachable";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionFailed", reason: "unreachable" });
      expect(fake.shared.get("gp-gitea1")!.name).toBe(markerOf(stack, "gp-gitea1"));
      expect((yield* recorded(stack))!.attr).toMatchObject({
        gitProviderId: "gp-gitea1",
        giteaId: "gitea1",
      });
      fake.gitState.giteaReach = "ok";
      const created = yield* stack.deploy(declare());
      expect(created.giteaId).toBe("gitea1");
      expect(fake.count("gitea.create")).toBe(1);
      expect([...fake.typed.gitea.keys()]).toEqual(["gitea1"]);
    }),
  );

  const lostCreates: ReadonlyArray<
    readonly ["gitlab" | "bitbucket", () => Effect.Effect<unknown, never, Providers>]
  > = [
    ["gitlab", () => GitLabConnection("Git", gitlab())],
    ["bitbucket", () => BitbucketConnection("Git", bitbucket())],
  ];
  for (const [provider, declaration] of lostCreates) {
    test.provider(`claims the ${provider} connection a lost create made, by its token`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        once(`${provider}.create`, (body, url, real) => {
          real();
          once("gitProvider.getAll", () => refusal("gitProvider.getAll", 400, "stopped"));
          return lost;
        });
        yield* Effect.flip(stack.deploy(declaration()));
        expect(fake.shared.get(`gp-${provider}1`)!.name).toMatch(TOKEN);
        const created = yield* stack.deploy(declaration());
        expect(created).toMatchObject({
          gitProviderId: `gp-${provider}1`,
          markerValue: markerOf(stack, `gp-${provider}1`),
        });
        expect(fake.count(`${provider}.create`)).toBe(1);
        expect(fake.typed[provider].size).toBe(1);
      }),
    );
  }

  test.provider("claims no row other than the typed id Gitea answered", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("gitea.create", (body, url, real) => {
        real();
        return ok({ giteaId: "gitea-other", clientId: null, giteaUrl: body.giteaUrl });
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionOwnershipChanged",
        gitProviderId: "gp-gitea1",
        reason: "identity",
      });
      expect(fake.writes()).toEqual(["gitea.create"]);
    }),
  );

  test.provider("claims none when two connections hold its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("gitea.create", (body, url, real) => {
        real();
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionOwnershipAmbiguous",
        gitProviderIds: ["gp-gitea2", "gp-gitea1"],
      });
      expect(fake.count("gitea.update")).toBe(0);
    }),
  );

  /**
   * A first create whose answer is lost and which Dokploy applies only
   * after a retry made and claimed its own connection: call the returned
   * function to apply it.
   */
  const holdFirstCreate = (procedure: string) => {
    let late = () => {};
    once(procedure, (body, url, real) => {
      late = () => void real();
      return lost;
    });
    return () => late();
  };

  test.provider("deletes a duplicate a lost create made late, on the next deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const late = holdFirstCreate("gitea.create");
      yield* Effect.flip(stack.deploy(declare()));
      const created = yield* stack.deploy(declare());
      expect(created).toMatchObject({ giteaId: "gitea1", attempt: expect.any(String) });
      late();
      expect([...fake.typed.gitea.keys()]).toEqual(["gitea1", "gitea2"]);
      // Another connection with a token of its own is never deleted.
      fake.addConnection("gitea", "theirs", {}, "alchemy-create-attempt/v1/theirs");
      yield* stack.deploy(declare());
      expect([...fake.typed.gitea.keys()]).toEqual(["gitea1", "theirs"]);
      expect(fake.bodies("gitProvider.remove")).toEqual([{ gitProviderId: "gp-gitea2" }]);
    }),
  );

  test.provider("deletes a duplicate a lost create made late, on destroy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const late = holdFirstCreate("gitlab.create");
      yield* Effect.flip(stack.deploy(GitLabConnection("Git", gitlab())));
      yield* stack.deploy(GitLabConnection("Git", gitlab()));
      late();
      yield* stack.destroy();
      expect(fake.typed.gitlab.size).toBe(0);
      expect(fake.bodies("gitProvider.remove")).toEqual([
        { gitProviderId: "gp-gitlab2" },
        { gitProviderId: "gp-gitlab1" },
      ]);
    }),
  );

  test.provider("keeps a late duplicate that an application uses, and deletes nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const late = holdFirstCreate("gitea.create");
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.deploy(declare());
      late();
      fake.addApplication("a1", { sourceType: "gitea", giteaId: "gitea2" });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionInUse",
        gitProviderId: "gp-gitea2",
        applicationIds: ["a1"],
      });
      expect(fake.count("gitProvider.remove")).toBe(0);
      fake.applications.delete("a1");
    }),
  );

  test.provider("finishes a connection whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("gitea.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const created = yield* stack.deploy(declare());
      expect(created.markerValue).toBe(markerOf(stack, "gp-gitea1"));
      expect(fake.count("gitea.create")).toBe(1);
    }),
  );

  test.provider("destroys the connection a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("gitea.create", (body, url, real) => {
        real();
        once("gitProvider.getAll", () => refusal("gitProvider.getAll", 400, "stopped"));
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.typed.gitea.size).toBe(0);
    }),
  );

  /** Drift detection of `stack`, with the providers the deploys use. */
  const detect = (stack: ScratchStack) =>
    Drift.detect({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  test.provider("sees a field changed in the dashboard as drift, without secrets", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      expect((yield* detect(stack)).resources.Git?.action).toBe("unchanged");
      fake.typed.gitea.get("gitea1")!.giteaUrl = "https://elsewhere.alchemy-test.invalid";
      const drift = yield* detect(stack);
      expect(drift.resources.Git).toMatchObject({
        action: "drifted",
        attr: { giteaId: "gitea1", url: "https://elsewhere.alchemy-test.invalid" },
      });
      expect(JSON.stringify(drift)).not.toContain(GIT_CANARY);
    }),
  );

  test.provider("hides a live URL with a credential, and writes the declared one back", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      // Only the live row holds it, never the declaration.
      const LIVE_CANARY = "alchemy-test-live-canary-2f7c";
      fake.typed.gitea.get("gitea1")!.giteaUrl =
        `https://user:${LIVE_CANARY}@gitea.alchemy-test.invalid`;
      const drift = yield* detect(stack);
      expect(drift.resources.Git).toMatchObject({ action: "drifted", attr: { url: HIDDEN_URL } });
      const planned = yield* stack.plan(declare());
      yield* stack.deploy(declare());
      expect(fake.typed.gitea.get("gitea1")!.giteaUrl).toBe("https://gitea.alchemy-test.invalid");
      for (const text of [
        JSON.stringify(drift),
        JSON.stringify(planned),
        JSON.stringify(State.encodeState((yield* recorded(stack))!)),
      ]) {
        expect(text).not.toContain(LIVE_CANARY);
      }
    }),
  );

  test.provider("fails drift detection on a connection renamed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.shared.get("gp-gitea1")!.name = "alchemy-test-renamed";
      const error: any = yield* Effect.flip(detect(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.GitConnectionOwnershipChanged",
        reason: "name",
      });
      fake.shared.get("gp-gitea1")!.name = markerOf(stack, "gp-gitea1");
    }),
  );

  test.provider("recreates nothing in drift repair, which cannot record the token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.typed.gitea.clear();
      fake.shared.clear();
      const error: any = yield* Effect.flip(
        Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
          Effect.provide(stack.state),
          Effect.provide(layer()),
          Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
          Effect.provideService(Stage, stack.stage),
          inPlan,
        ),
      );
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.GitConnectionRepairNeedsDeploy" });
      expect(fake.count("gitea.create")).toBe(1);
    }),
  );
});

describe("GiteaConnection refusals before any write", () => {
  const refusals: ReadonlyArray<[string, Partial<GiteaConnectionProps>, object]> = [
    [
      "OAuth fields",
      { clientSecret: Redacted.make("x") } as never,
      { _tag: "Dokploy.GitConnectionUnsupported", reason: "oauth" },
    ],
    [
      "an id to adopt",
      { giteaId: "theirs" } as never,
      { _tag: "Dokploy.GitConnectionUnsupported", reason: "adoption" },
    ],
    [
      "a token that is not Redacted",
      { accessToken: TOKEN_CANARY as never },
      { _tag: "Dokploy.GitConnectionInvalidProps", field: "accessToken" },
    ],
    [
      "a URL with a credential",
      { url: `https://user:${GIT_CANARY}@gitea.alchemy-test.invalid` },
      { _tag: "Dokploy.GitConnectionInvalidProps", field: "url" },
    ],
    [
      "an internal URL with a token in its query",
      { internalUrl: `http://alchemy-test-gitea:3000/?token=${GIT_CANARY}` },
      { _tag: "Dokploy.GitConnectionInvalidProps", field: "internalUrl" },
    ],
    [
      "a URL that is not http",
      { url: "ssh://gitea.alchemy-test.invalid" },
      { _tag: "Dokploy.GitConnectionInvalidProps", field: "url" },
    ],
  ];
  for (const [title, change, expected] of refusals) {
    test.provider(`refuses ${title} at plan, recording nothing`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change)));
        expect(error).toMatchObject(expected);
        expect(String(error.message)).not.toContain(GIT_CANARY);
        expect(fake.writes()).toEqual([]);
        expect(yield* recorded(stack)).toBeUndefined();
      }),
    );
  }

  test.provider("refuses Dokploy Cloud before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      target.cloud = true;
      const error = yield* Effect.flip(stack.deploy(declare())).pipe(
        Effect.ensuring(Effect.sync(() => (target.cloud = false))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionUnsupported", reason: "cloud" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a member's API key before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.serviceState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionUnsupported", reason: "role" });
      expect(fake.writes()).toEqual([]);
    }),
  );
});

describe("GiteaConnection destroy", () => {
  test.provider("refuses while an application or a Compose uses it, then deletes", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.addApplication("a1", { sourceType: "gitea", giteaId: "gitea1" });
      fake.addCompose("c1", { sourceType: "gitea", giteaId: "gitea1" });
      fake.addApplication("a2", { sourceType: "gitea", giteaId: "other" });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionInUse",
        gitProviderId: "gp-gitea1",
        applicationIds: ["a1"],
        composeIds: ["c1"],
      });
      expect(fake.count("gitProvider.remove")).toBe(0);
      expect(fake.applications.get("a1")!.giteaId).toBe("gitea1");
      fake.applications.delete("a1");
      fake.composes.delete("c1");
      yield* stack.destroy();
      expect(fake.typed.gitea.size).toBe(0);
    }),
  );

  test.provider("deletes nothing whose name is not this resource's marker", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.shared.get("gp-gitea1")!.name = "renamed in the dashboard";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionOwnershipChanged",
        reason: "name",
      });
      expect(fake.count("gitProvider.remove")).toBe(0);
      fake.shared.get("gp-gitea1")!.name = markerOf(stack, "gp-gitea1");
    }),
  );

  test.provider("fails when the connection is still there after the delete", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("gitProvider.remove", () => ok({ gitProviderId: "gp-gitea1" }));
      const error = yield* destroyFailure(stack);
      expect(error._tag).toBe("Dokploy.GitConnectionDeleteUnconfirmed");
    }),
  );

  test.provider("counts a 400 from the delete as gone only when the read shows it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("gitProvider.remove", () =>
        refusal("gitProvider.remove", 400, "Git Provider not found"),
      );
      const error = yield* destroyFailure(stack);
      expect(error._tag).toBe("Dokploy.GitConnectionDeleteUnconfirmed");
      once("gitProvider.remove", (body, url, real) => {
        real();
        return refusal("gitProvider.remove", 400, "Git Provider not found");
      });
      yield* stack.destroy();
      expect(fake.typed.gitea.size).toBe(0);
    }),
  );

  test.provider("finishes a delete whose answer was lost on the next destroy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("gitProvider.remove", appliedThenLost);
      yield* Effect.flip(stack.destroy());
      expect(fake.typed.gitea.size).toBe(0);
      yield* stack.destroy();
      expect(fake.count("gitProvider.remove")).toBe(1);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );
});

describe("GiteaConnection secrets", () => {
  test.provider("keeps the token out of attributes, checkpoints, errors, logs and spans", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const debug = Layer.mergeAll(
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
      once("gitea.update", () => lost);
      const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
      const checkpoint = (yield* recorded(stack))!.attr;
      const created = yield* telemetry(stack.deploy(declare()));
      fake.gitState.giteaReach = "unauthorized";
      const failed = yield* telemetry(
        Effect.flip(stack.deploy(declare({ url: "https://b.invalid" }))),
      );
      expect(failed._tag).toBe("Dokploy.GitConnectionFailed");
      fake.gitState.giteaReach = "ok";
      yield* telemetry(stack.destroy());
      for (const text of [
        JSON.stringify(State.encodeState(created)),
        JSON.stringify(State.encodeState(checkpoint)),
        ...[lostError, failed].flatMap((error) => [JSON.stringify(error), String(error.message)]),
        ...logged,
        ...traced.spans.map(exportedWithValue),
      ]) {
        expect(text).not.toContain(GIT_CANARY);
      }
      expect(traced.spans.map((span) => span.name)).toContain("Dokploy.gitea.one");
    }),
  );
});

describe("GitLabConnection", () => {
  test.provider("creates without a token and writes every field but the tokens", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* stack.deploy(GitLabConnection("Git", gitlab()));
      expect(fake.writes()).toEqual(["gitlab.create", "gitlab.update"]);
      const [create] = fake.bodies("gitlab.create");
      expect(create).toMatchObject({ authId: "u1", groupName: "" });
      expect(create.name).toMatch(TOKEN);
      expect(fake.bodies("gitlab.update")).toEqual([
        {
          gitlabId: "gitlab1",
          gitProviderId: "gp-gitlab1",
          name: markerOf(stack, "gp-gitlab1"),
          gitlabUrl: "https://gitlab.alchemy-test.invalid",
          gitlabInternalUrl: null,
          applicationId: "alchemy-test-app",
          secret: `secret-${GIT_CANARY}`,
          redirectUri: "https://dokploy.alchemy-test.invalid/api/providers/gitlab/callback",
          groupName: "",
        },
      ]);
      expect(created).toMatchObject({
        gitlabId: "gitlab1",
        groupName: null,
        internalUrl: null,
        configured: false,
      });
      expect(JSON.stringify(created)).not.toContain(GIT_CANARY);

      // A new secret or group is written in place.
      const updated = yield* stack.deploy(
        GitLabConnection(
          "Git",
          gitlab({ secret: Redacted.make(`new-${GIT_CANARY}`), groupName: "alchemy-test" }),
        ),
      );
      expect(updated.gitlabId).toBe("gitlab1");
      expect(fake.bodies("gitlab.update").at(-1)).toMatchObject({
        secret: `new-${GIT_CANARY}`,
        groupName: "alchemy-test",
      });
      yield* stack.destroy();
      expect(fake.typed.gitlab.size).toBe(0);
    }),
  );

  for (const [title, change] of [
    ["url", { url: "https://gitlab-moved.alchemy-test.invalid" }],
    ["internal URL", { internalUrl: "http://alchemy-test-gitlab" }],
    ["application", { applicationId: "alchemy-test-other-app" }],
  ] as const) {
    test.provider(`replaces the connection when its ${title} changes`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(GitLabConnection("Git", gitlab()));
        // The old connection's tokens never go to the new authority.
        fake.typed.gitlab.get("gitlab1")!.accessToken = GIT_CANARY;
        const moved = yield* stack.deploy(GitLabConnection("Git", gitlab(change)));
        expect(moved.gitlabId).toBe("gitlab2");
        expect([...fake.typed.gitlab.keys()]).toEqual(["gitlab2"]);
        expect(fake.bodies("gitlab.update").map((body) => body.gitlabId)).toEqual([
          "gitlab1",
          "gitlab2",
        ]);
      }),
    );
  }

  // Not the secret canary: the secret props are in state as given.
  const URL_CANARY = "alchemy-test-url-canary-5d2e";
  const withCredential = `https://user:${URL_CANARY}@gitlab-moved.alchemy-test.invalid`;
  const encodedRow = (stack: ScratchStack) =>
    Effect.map(recorded(stack), (row) => JSON.stringify(State.encodeState(row)));

  test.provider("refuses a replacement URL with user info before state records it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(GitLabConnection("Git", gitlab()));
      const before = yield* encodedRow(stack);
      const error = yield* Effect.flip(
        stack.deploy(GitLabConnection("Git", gitlab({ url: withCredential }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionInvalidProps", field: "url" });
      expect(String(error.message)).not.toContain(URL_CANARY);
      expect(yield* encodedRow(stack)).toBe(before);
      expect(fake.writes()).toEqual(["gitlab.create", "gitlab.update"]);
    }),
  );

  test.provider("refuses a URL with user info while another prop is unknown", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(GitLabConnection("Git", gitlab()));
      const before = yield* encodedRow(stack);
      // The declaration refuses it, before the plan.
      const exit = yield* Effect.exit(
        stack.deploy(
          Effect.gen(function* () {
            const upstream = yield* GiteaConnection("Upstream", gitea());
            return yield* GitLabConnection(
              "Git",
              gitlab({ internalUrl: withCredential, groupName: upstream.giteaId as never }),
            );
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause);
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionInvalidProps",
        field: "internalUrl",
      });
      expect(yield* encodedRow(stack)).toBe(before);
      expect(fake.writes()).toEqual(["gitlab.create", "gitlab.update"]);
    }),
  );

  test.provider(
    "refuses another internal URL after a destroy that stopped, and keeps it",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(GitLabConnection("Git", gitlab()));
        fake.addApplication("a1", { sourceType: "gitlab", gitlabId: "gitlab1" });
        expect((yield* destroyFailure(stack))._tag).toBe("Dokploy.GitConnectionInUse");
        expect((yield* recorded(stack))!.status).toBe("deleting");
        const error = yield* Effect.flip(
          stack.deploy(
            GitLabConnection("Git", gitlab({ internalUrl: "http://alchemy-test-gitlab" })),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.GitConnectionAuthorityChanged",
          gitProviderId: "gp-gitlab1",
          fields: ["internalUrl"],
        });
        expect(fake.writes()).toEqual(["gitlab.create", "gitlab.update"]);
        expect(fake.typed.gitlab.get("gitlab1")!.gitlabInternalUrl).toBeNull();
        // Deployed with the values it holds, it resumes.
        const resumed = yield* stack.deploy(GitLabConnection("Git", gitlab()));
        expect(resumed.gitlabId).toBe("gitlab1");
        fake.applications.delete("a1");
      }),
  );

  test.provider("writes configured once Dokploy holds both tokens", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(GitLabConnection("Git", gitlab()));
      const row = fake.typed.gitlab.get("gitlab1")!;
      // An access token alone does not make a connection Dokploy clones with.
      row.accessToken = GIT_CANARY;
      const half = yield* stack.deploy(GitLabConnection("Git", gitlab()));
      expect(half.configured).toBe(false);
      expect(fake.writes()).toEqual(["gitlab.create", "gitlab.update"]);
      // The OAuth step in the dashboard stores both.
      row.refreshToken = GIT_CANARY;
      const configured = yield* stack.deploy(GitLabConnection("Git", gitlab()));
      expect(configured).toMatchObject({ gitlabId: "gitlab1", configured: true });
      expect(JSON.stringify(configured)).not.toContain(GIT_CANARY);
      expect((yield* recorded(stack))!.attr.configured).toBe(true);
    }),
  );

  test.provider("refuses a redirect URI with user info at plan", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(
          GitLabConnection(
            "Git",
            gitlab({ redirectUri: `https://x:${GIT_CANARY}@dokploy.alchemy-test.invalid/` }),
          ),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.GitConnectionInvalidProps",
        field: "redirectUri",
      });
      expect(String(error.message)).not.toContain(GIT_CANARY);
      expect(yield* recorded(stack)).toBeUndefined();
      expect(fake.writes()).toEqual([]);
    }),
  );
});

describe("BitbucketConnection", () => {
  test.provider("creates, writes every field and replaces on a change of credential", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* stack.deploy(BitbucketConnection("Git", bitbucket()));
      expect(fake.writes()).toEqual(["bitbucket.create", "bitbucket.update"]);
      expect(fake.bodies("bitbucket.create")[0]).toMatchObject({
        authId: "u1",
        bitbucketUsername: "alchemy-test",
        bitbucketEmail: "alchemy-test@example.invalid",
        apiToken: `api-${GIT_CANARY}`,
      });
      expect(fake.bodies("bitbucket.update")[0]).toEqual({
        bitbucketId: "bitbucket1",
        gitProviderId: "gp-bitbucket1",
        name: markerOf(stack, "gp-bitbucket1"),
        bitbucketUsername: "alchemy-test",
        bitbucketEmail: "alchemy-test@example.invalid",
        apiToken: `api-${GIT_CANARY}`,
      });
      expect(created).toMatchObject({
        bitbucketId: "bitbucket1",
        username: "alchemy-test",
        email: "alchemy-test@example.invalid",
        workspace: null,
      });

      // A new workspace is written in place.
      const updated = yield* stack.deploy(
        BitbucketConnection("Git", bitbucket({ workspace: "alchemy-test" })),
      );
      expect(updated).toMatchObject({ bitbucketId: "bitbucket1", workspace: "alchemy-test" });

      // Dokploy keeps a credential an update leaves out, so another kind of
      // credential, or a removed workspace, replaces the connection.
      const password = yield* stack.deploy(
        BitbucketConnection(
          "Git",
          bitbucket({
            workspace: "alchemy-test",
            auth: { appPassword: Redacted.make(`pw-${GIT_CANARY}`) },
          }),
        ),
      );
      expect(password.bitbucketId).toBe("bitbucket2");
      const unscoped = yield* stack.deploy(
        BitbucketConnection("Git", bitbucket({ auth: { appPassword: Redacted.make("pw") } })),
      );
      expect(unscoped.bitbucketId).toBe("bitbucket3");
      const noEmail = yield* stack.deploy(
        BitbucketConnection(
          "Git",
          bitbucket({ email: undefined, auth: { appPassword: Redacted.make("pw") } }),
        ),
      );
      expect(noEmail).toMatchObject({ bitbucketId: "bitbucket4", email: null });
      expect([...fake.typed.bitbucket.keys()]).toEqual(["bitbucket4"]);
      yield* stack.destroy();
      expect(fake.typed.bitbucket.size).toBe(0);
    }),
  );

  for (const [title, change, fields] of [
    ["another kind of credential", { auth: { appPassword: Redacted.make("pw") } }, ["auth"]],
    ["no workspace", { workspace: undefined }, ["workspace"]],
  ] as const) {
    test.provider(`refuses ${title} after a destroy that stopped, and keeps it`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(BitbucketConnection("Git", bitbucket({ workspace: "alchemy-test" })));
        fake.addApplication("a1", { sourceType: "bitbucket", bitbucketId: "bitbucket1" });
        expect((yield* destroyFailure(stack))._tag).toBe("Dokploy.GitConnectionInUse");
        const error = yield* Effect.flip(
          stack.deploy(
            BitbucketConnection("Git", bitbucket({ workspace: "alchemy-test", ...change })),
          ),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionAuthorityChanged", fields });
        expect(fake.writes()).toEqual(["bitbucket.create", "bitbucket.update"]);
        fake.applications.delete("a1");
      }),
    );
  }

  test.provider("refuses an API token without an email, recording nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(BitbucketConnection("Git", bitbucket({ email: undefined }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionInvalidProps", field: "email" });
      expect(fake.writes()).toEqual([]);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  // An email from an upstream output, unknown at plan, that resolves to
  // something Dokploy would refuse.
  const fromUpstream = Effect.gen(function* () {
    const upstream = yield* GiteaConnection("Upstream", gitea());
    return yield* BitbucketConnection("Git", bitbucket({ email: upstream.url as never }));
  });

  test.provider("deploys a corrected declaration after a resolved prop was refused", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(stack.deploy(fromUpstream));
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionInvalidProps", field: "email" });
      expect((yield* recorded(stack))!.attr).toBeUndefined();
      expect(fake.count("bitbucket.create")).toBe(0);
      const created = yield* stack.deploy(
        Effect.andThen(
          GiteaConnection("Upstream", gitea()),
          BitbucketConnection("Git", bitbucket()),
        ),
      );
      expect(created).toMatchObject({ bitbucketId: "bitbucket2", email: bitbucket().email });
    }),
  );

  test.provider("destroys a refused generation without a write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* Effect.flip(stack.deploy(fromUpstream));
      const before = fake.writes().length;
      yield* stack.destroy();
      // Only the upstream Gitea connection is deleted.
      expect(fake.writes().slice(before)).toEqual(["gitProvider.remove"]);
      expect(fake.bodies("gitProvider.remove")).toEqual([{ gitProviderId: "gp-gitea1" }]);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("refuses an email Dokploy would refuse", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(BitbucketConnection("Git", bitbucket({ email: "not-an-email" }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionInvalidProps", field: "email" });
      expect(fake.writes()).toEqual([]);
    }),
  );
});

describe("Git connection declarations with props not known yet", () => {
  /** In the refused value only: never in errors, logs or state. */
  const CANARY = "alchemy-test-declared-canary-8a3f";
  const withCredential = `https://user:${CANARY}@git.alchemy-test.invalid`;
  // Each new connection has a prop that is an output of a connection this
  // deploy creates too, so the plan checks none of its props.
  const cases = [
    [
      "a Gitea URL with user info",
      (upstream: GiteaConnection["Attributes"]) =>
        GiteaConnection("Git", gitea({ url: withCredential, internalUrl: upstream.url })),
      "url",
    ],
    [
      "a GitLab URL with user info",
      (upstream: GiteaConnection["Attributes"]) =>
        GitLabConnection("Git", gitlab({ url: withCredential, groupName: upstream.giteaId })),
      "url",
    ],
    [
      "a GitLab secret that is not Redacted",
      (upstream: GiteaConnection["Attributes"]) =>
        GitLabConnection("Git", gitlab({ secret: CANARY as never, groupName: upstream.giteaId })),
      "secret",
    ],
    [
      "a Bitbucket API token that is not Redacted",
      (upstream: GiteaConnection["Attributes"]) =>
        BitbucketConnection(
          "Git",
          bitbucket({ auth: { apiToken: CANARY as never }, workspace: upstream.giteaId }),
        ),
      "auth.apiToken",
    ],
    [
      "a Gitea URL with user info given as a Config",
      (upstream: GiteaConnection["Attributes"]) =>
        GiteaConnection(
          "Git",
          gitea({ url: Config.succeed(withCredential) as never, internalUrl: upstream.url }),
        ),
      "url",
    ],
    [
      "a Gitea URL with user info given to the constructor yielding it gives",
      (upstream: GiteaConnection["Attributes"]) =>
        Effect.flatMap(GiteaConnection, (declare) =>
          declare("Git", gitea({ url: withCredential, internalUrl: upstream.url })),
        ),
      "url",
    ],
    // The same, with the props given as an Effect.
    [
      "a Gitea URL with user info in props given as an Effect",
      (upstream: GiteaConnection["Attributes"]) =>
        GiteaConnection(
          "Git",
          Effect.succeed(gitea({ url: withCredential, internalUrl: upstream.url })) as never,
        ),
      "url",
    ],
    [
      "a GitLab secret that is not Redacted in props given as an Effect",
      (upstream: GiteaConnection["Attributes"]) =>
        GitLabConnection(
          "Git",
          Effect.succeed(gitlab({ secret: CANARY as never, groupName: upstream.giteaId })) as never,
        ),
      "secret",
    ],
    [
      "a Bitbucket API token that is not Redacted in props given as an Effect",
      (upstream: GiteaConnection["Attributes"]) =>
        BitbucketConnection(
          "Git",
          Effect.succeed(
            bitbucket({ auth: { apiToken: CANARY as never }, workspace: upstream.giteaId }),
          ) as never,
        ),
      "auth.apiToken",
    ],
  ] as const;
  for (const [title, declared, field] of cases) {
    test.provider(`refuses ${title} at declaration, recording and showing nothing`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const { logger, logged } = recordingLogger();
        const exit = yield* Effect.exit(
          stack.deploy(
            Effect.gen(function* () {
              const upstream = yield* GiteaConnection("Upstream", gitea());
              return yield* declared(upstream as never);
            }),
          ),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
        expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionInvalidProps", field });
        for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
          expect(text).not.toContain(CANARY);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(yield* recorded(stack, "Upstream")).toBeUndefined();
        expect(fake.writes()).toEqual([]);
      }),
    );
  }
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing and the lookup.

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, env: Record<string, string> = {}) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

describe("Git connection hooks", () => {
  it.effect("lists only connections a stack created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      fake.reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Git" };
      fake.addConnection(
        "gitea",
        "g1",
        { giteaUrl: `https://user:${GIT_CANARY}@gitea.alchemy-test.invalid` },
        workloadMarker(owner, "created", "gp-g1"),
      );
      fake.addConnection("gitea", "g2", {}, workloadMarker(owner, "created", "gp-g1"));
      fake.addConnection("gitea", "g3", {}, "alchemy-test-dashboard");
      fake.addConnection("gitlab", "l1", {}, workloadMarker(owner, "created", "gp-l1"));
      const hooks = providerOf<GiteaConnection>("Dokploy.GiteaConnection");
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      const refused = yield* Effect.flip(provide(listing));
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* provide(listing, { DOKPLOY_NUKE_ORIGIN: stamp.origin });
      expect(listed.map((item: GiteaConnectionAttributes) => item.giteaId)).toEqual(["g1"]);
      expect(listed[0]!.url).toBe(HIDDEN_URL);
      expect(JSON.stringify(listed)).not.toContain(GIT_CANARY);
      const nuke = (output: GiteaConnectionAttributes) =>
        provide(
          Effect.flatMap(hooks, (provider) =>
            provider.delete({
              id: "Git",
              fqn: "Git",
              instanceId: "i",
              olds: {} as never,
              output,
              session: {} as never,
              bindings: [],
              force: true,
            } as never),
          ),
        );
      const renamed = yield* Effect.flip(nuke({ ...listed[0]!, markerValue: "other" }));
      expect(renamed).toMatchObject({ _tag: "Dokploy.GitConnectionOwnershipChanged" });
      yield* nuke(listed[0]!);
      expect([...fake.typed.gitea.keys()]).toEqual(["g2", "g3"]);
    }),
  );

  it.effect("looks up a GitHub connection without its secrets", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addConnection("github", "gh1");
      const hooks = providerOf<GitHubConnection>("Dokploy.GitHubConnection");
      const found = yield* provide(
        Effect.flatMap(hooks, (provider) => provider.lookup!({ githubId: "gh1" })),
      );
      expect(found).toEqual({
        gitProviderId: "gp-gh1",
        githubId: "gh1",
        name: "alchemy-test-gh1",
        githubAppName: "alchemy-test-app",
        githubInstallationId: "1",
        configured: true,
        target: stamp,
      });
      expect(JSON.stringify(found)).not.toContain(GIT_CANARY);
      const missing = yield* provide(
        Effect.flatMap(hooks, (provider) => provider.lookup!({ githubId: "none" })),
      );
      expect(missing).toBeUndefined();
    }),
  );

  test.provider("refuses to manage a GitHub connection", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(stack.deploy(GitHubConnection("Git", undefined as never)));
      expect(error).toMatchObject({ _tag: "Dokploy.GitConnectionUnsupported", reason: "create" });
    }),
  );
});
