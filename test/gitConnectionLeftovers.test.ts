import { describe, expect, it } from "@effect/vitest";
import type { GitProviderRow } from "../src/api/gitProvider.ts";
import type { Inventory } from "../src/internal/References.ts";
import { leftoverConnections } from "./live/gitConnectionLeftovers.ts";

// What the live Git connection test removes when it finishes.

const row = (giteaId: string, name: string): GitProviderRow => ({
  gitProviderId: `gp-${giteaId}`,
  name,
  providerType: "gitea",
  userId: "u1",
  organizationId: "org-1",
  sharedWithOrganization: false,
  gitea: { giteaId, giteaUrl: "https://gitea.alchemy-test.invalid", isConfigured: true },
  gitlab: null,
  bitbucket: null,
  github: null,
});

const marker = (id: string) => `alchemy-owner/v1/created/run1/Git/gp-${id}`;

describe("leftoverConnections", () => {
  it("selects this run's recorded connections that nothing uses, and keeps the rest", () => {
    const recorded = row("g1", marker("g1"));
    const foreignAttempt = row("g2", "alchemy-create-attempt/v1/0");
    const renamed = row("g3", "alchemy-test-renamed");
    const inUse = row("g4", marker("g4"));
    const otherRun = row("g5", "alchemy-owner/v1/created/run2/Git/gp-g5");
    const inventory = {
      applications: [{ applicationId: "a1", giteaId: "g4" }],
      compose: [],
      servers: [],
    } as unknown as Inventory;
    const markers = [
      { gitProviderId: "gp-g1", markerValue: marker("g1") },
      { gitProviderId: "gp-g3", markerValue: marker("g3") },
      { gitProviderId: "gp-g4", markerValue: marker("g4") },
    ];
    expect(
      leftoverConnections(
        [recorded, foreignAttempt, renamed, inUse, otherRun],
        markers,
        inventory,
      ).map((selected) => selected.gitProviderId),
    ).toEqual(["gp-g1"]);
  });
});
