import { inspect } from "node:util";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Exit, Layer, Logger, Redacted, References } from "effect";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import {
  checkProps,
  VaultProvider,
  VaultProviderProvider,
  type VaultProviderProps,
} from "../src/VaultProvider.ts";
import { refusal } from "./fakeDokploy.ts";
import { fakeIntegrations, lost, type Intercept } from "./fakeIntegrations.ts";
import { failure } from "./fakeOrg.ts";
import { diffArgs, inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok, type Route } from "./recordingDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// The VaultProvider provider driven by the Alchemy engine, against a fake
// Dokploy that keeps vault providers in memory and masks their secrets as
// Dokploy does, plus the projects, environments and applications whose env
// can name a provider.

/** In every secret the props declare; never in attributes, errors, logs or spans. */
const CANARY = "alchemy-test-vault-canary-5d0a";

const secret = (label: string) => Redacted.make(`${label}-${CANARY}`);

const org = {
  role: "owner",
  /** Each project's environments. */
  projects: new Map<string, ReadonlyArray<string>>(),
  /** Each application's environment and env. */
  applications: new Map<string, { environmentId: string; env: string }>(),
};

const LISTS = [
  "applications",
  "compose",
  "libsql",
  "mariadb",
  "mongo",
  "mysql",
  "postgres",
  "redis",
];

const environmentRow = (environmentId: string) => ({
  environmentId,
  name: environmentId,
  isDefault: false,
  ...Object.fromEntries(LISTS.map((list) => [list, []])),
  applications: [...org.applications]
    .filter(([, app]) => app.environmentId === environmentId)
    .map(([applicationId]) => ({ applicationId, name: applicationId })),
});

const projectRow = (projectId: string) => ({
  projectId,
  name: projectId,
  description: null,
  organizationId: "org-1",
  env: "",
  projectTags: [],
  environments: org.projects.get(projectId)!.map(environmentRow),
});

const orgRoutes: Record<string, Route> = {
  "user.get": () => ok({ organizationId: "org-1", role: org.role }),
  "project.all": () => ok([...org.projects.keys()].map(projectRow)),
  "project.one": (_body: unknown, url: URL) => {
    const projectId = url.searchParams.get("projectId") ?? "";
    if (projectId === "p-other") {
      return failure("project.one", 401, "You are not authorized to access this project");
    }
    if (projectId === "p-denied") return failure("project.one", 401, "Unauthorized");
    return org.projects.has(projectId)
      ? ok(projectRow(projectId))
      : refusal("project.one", 404, "Project not found");
  },
  "environment.one": (_body: unknown, url: URL) => {
    const environmentId = url.searchParams.get("environmentId") ?? "";
    return ok({ environmentId, name: environmentId, env: "" });
  },
  "application.one": (_body: unknown, url: URL) => {
    const applicationId = url.searchParams.get("applicationId") ?? "";
    const app = org.applications.get(applicationId);
    return app === undefined
      ? refusal("application.one", 404, "Service not found")
      : ok({
          applicationId,
          env: app.env,
          buildArgs: null,
          buildSecrets: null,
          previewEnv: null,
          previewBuildArgs: null,
          previewBuildSecrets: null,
          deployments: [],
        });
  },
};

const integrations = (routes: Record<string, Route> = {}) =>
  fakeIntegrations({ ...orgRoutes, ...routes });

const fake = integrations();

const reset = () => {
  fake.reset();
  org.role = "owner";
  org.projects.clear();
  org.projects.set("p1", ["e1", "e2"]);
  org.projects.set("p2", ["e3"]);
  org.applications.clear();
};

const writes = (dokploy = fake) =>
  dokploy.sent
    .map((call) => call.procedure)
    .filter((procedure) => /^vaultProvider\.(create|update|remove)$/.test(procedure));

