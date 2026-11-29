import { describe, expect, it } from "@effect/vitest";
import { keptOnDestroy } from "../src/internal/Adoption.ts";

describe("keptOnDestroy", () => {
  it("leaves a candidate alone", () => {
    expect(keptOnDestroy({ claimed: false, adopted: true })).toBe("unclaimed");
    expect(keptOnDestroy({ claimed: false, adopted: false })).toBe("unclaimed");
  });

  it("treats attributes with no claimed flag as a candidate", () => {
    expect(keptOnDestroy({ adopted: true })).toBe("unclaimed");
    expect(keptOnDestroy({ adopted: false })).toBe("unclaimed");
  });

  it("keeps an adopted object, and a claimed one with no adopted flag", () => {
    expect(keptOnDestroy({ claimed: true, adopted: true })).toBe("adopted");
    expect(keptOnDestroy({ claimed: true })).toBe("adopted");
  });

  it("lets destroy delete a claimed object the stack created", () => {
    expect(keptOnDestroy({ claimed: true, adopted: false })).toBe(undefined);
  });
});
