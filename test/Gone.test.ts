import { describe, expect, it } from "@effect/vitest";
import { AbsenceNotConfirmed, ObjectGone } from "../src/internal/Gone.ts";

describe("ObjectGone", () => {
  it.each(["application", "domain"] as const)("names a gone %s and how to recover", (object) => {
    const replaceable = new ObjectGone({ object, id: "x1", replaceable: true });
    const pinned = new ObjectGone({ object, id: "x1", replaceable: false });
    expect(replaceable.message).toBe(
      `Dokploy ${object} x1, which the state records, no longer exists. Deploy again: the plan then replaces it with a new ${object}.`,
    );
    expect(pinned.message).toContain(`declare another ${object} by id`);
    expect(new AbsenceNotConfirmed({ object, id: "x1" }).message).toContain(
      `reported ${object} x1 as missing`,
    );
  });
});