const layer = (dokploy: { readonly layer: Layer.Layer<any> } = fake) =>
  Layer.effect(Providers, Provider.collection([VaultProvider])).pipe(
    Layer.provide(VaultProviderProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const hashicorp = (change: Record<string, unknown> = {}) => ({
  providerType: "hashicorp" as const,
  url: "https://vault.alchemy-test.invalid",
  token: secret("token"),
  ...change,
});

const props = (change: Partial<VaultProviderProps> = {}): VaultProviderProps => ({
  name: "alchemy-test-vault",
  config: hashicorp(),
  assignments: [{ projectId: "p1" }],
  ...change,
});

const declare = (change: Partial<VaultProviderProps> = {}) => VaultProvider("Vault", props(change));

/** Env text that refers to the provider named `name`. */
const refersTo = (name: string) => "SECRET=$" + "{{vault." + name + ".app/db:url}}";

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Vault`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Vault",
    })) as unknown as Row | undefined;
  });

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

/** The error the delete of `Vault` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const TOKEN = /^alchemy-attempt-[0-9a-f-]{36}$/;

/** A vault provider someone else made, holding `name`. */
const addForeign = (vaultProviderId: string, name: string) =>
  fake.vaults.set(vaultProviderId, {
    vaultProviderId,
    name,
    providerType: "hashicorp",
    config: { providerType: "hashicorp", url: "https://theirs.invalid", token: CANARY },
    assignments: [],
    organizationId: "org-1",
    createdAt: "2026-12-02T00:00:00.000Z",
  });

describe("VaultProvider lifecycle", () => {
  test.provider("creates it inert under a token, then writes it whole, and deletes it", (stack) =>
    Effect.gen(function* () {
      reset();
      const vault = yield* stack.deploy(declare());
      expect(writes()).toEqual(["vaultProvider.create", "vaultProvider.update"]);
      const [create] = fake.bodies("vaultProvider.create");
      expect(create.name).toMatch(TOKEN);
      expect(create.assignments).toEqual([]);
      expect(create.config.token).toBe(`token-${CANARY}`);
      expect(fake.bodies("vaultProvider.update")).toEqual([
        {
          vaultProviderId: "vault-1",
          name: "alchemy-test-vault",
          config: { providerType: "hashicorp", url: hashicorp().url, token: `token-${CANARY}` },
          assignments: [{ projectId: "p1", environmentIds: [] }],
        },
      ]);
      expect(vault).toMatchObject({
        vaultProviderId: "vault-1",
        name: "alchemy-test-vault",
        config: { providerType: "hashicorp", url: hashicorp().url, mount: "secret" },
        assignments: [{ projectId: "p1", environmentIds: [] }],
        target: stamp,
      });
      expect(JSON.stringify(vault)).not.toContain(CANARY);
      yield* stack.destroy();
      expect(writes().slice(2)).toEqual(["vaultProvider.remove"]);
      expect(fake.vaults.size).toBe(0);
    }),
  );

  test.provider("asks to finish a resumed destroy whose provider is gone", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("vaultProvider.remove", () => failure("vaultProvider.remove", 500, "Internal error"));
      yield* destroyFailure(stack);
      fake.vaults.delete("vault-1");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.DestroyUnfinished",
        object: "vault-provider",
        id: "vault-1",
      });
      expect(fake.vaults.size).toBe(0);
    }),
  );

  test.provider("writes nothing for unchanged props, Dokploy's defaults applied", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      // The row reads back the mount Dokploy filled in.
      expect(fake.vaults.get("vault-1")!.config.mount).toBe("secret");
      yield* stack.deploy(declare());
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider("writes a changed secret, assignment or setting with the whole config", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare({ config: hashicorp({ token: secret("rotated") }) }));
      expect(fake.vaults.get("vault-1")!.config.token).toBe(`rotated-${CANARY}`);
      yield* stack.deploy(
        declare({
          config: hashicorp({ token: secret("rotated"), mount: "kv" }),
          assignments: [{ projectId: "p2" }, { projectId: "p1", environmentIds: ["e2", "e1"] }],
        }),
      );
      expect(fake.vaults.get("vault-1")).toMatchObject({
        config: { mount: "kv", token: `rotated-${CANARY}` },
        assignments: [
          { projectId: "p1", environmentIds: ["e1", "e2"] },
          { projectId: "p2", environmentIds: [] },
        ],
      });
      expect(writes()).toHaveLength(4);
    }),
  );

  test.provider("writes back a setting or an assignment changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.vaults.get("vault-1")!.config.mount = "theirs";
      fake.vaults.get("vault-1")!.assignments = [];
      yield* stack.deploy(declare());
      expect(fake.vaults.get("vault-1")).toMatchObject({
        config: { mount: "secret" },
        assignments: [{ projectId: "p1", environmentIds: [] }],
      });
      expect(writes()).toHaveLength(3);
    }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("vaultProvider.update", (_body, _url, real) => {
        const reply = real();
        fake.vaults.get("vault-1")!.config.mount = "theirs";
        return reply;
      });
      const error = yield* Effect.flip(
        stack.deploy(declare({ config: hashicorp({ mount: "kv" }) })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderWriteNotApplied",
        vaultProviderId: "vault-1",
        fields: ["config"],
      });
    }),
  );

  test.provider("replaces a provider removed outside the stack", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.vaults.delete("vault-1");
      const again = yield* stack.deploy(declare());
      expect(again.vaultProviderId).toBe("vault-2");
    }),
  );

  test.provider("replaces it for a new name, deleting the old one once nothing names it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const renamed = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect(renamed).toMatchObject({ vaultProviderId: "vault-2", name: "alchemy-test-renamed" });
      expect([...fake.vaults.keys()]).toEqual(["vault-2"]);
    }),
  );

  test.provider("keeps the old provider of a rename while env still names it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      org.applications.set("a1", { environmentId: "e1", env: refersTo("alchemy-test-vault") });
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(JSON.stringify(error)).toContain("Dokploy.VaultProviderStillReferenced");
      expect([...fake.vaults.keys()]).toEqual(["vault-1", "vault-2"]);
      org.applications.clear();
      yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect([...fake.vaults.keys()]).toEqual(["vault-2"]);
    }),
  );
});

describe("VaultProvider for 1Password", () => {
  const onePassword = (change: Record<string, unknown> = {}) => ({
    providerType: "onepassword" as const,
    serviceAccountToken: secret("ops"),
    environmentId: "alchemy-test-environment",
    ...change,
  });

  test.provider("sends the token and shows it in no attribute, plan, error or log", (stack) =>
    Effect.gen(function* () {
      reset();
      const { logger, logged } = recordingLogger();
      const debug = Layer.mergeAll(
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
      );
      const plan = yield* stack.plan(declare({ config: onePassword() }));
      const vault = yield* stack
        .deploy(declare({ config: onePassword() }))
        .pipe(Effect.provide(debug));
      expect(fake.vaults.get("vault-1")!.config).toEqual({
        providerType: "onepassword",
        serviceAccountToken: `ops-${CANARY}`,
        environmentId: "alchemy-test-environment",
      });
      expect(vault.config).toEqual({
        providerType: "onepassword",
        environmentId: "alchemy-test-environment",
      });
      const attr = (yield* recorded(stack))!.attr;
      // Unchanged props write nothing, and a new token is written.
      yield* stack.deploy(declare({ config: onePassword() }));
      expect(writes()).toHaveLength(2);
      yield* stack.deploy(declare({ config: onePassword({ serviceAccountToken: secret("new") }) }));
      expect(fake.vaults.get("vault-1")!.config.serviceAccountToken).toBe(`new-${CANARY}`);
      once("vaultProvider.update", (_body, _url, real) => {
        const reply = real();
        fake.vaults.get("vault-1")!.config.environmentId = "theirs";
        return reply;
      });
      const error = yield* Effect.flip(
        stack.deploy(declare({ config: onePassword({ environmentId: "alchemy-test-next" }) })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderWriteNotApplied",
        fields: ["config"],
      });
      for (const text of [
        JSON.stringify(State.encodeState(vault)),
        JSON.stringify(State.encodeState(attr)),
        inspect(plan, { depth: null }),
        JSON.stringify(error),
        String(error.message),
        ...logged,
      ]) {
        expect(text).not.toContain(CANARY);
      }
      yield* stack.destroy();
      expect(fake.vaults.size).toBe(0);
    }),
  );

  test.provider("refuses a token that is not Redacted, and either field left out", (stack) =>
    Effect.gen(function* () {
      reset();
      for (const [config, field] of [
        [onePassword({ serviceAccountToken: CANARY }), "config.serviceAccountToken"],
        [onePassword({ serviceAccountToken: undefined }), "config.serviceAccountToken"],
        [onePassword({ environmentId: undefined }), "config.environmentId"],
      ] as const) {
        const error = yield* Effect.flip(checkProps(props({ config: config as never })));
        expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderInvalidProps", field });
        expect(JSON.stringify(error) + String(error.message)).not.toContain(CANARY);
      }
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("lists past a 1Password provider made in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      addForeign("theirs", "their-1password");
      Object.assign(fake.vaults.get("theirs")!, {
        providerType: "onepassword",
        config: onePassword({ serviceAccountToken: CANARY }),
      });
      // The rename out of the create's token reads every provider's name.
      const vault = yield* stack.deploy(declare());
      expect(vault).toMatchObject({ name: "alchemy-test-vault" });
      expect(fake.count("vaultProvider.all")).toBeGreaterThan(0);
      yield* stack.destroy();
      expect([...fake.vaults.keys()]).toEqual(["theirs"]);
    }),
  );
});

describe("VaultProvider names", () => {
  test.provider("refuses a name another provider holds, before sending it", (stack) =>
    Effect.gen(function* () {
      reset();
      addForeign("theirs", "alchemy-test-vault");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderNameTaken",
        vaultName: "alchemy-test-vault",
        vaultProviderId: "theirs",
      });
      // The inert create went out; its rename did not.
      expect(writes()).toEqual(["vaultProvider.create"]);
      expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
    }),
  );

  test.provider("keeps the duplicate-name 500 of a race free of every secret", (stack) =>
    Effect.gen(function* () {
      reset();
      addForeign("theirs", "alchemy-test-vault");
      // The holder appears between the check and the write.
      fake.intercepts["vaultProvider.all"] = () => ok([]);
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const debug = Layer.mergeAll(
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const error = yield* Effect.flip(stack.deploy(declare())).pipe(
        Effect.withTracer(traced.tracer),
        Effect.provide(debug),
      );
      delete fake.intercepts["vaultProvider.all"];
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      for (const text of [
        JSON.stringify(error),
        String(error.message),
        ...logged,
        ...traced.spans.map(exportedWithValue),
      ]) {
        expect(text).not.toContain(CANARY);
      }
    }),
  );
});

describe("VaultProvider name not known when planned", () => {
  /**
   * A resource with no diff, whose attributes are therefore not known while
   * a deploy that changes its description is planned.
   */
  type Upstream = Resource<
    "Test.Upstream",
    { readonly description: string },
    { readonly description: string },
    never,
    Providers
  >;
  const Upstream = Resource<Upstream>("Test.Upstream");
  const UpstreamProvider = () =>
    Provider.succeed(Upstream, {
      reconcile: ({ news }) => Effect.succeed({ description: news.description }),
      delete: () => Effect.void,
    });

  const { test: upstreamTest } = Test.make({
    providers: Layer.effect(Providers, Provider.collection([VaultProvider, Upstream])).pipe(
      Layer.provide(Layer.mergeAll(VaultProviderProvider(), UpstreamProvider())),
      Layer.provideMerge(Target.layer),
      Layer.provideMerge(fake.layer),
    ) as never,
  });

  /** `Vault`, whose name resolves to `name` once `Upstream`'s description does. */
  const named = (description: string, name: string) =>
    Effect.gen(function* () {
      const upstream = yield* Upstream("Upstream", { description });
      const resolved = Output.map(upstream.description, () => name);
      return yield* declare({ name: resolved as unknown as string });
    });

  upstreamTest.provider("updates a provider whose name resolves to what state records", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(named("first", "alchemy-test-vault"));
      const vault = yield* stack.deploy(named("second", "alchemy-test-vault"));
      expect(vault).toMatchObject({ vaultProviderId: "vault-1", name: "alchemy-test-vault" });
      expect(writes()).toEqual([
        "vaultProvider.create",
        "vaultProvider.update",
        "vaultProvider.update",
      ]);
      expect([...fake.vaults.keys()]).toEqual(["vault-1"]);
    }),
  );

  upstreamTest.provider("refuses a name that resolves to another, before any write", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(named("first", "alchemy-test-vault"));
      const error = yield* Effect.flip(stack.deploy(named("second", "alchemy-test-renamed")));
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderNameChanged",
        vaultProviderId: "vault-1",
      });
      expect(writes()).toHaveLength(2);
      // Now that the name is known, the plan replaces the provider.
      const renamed = yield* stack.deploy(named("second", "alchemy-test-renamed"));
      expect(renamed).toMatchObject({ vaultProviderId: "vault-2", name: "alchemy-test-renamed" });
      expect([...fake.vaults.keys()]).toEqual(["vault-2"]);
    }),
  );
});

describe("VaultProvider references", () => {
  test.provider("refuses to delete it while env names it, and deletes it once none does", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      org.applications.set("a1", { environmentId: "e3", env: refersTo("alchemy-test-vault") });
      org.applications.set("a2", { environmentId: "e1", env: refersTo("alchemy-test-other") });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderStillReferenced",
        vaultProviderId: "vault-1",
        users: [{ kind: "application", id: "a1" }],
      });
      expect(fake.vaults.has("vault-1")).toBe(true);
      org.applications.delete("a1");
      yield* stack.destroy();
      expect(fake.vaults.size).toBe(0);
    }),
  );

  test.provider("refuses to narrow its assignments where env names it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ assignments: [{ projectId: "p1" }, { projectId: "p2" }] }));
      org.applications.set("a1", { environmentId: "e1", env: refersTo("alchemy-test-vault") });
      for (const assignments of [
        [{ projectId: "p2" }],
        [{ projectId: "p1", environmentIds: ["e2"] }, { projectId: "p2" }],
      ]) {
        const error = yield* Effect.flip(stack.deploy(declare({ assignments })));
        expect(error).toMatchObject({
          _tag: "Dokploy.VaultProviderStillReferenced",
          users: [{ kind: "application", id: "a1" }],
        });
      }
      expect(writes()).toHaveLength(2);
      // Narrowing where nothing names it is written.
      yield* stack.deploy(declare({ assignments: [{ projectId: "p1", environmentIds: ["e1"] }] }));
      expect(fake.vaults.get("vault-1")!.assignments).toEqual([
        { projectId: "p1", environmentIds: ["e1"] },
      ]);
    }),
  );

  test.provider("refuses with a member's key before any write", (stack) =>
    Effect.gen(function* () {
      reset();
      org.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderUnsupported", reason: "role" });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses an assignment outside the organization before any write", (stack) =>
    Effect.gen(function* () {
      reset();
      for (const [assignments, refused] of [
        [[{ projectId: "p9" }], "project"],
        [[{ projectId: "p-other" }], "project"],
        [[{ projectId: "p1", environmentIds: ["e3"] }], "environment"],
      ] as const) {
        const error = yield* Effect.flip(stack.deploy(declare({ assignments })));
        expect(error).toMatchObject({ _tag: "Dokploy.VaultAssignmentRefused", refused });
      }
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("fails on another 401 for an assigned project, refusing nothing by name", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(
        stack.deploy(declare({ assignments: [{ projectId: "p-denied" }] })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Unauthorized" });
      expect(writes()).toEqual([]);
    }),
  );
});

describe("VaultProvider credential destination", () => {
  test.provider("refuses the same credential at another host, or for another type", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      for (const config of [
        hashicorp({ url: "https://elsewhere.alchemy-test.invalid" }),
        {
          providerType: "doppler" as const,
          serviceToken: secret("token"),
        },
      ]) {
        const runs: ReadonlyArray<Effect.Effect<unknown, any>> = [
          stack.plan(declare({ config })),
          stack.deploy(declare({ config })),
        ];
        for (const run of runs) {
          const error = yield* Effect.flip(run);
          expect(error).toMatchObject({
            _tag: "Dokploy.VaultProviderCredentialReused",
            vaultProviderId: "vault-1",
          });
        }
      }
      expect(writes()).toHaveLength(2);
      // Another path on the same host is the same destination.
      yield* stack.deploy(declare({ config: hashicorp({ url: hashicorp().url + "/v2" }) }));
      expect(writes()).toHaveLength(3);
    }),
  );

  test.provider("sends a new credential, or the same one when allowed, to another host", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const elsewhere = "https://elsewhere.alchemy-test.invalid";
      yield* stack.deploy(declare({ config: hashicorp({ url: elsewhere, token: secret("new") }) }));
      expect(fake.vaults.get("vault-1")!.config).toMatchObject({
        url: elsewhere,
        token: `new-${CANARY}`,
      });
      yield* stack.deploy(
        declare({
          config: hashicorp({ url: hashicorp().url, token: secret("new") }),
          reuseCredentialAtNewUrl: true,
        }),
      );
      expect(fake.vaults.get("vault-1")!.config.url).toBe(hashicorp().url);
    }),
  );

  test.provider("refuses another host for a provider resumed after its destroy stopped", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      org.applications.set("a1", { environmentId: "e1", env: refersTo("alchemy-test-vault") });
      yield* destroyFailure(stack);
      expect((yield* recorded(stack))!.status).toBe("deleting");
      // The credential it was sent with is not known, so even a new one is refused.
      const error = yield* Effect.flip(
        stack.deploy(
          declare({ config: hashicorp({ url: "https://elsewhere.invalid", token: secret("x") }) }),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderCredentialReused" });
      expect(writes()).toHaveLength(2);
      org.applications.clear();
    }),
  );
});

describe("VaultProvider interruptions", () => {
  test.provider("keeps the token in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      reset();
      const atSend: Array<Row | undefined> = [];
      once(
        "vaultProvider.create",
        () =>
          Effect.map(recorded(stack), (row) => {
            atSend.push(row);
            return lost;
          }) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error._tag).toBe("Dokploy.VaultProviderCreateUnconfirmed");
      const attr = (yield* recorded(stack))!.attr;
      expect(atSend).toEqual([expect.objectContaining({ attr })]);
      expect(attr).toMatchObject({ target: stamp });
      expect(attr.vaultProviderId).toBeUndefined();
      expect(fake.vaults.size).toBe(0);
      const vault = yield* stack.deploy(declare());
      expect(fake.bodies("vaultProvider.create").map((body) => body.name)).toEqual([
        `alchemy-attempt-${attr.attempt}`,
        `alchemy-attempt-${attr.attempt}`,
      ]);
      expect(vault.vaultProviderId).toBe("vault-1");
    }),
  );

  test.provider("claims the inert provider a lost create made, by its token only", (stack) =>
    Effect.gen(function* () {
      reset();
      once("vaultProvider.create", appliedThenLost);
      once("vaultProvider.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.vaults.get("vault-1")).toMatchObject({ assignments: [] });
      // A provider that already has the declared name is never claimed.
      addForeign("named", "alchemy-test-other");
      const vault = yield* stack.deploy(declare({ name: "alchemy-test-other" })).pipe(Effect.flip);
      expect(vault).toMatchObject({ _tag: "Dokploy.VaultProviderNameTaken" });
      fake.vaults.delete("named");
      const claimed = yield* stack.deploy(declare());
      expect(claimed.vaultProviderId).toBe("vault-1");
      expect(fake.count("vaultProvider.create")).toBe(1);
    }),
  );

  test.provider("finishes a provider whose full write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("vaultProvider.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.vaults.get("vault-1")!.name).toBe("alchemy-test-vault");
      const vault = yield* stack.deploy(declare());
      expect(vault.vaultProviderId).toBe("vault-1");
      expect(writes()).toEqual([
        "vaultProvider.create",
        "vaultProvider.update",
        "vaultProvider.update",
      ]);
    }),
  );

  test.provider("removes a late duplicate of its create on an unchanged deploy", (stack) =>
    Effect.gen(function* () {
      reset();
      once("vaultProvider.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const token = `alchemy-attempt-${(yield* recorded(stack))!.attr.attempt}`;
      yield* stack.deploy(declare());
      // The lost create lands after the retry made its own.
      addForeign("late", token);
      // One with an assignment is not inert, so it is left alone.
      addForeign("assigned", token);
      fake.vaults.get("assigned")!.assignments = [{ projectId: "p1", environmentIds: [] }];
      yield* stack.deploy(declare());
      expect([...fake.vaults.keys()]).toEqual(["vault-1", "assigned"]);
      expect(fake.bodies("vaultProvider.remove")).toEqual([{ vaultProviderId: "late" }]);
    }),
  );

  test.provider("fails when a late duplicate is still there after its delete", (stack) =>
    Effect.gen(function* () {
      reset();
      once("vaultProvider.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const token = `alchemy-attempt-${(yield* recorded(stack))!.attr.attempt}`;
      yield* stack.deploy(declare());
      addForeign("late", token);
      once("vaultProvider.remove", () => ok(true));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderDeleteUnconfirmed",
        vaultProviderId: "late",
      });
      yield* stack.deploy(declare());
      expect([...fake.vaults.keys()]).toEqual(["vault-1"]);
    }),
  );

  test.provider("deletes the provider a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("vaultProvider.create", appliedThenLost);
      once("vaultProvider.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.vaults.size).toBe(0);
    }),
  );

  test.provider("refuses another name for a provider resumed after its destroy stopped", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      org.applications.set("a1", { environmentId: "e1", env: refersTo("alchemy-test-vault") });
      yield* destroyFailure(stack);
      expect((yield* recorded(stack))!.status).toBe("deleting");
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderNameChanged",
        vaultProviderId: "vault-1",
      });
      expect(writes()).toHaveLength(2);
      expect(fake.vaults.get("vault-1")!.name).toBe("alchemy-test-vault");
      // Deployed with the name it has, it resumes.
      const resumed = yield* stack.deploy(declare());
      expect(resumed.vaultProviderId).toBe("vault-1");
      org.applications.clear();
    }),
  );
});

describe("VaultProvider ownership", () => {
  test.provider("writes nothing to a provider renamed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.vaults.get("vault-1")!.name = "theirs";
      const error = yield* Effect.flip(
        stack.deploy(declare({ config: hashicorp({ mount: "kv" }) })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderOwnershipChanged",
        vaultProviderId: "vault-1",
      });
      const destroyed = yield* destroyFailure(stack);
      expect(destroyed._tag).toBe("Dokploy.VaultProviderOwnershipChanged");
      expect(writes()).toHaveLength(2);
      expect(fake.vaults.has("vault-1")).toBe(true);
    }),
  );

  test.provider("fails when the provider is still there after the delete", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("vaultProvider.remove", () => ok(true));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.VaultProviderDeleteUnconfirmed",
        vaultProviderId: "vault-1",
      });
      yield* stack.destroy();
      expect(fake.vaults.size).toBe(0);
    }),
  );

  test.provider("counts a provider removed outside the stack as deleted", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.vaults.delete("vault-1");
      yield* stack.destroy();
      expect(writes()).toHaveLength(2);
    }),
  );
});

describe("VaultProvider drift repair", () => {
  const drift =
    (run: typeof Drift.detect) =>
    (stack: ScratchStack): Effect.Effect<Drift.DriftResult, any> =>
      run({ name: stack.name, stage: stack.stage }).pipe(
        Effect.provide(stack.state),
        Effect.provide(layer()),
        Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
        Effect.provideService(Stage, stack.stage),
        inPlan,
      );
  const detect = drift(Drift.detect);
  const repair = drift(Drift.repair);

  test.provider("detects and repairs a setting changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      expect((yield* detect(stack)).resources.Vault).toMatchObject({ action: "unchanged" });
      fake.vaults.get("vault-1")!.config.mount = "theirs";
      expect((yield* detect(stack)).resources.Vault).toMatchObject({
        action: "drifted",
        attr: { config: { mount: "theirs" } },
      });
      expect((yield* repair(stack)).resources.Vault).toMatchObject({ action: "repaired" });
      expect(fake.vaults.get("vault-1")!.config.mount).toBe("secret");
    }),
  );

  test.provider("reports a provider renamed in the dashboard, and writes nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.vaults.get("vault-1")!.name = "theirs";
      fake.vaults.get("vault-1")!.config.mount = "theirs";
      for (const run of [detect, repair]) {
        const error: any = yield* Effect.flip(run(stack));
        expect(error.cause).toMatchObject({
          _tag: "Dokploy.VaultProviderOwnershipChanged",
          vaultProviderId: "vault-1",
        });
      }
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider("reads no URL with user info or a query set in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const URL_CANARY = "alchemy-test-url-canary-0b4c";
      for (const url of [
        `https://u:${URL_CANARY}@vault.invalid`,
        `https://vault.invalid/?token=${URL_CANARY}`,
      ]) {
        fake.vaults.get("vault-1")!.config.url = url;
        for (const run of [detect, repair]) {
          const error: any = yield* Effect.flip(run(stack));
          expect(error.cause).toMatchObject({
            _tag: "Dokploy.VaultProviderUnsafeUrl",
            vaultProviderId: "vault-1",
            field: "config.url",
          });
          expect(JSON.stringify(error) + String(error.cause.message)).not.toContain(URL_CANARY);
        }
      }
      expect(writes()).toHaveLength(2);
      // A deploy writes the declared URL back.
      yield* stack.deploy(declare());
      expect(fake.vaults.get("vault-1")!.config.url).toBe(hashicorp().url);
    }),
  );

  test.provider("recreates nothing it cannot record, so a deploy makes one provider", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.vaults.delete("vault-1");
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({ _tag: "Dokploy.VaultProviderRepairNeedsDeploy" });
      expect(writes()).toEqual(["vaultProvider.create", "vaultProvider.update"]);
      const vault = yield* stack.deploy(declare());
      expect(vault.vaultProviderId).toBe("vault-2");
    }),
  );
});

