import { describe, expect, it } from "@effect/vitest";
import { adoptedDeletion } from "../src/internal/Adoption.ts";

describe("adoptedDeletion", () => {
  it("leaves a candidate alone, whatever deleteAdopted says", () => {
    expect(adoptedDeletion({ claimed: false, adopted: true }, { deleteAdopted: true })).toBe(
      "unclaimed",
    );
    expect(adoptedDeletion({ claimed: false }, undefined)).toBe("unclaimed");
  });

  it("treats attributes with no claimed flag as a candidate", () => {
    expect(adoptedDeletion({ adopted: true }, { deleteAdopted: true })).toBe("unclaimed");
    expect(adoptedDeletion({ adopted: false }, undefined)).toBe("unclaimed");
  });

  it("keeps an adopted object unless deleteAdopted is set", () => {
    expect(adoptedDeletion({ claimed: true, adopted: true }, undefined)).toBe("keep");
    expect(adoptedDeletion({ claimed: true, adopted: true }, {})).toBe("keep");
    expect(adoptedDeletion({ claimed: true, adopted: true }, { deleteAdopted: false })).toBe(
      "keep",
    );
    expect(adoptedDeletion({ claimed: true, adopted: true }, { deleteAdopted: true })).toBe(
      "delete",
    );
  });

  it("deletes a created object, and a claimed one with no adopted flag", () => {
    expect(adoptedDeletion({ claimed: true, adopted: false }, undefined)).toBe("delete");
    expect(adoptedDeletion({ claimed: true }, undefined)).toBe("delete");
  });
});
