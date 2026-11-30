import { describe, expect, it } from "@effect/vitest";
import {
  MARKER_LABEL,
  readMarker,
  withMarker,
  withoutMarker,
  workloadMarker,
} from "../src/internal/WorkloadMarker.ts";

const owner = { stack: "my-stack", stage: "dev", logicalId: "Web" };

describe("workload markers", () => {
  it("encodes the workload id in the project marker format", () => {
    expect(workloadMarker(owner, "created", "a1")).toBe(
      "alchemy-owner/v1/created/my-stack/dev/Web/a1",
    );
  });

  it("reads this owner's marker on this id as its own", () => {
    const value = workloadMarker(owner, "adopted", "a1");
    expect(readMarker(value, "a1", owner)).toEqual({ kind: "own", origin: "adopted", value });
  });

  it("reads a marker on this id from another owner as foreign", () => {
    const value = workloadMarker({ ...owner, stage: "prod" }, "created", "a1");
    expect(readMarker(value, "a1", owner)).toEqual({ kind: "foreign", owner: "my-stack/prod/Web" });
  });

  it.each([
    ["no label", undefined],
    ["a value that does not decode", "something else"],
    ["a copy that names another id", workloadMarker(owner, "created", "a0")],
  ])("reads %s as no marker", (_, value) => {
    expect(readMarker(value, "a1", owner)).toEqual({ kind: "none" });
  });

  it("sets the marker and keeps every other label", () => {
    const value = workloadMarker(owner, "created", "a1");
    expect(withMarker({ team: "web" }, value)).toEqual({ team: "web", [MARKER_LABEL]: value });
    expect(withMarker(null, value)).toEqual({ [MARKER_LABEL]: value });
    expect(withMarker({ [MARKER_LABEL]: "old" }, value)).toEqual({ [MARKER_LABEL]: value });
  });

  it("removes only the marker", () => {
    expect(withoutMarker({ team: "web", [MARKER_LABEL]: "x" })).toEqual({ team: "web" });
    expect(withoutMarker(null)).toEqual({});
  });
});
