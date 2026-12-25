import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { credentials } from "@distilled.cloud/dokploy/Credentials";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Data, Effect, Layer, Logger, Redacted, References } from "effect";
import { ApiKey, ApiKeyProvider, type ApiKeyAttributes, type ApiKeyProps } from "../src/ApiKey.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { failure, fakeOrg, KEY_CANARY, lost, SCOPE, type Intercept } from "./fakeOrg.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exported, recordingLogger, recordingTracer, telemetryDebug } from "./telemetry.ts";

// The ApiKey provider driven by the Alchemy engine, against a fake Dokploy
// that keeps the API keys of one user in memory and answers a create with
// the key once, as Dokploy does. The fake's own API key is `fake-key`.

/** Whether the fake answers as Dokploy Cloud. */
const target = { cloud: false };

const fake = fakeOrg({ "settings.isCloud": () => ok(target.cloud) });

/** A resource that uses a key, and fails its writes while `failing` is set. */
type Consumer = Resource<
  "Test.Consumer",
  { readonly key: Redacted.Redacted<string> },
  { readonly key: Redacted.Redacted<string> },
  never,
  Providers
>;
const Consumer = Resource<Consumer>("Test.Consumer");

class ConsumerFailed extends Data.TaggedError("Test.ConsumerFailed")<{}> {}

const consumer = { failing: false, writes: 0 };

const ConsumerProvider = () =>
  Provider.succeed(Consumer, {
    reconcile: ({ news }) =>
      consumer.failing
        ? Effect.fail(new ConsumerFailed())
        : Effect.sync(() => {
            consumer.writes++;
            return { key: news.key };
          }),
    delete: () => Effect.void,
  });

/** A resource whose `prefix` output is not known at plan while it changes. */
type Upstream = Resource<
  "Test.Upstream",
  { readonly prefix: string },
  { readonly prefix: string },
  never,
  Providers
>;
const Upstream = Resource<Upstream>("Test.Upstream");

const upstream = { writes: 0 };

const UpstreamProvider = () =>
  Provider.succeed(Upstream, {
    reconcile: ({ news }) =>
      Effect.sync(() => {
        upstream.writes++;
        return { prefix: news.prefix };
      }),
    delete: () => Effect.void,
  });

