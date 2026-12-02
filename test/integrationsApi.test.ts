import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import * as AiApi from "../src/api/ai.ts";
import * as DnsApi from "../src/api/dnsProvider.ts";
import * as TelemetryApi from "../src/api/telemetryProvider.ts";
import * as VaultApi from "../src/api/vaultProvider.ts";
import {
  DNS_CONFIGS,
  expectedConfig,
  maskedSecrets,
  requestConfig,
  sameConfig,
  VAULT_CONFIGS,
} from "../src/internal/MaskedConfig.ts";
import { failAgainst, fakeDokploy, fixtureReply, type ApiCall, type Reply } from "./fakeDokploy.ts";
import { fakeIntegrations, INTEGRATION_CANARY, OTHER_ORGANIZATION } from "./fakeIntegrations.ts";
import { failure } from "./fakeOrg.ts";
import { secretTrail } from "./secretTrail.ts";

// Against the fake of `fakeIntegrations.ts` and the probes' answers in
// `probes/fixtures/org-b/`.

const fake = fakeIntegrations();
const run = <A, E>(call: Effect.Effect<A, E, any>) =>
  Effect.provide(call, fake.layer) as Effect.Effect<A, E>;
const fixture = (name: string) => fixtureReply(`org-b/${name}`);
const answering = <A, E>(routes: Record<string, Reply>, call: ApiCall<A, E>) =>
  Effect.provide(call, fakeDokploy(routes).layer);

const secret = (label: string) => Redacted.make(`${INTEGRATION_CANARY}-${label}`);

describe("MaskedConfig", () => {
  it("sends declared fields with secrets unwrapped, and nothing the table does not list", () => {
    expect(
      requestConfig(DNS_CONFIGS, {
        providerType: "route53",
        accessKeyId: "AKIA",
        secretAccessKey: secret("s"),
        note: "dropped",
      }),
    ).toEqual({
      providerType: "route53",
      accessKeyId: "AKIA",
      secretAccessKey: `${INTEGRATION_CANARY}-s`,
    });
  });

  it("finds a declared mask among the secrets only", () => {
    expect(
      maskedSecrets(VAULT_CONFIGS, {
        providerType: "hashicorp",
        url: "********",
        token: Redacted.make("********"),
      }),
    ).toEqual(["token"]);
  });

  it("compares identifiers and settings with Dokploy's defaults and trimming", () => {
    const declared = { providerType: "hashicorp", url: "http://127.0.0.1:1", token: secret("t") };
    expect(expectedConfig(VAULT_CONFIGS, declared)).toEqual({
      providerType: "hashicorp",
      url: "http://127.0.0.1:1",
      mount: "secret",
    });
    expect(
      sameConfig(VAULT_CONFIGS, declared, {
        providerType: "hashicorp",
        url: "http://127.0.0.1:1",
        mount: "secret",
      }),
    ).toBe(true);
    expect(
      sameConfig(VAULT_CONFIGS, declared, {
        providerType: "hashicorp",
        url: "http://127.0.0.1:1",
        mount: "kv",
      }),
    ).toBe(false);
    expect(
      sameConfig(
        DNS_CONFIGS,
        {
          providerType: "ovh",
          applicationKey: " ak ",
          applicationSecret: secret("a"),
          consumerKey: secret("c"),
        },
        { providerType: "ovh", applicationKey: "ak", endpoint: "ovh-eu" },
      ),
    ).toBe(true);
    expect(
      sameConfig(
        DNS_CONFIGS,
        { providerType: "cloudflare", apiToken: secret("x") },
        { providerType: "infomaniak" },
      ),
    ).toBe(false);
  });
});

