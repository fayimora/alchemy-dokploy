import { describe, expect, it } from "@effect/vitest";
import { POLICY_KEY } from "alchemy/CapabilityGraph";
import * as Output from "alchemy/Output";
import { unpackEnvValue } from "alchemy/RuntimeContext";
import * as State from "alchemy/State";
import { Cause, Effect, Exit, Redacted } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  createServiceRuntimeContext,
  envKeyRefusal,
  ServiceEnvRefused,
  ServiceProgramRefused,
} from "../src/internal/ServiceHost.ts";

const context = () => createServiceRuntimeContext("Dokploy.Service")("Api");

/** The defect `effect` died with. */
const defectOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
  );

const fetch = Effect.succeed(HttpServerResponse.text("ok"));

/** The value `output` has once a deploy evaluates it. */
const evaluated = (output: unknown) =>
  Output.evaluate(output, {}).pipe(
    Effect.provideService(State.State, State.InMemoryService({}) as never),
  );

describe("envKeyRefusal", () => {
  it.each([
    ["PORT", "reserved"],
    ["host", "reserved"],
    ["NODE_OPTIONS", "reserved"],
    ["LD_PRELOAD", "reserved"],
    ["ALCHEMY_STAGE", "reserved"],
    ["dokploy_url", "reserved"],
    ["1X", "name"],
    ["A-B", "name"],
    ["", "name"],
    ["GREETING", undefined],
    ["_private", undefined],
  ] as const)("%s: %s", (key, refusal) => {
    expect(envKeyRefusal(key)).toBe(refusal);
  });
});

describe("the Service runtime context", () => {
  it.effect("writes a config read's value packed, and refuses a reserved key", () =>
    Effect.gen(function* () {
      const ctx = context();
      expect(yield* ctx.set("GREETING", Output.literal(Redacted.make("hi")))).toBe("GREETING");
      expect(Output.isOutput(ctx.env.GREETING)).toBe(true);
      const refused = yield* defectOf(ctx.set("PORT", Output.literal("1")));
      expect(refused).toBeInstanceOf(ServiceEnvRefused);
      expect(refused).toMatchObject({ key: "PORT", reason: "reserved" });
      expect(ctx.env.PORT).toBeUndefined();
    }),
  );

  it.effect("takes the tool permissions Alchemy captures, and no other key of its own", () =>
    Effect.gen(function* () {
      const ctx = context();
      const policy = JSON.stringify({ bindings: [], terms: { "Tool:Lookup": [] } });
      expect(yield* ctx.set(POLICY_KEY, Output.literal(policy))).toBe(POLICY_KEY);
      expect(unpackEnvValue((yield* evaluated(ctx.env[POLICY_KEY])) as string)).toBe(policy);
      const refused = yield* defectOf(ctx.set("ALCHEMY_STAGE", Output.literal("x")));
      expect(refused).toMatchObject({ key: "ALCHEMY_STAGE", reason: "reserved" });
    }),
  );

  it.effect("keeps a captured secret Redacted on the outside once evaluated", () =>
    Effect.gen(function* () {
      const ctx = context();
      yield* ctx.set("TOKEN", Output.literal(Redacted.make("canary-1")));
      yield* ctx.set("GREETING", Output.literal("hi"));
      const token = yield* evaluated(ctx.env.TOKEN);
      expect(Redacted.isRedacted(token)).toBe(true);
      expect(JSON.parse(Redacted.value(token as Redacted.Redacted<string>))).toEqual({
        _tag: "Redacted",
        value: "canary-1",
      });
      expect(yield* evaluated(ctx.env.GREETING)).toBe("hi");
    }),
  );

  it.effect("refuses a secret inside a captured value, naming only its key", () =>
    Effect.gen(function* () {
      const ctx = context();
      const nested = { user: "u", password: Redacted.make("canary-2") };
      const refused = yield* defectOf(ctx.set("DB", Output.literal(nested)));
      expect(refused).toMatchObject({
        _tag: "Dokploy.ServiceEnvRefused",
        key: "DB",
        reason: "nested-redacted",
      });
      expect(String(refused)).not.toContain("canary-2");
      expect(ctx.env.DB).toBeUndefined();
      // A value only known once evaluated is refused then.
      yield* ctx.set(
        "LATER",
        Output.literal([{ token: Redacted.make("canary-3") }]).pipe(Output.map((v) => v)),
      );
      const later = yield* defectOf(evaluated(ctx.env.LATER));
      expect(later).toMatchObject({ key: "LATER", reason: "nested-redacted" });
      // A secret inside a whole Redacted value is refused too, written or evaluated.
      const wrapped = Redacted.make({ password: Redacted.make("canary-4") });
      const outer = yield* defectOf(ctx.set("OUTER", Output.literal(wrapped)));
      expect(outer).toMatchObject({ key: "OUTER", reason: "nested-redacted" });
      expect(String(outer)).not.toContain("canary-4");
      yield* ctx.set("OUTER_LATER", Output.literal(wrapped).pipe(Output.map((v) => v)));
      const outerLater = yield* defectOf(evaluated(ctx.env.OUTER_LATER));
      expect(outerLater).toMatchObject({ key: "OUTER_LATER", reason: "nested-redacted" });
      // A whole Redacted value with nothing Redacted inside is still taken.
      expect(yield* ctx.set("WHOLE", Output.literal(Redacted.make({ a: 1 })))).toBe("WHOLE");
      expect(yield* ctx.set("SECRET", Output.literal(Redacted.make("canary-5")))).toBe("SECRET");
    }),
  );

  it.effect("takes a key twice only with the same value", () =>
    Effect.gen(function* () {
      const ctx = context();
      yield* ctx.set("TOKEN", Output.literal(Redacted.make("a")));
      expect(yield* ctx.set("TOKEN", Output.literal(Redacted.make("a")))).toBe("TOKEN");
      const changed = yield* defectOf(ctx.set("TOKEN", Output.literal(Redacted.make("b"))));
      expect(changed).toMatchObject({ _tag: "Dokploy.ServiceEnvRefused", reason: "duplicate" });
      // A redacted and a plain value are two values, even when equal.
      const mixed = yield* defectOf(ctx.set("TOKEN", Output.literal("a")));
      expect(mixed).toMatchObject({ reason: "duplicate" });
    }),
  );

  it.effect("serves one fetch handler, and nothing else", () =>
    Effect.gen(function* () {
      const handler = fetch as never;
      const rpc = yield* defectOf(
        context().serve(handler, { shape: { fetch, greet: Effect.void } } as never),
      );
      expect(rpc).toBeInstanceOf(ServiceProgramRefused);
      expect(rpc).toMatchObject({ reason: "rpc" });
      const none = yield* defectOf(context().serve(handler, { shape: {} } as never));
      expect(none).toMatchObject({ reason: "no-fetch" });
      const unserved = yield* defectOf(context().exports);
      expect(unserved).toMatchObject({ _tag: "Dokploy.ServiceProgramRefused", reason: "no-fetch" });
      const ctx = context();
      yield* ctx.serve(handler, { shape: { fetch } } as never);
      expect(Exit.isSuccess(yield* Effect.exit(ctx.exports))).toBe(true);
    }),
  );
});
