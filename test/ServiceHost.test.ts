import { describe, expect, it } from "@effect/vitest";
import * as Output from "alchemy/Output";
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