describe("VaultProvider refusals before any write", () => {
  const URL_CANARY = "alchemy-test-url-canary-77e3";
  for (const [title, config, field] of [
    [
      "a URL with user info",
      (later: string) =>
        hashicorp({ url: `https://u:${URL_CANARY}@vault.invalid`, namespace: later }),
      "config.url",
    ],
    [
      "a URL with a query",
      (later: string) =>
        hashicorp({ url: `https://vault.invalid/?t=${URL_CANARY}`, namespace: later }),
      "config.url",
    ],
    [
      "a secret that is not Redacted",
      (later: string) => hashicorp({ token: URL_CANARY, namespace: later }),
      "config.token",
    ],
  ] as const) {
    test.provider(`refuses ${title} at declaration, recording and showing nothing`, (stack) =>
      Effect.gen(function* () {
        reset();
        const { logger, logged } = recordingLogger();
        const exit = yield* Effect.exit(
          stack.deploy(
            Effect.gen(function* () {
              const upstream = yield* VaultProvider("Upstream", props({ name: "alchemy-test-up" }));
              return yield* declare({ config: config(upstream.vaultProviderId as never) as never });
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
        expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderInvalidProps", field });
        for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
          expect(text).not.toContain(URL_CANARY);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(writes()).toEqual([]);
      }),
    );
  }

  test.provider(
    "refuses a bad URL given to the constructor yielding VaultProvider gives",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const exit = yield* Effect.exit(
          stack.plan(
            Effect.gen(function* () {
              const upstream = yield* VaultProvider("Upstream", props({ name: "alchemy-test-up" }));
              const make = yield* VaultProvider;
              return yield* make(
                "Vault",
                props({
                  config: hashicorp({
                    url: `https://u:${URL_CANARY}@vault.invalid`,
                    namespace: upstream.vaultProviderId as never,
                  }),
                }),
              );
            }),
          ),
        );
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
        expect(error).toMatchObject({
          _tag: "Dokploy.VaultProviderInvalidProps",
          field: "config.url",
        });
        expect(JSON.stringify(error) + String(error.message)).not.toContain(URL_CANARY);
      }),
  );

  test.provider("refuses Dokploy's mask as a secret, and a resolved bad URL at plan", (stack) =>
    Effect.gen(function* () {
      reset();
      for (const [config, field] of [
        [hashicorp({ token: Redacted.make("********") }), "config.token"],
        [hashicorp({ url: `https://u:${URL_CANARY}@vault.invalid` }), "config.url"],
      ] as const) {
        const error = yield* Effect.flip(stack.plan(declare({ config })));
        expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderInvalidProps", field });
        expect(JSON.stringify(error) + String(error.message)).not.toContain(URL_CANARY);
      }
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses to adopt a vault provider", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(
        stack.deploy(VaultProvider("Vault", { ...props(), vaultProviderId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderUnsupported", reason: "adoption" });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a vaultProviderId added to a provider it created", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.deploy(VaultProvider("Vault", { ...props(), vaultProviderId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderUnsupported", reason: "adoption" });
      expect(writes()).toHaveLength(2);
    }),
  );

  it.effect("checks names, fields and assignments as Dokploy would", () =>
    Effect.gen(function* () {
      for (const [change, field] of [
        [{ name: "has space" }, "name"],
        [{ name: "x".repeat(65) }, "name"],
        [{ config: { providerType: "vault" } }, "config.providerType"],
        [{ config: hashicorp({ token: undefined }) }, "config.token"],
        [{ config: hashicorp({ unknown: "x" }) }, "config.unknown"],
        [{ config: hashicorp({ url: "ftp://vault.invalid" }) }, "config.url"],
        [
          {
            config: {
              providerType: "aws-parameter-store",
              region: "eu-west-1",
              accessKeyId: "AKIA",
              secretAccessKey: secret("aws"),
              parameterPath: "app",
            },
          },
          "config.parameterPath",
        ],
        [{ assignments: [{ projectId: "p1" }, { projectId: "p1" }] }, "assignments[1]"],
        [
          { assignments: [{ projectId: "p1", environmentIds: [""] }] },
          "assignments[0].environmentIds",
        ],
      ] as const) {
        const error = yield* Effect.flip(checkProps(props(change as never)));
        expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderInvalidProps", field });
      }
    }),
  );
});

describe("VaultProvider on Dokploy Cloud", () => {
  const cloud = integrations({ "settings.isCloud": ok(true) });
  const { test: cloudTest } = Test.make({ providers: layer(cloud) as never });

  cloudTest.provider("refuses before any write", (stack) =>
    Effect.gen(function* () {
      cloud.reset();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.VaultProviderUnsupported", reason: "cloud" });
      expect(writes(cloud)).toEqual([]);
    }),
  );
});

describe("VaultProvider secrets", () => {
  test.provider(
    "keeps every secret out of attributes, checkpoints, errors, logs and spans",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const { logger, logged } = recordingLogger();
        const traced = recordingTracer();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
        once("vaultProvider.create", () => lost);
        const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
        const checkpoint = (yield* recorded(stack))!.attr;
        const vault = yield* telemetry(stack.deploy(declare()));
        once("vaultProvider.update", (_body, _url, real) => {
          const reply = real();
          fake.vaults.get("vault-1")!.config.mount = "theirs";
          return reply;
        });
        const notApplied = yield* telemetry(
          Effect.flip(stack.deploy(declare({ config: hashicorp({ token: secret("x") }) }))),
        );
        yield* telemetry(stack.destroy());
        for (const text of [
          JSON.stringify(State.encodeState(vault)),
          JSON.stringify(State.encodeState(checkpoint)),
          ...[lostError, notApplied].flatMap((error) => [
            JSON.stringify(error),
            String(error.message),
          ]),
          ...logged,
          ...traced.spans.map(exportedWithValue),
        ]) {
          expect(text).not.toContain(CANARY);
        }
      }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: a write to a provider gone since the plan, and the nuke
// listing.

const hooks = providerOf<VaultProvider>("Dokploy.VaultProvider");

/** Run a hook as the engine runs it, against the fake, with `rows` and `resources`. */
const provide =
  (rows: Record<string, unknown> = {}, resources: Record<string, unknown> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(layer()),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ "test-stack": { test: rows } } as never),
      ),
      Effect.provideService(Stack, { name: "test-stack", resources } as never),
      Effect.provideService(Stage, "test"),
    );

describe("VaultProvider hooks", () => {
  it.effect("fails a write to a provider gone since the plan as gone", () =>
    Effect.gen(function* () {
      reset();
      const output = {
        vaultProviderId: "gone",
        name: "alchemy-test-vault",
        config: { providerType: "hashicorp", url: hashicorp().url, mount: "secret" },
        assignments: [{ projectId: "p1", environmentIds: [] }],
        target: stamp,
      };
      const error = yield* Effect.flatMap(hooks, (provider) =>
        provider.reconcile({
          ...diffArgs(output, props()),
          bindings: [],
          session: undefined as never,
        }),
      ).pipe(provide(), Effect.flip);
      expect(error).toMatchObject({
        _tag: "Dokploy.ObjectGone",
        object: "vault-provider",
        id: "gone",
      });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("lists nothing for the nuke", () =>
    Effect.gen(function* () {
      reset();
      expect(yield* Effect.flatMap(hooks, (provider) => provider.list!()).pipe(provide())).toEqual(
        [],
      );
    }),
  );
});
