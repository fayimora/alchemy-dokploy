import { createHash } from "node:crypto";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Exit, Layer, Logger, Redacted, References } from "effect";
import {
  AiProvider,
  AiProviderProvider,
  HIDDEN_URL,
  type AiProviderAttributes,
  type AiProviderProps,
} from "../src/AiProvider.ts";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import { fakeIntegrations, lost, type Intercept } from "./fakeIntegrations.ts";
import { failure } from "./fakeOrg.ts";
import { diffArgs, inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exported, recordingLogger, recordingTracer, telemetryDebug } from "./telemetry.ts";

// The AiProvider provider driven by the Alchemy engine, against a fake
// Dokploy that keeps AI providers in memory, leaves the key out of every
// read, and answers a create with no id, as Dokploy does.

const fake = fakeIntegrations();

const layer = (dokploy: { readonly layer: Layer.Layer<any> } = fake) =>
  Layer.effect(Providers, Provider.collection([AiProvider])).pipe(
    Layer.provide(AiProviderProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
  );

const { test } = Test.make({ providers: layer() as never });

/** In every key the props declare; never in attributes, errors, logs or spans. */
const CANARY = "alchemy-test-ai-canary-6e2f";

/** In a URL's password, refused before anything shows it. */
const URL_CANARY = "alchemy-test-url-canary-04bd";

const URL = "http://127.0.0.1:1/v1";
const OTHER_URL = "http://192.0.2.10:8080/v1";
const THIRD_URL = "http://192.0.2.10:8081/v1";

const key = (label = "key") => Redacted.make(`${label}-${CANARY}`);

/** What attributes record of a write that sent the key `label` to `origin`. */
const sentTo = (origin: string, label = "key") => ({
  origin,
  keyDigest: createHash("sha256").update(`${label}-${CANARY}`).digest("hex"),
});

const props = (change: Partial<AiProviderProps> = {}): AiProviderProps => ({
  apiUrl: URL,
  apiKey: key(),
  model: "alchemy-test-model",
  ...change,
});

const declare = (change: Partial<AiProviderProps> = {}) => AiProvider("Assistant", props(change));

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Assistant`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Assistant",
    })) as unknown as Row | undefined;
  });

const markerOf = (stack: ScratchStack, aiId = "ai-1") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: "Assistant" },
    "created",
    aiId,
  );

/** The writes the fake received, in order. */
const writes = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) => /^ai\.(create|update|delete|saveCustomProviders)$/.test(procedure));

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

/** The error the delete of `Assistant` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;
const attemptOf = (token: string) => `alchemy-create-attempt/v1/${token}`;

describe("AiProvider", () => {
  test.provider(
    "creates a disabled row named with its token, then writes the marker, the key and every field",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const assistant = yield* stack.deploy(declare());
        expect(writes()).toEqual(["ai.create", "ai.update"]);
        const [create] = fake.bodies("ai.create");
        expect(create.name).toMatch(TOKEN);
        expect(create).toMatchObject({
          apiUrl: URL,
          apiKey: `key-${CANARY}`,
          model: "alchemy-test-model",
          isEnabled: false,
        });
        expect(fake.bodies("ai.update")).toEqual([
          {
            aiId: "ai-1",
            name: markerOf(stack),
            apiUrl: URL,
            apiKey: `key-${CANARY}`,
            model: "alchemy-test-model",
            isEnabled: true,
          },
        ]);
        expect(assistant).toEqual({
          aiId: "ai-1",
          apiUrl: URL,
          model: "alchemy-test-model",
          enabled: true,
          target: stamp,
          markerValue: markerOf(stack),
          attempt: expect.any(String),
          keySentTo: [sentTo("http://127.0.0.1:1")],
        });
        expect(fake.ais.get("ai-1")).toMatchObject({ name: markerOf(stack), isEnabled: true });
      }),
  );

  test.provider("writes nothing for unchanged props, and sends the key with every write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare());
      expect(writes()).toEqual(["ai.create", "ai.update"]);
      yield* stack.deploy(declare({ model: "alchemy-test-other", enabled: false }));
      yield* stack.deploy(
        declare({ model: "alchemy-test-other", enabled: false, apiKey: key("new") }),
      );
      expect(
        fake.bodies("ai.update").map((body) => [body.model, body.isEnabled, body.apiKey]),
      ).toEqual([
        ["alchemy-test-model", true, `key-${CANARY}`],
        ["alchemy-test-other", false, `key-${CANARY}`],
        ["alchemy-test-other", false, `new-${CANARY}`],
      ]);
      expect(fake.ais.get("ai-1")).toMatchObject({ apiKey: `new-${CANARY}`, isEnabled: false });
    }),
  );

  test.provider("sends an empty key when none is declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const { apiKey: _, ...keyless } = props();
      yield* stack.deploy(AiProvider("Assistant", keyless));
      expect(fake.bodies("ai.update").map((body) => body.apiKey)).toEqual([""]);
    }),
  );

  test.provider("writes back a field changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.get("ai-1")!.model = "dashboard-model";
      yield* stack.deploy(declare());
      expect(writes()).toEqual(["ai.create", "ai.update", "ai.update"]);
      expect(fake.ais.get("ai-1")!.model).toBe("alchemy-test-model");
    }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("ai.update", (_body, _url, real) => {
        const reply = real();
        fake.ais.get("ai-1")!.model = "dashboard-model";
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ model: "alchemy-test-other" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.AiProviderWriteNotApplied",
        aiId: "ai-1",
        fields: ["model"],
      });
    }),
  );

  test.provider("makes a row removed outside the stack again", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.delete("ai-1");
      const assistant = yield* stack.deploy(declare());
      expect(assistant.aiId).toBe("ai-2");
    }),
  );

  test.provider("writes nothing to a row whose name changed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.get("ai-1")!.name = "theirs";
      const error = yield* Effect.flip(stack.deploy(declare({ model: "alchemy-test-other" })));
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderOwnershipChanged", aiId: "ai-1" });
      expect(writes()).toEqual(["ai.create", "ai.update"]);
    }),
  );
});

describe("AiProvider interruptions", () => {
  test.provider("keeps the token in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const atSend: Array<Row | undefined> = [];
      once(
        "ai.create",
        () =>
          Effect.map(recorded(stack), (row) => {
            atSend.push(row);
            return lost;
          }) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error._tag).toBe("Dokploy.AiProviderCreateUnconfirmed");
      const attr = (yield* recorded(stack))!.attr;
      expect(atSend).toEqual([expect.objectContaining({ attr })]);
      expect(attr).toMatchObject({ target: stamp, keySentTo: [sentTo("http://127.0.0.1:1")] });
      expect(attr.aiId).toBeUndefined();
      expect(attemptOf(attr.attempt)).toMatch(TOKEN);
      expect(fake.ais.size).toBe(0);
      const assistant = yield* stack.deploy(declare());
      expect(fake.bodies("ai.create").map((body) => body.name)).toEqual([
        attemptOf(attr.attempt),
        attemptOf(attr.attempt),
      ]);
      expect(assistant.aiId).toBe("ai-1");
    }),
  );

  test.provider("claims the disabled row a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("ai.create", appliedThenLost);
      once("ai.getAll", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.ais.get("ai-1")).toMatchObject({ isEnabled: false });
      const assistant = yield* stack.deploy(declare());
      expect(assistant.aiId).toBe("ai-1");
      expect(writes()).toEqual(["ai.create", "ai.update"]);
      expect(fake.ais.get("ai-1")!.name).toBe(markerOf(stack));
    }),
  );

  test.provider("records the claimed row before its marker replaces the token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("ai.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.ais.get("ai-1")!.name).toBe(markerOf(stack));
      expect((yield* recorded(stack))!.attr.aiId).toBe("ai-1");
      const assistant = yield* stack.deploy(declare());
      expect(assistant.aiId).toBe("ai-1");
      expect([...fake.ais.keys()]).toEqual(["ai-1"]);
    }),
  );

  test.provider("claims nothing when two rows hold its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("ai.create", (_body, _url, real) => {
        real();
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.AiProviderOwnershipAmbiguous",
        aiIds: ["ai-1", "ai-2"],
      });
      expect(writes()).toEqual(["ai.create"]);
    }),
  );

  test.provider("fails a create Dokploy refused, and keeps nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("ai.create", () => failure("ai.create", 400, "Please enter a valid URL"));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.ais.size).toBe(0);
    }),
  );

  test.provider("removes a late duplicate of its create", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      let late: (() => unknown) | undefined;
      once("ai.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.deploy(declare());
      late!();
      expect([...fake.ais.keys()]).toEqual(["ai-1", "ai-2"]);
      yield* stack.deploy(declare());
      expect([...fake.ais.keys()]).toEqual(["ai-1"]);
      expect(fake.bodies("ai.delete")).toEqual([{ aiId: "ai-2" }]);
    }),
  );

  test.provider("destroys the row a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("ai.create", appliedThenLost);
      once("ai.getAll", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.ais.size).toBe(1);
      yield* stack.destroy();
      expect(fake.ais.size).toBe(0);
    }),
  );
});

describe("AiProvider drift repair", () => {
  /** Drift detection or repair of `stack`, with the providers the deploys use. */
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

  test.provider("recreates nothing it cannot record, so a deploy makes one row", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.delete("ai-1");
      const error: any = yield* Effect.flip(drift(Drift.repair)(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.AiProviderRepairNeedsDeploy" });
      expect(writes()).toEqual(["ai.create", "ai.update"]);
      const assistant = yield* stack.deploy(declare());
      expect(assistant.aiId).toBe("ai-2");
    }),
  );

  test.provider("writes back drift with the key where state records it was sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.get("ai-1")!.model = "dashboard-model";
      yield* drift(Drift.repair)(stack);
      expect(writes()).toEqual(["ai.create", "ai.update", "ai.update"]);
      expect(fake.ais.get("ai-1")!.model).toBe("alchemy-test-model");
    }),
  );

  test.provider("shows a URL with a password saved in the dashboard as hidden", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.get("ai-1")!.apiUrl = `http://user:${URL_CANARY}@127.0.0.1:1/v1`;
      const result = yield* drift(Drift.detect)(stack);
      expect(JSON.stringify(result)).not.toContain(URL_CANARY);
      expect(JSON.stringify(result)).toContain(HIDDEN_URL);
    }),
  );
});