const layer = () =>
  Layer.effect(Providers, Provider.collection([ApiKey, Consumer, Upstream])).pipe(
    Layer.provide(Layer.mergeAll(ApiKeyProvider(), ConsumerProvider(), UpstreamProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const NAME = /^alchemy-k-[0-9a-f]{22}$/;

const declare = (props: ApiKeyProps = {}) => ApiKey("Key", props);

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Key`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Key" })) as unknown as
      | Row
      | undefined;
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

/** The error the first failed delete of a destroy failed with. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

/** The deploy's own error, out of the engine's wrapping when it has one. */
const deployFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error: any) =>
    error?.failures === undefined ? error : (Cause.squash(error.failures[0].cause) as any),
  );

/** The write requests the fake received. */
const writes = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) => ["user.createApiKey", "user.deleteApiKey"].includes(procedure));

const reset = () => {
  fake.reset();
  consumer.failing = false;
  consumer.writes = 0;
  upstream.writes = 0;
};

/** The provider now acts as another user, who sees none of these keys. */
const actAsOtherUser = () => {
  fake.intercepts["user.get"] = (_body, _url, real) => {
    const answer = real() as { body: Record<string, any> };
    return ok({
      ...answer.body,
      userId: "user-other",
      user: { id: "user-other", apiKeys: [] },
    });
  };
};

describe("ApiKey create", () => {
  test.provider("mints a key with no rate limit and keeps its secret only as Redacted", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(declare());
      const [body] = fake.bodies("user.createApiKey");
      expect(body).toEqual({
        name: key.name,
        metadata: { organizationId: SCOPE.organizationId },
        rateLimitEnabled: false,
      });
      expect(key.name).toMatch(NAME);
      expect(key).toMatchObject({
        apiKeyId: "key-1",
        organizationId: SCOPE.organizationId,
        userId: SCOPE.userId,
        prefix: null,
        expiresAt: null,
        target: stamp,
      });
      expect(Redacted.isRedacted(key.key)).toBe(true);
      expect(Redacted.value(key.key)).toBe(`${KEY_CANARY}-key-1`);
      expect(JSON.stringify(key)).not.toContain(KEY_CANARY);
      expect(Redacted.isRedacted((yield* recorded(stack))!.attr.key)).toBe(true);

      // Nothing changed: nothing is sent.
      yield* stack.deploy(declare());
      expect(writes()).toEqual(["user.createApiKey"]);

      yield* stack.destroy();
      expect(writes()).toEqual(["user.createApiKey", "user.deleteApiKey"]);
      expect(fake.apiKeys.size).toBe(0);
    }),
  );

  test.provider("sends the declared prefix, expiry and rate limit", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(
        declare({
          prefix: "alchemy_test",
          expiresInSeconds: 86_400,
          rateLimit: { timeWindowMs: 60_000, max: 100 },
        }),
      );
      expect(fake.bodies("user.createApiKey")).toEqual([
        {
          name: key.name,
          metadata: { organizationId: SCOPE.organizationId },
          prefix: "alchemy_test",
          expiresIn: 86_400,
          rateLimitEnabled: true,
          rateLimitTimeWindow: 60_000,
          rateLimitMax: 100,
        },
      ]);
      expect(key).toMatchObject({
        prefix: "alchemy_test",
        expiresInSeconds: 86_400,
        rateLimit: { timeWindowMs: 60_000, max: 100 },
      });
    }),
  );

  test.provider(
    "sends a rate window and maximum of 2147483647, the largest Dokploy stores",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(
          declare({ rateLimit: { timeWindowMs: 2_147_483_647, max: 2_147_483_647 } }),
        );
        expect(fake.bodies("user.createApiKey")[0]).toMatchObject({
          rateLimitTimeWindow: 2_147_483_647,
          rateLimitMax: 2_147_483_647,
        });
      }),
  );

  test.provider("binds a key to another organization the user belongs to", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addOrganization("org-2");
      fake.addMember({
        id: "member-2",
        organizationId: "org-2",
        userId: SCOPE.userId,
        role: "member",
        email: SCOPE.email,
      });
      const key = yield* stack.deploy(declare({ organizationId: "org-2" }));
      expect(fake.bodies("user.createApiKey")[0].metadata).toEqual({ organizationId: "org-2" });
      expect(fake.apiKeys.get(key.apiKeyId)!.organizationId).toBe("org-2");
      // The stamp stays the provider's own organization.
      expect(key).toMatchObject({ organizationId: "org-2", target: stamp });
    }),
  );

  test.provider("refuses an organization the user does not belong to before any write", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addOrganization("org-2", { ownerId: "user-other" });
      const error = yield* deployFailure(stack.deploy(declare({ organizationId: "org-2" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApiKeyOrganizationNotJoined",
        organizationId: "org-2",
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses Dokploy Cloud before any write", (stack) =>
    Effect.gen(function* () {
      reset();
      target.cloud = true;
      const error = yield* deployFailure(stack.deploy(declare())).pipe(
        Effect.ensuring(Effect.sync(() => (target.cloud = false))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApiKeyUnsupported", reason: "cloud" });
      expect(writes()).toEqual([]);
    }),
  );

  const refusals: ReadonlyArray<[string, ApiKeyProps, object]> = [
    ["an id to adopt", { apiKeyId: "theirs" } as never, { reason: "adoption" }],
    ["an expiry under one day", { expiresInSeconds: 86_399 }, { field: "expiresInSeconds" }],
    ["an expiry over 365 days", { expiresInSeconds: 31_536_001 }, { field: "expiresInSeconds" }],
    ["a fractional expiry", { expiresInSeconds: 86_400.5 }, { field: "expiresInSeconds" }],
    ["an empty prefix", { prefix: "" }, { field: "prefix" }],
    ["a prefix of 33 characters", { prefix: "a".repeat(33) }, { field: "prefix" }],
    ["a prefix with a space", { prefix: "a b" }, { field: "prefix" }],
    ["a rate limit of zero", { rateLimit: { timeWindowMs: 1000, max: 0 } }, { field: "rateLimit" }],
    [
      "a rate window over 2147483647 ms",
      { rateLimit: { timeWindowMs: 2_147_483_648, max: 1 } },
      { field: "rateLimit" },
    ],
    [
      "a rate maximum over 2147483647",
      { rateLimit: { timeWindowMs: 1000, max: 2_147_483_648 } },
      { field: "rateLimit" },
    ],
    ["an empty organization id", { organizationId: "" }, { field: "organizationId" }],
  ];
  for (const [title, props, expected] of refusals) {
    test.provider(`refuses ${title} at plan, recording nothing`, (stack) =>
      Effect.gen(function* () {
        reset();
        const error = yield* deployFailure(stack.deploy(declare(props)));
        expect(error).toMatchObject(expected);
        expect(writes()).toEqual([]);
        expect(yield* recorded(stack)).toBeUndefined();
      }),
    );
  }
});

describe("ApiKey interruptions", () => {
  test.provider("records the name and the user before the create is sent", (stack) =>
    Effect.gen(function* () {
      reset();
      let held: Row | undefined;
      once(
        "user.createApiKey",
        (_body, _url, real) =>
          recorded(stack).pipe(
            Effect.provide(stack.state),
            Effect.map((row) => {
              held = row;
              return real();
            }),
          ) as never,
      );
      const key = yield* stack.deploy(declare());
      expect(held!.attr).toEqual({
        name: key.name,
        userId: SCOPE.userId,
        organizationId: SCOPE.organizationId,
        target: stamp,
      });
    }),
  );

  test.provider("fails a lost create closed and claims or deletes nothing by name", (stack) =>
    Effect.gen(function* () {
      reset();
      once("user.createApiKey", appliedThenLost);
      const error = yield* deployFailure(stack.deploy(declare()));
      const { attr } = (yield* recorded(stack))!;
      expect(error).toMatchObject({ _tag: "Dokploy.ApiKeyCreateLost", keyName: attr.name });
      // The keys were not listed, so the error claims no result.
      expect(error.apiKeyIds).toBeUndefined();
      expect(error.message).toContain("Which keys hold that name was not checked.");
      expect(error.message).toContain("leave any you are not sure of");
      expect(attr.apiKeyId).toBeUndefined();
      expect([...fake.apiKeys.values()].map((key) => key.name)).toEqual([attr.name]);

      // A key holds the lost attempt's name: deploy and destroy refuse.
      const again = yield* deployFailure(stack.deploy(declare()));
      expect(again).toMatchObject({ _tag: "Dokploy.ApiKeyCreateLost", apiKeyIds: ["key-1"] });
      expect(again.message).toContain("Keys holding it: key-1.");
      const destroyed = yield* destroyFailure(stack);
      expect(destroyed).toMatchObject({ _tag: "Dokploy.ApiKeyCreateLost", apiKeyIds: ["key-1"] });
      expect(writes()).toEqual(["user.createApiKey"]);

      // Deleted by hand, a new key is made under a new name.
      fake.apiKeys.clear();
      const key = yield* stack.deploy(declare());
      expect(key.name).toMatch(NAME);
      expect(key.name).not.toBe(attr.name);
      expect(writes()).toEqual(["user.createApiKey", "user.createApiKey"]);
    }),
  );

  test.provider("counts a 500 as lost, and a known refusal as an answer", (stack) =>
    Effect.gen(function* () {
      reset();
      once("user.createApiKey", () => failure("user.createApiKey", 500, "alchemy-test failure"));
      expect(yield* deployFailure(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.ApiKeyCreateLost",
      });
      once("user.createApiKey", () =>
        failure(
          "user.createApiKey",
          500,
          "The expiresIn is smaller than the predefined minimum value.",
        ),
      );
      expect(yield* deployFailure(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "InternalServerError",
      });
      once("user.createApiKey", () => failure("user.createApiKey", 400, "Input validation failed"));
      expect(yield* deployFailure(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "BadRequest",
      });
      const key = yield* stack.deploy(declare());
      expect(key.apiKeyId).toBe("key-1");
    }),
  );

  const detect = (stack: ScratchStack) =>
    Drift.detect({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  test.provider("fails drift detection on a key renamed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(declare());
      expect((yield* detect(stack)).resources.Key?.action).toBe("unchanged");
      fake.apiKeys.get(key.apiKeyId)!.name = "alchemy-test-renamed";
      const error: any = yield* Effect.flip(detect(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.ApiKeyIdentityChanged",
        apiKeyId: key.apiKeyId,
      });
      fake.apiKeys.get(key.apiKeyId)!.name = key.name;
    }),
  );

  test.provider("makes nothing again in drift repair, which cannot record the attempt", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.apiKeys.clear();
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
      expect(error.cause).toMatchObject({ _tag: "Dokploy.ApiKeyRepairNeedsDeploy" });
      expect(fake.count("user.createApiKey")).toBe(1);
    }),
  );
});

describe("ApiKey access", () => {
  /** A Dokploy v0.32.0 whose user reaches project p1 and services s1 and s2. */
  const upgraded = () => {
    reset();
    fake.instance.version = "v0.32.0";
    fake.instance.resources = ["p1", "e1", "s1", "s2"];
  };
  const OFF = {
    canCreateProjects: false,
    canDeleteProjects: false,
    canCreateEnvironments: false,
    canDeleteEnvironments: false,
    canCreateServices: false,
    canDeleteServices: false,
    canAccessToDocker: false,
    canAccessToTraefikFiles: false,
    canAccessToSSHKeys: false,
    canAccessToGitProviders: false,
  };
  const readOnly: ApiKeyProps = { access: { type: "readOnly" } };

  /** No secret of a key the fake made is in `text`. */
  const secretFree = (value: unknown) => expect(JSON.stringify(value)).not.toContain(KEY_CANARY);

  for (const [title, access, sent, attribute] of [
    [
      "read only",
      { type: "readOnly" },
      { type: "readOnly", resources: null },
      { type: "readOnly" },
    ],
    [
      "custom, with resources in any order",
      {
        type: "custom",
        capabilities: { canCreateServices: true },
        resources: { accessedProjects: ["p1"], accessedServices: ["s2", "s1", "s2"] },
      },
      {
        type: "custom",
        capabilities: { ...OFF, canCreateServices: true },
        resources: {
          accessedProjects: ["p1"],
          accessedEnvironments: [],
          accessedServices: ["s1", "s2"],
        },
      },
      undefined,
    ],
    [
      "a custom role",
      { type: "role", role: "deployer" },
      { type: "role", role: "deployer", resources: null },
      { type: "role", role: "deployer" },
    ],
  ] as ReadonlyArray<
    readonly [string, NonNullable<ApiKeyProps["access"]>, object, object | undefined]
  >) {
    test.provider(`mints a key that is ${title}, and keeps it unchanged`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        fake.instance.roles = ["deployer"];
        const key = yield* stack.deploy(declare({ access }));
        expect(fake.bodies("user.createApiKey")[0].access).toEqual(sent);
        expect(key.access).toEqual(attribute ?? sent);
        expect(Redacted.value(key.key)).toContain(KEY_CANARY);
        yield* stack.deploy(declare({ access }));
        expect(writes()).toEqual(["user.createApiKey"]);
        yield* stack.destroy();
        expect(fake.apiKeys.size).toBe(0);
      }),
    );
  }

  test.provider("sees no change in what the key added to its own lists", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const props: ApiKeyProps = {
        access: {
          type: "custom",
          capabilities: { canCreateServices: true },
          resources: { accessedServices: ["s1"] },
        },
      };
      const key = yield* stack.deploy(declare(props));
      fake.apiKeys.get(key.apiKeyId)!.access.resources.accessedServices.push("made-by-key");
      expect(yield* stack.deploy(declare(props))).toMatchObject({ apiKeyId: key.apiKeyId });
      expect(writes()).toEqual(["user.createApiKey"]);
      // Fewer, or everything, is another access.
      fake.apiKeys.get(key.apiKeyId)!.access.resources = null;
      const next = yield* stack.deploy(declare(props));
      expect(next.apiKeyId).not.toBe(key.apiKeyId);
      expect([...fake.apiKeys.keys()]).toEqual([next.apiKeyId]);
    }),
  );

  test.provider("replaces the key when its access changes, and when it is removed", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const first = yield* stack.deploy(declare(readOnly));
      const second = yield* stack.deploy(
        declare({ access: { type: "readOnly", resources: { accessedServices: ["s1"] } } }),
      );
      const third = yield* stack.deploy(declare());
      expect(new Set([first.apiKeyId, second.apiKeyId, third.apiKeyId]).size).toBe(3);
      expect(third).not.toHaveProperty("access");
      expect(fake.bodies("user.createApiKey").at(-1)).not.toHaveProperty("access");
      expect([...fake.apiKeys.keys()]).toEqual([third.apiKeyId]);
    }),
  );

  test.provider("refuses it before v0.32.0, with nothing sent", (stack) =>
    Effect.gen(function* () {
      reset();
      expect(yield* deployFailure(stack.deploy(declare(readOnly)))).toMatchObject({
        _tag: "Dokploy.DokployReleaseRequired",
        feature: "ApiKey access",
        version: "v0.31.4",
      });
      expect(writes()).toEqual([]);
    }),
  );

  for (const [title, change] of [
    ["no access", (key: any) => (key.access = null)],
    ["no access field", (key: any) => delete key.access],
    [
      "another access",
      (key: any) => (key.access = { type: "custom", capabilities: OFF, resources: null }),
    ],
    ["one it cannot read", (key: any) => (key.access = { type: "all" })],
  ] as const) {
    test.provider(`deletes a key Dokploy stored with ${title}, and keeps no secret`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        once("user.createApiKey", (_body, _url, real) => {
          const reply = real();
          change([...fake.apiKeys.values()].at(-1)!);
          return reply;
        });
        const error = yield* deployFailure(stack.deploy(declare(readOnly)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ApiKeyAccessNotApplied",
          apiKeyIds: ["key-1"],
          deleted: true,
        });
        secretFree([error, error.message, yield* recorded(stack)]);
        expect(fake.apiKeys.size).toBe(0);
        // The next deploy makes a limited one.
        expect((yield* stack.deploy(declare(readOnly))).access).toEqual({ type: "readOnly" });
      }),
    );
  }

  test.provider("deletes a key whose access it could not read back", (stack) =>
    Effect.gen(function* () {
      upgraded();
      once("user.createApiKey", (_body, _url, real) => {
        const reply = real();
        once("user.get", () => failure("user.get", 400, "unavailable"));
        return reply;
      });
      const error = yield* deployFailure(stack.deploy(declare(readOnly)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApiKeyAccessNotApplied", deleted: true });
      secretFree([error, yield* recorded(stack)]);
      expect(fake.apiKeys.size).toBe(0);
    }),
  );

  test.provider("says so when it could not delete the key, and refuses while it exists", (stack) =>
    Effect.gen(function* () {
      upgraded();
      once("user.createApiKey", (_body, _url, real) => {
        const reply = real();
        fake.apiKeys.get("key-1")!.access = null;
        return reply;
      });
      fake.intercepts["user.deleteApiKey"] = () => lost;
      const error = yield* deployFailure(stack.deploy(declare(readOnly)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApiKeyAccessNotApplied", deleted: false });
      expect(error.message).toContain("delete key-1 in the dashboard");
      delete fake.intercepts["user.deleteApiKey"];
      const sent = writes();
      for (const failed of [
        yield* deployFailure(stack.deploy(declare(readOnly))),
        yield* destroyFailure(stack),
      ]) {
        expect(failed).toMatchObject({ _tag: "Dokploy.ApiKeyCreateLost", apiKeyIds: ["key-1"] });
      }
      expect(writes()).toEqual(sent);
      // The create was answered, so once its key is gone, another is made.
      fake.apiKeys.clear();
      expect((yield* stack.deploy(declare(readOnly))).access).toEqual({ type: "readOnly" });
    }),
  );

  /** Dokploy minted the key and stopped before it limited it. */
  const minted: Intercept = (_body, _url, real) => {
    real();
    [...fake.apiKeys.values()].at(-1)!.access = null;
    return lost;
  };

  for (const [title, answer] of [
    ["not limited", minted],
    ["limited", appliedThenLost],
  ] as const) {
    test.provider(`deletes the key of a lost create at once, ${title}`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        once("user.createApiKey", answer);
        expect(yield* deployFailure(stack.deploy(declare(readOnly)))).toMatchObject({
          _tag: "Dokploy.ApiKeyAccessNotApplied",
          apiKeyIds: ["key-1"],
          deleted: true,
        });
        expect(fake.apiKeys.size).toBe(0);
        const { name } = (yield* recorded(stack))!.attr;
        const key = yield* stack.deploy(declare(readOnly));
        expect(key.name).not.toBe(name);
        expect([...fake.apiKeys.keys()]).toEqual([key.apiKeyId]);
      }),
    );
  }

  /** A key of `name` made by someone else, or by a create Dokploy got to only now. */
  const insertKey = (id: string, name: string, access: unknown = null) =>
    fake.apiKeys.set(id, {
      id,
      name,
      prefix: null,
      enabled: true,
      expiresAt: null,
      createdAt: "2026-12-02T00:00:00.000Z",
      organizationId: SCOPE.organizationId,
      access,
    });

  test.provider("deletes neither key when another took the name during a lost create", (stack) =>
    Effect.gen(function* () {
      upgraded();
      once("user.createApiKey", (body, _url, real) => {
        real();
        insertKey("copy", (body as { name: string }).name);
        return lost;
      });
      expect(yield* deployFailure(stack.deploy(declare(readOnly)))).toMatchObject({
        _tag: "Dokploy.ApiKeyCreateLost",
        apiKeyIds: ["key-1", "copy"],
        unsettled: true,
      });
      expect(yield* deployFailure(stack.deploy(declare(readOnly)))).toMatchObject({
        _tag: "Dokploy.ApiKeyCreateLost",
        unsettled: true,
      });
      expect([...fake.apiKeys.keys()]).toEqual(["key-1", "copy"]);
      expect(writes()).toEqual(["user.createApiKey"]);
    }),
  );

  test.provider("names the way out of a protected lost create, which works", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const kept = declare(readOnly).pipe(RemovalPolicy.protect());
      once("user.createApiKey", () => lost);
      yield* deployFailure(stack.deploy(kept));
      // Neither the same declaration nor one without protect() gets further.
      for (const declared of [kept, declare(readOnly)]) {
        const error = yield* deployFailure(stack.deploy(declared));
        expect(error).toMatchObject({ _tag: "Dokploy.ApiKeyCreateLost", unsettled: true });
        expect(error.message).toContain("`alchemy state rm <stack>/<stage>/<resource>`");
      }
      // Alchemy refuses to delete the row, declared or not.
      expect((yield* deployFailure(stack.deploy(Effect.void))).message).toContain(
        "protected by RemovalPolicy.protect()",
      );
      // What `alchemy state rm` runs.
      yield* State.deleteState({ path: `${stack.name}/${stack.stage}/Key` });
      const key = yield* stack.deploy(kept);
      expect([...fake.apiKeys.keys()]).toEqual([key.apiKeyId]);
      expect(writes()).toEqual(["user.createApiKey", "user.createApiKey"]);
    }),
  );

  for (const [title, retry] of [
    ["the same access", readOnly],
    ["no access", {}],
  ] as const) {
    test.provider(
      `reports a key inserted late, and deletes nothing, retried with ${title}`,
      (stack) =>
        Effect.gen(function* () {
          upgraded();
          once("user.createApiKey", () => lost);
          const error = yield* deployFailure(stack.deploy(declare(readOnly)));
          expect(error).toMatchObject({
            _tag: "Dokploy.ApiKeyCreateLost",
            apiKeyIds: [],
            unsettled: true,
          });
          expect(error.message).toContain("remove the declaration and deploy");
          const { name } = (yield* recorded(stack))!.attr;

          // The create may still insert the key, so no other is made.
          expect(yield* deployFailure(stack.deploy(declare(retry)))).toMatchObject({
            _tag: "Dokploy.ApiKeyCreateLost",
            keyName: name,
            apiKeyIds: [],
          });
          insertKey("late", name);
          const found = yield* deployFailure(stack.deploy(declare(retry)));
          expect(found).toMatchObject({ _tag: "Dokploy.ApiKeyCreateLost", apiKeyIds: ["late"] });
          expect(found.message).toContain("Keys holding it: late.");
          expect(yield* destroyFailure(stack)).toMatchObject({
            _tag: "Dokploy.ApiKeyCreateLost",
            apiKeyIds: ["late"],
          });
          expect([...fake.apiKeys.keys()]).toEqual(["late"]);
          expect(writes()).toEqual(["user.createApiKey"]);

          // As the error says: delete it, deploy without the declaration, declare again.
          fake.apiKeys.clear();
          yield* stack.deploy(Effect.void);
          expect(yield* recorded(stack)).toBeUndefined();
          expect((yield* stack.deploy(declare(retry))).name).not.toBe(name);
        }),
    );
  }

  test.provider("sends nothing more after a replacement's create was lost", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const key = yield* stack.deploy(declare(readOnly));
      once("user.createApiKey", () => lost);
      yield* deployFailure(stack.deploy(declare({ ...readOnly, prefix: "a" })));
      const sent = writes();
      for (const props of [{ ...readOnly, prefix: "a" }, { prefix: "b" }, {}]) {
        expect(yield* deployFailure(stack.deploy(declare(props)))).toMatchObject({
          _tag: "Dokploy.ApiKeyCreateLost",
        });
      }
      expect(writes()).toEqual(sent);
      expect([...fake.apiKeys.keys()]).toEqual([key.apiKeyId]);
    }),
  );

  test.provider("makes a key on the next deploy after a refusal before the insert", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const unreachable: ApiKeyProps = {
        access: { type: "readOnly", resources: { accessedServices: ["other"] } },
      };
      expect(yield* deployFailure(stack.deploy(declare(unreachable)))).toMatchObject({
        _tag: "Dokploy.ApiKeyResourcesRefused",
      });
      const key = yield* stack.deploy(declare(readOnly));
      expect([...fake.apiKeys.keys()]).toEqual([key.apiKeyId]);
    }),
  );

  test.provider("never deletes another key that holds the name of its own", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const key = yield* stack.deploy(declare(readOnly));
      insertKey("theirs", key.name);
      expect((yield* stack.deploy(declare(readOnly))).apiKeyId).toBe(key.apiKeyId);
      const next = yield* stack.deploy(declare({ ...readOnly, prefix: "b" }));
      expect([...fake.apiKeys.keys()]).toEqual(["theirs", next.apiKeyId]);
      insertKey("theirs-too", next.name);
      yield* stack.destroy();
      expect([...fake.apiKeys.keys()]).toEqual(["theirs", "theirs-too"]);
    }),
  );

  test.provider("cleans up after a gateway's 403 that hid a minted key", (stack) =>
    Effect.gen(function* () {
      upgraded();
      once("user.createApiKey", (_body, _url, real) => {
        real();
        fake.apiKeys.get("key-1")!.access = null;
        return { status: 403, body: "<html>denied</html>" };
      });
      expect(yield* deployFailure(stack.deploy(declare(readOnly)))).toMatchObject({
        _tag: "Dokploy.ApiKeyAccessNotApplied",
        apiKeyIds: ["key-1"],
        deleted: true,
      });
      expect(fake.apiKeys.size).toBe(0);
    }),
  );

  const LISTS = ["accessedProjects", "accessedEnvironments", "accessedServices"] as const;
  for (const [title, access, growing] of [
    ["read-only", { type: "readOnly" }, []],
    ["custom, creating nothing", { type: "custom", capabilities: {} }, []],
    [
      "custom, creating projects",
      { type: "custom", capabilities: { canCreateProjects: true } },
      LISTS,
    ],
    [
      "custom, creating environments",
      { type: "custom", capabilities: { canCreateEnvironments: true } },
      ["accessedEnvironments"],
    ],
    [
      "custom, creating services",
      { type: "custom", capabilities: { canCreateServices: true } },
      ["accessedServices"],
    ],
    ["role", { type: "role", role: "deployer" }, LISTS],
  ] as ReadonlyArray<
    readonly [string, NonNullable<ApiKeyProps["access"]>, ReadonlyArray<string>]
  >) {
    test.provider(`lets grow only what the key can create: ${title}`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        fake.instance.roles = ["deployer"];
        const props = { access: { ...access, resources: { accessedProjects: ["p1"] } } };
        for (const list of LISTS) {
          const key = yield* stack.deploy(declare(props));
          fake.apiKeys.get(key.apiKeyId)!.access.resources[list].push("made-later");
          const next = yield* stack.deploy(declare(props));
          expect([list, next.apiKeyId === key.apiKeyId]).toEqual([list, growing.includes(list)]);
          yield* stack.destroy();
        }
      }),
    );
  }

  test.provider("refuses to resume a key that no longer holds its access", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const key = yield* stack.deploy(declare(readOnly));
      fake.intercepts["user.deleteApiKey"] = () => lost;
      yield* Effect.flip(stack.destroy());
      delete fake.intercepts["user.deleteApiKey"];
      fake.apiKeys.get(key.apiKeyId)!.access = null;
      expect(yield* deployFailure(stack.deploy(declare(readOnly)))).toMatchObject({
        _tag: "Dokploy.ApiKeyPropsChanged",
        apiKeyId: key.apiKeyId,
        fields: ["access"],
      });
    }),
  );

  const narrow: ApiKeyProps = {
    access: { type: "readOnly", resources: { accessedServices: ["s1"] } },
  };

  test.provider("refuses another access under retain(), and keeps other replacements", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const key = yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const error = yield* deployFailure(
        stack.deploy(declare(narrow).pipe(RemovalPolicy.retain())),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApiKeyUnsupported",
        reason: "retained",
        apiKeyId: key.apiKeyId,
      });
      expect(error.message).toContain("Deploy without retain()");
      expect(writes()).toEqual(["user.createApiKey"]);
      // Another prop replaces it as before, and the engine keeps the old key.
      const next = yield* stack.deploy(declare({ prefix: "ci" }).pipe(RemovalPolicy.retain()));
      expect([...fake.apiKeys.keys()]).toEqual([key.apiKeyId, next.apiKeyId]);
      // Without retain(), the change goes through and the old key goes.
      const limited = yield* stack.deploy(declare(narrow));
      expect([...fake.apiKeys.keys()]).toEqual([key.apiKeyId, limited.apiKeyId]);
    }),
  );

  test.provider("refuses under retain() a replacement an earlier run left pending", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const key = yield* stack.deploy(declare());
      // The new key is made, and the delete of the old one is lost.
      fake.intercepts["user.deleteApiKey"] = () => lost;
      yield* Effect.flip(stack.deploy(declare(narrow)));
      delete fake.intercepts["user.deleteApiKey"];
      expect(fake.apiKeys.size).toBe(2);
      expect(
        yield* deployFailure(stack.deploy(declare(narrow).pipe(RemovalPolicy.retain()))),
      ).toMatchObject({ reason: "retained", apiKeyId: key.apiKeyId });
      expect(fake.apiKeys.has(key.apiKeyId)).toBe(true);
      const limited = yield* stack.deploy(declare(narrow));
      expect([...fake.apiKeys.keys()]).toEqual([limited.apiKeyId]);
    }),
  );

  for (const [title, from, allowed] of [
    ["the same access", "s1", true],
    ["another access", "s2", false],
  ] as const) {
    test.provider(`compares under retain() an access that resolves to ${title}`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        // What the upstream answers is not known at plan while it changes.
        const chain = (source: string, prefix: string) =>
          Effect.gen(function* () {
            const { prefix: service } = yield* Upstream("Upstream", { prefix: source });
            const accessedServices = [Output.map(service, (id) => id.split("-")[0]!)];
            return yield* ApiKey("Key", {
              prefix,
              access: { type: "readOnly", resources: { accessedServices } },
            } as never).pipe(RemovalPolicy.retain());
          });
        const key = yield* stack.deploy(chain("s1-a", "a"));
        const next = stack.deploy(chain(`${from}-b`, "b"));
        if (allowed) {
          const { apiKeyId } = yield* next;
          expect([...fake.apiKeys.keys()]).toEqual([key.apiKeyId, apiKeyId]);
        } else {
          expect(yield* deployFailure(next)).toMatchObject({
            _tag: "Dokploy.ApiKeyUnsupported",
            reason: "retained",
            apiKeyId: key.apiKeyId,
          });
          expect(writes()).toEqual(["user.createApiKey"]);
        }
        expect(upstream.writes).toBe(2);
      }),
    );
  }

  for (const [title, access, expected] of [
    [
      "a role without a license",
      { type: "role", role: "deployer" },
      { _tag: "Dokploy.ApiKeyRoleRefused", role: "deployer" },
    ],
    [
      "a service the user cannot reach",
      { type: "readOnly", resources: { accessedServices: ["other"] } },
      { _tag: "Dokploy.ApiKeyResourcesRefused" },
    ],
  ] as const) {
    test.provider(`names Dokploy's refusal of ${title}`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        expect(yield* deployFailure(stack.deploy(declare({ access })))).toMatchObject(expected);
        expect(fake.apiKeys.size).toBe(0);
        yield* stack.destroy();
      }),
    );
  }

  for (const [field, access] of [
    ["access", "readOnly"],
    ["access", { type: "full" }],
    ["access", { type: "toString" }],
    ["access.role", { type: "role" }],
    ["access.role", { type: "readOnly", role: "deployer" }],
    ["access.capabilities", { type: "custom" }],
    ["access.capabilities.canDoAll", { type: "custom", capabilities: { canDoAll: true } }],
    [
      "access.capabilities.canCreateProjects",
      { type: "custom", capabilities: { canCreateProjects: "yes" } },
    ],
    ["access.resources.projects", { type: "readOnly", resources: { projects: ["p1"] } }],
    [
      "access.resources.accessedServices",
      { type: "readOnly", resources: { accessedServices: "s1" } },
    ],
  ] as const) {
    test.provider(`refuses ${JSON.stringify(access)}`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        expect(
          yield* deployFailure(stack.deploy(declare({ access: access as never }))),
        ).toMatchObject({ _tag: "Dokploy.ApiKeyInvalidProps", field });
        expect(writes()).toEqual([]);
      }),
    );
  }

  test.provider("fails clearly when the provider itself runs with a restricted key", (stack) =>
    Effect.gen(function* () {
      upgraded();
      fake.intercepts["user.get"] = () =>
        failure("user.get", 403, "This action requires an API key with full access");
      const error = yield* deployFailure(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ProviderKeyRestricted" });
      expect(error.message).toContain("API key with full access");
      expect(writes()).toEqual([]);
    }),
  );
});