describe("ai", () => {
  const fields = (change: Partial<AiApi.AiFields> = {}): AiApi.AiFields => ({
    name: "alchemy-test-ai",
    apiUrl: "http://127.0.0.1:1/v1",
    apiKey: secret("ai"),
    model: "alchemy-test-model",
    isEnabled: false,
    ...change,
  });

  it.effect("creates, finds, updates with the key every time, and deletes", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(AiApi.create(fields()));
      const [row] = yield* run(AiApi.getAll());
      expect(row).toEqual({
        aiId: "ai-1",
        name: "alchemy-test-ai",
        apiUrl: "http://127.0.0.1:1/v1",
        model: "alchemy-test-model",
        isEnabled: false,
      });
      yield* run(AiApi.update("ai-1", fields({ model: "m2", isEnabled: true })));
      expect(fake.bodies("ai.update")).toEqual([
        {
          aiId: "ai-1",
          name: "alchemy-test-ai",
          apiUrl: "http://127.0.0.1:1/v1",
          apiKey: `${INTEGRATION_CANARY}-ai`,
          model: "m2",
          isEnabled: true,
        },
      ]);
      const read = yield* run(AiApi.one("ai-1"));
      expect(read).toEqual({ ...row, model: "m2", isEnabled: true });
      yield* run(AiApi.remove("ai-1"));
      const error = yield* Effect.flip(run(AiApi.one("ai-1")));
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderNotFound", aiId: "ai-1" });
    }),
  );

  it.effect("decodes the probe's rows without the key", () =>
    Effect.gen(function* () {
      const read = yield* answering({ "ai.one": fixture("ai/ai.one") }, AiApi.one("a"));
      expect(Object.keys(read)).toEqual(["aiId", "name", "apiUrl", "model", "isEnabled"]);
      const listed = yield* answering({ "ai.getAll": fixture("ai/ai.getAll") }, AiApi.getAll());
      expect(listed).toHaveLength(1);
      const allowed = yield* answering(
        { "ai.getCustomProviders": fixture("ai/ai.getCustomProviders.second-after") },
        AiApi.getCustomProviders(),
      );
      expect(allowed).toEqual([
        { name: "alchemy-test-org-b-allowed", apiUrl: "http://127.0.0.1:1/v1" },
      ]);
    }),
  );

  it.effect.each([
    ["ai.create", "ai/ai.create.not-allowed", "Dokploy.AiProviderUrlNotAllowed"],
    ["ai.update", "ai/ai.update.not-allowed-existing-row", "Dokploy.AiProviderUrlNotAllowed"],
    ["ai.update", "ai/ai.update.not-found", "Dokploy.AiProviderNotFound"],
    ["ai.delete", "ai/ai.delete.not-found", "Dokploy.AiProviderNotFound"],
  ] as const)("reads %s's %s", ([procedure, name, tag]) =>
    Effect.gen(function* () {
      const call =
        procedure === "ai.create"
          ? AiApi.create(fields())
          : procedure === "ai.update"
            ? AiApi.update("a", fields())
            : AiApi.remove("a");
      const error = yield* failAgainst(procedure, fixture(name), call);
      expect(error._tag).toBe(tag);
    }),
  );

  it.effect("replaces the allowlist and answers it", () =>
    Effect.gen(function* () {
      fake.reset();
      const saved = yield* run(
        AiApi.saveCustomProviders([{ name: "alchemy-test-a", apiUrl: "http://127.0.0.1:1/v1" }]),
      );
      expect(saved).toEqual([{ name: "alchemy-test-a", apiUrl: "http://127.0.0.1:1/v1" }]);
      const error = yield* Effect.flip(
        run(AiApi.create(fields({ apiUrl: "http://127.0.0.1:2/v1" }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderUrlNotAllowed" });
    }),
  );

  it.effect("drops the text of an update's 500, which quotes the stored key", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(AiApi.create(fields()));
      fake.intercepts["ai.update"] = (body) =>
        failure(
          "ai.update",
          500,
          `Failed query: insert into "ai"\nparams: ${body.aiId},${body.apiKey}`,
        );
      const trail = yield* secretTrail(fake.layer, [AiApi.update("ai-1", fields())]);
      expect(trail.exits).toEqual(["Failure"]);
      expect(trail.text).not.toContain(INTEGRATION_CANARY);
      expect(trail.text).toContain("Dokploy.RequestFailed");
    }),
  );
});