describe("AiProvider refusals before any write", () => {
  for (const [title, change, field] of [
    ["a URL with a password", { apiUrl: `http://user:${URL_CANARY}@127.0.0.1:1/v1` }, "apiUrl"],
    ["a URL with a query", { apiUrl: `http://127.0.0.1:1/v1?key=${URL_CANARY}` }, "apiUrl"],
    ["a key that is not Redacted", { apiKey: URL_CANARY as never }, "apiKey"],
  ] as const) {
    test.provider(
      `refuses ${title} at declaration while another prop waits, recording nothing`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const { logger, logged } = recordingLogger();
          const exit = yield* Effect.exit(
            stack.deploy(
              Effect.gen(function* () {
                const upstream = yield* AiProvider("Upstream", props());
                return yield* declare({ ...change, model: upstream.model as never });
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
          expect(error).toMatchObject({ _tag: "Dokploy.AiProviderInvalidProps", field });
          for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
            expect(text).not.toContain(URL_CANARY);
          }
          expect(yield* recorded(stack)).toBeUndefined();
          expect(writes()).toEqual([]);
        }),
    );
  }

  test.provider("refuses Dokploy's mask as the key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(declare({ apiKey: Redacted.make("********") })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderInvalidProps", field: "apiKey" });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses at plan a URL with a password on a provider it made", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.plan(declare({ apiUrl: `http://user:${URL_CANARY}@127.0.0.1:1/v1` })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderInvalidProps", field: "apiUrl" });
      expect(JSON.stringify(error) + String(error.message)).not.toContain(URL_CANARY);
      expect(writes()).toEqual(["ai.create", "ai.update"]);
    }),
  );

  test.provider("refuses to adopt an AI provider", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(AiProvider("Assistant", { ...props(), aiId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderUnsupported", reason: "adoption" });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a URL the organization's allowlist does not hold", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.allowlist.push({ name: "alchemy-test-other", apiUrl: OTHER_URL });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderUrlNotAllowed", apiUrl: URL });
      expect(writes()).toEqual([]);
      fake.allowlist.push({ name: "alchemy-test-allowed", apiUrl: `${URL}/` });
      const assistant = yield* stack.deploy(declare());
      expect(assistant.apiUrl).toBe(URL);
    }),
  );
});

