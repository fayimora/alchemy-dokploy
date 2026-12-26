import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { AiRow } from "../src/api/ai.ts";
import type { DnsProviderRow } from "../src/api/dnsProvider.ts";
import type { GitProviderRow } from "../src/api/gitProvider.ts";
import type { NotificationDetail } from "../src/api/notification.ts";
import type { RegistryRow } from "../src/api/registry.ts";
import type { SshKeyRow } from "../src/api/sshKey.ts";
import type { AgentTarget, TelemetryRow } from "../src/api/telemetryProvider.ts";
import type { ApiKeyRow } from "../src/api/user.ts";
import type { VaultProviderRow } from "../src/api/vaultProvider.ts";
import type { ServedRow } from "../src/internal/CertificateChain.ts";
import { encodeMarker } from "../src/internal/ProjectMarker.ts";
import type { Inventory } from "../src/internal/References.ts";
import { fakeDokploy } from "./fakeDokploy.ts";
import { deleteOrganization } from "./live/organizations.ts";
import {
  isTestAi,
  isTestApiKey,
  isTestCertificate,
  isTestConnection,
  isTestDns,
  isTestKey,
  isTestNotification,
  isTestOrganization,
  isTestRegistry,
  isTestTelemetry,
  isTestVault,
  suiteKeyIds,
} from "./live/testRows.ts";

// Which rows outside projects the shared live cleanup removes.

const inventory = {
  applications: [
    { applicationId: "a1", registryId: "r-used", customGitSSHKeyId: "k-used", giteaId: "g-used" },
  ],
  compose: [],
  servers: [],
} as unknown as Inventory;

describe("isTestRegistry", () => {
  const row = (registryId: string, registryName: string) =>
    ({ registryId, registryName }) as RegistryRow;
  it("selects an unused registry with a test's name only", () => {
    expect(isTestRegistry(row("r1", "alchemy-test-registry-1"), inventory)).toBe(true);
    expect(isTestRegistry(row("r2", "team-registry"), inventory)).toBe(false);
    expect(isTestRegistry(row("r-used", "alchemy-test-registry-2"), inventory)).toBe(false);
  });
});

describe("isTestKey", () => {
  const key = (sshKeyId: string, name: string) => ({ sshKeyId, name }) as SshKeyRow;
  it("selects an unused key with a test's name only", () => {
    expect(isTestKey(key("k1", "alchemy-test-ssh-key"), inventory)).toBe(true);
    expect(isTestKey(key("k2", "deploy"), inventory)).toBe(false);
    expect(isTestKey(key("k-used", "alchemy-test-ssh-key"), inventory)).toBe(false);
  });
});

describe("isTestCertificate", () => {
  const row = (name: string, names?: ReadonlyArray<string>) =>
    ({ certificateId: "c1", name, leaf: names && { names } }) as unknown as ServedRow;
  const hosts = [{ domainId: "d1", host: "alchemy-test-served.example.com", serverId: null }];
  it("selects a certificate by its name or a leaf naming only test hosts", () => {
    expect(isTestCertificate(row("alchemy-test-cert"), [])).toBe(true);
    expect(isTestCertificate(row("cert", ["alchemy-test-a.example.com"]), [])).toBe(true);
    expect(
      isTestCertificate(row("cert", ["alchemy-test-a.example.com", "app.example.com"]), []),
    ).toBe(false);
    expect(isTestCertificate(row("cert", []), [])).toBe(false);
    expect(isTestCertificate(row("cert"), [])).toBe(false);
  });
  it("keeps a test certificate that covers a host Traefik routes", () => {
    expect(isTestCertificate(row("alchemy-test-cert", ["*.example.com"]), hosts)).toBe(false);
  });
});

describe("isTestNotification", () => {
  const ntfy = (name: string, serverUrl: string) =>
    ({
      notificationId: "n1",
      name,
      notificationType: "ntfy",
      ntfyId: "ntfy-1",
      ntfy: { ntfyId: "ntfy-1", serverUrl, topic: "deploys", priority: 3 },
    }) as unknown as NotificationDetail;
  it("selects a notification by its name or a server URL on a test host", () => {
    expect(isTestNotification(ntfy("alchemy-test-ntfy", "https://ntfy.sh"))).toBe(true);
    expect(isTestNotification(ntfy("deploys", "http://alchemy-test-ntfy-1a2b"))).toBe(true);
    expect(isTestNotification(ntfy("deploys", "https://ntfy.sh/alchemy-test-"))).toBe(false);
  });
});

