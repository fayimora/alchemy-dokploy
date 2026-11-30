import { describe, expect, it } from "@effect/vitest";
import { parse } from "dotenv";
import { Effect, Redacted } from "effect";
import {
  envChange,
  envKeys,
  envRevision,
  prepareEnv,
  sameEnv,
  swarmEnv,
  serializeEnv,
  type EnvMap,
} from "../src/internal/Env.ts";

// `dotenv` is pinned to 16.4.5, the version Dokploy v0.31.4 parses env with.
const roundTrip = (env: EnvMap) =>
  Effect.map(serializeEnv(env), (serialized) => parse(Redacted.value(serialized)));

const plain = (env: EnvMap) =>
  Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );

describe("serializeEnv", () => {
  it.effect.each([
    ["plain words", { A: "hello" }],
    ["spaces inside and around", { A: "  two  words  " }],
    ["a hash", { A: "before # after", B: "#start" }],
    ["single quotes", { A: "it's" }],
    ["double quotes", { A: 'say "hi"' }],
    ["both quote kinds", { A: `it's "quoted"` }],
    ["all three quote kinds", { A: 'it\'s `a` "b"' }],
    ["an equals sign", { A: "a=b=c", B: "=" }],
    ["newlines", { A: "line one\nline two\n", B: "\n" }],
    ["a carriage return", { A: "a\rb", B: "it's `x`\r\n" }],
    ["an empty value", { A: "" }],
    ["a project reference", { A: "${{project.DATABASE_URL}}", B: "x-${{environment.B}}-y" }],
    ["dollar signs", { A: "$HOME ${HOME} $$" }],
    ["backslashes", { A: "C:\\path\\to", B: "end\\", C: "\\n literal", D: "it's \\" }],
    ["lines that look like assignments", { A: "B=wrong\nexport C=wrong" }],
    ["unicode", { A: "héllo wörld ✓" }],
    ["a redacted value", { A: Redacted.make("s3cr3t # value") }],
  ] as const)("reads back %s exactly", ([, env]) =>
    Effect.gen(function* () {
      expect(yield* roundTrip(env)).toEqual(plain(env));
    }),
  );

  it.effect("reads back many keys at once", () =>
    Effect.gen(function* () {
      const env = {
        Z_LAST: "z",
        A_FIRST: "it's",
        MIDDLE: 'a "b"\nc',
        EMPTY: "",
        REF: "${{project.Z_LAST}}",
      };
      expect(yield* roundTrip(env)).toEqual(env);
    }),
  );

  it.effect("reads back generated values", () =>
    Effect.gen(function* () {
      const alphabet = ["a", " ", "#", "'", '"', "`", "=", "\n", "\\", "$", "{", "}", "x", "\t"];
      let seed = 7;
      const next = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed;
      };
      for (let round = 0; round < 500; round++) {
        const length = next() % 12;
        const value = Array.from({ length }, () => alphabet[next() % alphabet.length]).join("");
        const result = yield* Effect.result(roundTrip({ KEY: value }));
        if (result._tag === "Success") {
          expect(result.success).toEqual({ KEY: value });
        } else {
          expect(result.failure._tag).toBe("Dokploy.UnrepresentableEnvValue");
        }
      }
    }),
  );

  it.effect("refuses values whose lines run together, naming a key", () =>
    Effect.gen(function* () {
      // Each value quotes cleanly on its own. Joined, the closing quote of
      // `A` reads as escaped, its quote runs into the next line, and Dokploy
      // would find a key `C` that the map does not have.
      const error = yield* Effect.flip(serializeEnv({ A: "end\\", B: "\nC=one\n" }));
      expect(error).toMatchObject({ _tag: "Dokploy.UnrepresentableEnvValue", key: "A" });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("one");
      const fine = { A: "end\\", B: "two", C: 'say "hi" \\', D: "x" };
      expect(yield* roundTrip(fine)).toEqual(fine);
    }),
  );

  it.effect("reads back generated maps of several keys, or names one of them", () =>
    Effect.gen(function* () {
      const alphabet = ["a", " ", "#", "'", '"', "`", "=", "\n", "\\", "$", "\r", "x", "B"];
      let seed = 11;
      const next = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed;
      };
      const value = () =>
        Array.from({ length: next() % 8 }, () => alphabet[next() % alphabet.length]).join("");
      for (let round = 0; round < 2000; round++) {
        const env = Object.fromEntries(
          Array.from({ length: 2 + (next() % 4) }, (_, index) => [`K${index}`, value()]),
        );
        const result = yield* Effect.result(roundTrip(env));
        if (result._tag === "Success") {
          expect(result.success).toEqual(env);
        } else {
          expect(result.failure._tag).toBe("Dokploy.UnrepresentableEnvValue");
          expect(Object.keys(env)).toContain(result.failure.key);
        }
      }
    }),
  );

  it.effect("sorts keys", () =>
    Effect.gen(function* () {
      const serialized = yield* serializeEnv({ B: "2", A: "1", C: "3" });
      expect(Redacted.value(serialized)).toBe("A='1'\nB='2'\nC='3'");
    }),
  );

  it.effect("returns the string redacted", () =>
    Effect.gen(function* () {
      const serialized = yield* serializeEnv({ SECRET: "hunter2" });
      expect(Redacted.isRedacted(serialized)).toBe(true);
      expect(String(serialized)).not.toContain("hunter2");
    }),
  );

  it.effect.each(["1ABC", "A-B", "A.B", "", "A B", "ÄB", "A=B"])("rejects the key %j", (key) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(serializeEnv({ [key]: "value" }));
      expect(error).toMatchObject({ _tag: "Dokploy.InvalidEnvKey", key });
    }),
  );

  it.effect("rejects a value it cannot store unchanged, naming only the key", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(serializeEnv({ TOKEN: 'it\'s `x` "y" # secret-value' }));
      expect(error).toMatchObject({ _tag: "Dokploy.UnrepresentableEnvValue", key: "TOKEN" });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("secret-value");
    }),
  );
});