describe("AiProvider key at a new URL", () => {
  test.provider("refuses another origin with the same key, and writes nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL })));
      expect(error).toMatchObject({
        _tag: "Dokploy.AiProviderCredentialAtNewUrl",
        fqn: "Assistant",
        from: "http://127.0.0.1:1",
        to: "http://192.0.2.10:8080",
      });
      expect(String(error.message)).not.toContain(CANARY);
      expect(writes()).toEqual(["ai.create", "ai.update"]);
      expect(fake.ais.get("ai-1")!.apiUrl).toBe(URL);
    }),
  );

  test.provider("moves with a new key, the reuse switch, or within the same origin", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare({ apiUrl: `${URL}/beta` }));
      yield* stack.deploy(declare({ apiUrl: OTHER_URL, apiKey: key("other") }));
      yield* stack.deploy(
        declare({ apiUrl: URL, apiKey: key("other"), reuseCredentialAtNewUrl: true }),
      );
      expect(fake.bodies("ai.update").map((body) => [body.apiUrl, body.apiKey])).toEqual([
        [URL, `key-${CANARY}`],
        [`${URL}/beta`, `key-${CANARY}`],
        [OTHER_URL, `other-${CANARY}`],
        [URL, `other-${CANARY}`],
      ]);
    }),
  );

  test.provider("moves an empty key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare({ apiKey: Redacted.make("") }));
      yield* stack.deploy(declare({ apiKey: Redacted.make(""), apiUrl: OTHER_URL }));
      expect(fake.ais.get("ai-1")!.apiUrl).toBe(OTHER_URL);
    }),
  );

  test.provider("compares a resumed destroy with the props it last applied", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("ai.delete", () => failure("ai.delete", 500, "Internal error"));
      expect((yield* destroyFailure(stack))._tag).toBe("Dokploy.RequestFailed");
      expect((yield* recorded(stack))!.status).toBe("deleting");
      const resumed = yield* stack.deploy(declare({ apiUrl: OTHER_URL, apiKey: key("other") }));
      expect(resumed.aiId).toBe("ai-1");
      expect(fake.ais.get("ai-1")).toMatchObject({
        apiUrl: OTHER_URL,
        apiKey: `other-${CANARY}`,
      });
    }),
  );

  test.provider(
    "compares a resumed destroy with where the key was sent, not with props never applied",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        // Stops after the engine records the new props, before the provider
        // records anything.
        fake.intercepts["ai.getCustomProviders"] = () =>
          failure("ai.getCustomProviders", 400, "Bad request");
        expect((yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL }))))._tag).toBe(
          "Dokploy.RequestFailed",
        );
        delete fake.intercepts["ai.getCustomProviders"];
        once("ai.delete", () => failure("ai.delete", 500, "Internal error"));
        yield* destroyFailure(stack);
        expect(yield* recorded(stack)).toMatchObject({
          status: "deleting",
          props: { apiUrl: OTHER_URL },
        });
        const error = yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL })));
        expect(error).toMatchObject({
          _tag: "Dokploy.AiProviderCredentialAtNewUrl",
          from: "http://127.0.0.1:1",
          to: "http://192.0.2.10:8080",
        });
        expect(writes()).toEqual(["ai.create", "ai.update", "ai.delete"]);
        expect(fake.ais.get("ai-1")!.apiUrl).toBe(URL);
      }),
  );

  test.provider("counts a key sent by a write whose answer was lost as sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("ai.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL, apiKey: key("other") })));
      expect(fake.ais.get("ai-1")).toMatchObject({ apiUrl: OTHER_URL, apiKey: `other-${CANARY}` });
      const error = yield* Effect.flip(
        stack.deploy(declare({ apiUrl: THIRD_URL, apiKey: key("other") })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.AiProviderCredentialAtNewUrl",
        from: "http://192.0.2.10:8080",
        to: "http://192.0.2.10:8081",
      });
      expect(fake.ais.get("ai-1")!.apiUrl).toBe(OTHER_URL);
      const moved = yield* stack.deploy(declare({ apiUrl: OTHER_URL, apiKey: key("other") }));
      expect(moved.keySentTo).toEqual([sentTo("http://192.0.2.10:8080", "other")]);
    }),
  );

  test.provider("refuses to replace a removed row at another origin with the same key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.delete("ai-1");
      const error = yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL })));
      expect(error).toMatchObject({
        _tag: "Dokploy.AiProviderCredentialAtNewUrl",
        from: "http://127.0.0.1:1",
        to: "http://192.0.2.10:8080",
      });
      expect(writes()).toEqual(["ai.create", "ai.update"]);
      const replaced = yield* stack.deploy(declare({ apiUrl: OTHER_URL, apiKey: key("other") }));
      expect(replaced).toMatchObject({ aiId: "ai-2", apiUrl: OTHER_URL });
    }),
  );

  test.provider(
    "refuses to replace a removed row with the same key at a URL known only at apply",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.ais.delete("ai-1");
        const error = yield* Effect.flip(
          stack.deploy(
            Effect.gen(function* () {
              const upstream = yield* AiProvider("Upstream", props({ apiUrl: OTHER_URL }));
              return yield* declare({ apiUrl: upstream.apiUrl as never });
            }),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.AiProviderCredentialAtNewUrl",
          to: "http://192.0.2.10:8080",
        });
        // The first create is the replaced row's, the second Upstream's.
        expect(fake.bodies("ai.create").map((body) => body.apiUrl)).toEqual([URL, OTHER_URL]);
      }),
  );

  test.provider(
    "refuses the same replacement after a destroy that stopped once the removed row was drained",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.ais.delete("ai-1");
        const refused = yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL })));
        expect(refused._tag).toBe("Dokploy.AiProviderCredentialAtNewUrl");
        // The destroy stops after it drains the removed generation, before
        // it drops the replacement's row.
        const state = yield* yield* State.State;
        const drop = state.delete;
        state.delete = () => Effect.die("stopped");
        yield* Effect.flip(stack.destroy()).pipe(
          Effect.ensuring(Effect.sync(() => (state.delete = drop))),
        );
        const row = (yield* recorded(stack))!;
        expect(row.status).toBe("deleting");
        expect((row as any).old).toBeUndefined();
        const error = yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL })));
        expect(error).toMatchObject({
          _tag: "Dokploy.AiProviderCredentialAtNewUrl",
          from: "http://127.0.0.1:1",
          to: "http://192.0.2.10:8080",
        });
        expect(writes()).toEqual(["ai.create", "ai.update"]);
      }),
  );

  test.provider("asks to finish a resumed destroy whose row is gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("ai.delete", () => failure("ai.delete", 500, "Internal error"));
      yield* destroyFailure(stack);
      fake.ais.delete("ai-1");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.DestroyUnfinished", id: "ai-1" });
      expect(fake.ais.size).toBe(0);
    }),
  );

  test.provider("refuses a resumed destroy that moves the same key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("ai.delete", () => failure("ai.delete", 500, "Internal error"));
      yield* destroyFailure(stack);
      const error = yield* Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL })));
      expect(error._tag).toBe("Dokploy.AiProviderCredentialAtNewUrl");
      expect(fake.ais.get("ai-1")!.apiUrl).toBe(URL);
      const resumed = yield* stack.deploy(declare());
      expect(resumed.aiId).toBe("ai-1");
    }),
  );
});

