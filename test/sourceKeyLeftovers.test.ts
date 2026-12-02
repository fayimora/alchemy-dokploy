import { describe, expect, it } from "@effect/vitest";
import type { SshKeyRow } from "../src/api/sshKey.ts";
import type { Inventory } from "../src/internal/References.ts";
import { leftoverKeys } from "./live/sourceKeyLeftovers.ts";

// What the live Application sources test removes when it finishes.

const key = (sshKeyId: string, description: string | null): SshKeyRow => ({
  sshKeyId,
  name: `alchemy-test-${sshKeyId}`,
  description,
  publicKey: "ssh-ed25519 AAAA",
});

const marker = (id: string) => `alchemy-owner/v1/created/run1/Deploy/${id}`;

describe("leftoverKeys", () => {
  it("selects this run's recorded keys that nothing uses, and keeps the rest", () => {
    const inventory = {
      applications: [{ applicationId: "a1", customGitSSHKeyId: "k2" }],
      compose: [{ composeId: "c1", customGitSSHKeyId: "k3" }],
      servers: [{ serverId: "s1", sshKeyId: "k4" }],
    } as unknown as Inventory;
    const recorded = new Map(["k1", "k2", "k3", "k4", "k5"].map((id) => [id, marker(id)]));
    const keys = [
      key("k1", marker("k1")),
      key("k2", marker("k2")),
      key("k3", marker("k3")),
      key("k4", marker("k4")),
      key("k5", "alchemy-test-renamed"),
      key("k6", marker("k6")),
    ];
    expect(leftoverKeys(keys, recorded, inventory).map((left) => left.sshKeyId)).toEqual(["k1"]);
  });
});