describe("dnsProvider", () => {
  const cloudflare = (label = "cf") => ({ providerType: "cloudflare", apiToken: secret(label) });

  it.effect("creates and reads a row without its secrets", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(
        DnsApi.create({ name: "alchemy-attempt-1", config: cloudflare() }),
      );
      expect(created).toEqual({
        dnsProviderId: "dns-1",
        name: "alchemy-attempt-1",
        config: { providerType: "cloudflare" },
      });
      expect(fake.bodies("dnsProvider.create")[0].config.apiToken).toBe(`${INTEGRATION_CANARY}-cf`);
      expect(yield* run(DnsApi.one("dns-1"))).toEqual(created);
      expect(yield* run(DnsApi.all())).toEqual([created]);
    }),
  );

  it.effect.each([
    ["dns/dnsProvider.one.route53", { providerType: "route53", accessKeyId: "canary-<redacted>" }],
    ["dns/dnsProvider.one.porkbun", { providerType: "porkbun" }],
    [
      "dns/dnsProvider.one.ovh",
      {
        providerType: "ovh",
        endpoint: "ovh-eu",
        applicationKey: "canary-<redacted>",
        zone: "alchemy-test.invalid",
      },
    ],
    ["dns/dnsProvider.one.infomaniak", { providerType: "infomaniak" }],
  ] as const)("decodes %s to its identifiers and settings", ([name, config]) =>
    Effect.gen(function* () {
      const row = yield* answering({ "dnsProvider.one": fixture(name) }, DnsApi.one("d"));
      expect(row.config).toEqual(config);
    }),
  );

  it.effect("fails on a type it does not know", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "dnsProvider.one",
        { status: 200, body: { dnsProviderId: "d", name: "n", config: { providerType: "new" } } },
        DnsApi.one("d"),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.UnexpectedResponse",
        path: "$.config.providerType",
      });
    }),
  );

  it.effect("sends every secret on update, never the mask", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(DnsApi.create({ name: "alchemy-attempt-1", config: cloudflare() }));
      const updated = yield* run(
        DnsApi.update("dns-1", {
          name: "alchemy-marker",
          config: { providerType: "route53", accessKeyId: "AKIA", secretAccessKey: secret("r") },
        }),
      );
      expect(updated.config).toEqual({ providerType: "route53", accessKeyId: "AKIA" });
      expect(JSON.stringify(fake.bodies("dnsProvider.update"))).not.toContain("********");
    }),
  );

  it.effect("drops the text of a taken name's 500, which quotes the secrets", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(DnsApi.create({ name: "alchemy-a", config: cloudflare("first") }));
      yield* run(DnsApi.create({ name: "alchemy-b", config: cloudflare("second") }));
      const trail = yield* secretTrail(fake.layer, [
        DnsApi.create({ name: "alchemy-a", config: cloudflare("third") }),
        DnsApi.update("dns-2", { name: "alchemy-a", config: cloudflare("fourth") }),
      ]);
      expect(trail.exits).toEqual(["Failure", "Failure"]);
      expect(trail.text).not.toContain(INTEGRATION_CANARY);
      expect(trail.text).toContain(DnsApi.NAME_MAY_BE_TAKEN);
      const error = yield* Effect.flip(
        run(DnsApi.create({ name: "alchemy-a", config: cloudflare("fifth") })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "InternalServerError",
        description: DnsApi.NAME_MAY_BE_TAKEN,
      });
      expect(fake.count("dnsProvider.create")).toBe(4);
      const recorded = yield* failAgainst(
        "dnsProvider.create",
        fixture("dns/dnsProvider.create.duplicate-name"),
        DnsApi.create({ name: "n", config: cloudflare() }),
      );
      expect(recorded).toMatchObject({ description: DnsApi.NAME_MAY_BE_TAKEN });
    }),
  );

  it.effect("reads a missing row and another organization's apart", () =>
    Effect.gen(function* () {
      const gone = yield* failAgainst(
        "dnsProvider.update",
        fixture("dns/dnsProvider.update.not-found"),
        DnsApi.update("d", { name: "n", config: cloudflare() }),
      );
      expect(gone).toMatchObject({ _tag: "Dokploy.DnsProviderNotFound", dnsProviderId: "d" });
      const foreign = yield* failAgainst(
        "dnsProvider.one",
        fixture("dns/dnsProvider.one.other-organization"),
        DnsApi.one("d"),
      );
      expect(foreign._tag).toBe("Dokploy.DnsProviderOfAnotherOrganization");
      fake.reset();
      fake.dns.set("x", {
        dnsProviderId: "x",
        name: "n",
        config: {},
        organizationId: OTHER_ORGANIZATION,
      });
      const removed = yield* Effect.flip(run(DnsApi.remove("x")));
      expect(removed._tag).toBe("Dokploy.DnsProviderOfAnotherOrganization");
    }),
  );
});

