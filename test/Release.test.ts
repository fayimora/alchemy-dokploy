import { describe, expect, it } from "@effect/vitest";
import { isSince032 } from "../src/internal/Release.ts";

describe("isSince032", () => {
  it.each(["v0.32.0", "v0.32.1", "v0.33.0", "v1.0.0"])("accepts %s", (version) => {
    expect(isSince032(version)).toBe(true);
  });

  it.each(["v0.31.4", "v0.31.13", "v0.32.0-rc.1", "0.32.0", "canary", "latest", ""])(
    "refuses %j",
    (version) => {
      expect(isSince032(version)).toBe(false);
    },
  );
});