describe("AiProvider admission", () => {
  const member = fakeIntegrations({ "user.get": ok({ organizationId: "org-1", role: "member" }) });
  const { test: memberTest } = Test.make({ providers: layer(member) as never });

  memberTest.provider("refuses a member's API key before any write", (stack) =>
    Effect.gen(function* () {
      member.reset();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderUnsupported", reason: "role" });
      expect(member.sent.filter((call) => call.procedure.startsWith("ai."))).toEqual([]);
    }),
  );

  const cloud = fakeIntegrations({ "settings.isCloud": ok(true) });
  const { test: cloudTest } = Test.make({ providers: layer(cloud) as never });

  cloudTest.provider("refuses Dokploy Cloud before any write", (stack) =>
    Effect.gen(function* () {
      cloud.reset();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderUnsupported", reason: "cloud" });
      expect(cloud.sent.filter((call) => call.procedure.startsWith("ai."))).toEqual([]);
    }),
  );
});

describe("AiProvider destroy", () => {
  test.provider("removes nothing whose name is not this resource's marker", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.get("ai-1")!.name = "theirs";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderOwnershipChanged", aiId: "ai-1" });
      expect(fake.ais.has("ai-1")).toBe(true);
      fake.ais.get("ai-1")!.name = markerOf(stack);
      yield* stack.destroy();
      expect(fake.ais.size).toBe(0);
    }),
  );

  test.provider("fails when the row is still listed after the delete", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("ai.delete", () => ok(true));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderDeleteUnconfirmed", aiId: "ai-1" });
      yield* stack.destroy();
    }),
  );

  test.provider("deletes nothing while the list still shows a row reported gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("ai.one", () => failure("ai.one", 404, "AI settings not found"));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.AbsenceNotConfirmed", id: "ai-1" });
      expect(fake.ais.has("ai-1")).toBe(true);
      yield* stack.destroy();
    }),
  );

  test.provider("counts a row removed outside the stack as deleted", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.ais.delete("ai-1");
      yield* stack.destroy();
      expect(writes()).toEqual(["ai.create", "ai.update"]);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );
});