describe("vaultProvider", () => {
  const hashicorp = (label = "v") => ({
    providerType: "hashicorp",
    url: "http://127.0.0.1:1",
    token: secret(label),
  });

  it.effect("creates a row with Dokploy's defaults and sorted assignments", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(
        VaultApi.create({
          name: "alchemy-attempt-1",
          config: hashicorp(),
          assignments: [
            { projectId: "p2", environmentIds: ["e2", "e1"] },
            { projectId: "p1", environmentIds: [] },
          ],
        }),
      );
      expect(created).toEqual({
        vaultProviderId: "vault-1",
        name: "alchemy-attempt-1",
        config: { providerType: "hashicorp", url: "http://127.0.0.1:1", mount: "secret" },
        assignments: [
          { projectId: "p1", environmentIds: [] },
          { projectId: "p2", environmentIds: ["e1", "e2"] },
        ],
      });
      expect(JSON.stringify(created)).not.toContain(INTEGRATION_CANARY);
      expect(yield* run(VaultApi.one("vault-1"))).toEqual(created);
      yield* run(VaultApi.remove("vault-1"));
      expect(fake.vaults.size).toBe(0);
    }),
  );

  it.effect.each([
    [
      "vault/vaultProvider.one",
      {
        providerType: "hashicorp",
        url: "http://127.0.0.1:1",
        mount: "secret",
        namespace: "alchemy-test-namespace",
      },
    ],
    [
      "vault/vaultProvider.one.aws",
      {
        providerType: "aws",
        region: "us-east-1",
        endpoint: "http://127.0.0.1:1",
        accessKeyId: "canary-<redacted>",
      },
    ],
  ] as const)("decodes %s to its identifiers and settings", ([name, config]) =>
    Effect.gen(function* () {
      const row = yield* answering({ "vaultProvider.one": fixture(name) }, VaultApi.one("v"));
      expect(row.config).toEqual(config);
    }),
  );

  it.effect.each([
    ["vault/vaultProvider.create.unknown-project", "project"],
    ["vault/vaultProvider.create.unknown-environment", "environment"],
  ] as const)("reads %s as a refused %s", ([name, refused]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "vaultProvider.create",
        fixture(name),
        VaultApi.create({ name: "n", config: hashicorp(), assignments: [] }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.VaultAssignmentRefused", refused });
    }),
  );

  it.effect("drops the text of a taken name's 500, which quotes the secrets", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(
        VaultApi.create({ name: "alchemy-a", config: hashicorp("first"), assignments: [] }),
      );
      yield* run(
        VaultApi.create({ name: "alchemy-b", config: hashicorp("second"), assignments: [] }),
      );
      const trail = yield* secretTrail(fake.layer, [
        VaultApi.create({ name: "alchemy-a", config: hashicorp("third"), assignments: [] }),
        VaultApi.update("vault-2", {
          name: "alchemy-a",
          config: hashicorp("fourth"),
          assignments: [],
        }),
      ]);
      expect(trail.exits).toEqual(["Failure", "Failure"]);
      expect(trail.text).not.toContain(INTEGRATION_CANARY);
      expect(trail.text).toContain(DnsApi.NAME_MAY_BE_TAKEN);
      const recorded = yield* failAgainst(
        "vaultProvider.create",
        fixture("vault/vaultProvider.create.duplicate-name"),
        VaultApi.create({ name: "n", config: hashicorp(), assignments: [] }),
      );
      expect(recorded).toMatchObject({ description: DnsApi.NAME_MAY_BE_TAKEN });
    }),
  );

  it.effect("reads a missing row and another organization's apart", () =>
    Effect.gen(function* () {
      const gone = yield* failAgainst(
        "vaultProvider.remove",
        fixture("vault/vaultProvider.remove.not-found"),
        VaultApi.remove("v"),
      );
      expect(gone).toMatchObject({ _tag: "Dokploy.VaultProviderNotFound", vaultProviderId: "v" });
      const foreign = yield* failAgainst(
        "vaultProvider.one",
        fixture("vault/vaultProvider.one.other-organization"),
        VaultApi.one("v"),
      );
      expect(foreign._tag).toBe("Dokploy.VaultProviderOfAnotherOrganization");
    }),
  );
});