describe("ApiKey replacement", () => {
  const changes: ReadonlyArray<[string, ApiKeyProps]> = [
    ["prefix", { prefix: "b" }],
    ["expiresInSeconds", { expiresInSeconds: 2 * 86_400 }],
    ["rateLimit", { rateLimit: { timeWindowMs: 1000, max: 5 } }],
    ["organizationId", { organizationId: "org-2" }],
  ];
  for (const [field, change] of changes) {
    test.provider(`replaces the key when its ${field} changes`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addOrganization("org-2");
        fake.addMember({
          id: "member-2",
          organizationId: "org-2",
          userId: SCOPE.userId,
          role: "member",
          email: SCOPE.email,
        });
        const first = yield* stack.deploy(declare({ prefix: "a" }));
        const second = yield* stack.deploy(declare({ prefix: "a", ...change }));
        expect(second.apiKeyId).not.toBe(first.apiKeyId);
        expect(second.name).not.toBe(first.name);
        expect([...fake.apiKeys.keys()]).toEqual([second.apiKeyId]);
        expect(writes()).toEqual(["user.createApiKey", "user.createApiKey", "user.deleteApiKey"]);
      }),
    );
  }

  test.provider("replaces a key deleted outside the stack", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare());
      fake.apiKeys.clear();
      const second = yield* stack.deploy(declare());
      expect(second.apiKeyId).not.toBe(first.apiKeyId);
      expect([...fake.apiKeys.keys()]).toEqual([second.apiKeyId]);
    }),
  );

  const withConsumer = (props: ApiKeyProps) =>
    Effect.gen(function* () {
      const key = yield* ApiKey("Key", props);
      yield* Consumer("Consumer", { key: key.key });
      return key;
    });

  test.provider("keeps the old key until its dependent takes the new one", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(withConsumer({ prefix: "a" }));
      consumer.failing = true;
      yield* deployFailure(stack.deploy(withConsumer({ prefix: "b" })));
      // The new key exists; the old one, which the dependent still holds, too.
      expect(fake.apiKeys.has(first.apiKeyId)).toBe(true);
      expect(fake.apiKeys.size).toBe(2);
      expect(fake.count("user.deleteApiKey")).toBe(0);

      consumer.failing = false;
      const second = yield* stack.deploy(withConsumer({ prefix: "b" }));
      expect(second.apiKeyId).not.toBe(first.apiKeyId);
      expect([...fake.apiKeys.keys()]).toEqual([second.apiKeyId]);
    }),
  );

  test.provider("refuses another user's key at plan when a prop is not known yet", (stack) =>
    Effect.gen(function* () {
      reset();
      const chain = (prefix: string) =>
        Effect.gen(function* () {
          const source = yield* Upstream("Upstream", { prefix });
          const key = yield* ApiKey("Key", { prefix: source.prefix });
          yield* Consumer("Consumer", { key: key.key });
          return key;
        });
      const key = yield* stack.deploy(chain("a"));
      actAsOtherUser();
      expect(yield* deployFailure(stack.deploy(chain("b")))).toMatchObject({
        _tag: "Dokploy.ApiKeyIssuerChanged",
        userId: SCOPE.userId,
      });
      // Refused at plan: not even the upstream was written.
      expect(upstream.writes).toBe(1);
      expect(consumer.writes).toBe(1);
      expect(writes()).toEqual(["user.createApiKey"]);
      expect(fake.apiKeys.has(key.apiKeyId)).toBe(true);
      delete fake.intercepts["user.get"];
    }),
  );

  test.provider("refuses another user's key when an interrupted replacement resumes", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(withConsumer({ prefix: "a" }));
      // The replacement stops before it records an attempt.
      fake.intercepts["organization.all"] = () =>
        failure("organization.all", 400, "alchemy-test failure");
      yield* deployFailure(stack.deploy(withConsumer({ prefix: "b" })));
      delete fake.intercepts["organization.all"];
      expect(yield* recorded(stack)).toMatchObject({ status: "replacing", attr: undefined });
      actAsOtherUser();
      expect(yield* deployFailure(stack.deploy(withConsumer({ prefix: "b" })))).toMatchObject({
        _tag: "Dokploy.ApiKeyIssuerChanged",
        userId: SCOPE.userId,
      });
      expect(consumer.writes).toBe(1);
      expect(writes()).toEqual(["user.createApiKey"]);
      expect(fake.apiKeys.has(key.apiKeyId)).toBe(true);
      delete fake.intercepts["user.get"];
    }),
  );
});

