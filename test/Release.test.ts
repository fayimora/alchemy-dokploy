import { describe, expect, it } from "@effect/vitest";
import { DokployReleaseRequired, isSince, isSince032 } from "../src/internal/Release.ts";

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

describe("isSince", () => {
  it.each(["v0.31.13", "v0.31.14", "v0.32.0", "v1.0.0"])(
    "counts %s as since v0.31.13",
    (version) => {
      expect(isSince(version, "v0.31.13")).toBe(true);
    },
  );

  it.each(["v0.31.4", "v0.31.12", "v0.30.20", "v0.31.13-rc.1", "0.31.13", "canary", ""])(
    "does not count %j",
    (version) => {
      expect(isSince(version, "v0.31.13")).toBe(false);
    },
  );
});

describe("DokployReleaseRequired", () => {
  it("names the release each feature needs", () => {
    const refused = (feature: DokployReleaseRequired["feature"]) =>
      new DokployReleaseRequired({ feature, version: "v0.31.12" });
    expect(refused("ApiKey access").message).toBe(
      "ApiKey access needs Dokploy v0.32.0 or later, and this instance runs v0.31.12. Nothing was sent. Upgrade Dokploy, or do without it.",
    );
    const images = refused("Creating pgvector, PostGIS or TimescaleDB on Postgres 18 or later");
    expect(images.required).toBe("v0.31.13");
    expect(images.message).toContain("needs Dokploy v0.31.13 or later");
    expect(images.message).toContain("this instance runs v0.31.12");
  });
});
