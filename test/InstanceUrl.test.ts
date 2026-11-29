import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { parseInstanceUrl, validateCredentials } from "../src/internal/InstanceUrl.ts";

describe("parseInstanceUrl", () => {
  it("reduces a URL to its origin", () => {
    expect(parseInstanceUrl("https://Dokploy.Example.com/")).toEqual({
      ok: true,
      origin: "https://dokploy.example.com",
    });
    expect(parseInstanceUrl(" http://127.0.0.1:13000 ")).toEqual({
      ok: true,
      origin: "http://127.0.0.1:13000",
    });
    expect(parseInstanceUrl("https://dokploy.example.com:443")).toEqual({
      ok: true,
      origin: "https://dokploy.example.com",
    });
  });

  it.each([
    ["", "is empty"],
    ["   ", "is empty"],
    ["dokploy.example.com", "is not a URL"],
    ["ftp://dokploy.example.com", "must use http or https"],
    ["https://user:pass@dokploy.example.com", "must not contain a user name or password"],
    ["https://dokploy.example.com/?a=1", "must not have a query or fragment"],
    ["https://dokploy.example.com/#top", "must not have a query or fragment"],
    ["https://dokploy.example.com/api", "must not end in /api, the SDK adds it"],
    ["https://dokploy.example.com/api/", "must not end in /api, the SDK adds it"],
    ["https://example.com/dokploy", "must be the instance origin, with no path"],
  ])("refuses %j", (raw, reason) => {
    expect(parseInstanceUrl(raw)).toEqual({ ok: false, reason });
  });
});

describe("validateCredentials", () => {
  it.effect("returns the canonical origin and keeps the key redacted", () =>
    Effect.gen(function* () {
      const config = yield* validateCredentials({
        url: "https://dokploy.example.com/",
        apiKey: Redacted.make("key"),
      });
      expect(config.url).toBe("https://dokploy.example.com");
      expect(Redacted.isRedacted(config.apiKey)).toBe(true);
    }),
  );

  it.effect("names the variable of an empty URL", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        validateCredentials({ url: "", apiKey: Redacted.make("key") }),
      );
      expect(error._tag).toBe("Dokploy.InvalidCredentials");
      expect(error.variable).toBe("DOKPLOY_URL");
      expect(error.message).toBe("DOKPLOY_URL is empty.");
    }),
  );

  it.effect("names the variable of an empty key without the value", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        validateCredentials({ url: "https://dokploy.example.com", apiKey: Redacted.make("  ") }),
      );
      expect(error.variable).toBe("DOKPLOY_API_KEY");
      expect(error.message).toBe("DOKPLOY_API_KEY is empty.");
    }),
  );

  it.effect("does not echo a bad URL", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        validateCredentials({
          url: "https://user:s3cret@dokploy.example.com",
          apiKey: Redacted.make("key"),
        }),
      );
      expect(error.message).not.toContain("s3cret");
    }),
  );
});
