import { describe, expect, it } from "@effect/vitest";
import {
  compactMarker,
  decodeServiceMarker,
  isCompactMarkerOf,
  isServiceMarker,
  MARKER_LABEL,
  readMarker,
  serviceMarker,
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

describe("Service markers", () => {
  it("encodes the kind in the prefix and the owner and id in the project marker format", () => {
    const value = serviceMarker({ ...owner, logicalId: "Api/v2" }, "a1");
    expect(value).toBe("alchemy-service/v1/created/my-stack/dev/Api%2Fv2/a1");
    expect(decodeServiceMarker(value)).toEqual({
      ...owner,
      logicalId: "Api/v2",
      origin: "created",
      projectId: "a1",
    });
  });

  it.each([
    ["an Application's marker", workloadMarker(owner, "created", "a1")],
    ["an adopted origin", "alchemy-service/v1/adopted/my-stack/dev/Web/a1"],
    ["another version", "alchemy-service/v2/created/my-stack/dev/Web/a1"],
    ["a missing segment", "alchemy-service/v1/created/my-stack/dev/a1"],
  ])("decodes %s as no Service marker", (_, value) => {
    expect(decodeServiceMarker(value)).toBeUndefined();
  });

  it("is never an Application's own, valid or not", () => {
    expect(readMarker(serviceMarker(owner, "a1"), "a1", owner)).toEqual({
      kind: "foreign",
      owner: "my-stack/dev/Web",
    });
    for (const value of ["alchemy-service/v2/created/x/y/z/a1", "alchemy-service/"]) {
      expect(isServiceMarker(value)).toBe(true);
      expect(readMarker(value, "a1", owner)).toEqual({
        kind: "foreign",
        owner: "a Dokploy Service",
      });
    }
    expect(isServiceMarker(workloadMarker(owner, "created", "a1"))).toBe(false);
  });
});

describe("compact markers", () => {
  // The id of the probed backup (`backups/backup/backup.one.json`).
  const backupId = "lDSlAf2uRxLF4c-fXARyY";
  // Dokploy's rule for a backup's `customName` (`db/schema/backups.ts`).
  const CUSTOM_NAME = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)?$/;

  it("encodes a digest of the owner and the id", () => {
    // The digest, worked out with Python's base64.b32encode of the SHA-256.
    expect(compactMarker({ ...owner, logicalId: "Nightly" }, backupId)).toBe(
      "alchemy-o1-bnm5fg6cgmtb7pk4tcmv-lDSlAf2uRxLF4c-fXARyY",
    );
  });

  it("fits a backup's customName", () => {
    const value = compactMarker(owner, backupId);
    expect(value).toMatch(CUSTOM_NAME);
    expect(value).toHaveLength(53);
    expect(value).not.toContain("/");
  });

  it("differs for every part of the owner", () => {
    const values = new Set([
      compactMarker(owner, backupId),
      compactMarker({ ...owner, stack: "other" }, backupId),
      compactMarker({ ...owner, stage: "prod" }, backupId),
      compactMarker({ ...owner, logicalId: "Api" }, backupId),
      // Parts are kept apart: moving a character across a boundary changes it.
      compactMarker({ stack: "my-stackd", stage: "ev", logicalId: "Web" }, backupId),
    ]);
    expect(values.size).toBe(5);
  });

  it("is a compact marker of the id it names, for any owner", () => {
    expect(isCompactMarkerOf(compactMarker(owner, backupId), backupId)).toBe(true);
    expect(isCompactMarkerOf(compactMarker({ ...owner, stage: "prod" }, backupId), backupId)).toBe(
      true,
    );
  });

  it.each([
    ["another id", compactMarker(owner, "other-id")],
    ["no value", null],
    ["a token", "alchemy-attempt-0123456789abcdef0123456789abcdef"],
    ["a digest of the wrong length", `alchemy-o1-bnm5fg6cgmtb7pk4tcm-${backupId}`],
    ["a digest outside base32", `alchemy-o1-bnm5fg6cgmtb7pk4tcm1-${backupId}`],
    ["the long form", workloadMarker(owner, "created", backupId)],
  ])("is not a compact marker of the id with %s", (_, value) => {
    expect(isCompactMarkerOf(value, backupId)).toBe(false);
  });
});