describe("envKeys", () => {
  it.each([
    ["", []],
    ["A=1\nB=2", ["A", "B"]],
    ["# comment\nexport A=1\n\nB = spaced # trailing", ["A", "B"]],
    ["A='multi\nC=not-a-key'\nD=\"x\"", ["A", "D"]],
    ["dotted.key=1\ndashed-key=2\nB: colon", ["B", "dashed-key", "dotted.key"]],
    ["A=1\r\nB=2\rC=3", ["A", "B", "C"]],
    ["A=1\nA=2", ["A"]],
    ["not a line\n=novalue\nOK=", ["OK"]],
  ] as const)("finds the keys Dokploy's parser finds in %j", (text, keys) => {
    const found = envKeys(Redacted.make(text));
    expect(found).toEqual(keys);
    expect(found).toEqual(Object.keys(parse(text)).toSorted());
  });
});

describe("sameEnv", () => {
  it("compares the values Dokploy's parser reads, however they are quoted", () => {
    const live = Redacted.make("A=1\nB='two words'");
    expect(sameEnv(live, { A: "1", B: Redacted.make("two words") })).toBe(true);
    expect(sameEnv(live, { A: "1", B: "other" })).toBe(false);
    expect(sameEnv(live, { A: "1" })).toBe(false);
    expect(sameEnv(Redacted.make(""), {})).toBe(true);
  });
});

describe("swarmEnv", () => {
  it("lists the variables as Dokploy hands them to Swarm, sorted", () => {
    const text = Effect.runSync(serializeEnv({ B: "two words", A: "x=1" }));
    expect(Redacted.value(swarmEnv(text))).toEqual(["A=x=1", "B=two words"]);
  });
});

describe("envRevision", () => {
  it("changes with the env and never contains it", () => {
    const one = envRevision(Redacted.make("A='secret-one'"));
    const two = envRevision(Redacted.make("A='secret-two'"));
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(one).not.toBe(two);
    expect(envRevision(Redacted.make("A='secret-one'"))).toBe(one);
  });
});

describe("prepareEnv", () => {
  it.effect("keeps an omitted env apart from an empty one", () =>
    Effect.gen(function* () {
      expect(yield* prepareEnv(undefined)).toBe(undefined);
      const empty = yield* prepareEnv({});
      expect(empty && Redacted.value(empty.text)).toBe("");
      expect(empty?.revision).toBe(envRevision(Redacted.make("")));
    }),
  );

  it.effect("builds the redacted text and its revision together", () =>
    Effect.gen(function* () {
      const prepared = yield* prepareEnv({ SECRET: Redacted.make("hunter2") });
      expect(Redacted.isRedacted(prepared?.text)).toBe(true);
      expect(JSON.stringify(prepared)).not.toContain("hunter2");
      expect(prepared?.revision).toBe(envRevision(prepared!.text));
    }),
  );

  it.effect("asks for a write only when the env differs from the live one", () =>
    Effect.gen(function* () {
      const prepared = yield* prepareEnv({ A: "1" });
      expect(envChange(prepared, prepared!.text)).toEqual({});
      expect(envChange(undefined, Redacted.make("A=2"))).toEqual({});
      expect(envChange(prepared, Redacted.make("A=2"))).toEqual({ env: prepared!.text });
      const cleared = yield* prepareEnv({});
      expect(envChange(cleared, Redacted.make("A=2"))).toEqual({ env: cleared!.text });
    }),
  );
});
