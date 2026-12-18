import { describe, expect, it } from "@effect/vitest";
import {
  claimedPrefixes,
  createPrefixOf,
  stillUnconfirmed,
  withPrefixes,
} from "../src/internal/BackupPrefixes.ts";

describe("claimedPrefixes", () => {
  it("includes the recorded prefix and one entry per unconfirmed write", () => {
    expect(claimedPrefixes({ prefix: "a" })).toEqual(["a"]);
    expect(claimedPrefixes({ prefix: "a", unconfirmedPrefixes: ["b", "b"] })).toEqual([
      "a",
      "b",
      "b",
    ]);
  });
});

describe("stillUnconfirmed", () => {
  const record = { prefix: "a", unconfirmedPrefixes: ["b", "c", "b"] };

  it("drops one entry for a row that shows a lost write landed", () => {
    expect(stillUnconfirmed(record, "b")).toEqual(["c", "b"]);
    expect(stillUnconfirmed(record, "c")).toEqual(["b", "b"]);
  });

  it("drops nothing for a row that holds the confirmed prefix", () => {
    expect(stillUnconfirmed(record, "a")).toEqual(["b", "c", "b"]);
    expect(stillUnconfirmed({ prefix: "a", unconfirmedPrefixes: ["a"] }, "a")).toEqual(["a"]);
  });

  it("drops nothing for a prefix no lost write sent", () => {
    expect(stillUnconfirmed(record, "elsewhere")).toEqual(["b", "c", "b"]);
  });
});

describe("withPrefixes", () => {
  it("records the create's prefix only while the token is kept and the prefix moved", () => {
    const attr = { prefix: "gen", attempt: "t", unconfirmedPrefixes: ["x"], other: 1 };
    expect(withPrefixes(attr, "a", ["b"], "gen")).toEqual({
      prefix: "a",
      attempt: "t",
      other: 1,
      unconfirmedPrefixes: ["b"],
      createPrefix: "gen",
    });
    expect(withPrefixes(attr, "gen", [], "gen")).toEqual({ prefix: "gen", attempt: "t", other: 1 });
    expect(withPrefixes({ prefix: "gen" }, "a", [], "gen")).toEqual({ prefix: "a" });
  });

  it("keeps the create's prefix through later changes", () => {
    const moved = withPrefixes({ prefix: "gen", attempt: "t" }, "a", [], "gen");
    expect(createPrefixOf(moved)).toBe("gen");
    expect(createPrefixOf(withPrefixes(moved, "b", [], createPrefixOf(moved)))).toBe("gen");
    expect(createPrefixOf({ prefix: "gen" })).toBe("gen");
  });
});