describe("telemetryProvider", () => {
  const loki: TelemetryApi.TelemetryFields = {
    name: "alchemy-test-loki",
    providerType: "loki",
    signals: ["logs"],
    endpoint: "http://127.0.0.1:1",
    apiKey: secret("key"),
    extraConfig: { "alchemy.owner": "token", username: "u" },
    enabled: false,
  };

  it.effect("creates and reads a row that never holds its credentials", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(TelemetryApi.create(loki));
      expect(created).toEqual({
        telemetryProviderId: "telemetry-1",
        name: "alchemy-test-loki",
        providerType: "loki",
        signals: ["logs"],
        extraConfig: { "alchemy.owner": "token", username: "u" },
        enabled: false,
      });
      expect(fake.bodies("telemetryProvider.create")[0].apiKey).toBe(`${INTEGRATION_CANARY}-key`);
      const probed = yield* answering(
        { "telemetryProvider.one": fixture("telemetry/telemetryProvider.one") },
        TelemetryApi.one("t"),
      );
      expect(Object.keys(probed).sort()).toEqual([
        "enabled",
        "extraConfig",
        "name",
        "providerType",
        "signals",
        "telemetryProviderId",
      ]);
    }),
  );

  it.effect("sends a null extraConfig to clear it, and only the fields given", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(TelemetryApi.create(loki));
      const written = yield* run(TelemetryApi.update("telemetry-1", { extraConfig: null }));
      expect(fake.bodies("telemetryProvider.update")).toEqual([
        { telemetryProviderId: "telemetry-1", extraConfig: null },
      ]);
      expect(written).toEqual({
        row: expect.objectContaining({ extraConfig: null }),
        agentsNotReapplied: false,
      });
    }),
  );

  it.effect("reports a failed agent rewrite without its text", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(TelemetryApi.create(loki));
      fake.bound.add("telemetry-1");
      const written = yield* run(TelemetryApi.update("telemetry-1", { enabled: true }));
      expect(written.agentsNotReapplied).toBe(true);
      expect(JSON.stringify(written)).not.toContain(INTEGRATION_CANARY);
      expect((yield* run(TelemetryApi.serverStatus()))[0]?.telemetryProviderIds).toEqual([
        "telemetry-1",
      ]);
      const trail = yield* secretTrail(fake.layer, [TelemetryApi.remove("telemetry-1")]);
      expect(trail.exits).toEqual(["Success"]);
      expect(trail.text).not.toContain(INTEGRATION_CANARY);
      const probed = yield* answering(
        { "telemetryProvider.remove": fixture("telemetry/telemetryProvider.remove.bound") },
        TelemetryApi.remove("t"),
      );
      expect(probed.agentsNotReapplied).toBe(true);
      expect(JSON.stringify(probed)).not.toContain("Vector");
    }),
  );

  it.effect("reads a missing row and another organization's apart", () =>
    Effect.gen(function* () {
      const gone = yield* failAgainst(
        "telemetryProvider.remove",
        fixture("telemetry/telemetryProvider.remove.not-found"),
        TelemetryApi.remove("t"),
      );
      expect(gone).toMatchObject({ _tag: "Dokploy.TelemetryProviderNotFound" });
      const foreign = yield* failAgainst(
        "telemetryProvider.one",
        fixture("telemetry/telemetryProvider.one.other-organization"),
        TelemetryApi.one("t"),
      );
      expect(foreign._tag).toBe("Dokploy.TelemetryProviderOfAnotherOrganization");
      const status = yield* answering(
        {
          "telemetryProvider.serverStatus": fixture(
            "telemetry/telemetryProvider.serverStatus.bound",
          ),
        },
        TelemetryApi.serverStatus(),
      );
      expect(status).toEqual([
        {
          serverId: "jh0X6APW7FEveOPamRPxE",
          name: "alchemy-test-org-b-server-7157368a",
          telemetryProviderIds: ["cIDY9xmKTAmQKBOFpIIqm"],
          status: "unknown",
        },
      ]);
    }),
  );

  it.effect("gives up on an update or removal after 120 seconds", () =>
    Effect.gen(function* () {
      const silent = fakeIntegrations({
        "telemetryProvider.update": () => Effect.never,
        "telemetryProvider.remove": () => Effect.never,
      });
      for (const call of [TelemetryApi.update("t", { enabled: true }), TelemetryApi.remove("t")]) {
        const fiber = yield* Effect.forkChild(Effect.flip(Effect.provide(call, silent.layer)));
        yield* TestClock.adjust("119 seconds");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        const error = yield* Fiber.join(fiber);
        expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Timeout" });
      }
    }),
  );
});