describe("ApiKey destroy", () => {
  test.provider("counts a key deleted outside the stack as deleted", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.apiKeys.clear();
      yield* stack.destroy();
      expect(writes()).toEqual(["user.createApiKey"]);
    }),
  );

  test.provider("deletes nothing whose name is no longer the one it was given", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(declare());
      fake.apiKeys.get(key.apiKeyId)!.name = "alchemy-test-renamed";
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ApiKeyIdentityChanged",
        apiKeyId: key.apiKeyId,
      });
      expect(fake.count("user.deleteApiKey")).toBe(0);
      fake.apiKeys.get(key.apiKeyId)!.name = key.name;
    }),
  );

  test.provider("fails when the key is still there after the delete", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(declare());
      once("user.deleteApiKey", () => ok(true));
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ApiKeyDeleteUnconfirmed",
        apiKeyId: key.apiKeyId,
      });
      yield* stack.destroy();
      expect(fake.apiKeys.size).toBe(0);
    }),
  );

  test.provider("refuses to delete the key the provider acts with, and keeps it", (stack) =>
    Effect.gen(function* () {
      reset();
      // The fake's own API key is `fake-key`.
      once("user.createApiKey", (_body, _url, real) => {
        const answer = real() as { body: Record<string, unknown> };
        return ok({ ...answer.body, key: "fake-key" });
      });
      const key = yield* stack.deploy(declare({ prefix: "a" }));
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ApiKeyIsCredential",
        apiKeyId: key.apiKeyId,
      });
      expect(fake.count("user.deleteApiKey")).toBe(0);
      expect((yield* recorded(stack))!.status).toBe("deleting");

      // The resumed key cannot take other props in place.
      const error = yield* deployFailure(stack.deploy(declare({ prefix: "b" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApiKeyPropsChanged",
        apiKeyId: key.apiKeyId,
        fields: ["prefix"],
      });
      // With the props it was made with, it is kept.
      const resumed = yield* stack.deploy(declare({ prefix: "a" }));
      expect(resumed.apiKeyId).toBe(key.apiKeyId);
      expect(writes()).toEqual(["user.createApiKey"]);

      // Gone while the destroy is unfinished: nothing is made in its place.
      expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.ApiKeyIsCredential" });
      fake.apiKeys.clear();
      const gone = yield* deployFailure(stack.deploy(declare({ prefix: "a" })));
      expect(gone).toMatchObject({ _tag: "Dokploy.ApiKeyGone", apiKeyId: key.apiKeyId });
      expect(gone.message).toContain(
        "Finish the destroy, or deploy once without its declaration, then declare it again.",
      );
      expect(writes()).toEqual(["user.createApiKey"]);
      // As the error says: once without the declaration, then a new key.
      yield* stack.deploy(Effect.void);
      expect(yield* recorded(stack)).toBeUndefined();
      const again = yield* stack.deploy(declare({ prefix: "a" }));
      expect(again.apiKeyId).not.toBe(key.apiKeyId);
      expect(writes()).toEqual(["user.createApiKey", "user.createApiKey"]);
    }),
  );

  test.provider("reads another user's key as unknown, never as deleted", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(declare());
      actAsOtherUser();
      expect(yield* deployFailure(stack.deploy(declare({ prefix: "b" })))).toMatchObject({
        _tag: "Dokploy.ApiKeyIssuerChanged",
        userId: SCOPE.userId,
      });
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ApiKeyIssuerChanged",
        userId: SCOPE.userId,
      });
      expect(fake.apiKeys.has(key.apiKeyId)).toBe(true);
      expect(writes()).toEqual(["user.createApiKey"]);
      delete fake.intercepts["user.get"];
    }),
  );
});

