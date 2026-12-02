import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { GitProviderRow } from "../src/api/gitProvider.ts";
import type { NotificationDetail } from "../src/api/notification.ts";
import type { RegistryRow } from "../src/api/registry.ts";
import type { SshKeyRow } from "../src/api/sshKey.ts";
import type { ServedRow } from "../src/internal/CertificateChain.ts";
import type { Inventory } from "../src/internal/References.ts";
import { fakeDokploy } from "./fakeDokploy.ts";
import { deleteOrganization } from "./live/organizations.ts";
import {
  isTestCertificate,
  isTestConnection,
  isTestKey,
  isTestNotification,
  isTestRegistry,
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
  const hosts = [{ domainId: "d1", host: "alchemy-test-served.example.com" }];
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

describe("deleteOrganization", () => {
  const fake = () =>
    fakeDokploy({
      "user.get": {
        status: 200,
        body: { id: "m1", organizationId: "org-suite", userId: "u1", role: "owner" },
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