describe("isTestConnection", () => {
  const row = (gitProviderId: string, name: string, extra: Partial<GitProviderRow>) =>
    ({
      gitProviderId,
      name,
      gitea: null,
      gitlab: null,
      bitbucket: null,
      github: null,
      ...extra,
    }) as GitProviderRow;
  const gitea = (giteaId: string, giteaUrl: string, name = "Gitea") =>
    row(`gp-${giteaId}`, name, {
      providerType: "gitea",
      gitea: { giteaId, giteaUrl, isConfigured: true },
    } as Partial<GitProviderRow>);
  const bitbucket = row("gp-b1", "Bitbucket", {
    providerType: "bitbucket",
    bitbucket: { bitbucketId: "b1" },
  } as Partial<GitProviderRow>);
  it("selects an unused connection by its name, URL host or Bitbucket username", () => {
    expect(
      isTestConnection(gitea("g1", "https://alchemy-test-gitea.invalid"), inventory, null),
    ).toBe(true);
    expect(
      isTestConnection(
        gitea("g2", "https://gitea.example.com", "alchemy-test-git"),
        inventory,
        null,
      ),
    ).toBe(true);
    expect(isTestConnection(gitea("g3", "https://gitea.example.com"), inventory, null)).toBe(false);
    expect(isTestConnection(bitbucket, inventory, "alchemy-test-user")).toBe(true);
    expect(isTestConnection(bitbucket, inventory, "deploy")).toBe(false);
    expect(isTestConnection(bitbucket, inventory, null)).toBe(false);
  });
  it("keeps a test connection a service uses", () => {
    expect(
      isTestConnection(gitea("g-used", "https://alchemy-test-gitea.invalid"), inventory, null),
    ).toBe(false);
  });
});

/** A `created` marker of `stack` on `stage` for the row `id`. */
const marker = (id: string, stage = "test_ci") =>
  encodeMarker({ origin: "created", stack: "Stack", stage, logicalId: "Res", projectId: id });

describe("isTestAi", () => {
  const row = (aiId: string, name: string) => ({ aiId, name }) as AiRow;
  it("selects an AI provider by a test's name, a create token or a test stack's marker", () => {
    expect(isTestAi(row("a1", "alchemy-test-ai"), "test_ci")).toBe(true);
    expect(isTestAi(row("a1", "alchemy-create-attempt/v1/0f0f"), "test_ci")).toBe(true);
    expect(isTestAi(row("a1", marker("a1")), "test_ci")).toBe(true);
  });
  it("keeps a marker of another stage or for another row, and any other name", () => {
    expect(isTestAi(row("a1", marker("a1", "prod")), "test_ci")).toBe(false);
    expect(isTestAi(row("a1", marker("a2")), "test_ci")).toBe(false);
    expect(isTestAi(row("a1", "Assistant"), "test_ci")).toBe(false);
  });
});

describe("isTestDns", () => {
  const row = (name: string) => ({ dnsProviderId: "d1", name }) as DnsProviderRow;
  it("selects a DNS provider by a test's name or a create token only", () => {
    expect(isTestDns(row("alchemy-test-dns"))).toBe(true);
    expect(isTestDns(row("alchemy-attempt-0f0f"))).toBe(true);
    expect(isTestDns(row("alchemy-o1-abcdefghijklmnopqrst-d1"))).toBe(false);
    expect(isTestDns(row("cloudflare"))).toBe(false);
  });
});

describe("isTestVault", () => {
  const row = (name: string) => ({ vaultProviderId: "v1", name }) as VaultProviderRow;
  it("selects a vault provider by a test's name or a create token only", () => {
    expect(isTestVault(row("alchemy-test-vault"))).toBe(true);
    expect(isTestVault(row("alchemy-attempt-0f0f"))).toBe(true);
    expect(isTestVault(row("vault"))).toBe(false);
  });
});