describe("AiProvider secrets", () => {
  test.provider("keeps the key out of attributes, checkpoints, errors, logs and spans", (stack) =>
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
      once("ai.create", () => lost);
      const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
      const checkpoint = (yield* recorded(stack))!.attr;
      const assistant = yield* telemetry(stack.deploy(declare()));
      once("ai.update", (body) =>
        failure(
          "ai.update",
          500,
          `Failed query: insert into "ai"\nparams: ${body.aiId},${body.apiKey}`,
        ),
      );
      const refused = yield* telemetry(Effect.flip(stack.deploy(declare({ apiKey: key("x") }))));
      expect(refused._tag).toBe("Dokploy.RequestFailed");
      const moved = yield* telemetry(Effect.flip(stack.deploy(declare({ apiUrl: OTHER_URL }))));
      expect(moved._tag).toBe("Dokploy.AiProviderCredentialAtNewUrl");
      yield* telemetry(stack.destroy());
      for (const text of [
        JSON.stringify(State.encodeState(assistant)),
        JSON.stringify(State.encodeState(checkpoint)),
        ...[lostError, refused, moved].flatMap((error) => [
          JSON.stringify(error),
          String(error.message),
        ]),
        ...logged,
        ...traced.spans.map(exported),
      ]) {
        expect(text).not.toContain(CANARY);
      }
      expect(traced.spans.map((span) => span.name)).toContain("Dokploy.ai.one");
    }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: refusals in one hook, a row gone since the plan, and the nuke
// listing.

const hooks = providerOf<AiProvider>("Dokploy.AiProvider");

/** Run a hook as the engine runs it, against the fake, with `rows` in state. */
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

const output: AiProviderAttributes = {
  aiId: "ai-1",
  apiUrl: URL,
  model: "alchemy-test-model",
  enabled: true,
  target: stamp,
  markerValue: "alchemy-test-marker",
  keySentTo: [sentTo("http://127.0.0.1:1")],
};

const unsafe = props({ apiUrl: `http://user:${URL_CANARY}@127.0.0.1:1/v1` });

/** A state row of `resourceType` at `Res`, recording an interrupted create. */
const attemptRow = (resourceType: string) => ({
  status: "creating",
  fqn: "Res",
  logicalId: "Res",
  instanceId: "instance",
  namespace: undefined,
  resourceType,
  props: {},
  attr: undefined,
  providerVersion: 0,
  bindings: [],
  downstream: [],
});

describe("AiProvider hooks", () => {
  it.effect("refuses a URL with a password in diff and in the read of a fresh declaration", () =>
    Effect.gen(function* () {
      fake.reset();
      const inDiff = yield* Effect.flatMap(hooks, (provider) =>
        provider.diff!(diffArgs(output, unsafe)),
      ).pipe(provide(), Effect.flip);
      const inRead = yield* Effect.flatMap(hooks, (provider) =>
        provider.read!({ ...diffArgs(undefined, unsafe), output: undefined }),
      ).pipe(provide(), Effect.flip);
      for (const error of [inDiff, inRead]) {
        expect(error).toMatchObject({ _tag: "Dokploy.AiProviderInvalidProps", field: "apiUrl" });
      }
      expect(fake.sent.filter((call) => call.procedure.startsWith("ai."))).toEqual([]);
    }),
  );

  it.effect("refuses a declaration that claims a former logical id in every hook", () =>
    Effect.gen(function* () {
      fake.reset();
      const renamed = { Res: { FormerFqns: ["Old"] } };
      const errors = yield* Effect.flatMap(hooks, (provider) =>
        Effect.all(
          [
            provider.diff!(diffArgs(output, props())) as Effect.Effect<unknown, unknown>,
            provider.read!({ ...diffArgs(undefined, props()), output: undefined }),
            provider.reconcile({
              ...diffArgs(output, props()),
              bindings: [],
              session: undefined as never,
            }),
          ].map((hook) => Effect.flip(hook)),
        ),
      ).pipe(provide({}, renamed));
      for (const error of errors) {
        expect(error).toMatchObject({
          _tag: "Dokploy.AiProviderRenameUnsupported",
          fqn: "Res",
          formerFqns: ["Old"],
        });
      }
      expect(fake.sent).toEqual([]);
    }),
  );

  it.effect("refuses a state row of another resource type in every hook", () =>
    Effect.gen(function* () {
      fake.reset();
      const errors = yield* Effect.flatMap(hooks, (provider) =>
        Effect.all(
          [
            provider.diff!(diffArgs(output, props())) as Effect.Effect<unknown, unknown>,
            provider.read!({ ...diffArgs(undefined, props()), output: undefined }),
            provider.reconcile({
              ...diffArgs(output, props()),
              bindings: [],
              session: undefined as never,
            }),
            provider.delete({
              ...diffArgs(output, props()),
              bindings: [],
              session: undefined as never,
            } as never),
          ].map((hook) => Effect.flip(hook)),
        ),
      ).pipe(provide({ Res: attemptRow("Dokploy.Notification") }));
      for (const error of errors) {
        expect(error).toMatchObject({
          _tag: "Dokploy.AiProviderTypeChanged",
          fqn: "Res",
          recordedType: "Dokploy.Notification",
        });
      }
      expect(fake.sent).toEqual([]);
    }),
  );

  it.effect("fails a write to a row gone since the plan as gone", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flatMap(hooks, (provider) =>
        provider.reconcile({
          ...diffArgs({ ...output, aiId: "gone" }, props()),
          bindings: [],
          session: undefined as never,
        }),
      ).pipe(provide(), Effect.flip);
      expect(error).toMatchObject({
        _tag: "Dokploy.ObjectGone",
        object: "ai-provider",
        id: "gone",
      });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("sends a key only where state records it when state cannot record the write", () =>
    Effect.gen(function* () {
      fake.reset();
      for (const change of [
        { apiKey: key("other") },
        { apiUrl: OTHER_URL, reuseCredentialAtNewUrl: true },
      ]) {
        const error = yield* Effect.flatMap(hooks, (provider) =>
          provider.reconcile({
            ...diffArgs(output, props(change)),
            bindings: [],
            session: undefined as never,
          }),
        ).pipe(provide(), Effect.flip);
        expect(error).toMatchObject({ _tag: "Dokploy.AiProviderKeyUnrecorded", fqn: "Res" });
      }
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("asks Dokploy once per plan whether a row exists", () =>
    Effect.gen(function* () {
      fake.reset();
      const plans = yield* Effect.flatMap(hooks, (provider) =>
        Effect.all([
          provider.diff!(diffArgs({ ...output, aiId: "gone" }, props())),
          provider.diff!(diffArgs({ ...output, aiId: "gone" }, props())),
        ]),
      ).pipe(provide());
      expect(plans).toEqual([{ action: "replace" }, { action: "replace" }]);
      expect(fake.count("ai.one")).toBe(1);
      expect(fake.count("ai.getAll")).toBe(1);
    }),
  );

  it.effect("lists only rows a stack created, for the nuke origin, and nukes only those", () =>
    Effect.gen(function* () {
      fake.reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Assistant" };
      const row = (aiId: string, name: string) =>
        fake.ais.set(aiId, {
          aiId,
          name,
          apiUrl: URL,
          apiKey: `stored-${CANARY}`,
          model: "alchemy-test-model",
          isEnabled: true,
          organizationId: "org-1",
        });
      row("mine", workloadMarker(owner, "created", "mine"));
      row("copy", workloadMarker(owner, "created", "mine"));
      row("plain", "alchemy-test-plain");
      row("adopted", workloadMarker(owner, "adopted", "adopted"));
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      expect((yield* Effect.flip(listing.pipe(provide())))._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed: Array<AiProviderAttributes> = yield* listing.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide(),
      );
      expect(listed).toEqual([
        {
          aiId: "mine",
          apiUrl: URL,
          model: "alchemy-test-model",
          enabled: true,
          target: stamp,
          markerValue: workloadMarker(owner, "created", "mine"),
        },
      ]);
      expect(JSON.stringify(listed)).not.toContain(CANARY);
      const nuke = (attributes: AiProviderAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Assistant",
            fqn: "Assistant",
            instanceId: "i",
            olds: {} as never,
            output: attributes,
            session: {} as never,
            bindings: [],
            force: true,
          } as never),
        ).pipe(provide());
      expect(yield* Effect.flip(nuke({ ...listed[0]!, aiId: "copy" }))).toMatchObject({
        _tag: "Dokploy.AiProviderOwnershipChanged",
      });
      yield* nuke(listed[0]!);
      expect([...fake.ais.keys()].toSorted()).toEqual(["adopted", "copy", "plain"]);
    }),
  );
});