describe("ApiKey secrets", () => {
  test.provider("keeps the key out of attributes, errors, logs and spans", (stack) =>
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
      once("user.createApiKey", appliedThenLost);
      const lostError = yield* telemetry(deployFailure(stack.deploy(declare())));
      fake.apiKeys.clear();
      const created = yield* telemetry(stack.deploy(declare()));
      const replaced = yield* telemetry(stack.deploy(declare({ prefix: "b" })));
      yield* telemetry(stack.destroy());
      expect(Redacted.value(created.key)).toContain(KEY_CANARY);
      for (const text of [
        JSON.stringify(created),
        JSON.stringify(replaced),
        JSON.stringify(lostError),
        String(lostError.message),
        ...logged,
        ...traced.spans.map(exported),
      ]) {
        expect(text).not.toContain(KEY_CANARY);
      }
      expect(traced.spans.map((span) => span.name)).toContain("Dokploy.user.createApiKey");
    }),
  );
});

describe("ApiKey hooks", () => {
  const output: ApiKeyAttributes = {
    apiKeyId: "key-1",
    name: "alchemy-k-0123456789abcdef012345",
    organizationId: SCOPE.organizationId,
    userId: SCOPE.userId,
    prefix: null,
    start: null,
    expiresAt: null,
    key: Redacted.make(`${KEY_CANARY}-key-1`),
    target: stamp,
  };
  const args = {
    id: "Res",
    fqn: "Res",
    instanceId: "instance",
    olds: {} as never,
    news: {} as never,
    output: output as never,
    oldBindings: [],
    newBindings: [],
    bindings: [],
    session: undefined as never,
  };
  const run =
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

  it.effect("delete refuses the key the provider acts with, sent with surrounding spaces", () =>
    Effect.gen(function* () {
      reset();
      fake.apiKeys.set(output.apiKeyId, {
        id: output.apiKeyId,
        name: output.name,
        prefix: null,
        enabled: true,
        expiresAt: null,
        createdAt: "2026-12-02T00:00:00.000Z",
        organizationId: SCOPE.organizationId,
      });
      // `fetch` sends the padded credential as `fake-key`, the recorded key.
      const padded = credentials({
        url: "https://dokploy.test",
        apiKey: Redacted.make(" fake-key\t"),
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf("Dokploy.ApiKey"), (provider: any): Effect.Effect<unknown, any> =>
          provider.delete({ ...args, output: { ...output, key: Redacted.make("fake-key") } }),
        ).pipe(Effect.provide(padded), run()),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApiKeyIsCredential", apiKeyId: "key-1" });
      expect(fake.count("user.deleteApiKey")).toBe(0);
      expect(fake.apiKeys.has(output.apiKeyId)).toBe(true);
    }),
  );

  it.effect("lists nothing for nuke", () =>
    Effect.gen(function* () {
      reset();
      const listed = yield* Effect.flatMap(
        providerOf("Dokploy.ApiKey"),
        (provider: any): Effect.Effect<unknown> => provider.list(),
      ).pipe(run());
      expect(listed).toEqual([]);
    }),
  );
});