describe("isTestTelemetry", () => {
  const row = (name: string, owner?: string) =>
    ({
      telemetryProviderId: "t1",
      name,
      extraConfig: owner === undefined ? null : { "alchemy.owner": owner },
    }) as TelemetryRow;
  const bound = [
    { serverId: null, name: "Dokploy", telemetryProviderIds: ["t1"], status: "active" },
  ] as Array<AgentTarget>;
  it("selects a telemetry provider by a test's name, a create token or a test stack's marker", () => {
    expect(isTestTelemetry(row("alchemy-test-logs"), [], "test_ci")).toBe(true);
    expect(isTestTelemetry(row("logs", "alchemy-create-attempt/v1/0f0f"), [], "test_ci")).toBe(
      true,
    );
    expect(isTestTelemetry(row("logs", marker("t1")), [], "test_ci")).toBe(true);
  });
  it("keeps one bound to an agent, another stage's and any other", () => {
    expect(isTestTelemetry(row("alchemy-test-logs"), bound, "test_ci")).toBe(false);
    expect(isTestTelemetry(row("logs", marker("t1", "prod")), [], "test_ci")).toBe(false);
    expect(isTestTelemetry(row("logs"), [], "test_ci")).toBe(false);
  });
});

describe("isTestOrganization", () => {
  const suite = {
    id: "m1",
    organizationId: "org-suite",
    userId: "u1",
    role: "owner",
    isInstanceOwner: true,
  };
  const row = (id: string, name: string, ownerId = "u1") => ({ id, name, ownerId, members: [] });
  it("selects an organization of the suite's user by a test's name or a create token", () => {
    expect(isTestOrganization(row("o1", "alchemy-test-org-1"), suite)).toBe(true);
    expect(isTestOrganization(row("o2", "alchemy-create-attempt/v1/0f0f"), suite)).toBe(true);
  });
  it("keeps the suite's own organization, another user's and any other name", () => {
    expect(isTestOrganization(row("org-suite", "alchemy-test-suite"), suite)).toBe(false);
    expect(isTestOrganization(row("o3", "alchemy-test-org-3", "u2"), suite)).toBe(false);
    expect(isTestOrganization(row("o4", "Team"), suite)).toBe(false);
  });
});

describe("isTestApiKey", () => {
  const key = (id: string, name: string, createdAt: string) =>
    ({ id, name, prefix: null, enabled: true, expiresAt: null, createdAt }) as ApiKeyRow;
  const recordedAt = "2026-11-29T17:37:20.568Z";
  const suiteKey = key("k-suite", "alchemy-test-suite", "2026-11-29T17:37:20.502Z");
  const keys = [
    suiteKey,
    key("k1", "alchemy-k-0123456789abcdef012345", "2026-12-01T00:00:00.000Z"),
    key("k2", "alchemy-test-key-1", "2026-12-01T00:00:00.000Z"),
    key("k3", "deploy", "2026-12-01T00:00:00.000Z"),
  ];
  it("selects a test's key, and never one made by the time the target was recorded", () => {
    const kept = suiteKeyIds(keys, recordedAt);
    expect([...kept]).toEqual(["k-suite"]);
    expect(keys.filter((row) => isTestApiKey(row, kept)).map((row) => row.id)).toEqual([
      "k1",
      "k2",
    ]);
  });
  it("selects no key when none was made by the time the target was recorded", () => {
    const kept = suiteKeyIds(keys, "2026-11-01T00:00:00.000Z");
    expect(keys.filter((row) => isTestApiKey(row, kept))).toEqual([]);
  });
});

describe("deleteOrganization", () => {
  const fake = () =>
    fakeDokploy({
      "user.get": {
        status: 200,
        body: {
          id: "m1",
          organizationId: "org-suite",
          userId: "u1",
          role: "owner",
          isInstanceOwner: true,
        },
      },
      "organization.delete": { status: 200, body: { success: true } },
    });
  it.effect("refuses the suite's own organization before any delete", () =>
    Effect.gen(function* () {
      const dokploy = fake();
      const error = yield* Effect.flip(
        deleteOrganization("org-suite").pipe(Effect.provide(dokploy.layer)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.OrganizationIsCredentialScope" });
      expect(dokploy.calls["organization.delete"]).toBe(undefined);
    }),
  );
  it.effect("deletes another organization", () =>
    Effect.gen(function* () {
      const dokploy = fake();
      yield* deleteOrganization("org-test").pipe(Effect.provide(dokploy.layer));
      expect(dokploy.bodies["organization.delete"]).toEqual([{ organizationId: "org-test" }]);
    }),
  );
});
