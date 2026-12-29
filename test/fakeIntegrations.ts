import type { Reply } from "./fakeDokploy.ts";
import { failure } from "./fakeOrg.ts";
import { lost, type Intercept } from "./fakeReferences.ts";
import { intercepted, ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps the AI, DNS, vault and telemetry providers
// of one organization in memory, and answers as Dokploy v0.31.4 does
// (`probes/fixtures/org-b/`): AI reads leave the key out or mask it, DNS
// and vault reads mask their secret config fields as `********` and fill
// vault defaults, telemetry reads never return the endpoint or the
// credentials. A DNS or vault write that takes a name already in use fails
// with a 500 whose message quotes the query's parameters, the stored
// secrets included, and so does an AI update without its key; a write to a
// telemetry provider marked as bound reports a `warning` quoting
// {@link INTEGRATION_CANARY}. Rows of {@link OTHER_ORGANIZATION} answer as
// another organization's. Every request is recorded.

export const INTEGRATION_CANARY = "alchemy-test-integration-canary-3f8d";
export const OTHER_ORGANIZATION = "org-other";

const MASK = "********";

const DNS_SECRETS = [
  "apiToken",
  "secretAccessKey",
  "secretApiKey",
  "applicationSecret",
  "consumerKey",
];
const VAULT_SECRETS = [
  "token",
  "clientSecret",
  "secretAccessKey",
  "serviceToken",
  "secretKey",
  "serviceAccountToken",
];
const VAULT_DEFAULTS: Record<string, Record<string, string>> = {
  hashicorp: { mount: "secret" },
  infisical: { siteUrl: "https://app.infisical.com", secretPath: "/" },
  scaleway: { region: "fr-par", apiUrl: "https://api.scaleway.com" },
  phase: { path: "/", apiUrl: "https://api.phase.dev" },
};

const masked = (config: Record<string, unknown>, secrets: ReadonlyArray<string>) =>
  Object.fromEntries(
    Object.entries(config).map(([key, value]) => [key, secrets.includes(key) ? MASK : value]),
  );

/** Dokploy's 500 for a failed query: the SQL and every parameter. */
const failedQuery = (procedure: string, params: ReadonlyArray<unknown>) =>
  failure(
    procedure,
    500,
    `Failed query: insert into "row" values ($1, $2)\nparams: ${params
      .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join(",")}`,
  );

export const fakeIntegrations = (routes: Record<string, Route> = {}) => {
  const ais = new Map<string, Record<string, any>>();
  const allowlist: Array<{ name: string; apiUrl: string }> = [];
  const dns = new Map<string, Record<string, any>>();
  const vaults = new Map<string, Record<string, any>>();
  const telemetry = new Map<string, Record<string, any>>();
  /** Telemetry provider ids bound to an agent, which Dokploy rewrites on a shipping change. */
  const bound = new Set<string>();
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0 };
  const next = (kind: string) => `${kind}-${++state.ids}`;

  const allowed = (apiUrl: string) =>
    allowlist.length === 0 ||
    allowlist.some((entry) => entry.apiUrl.replace(/\/$/, "") === apiUrl.replace(/\/$/, ""));

  /** The row of `map` by id, or Dokploy's 404 or another organization's 401. */
  const owned = (
    map: Map<string, Record<string, any>>,
    procedure: string,
    id: string,
    notFound: string,
    foreign: string,
  ): Record<string, any> | Reply => {
    const row = map.get(id);
    if (row === undefined) return failure(procedure, 404, notFound);
    if (row.organizationId !== "org-1") return failure(procedure, 401, foreign);
    return row;
  };
  const isReply = (value: Record<string, any> | Reply): value is Reply =>
    "status" in value && "body" in value;

  const inScope = (map: Map<string, Record<string, any>>) =>
    [...map.values()].filter((row) => row.organizationId === "org-1");

  const taken = (map: Map<string, Record<string, any>>, name: string, except?: object) =>
    inScope(map).some((row) => row.name === name && row !== except);

  const dnsRow = (row: Record<string, any>) => ({
    ...row,
    config: masked(row.config, DNS_SECRETS),
  });
  const vaultRow = (row: Record<string, any>) => ({
    ...row,
    config: masked(row.config, VAULT_SECRETS),
  });
  const telemetryRow = ({ endpoint: _e, apiKey: _k, apiSecret: _s, ...row }: Record<string, any>) =>
    row;

  const vaultConfig = (config: Record<string, unknown>) => ({
    ...VAULT_DEFAULTS[String(config.providerType)],
    ...config,
  });

  const SHIPPING = [
    "providerType",
    "signals",
    "endpoint",
    "apiKey",
    "apiSecret",
    "extraConfig",
    "enabled",
  ];
  const warning = (id: string) =>
    bound.has(id)
      ? { warning: `The Vector agent could not be re-applied on s1: ${INTEGRATION_CANARY}` }
      : {};

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "ai.create": (body) => {
      if (!allowed(body.apiUrl)) {
        return failure(
          "ai.create",
          403,
          "This API URL is not in your organization's allowed AI providers",
        );
      }
      const aiId = next("ai");
      ais.set(aiId, {
        aiId,
        ...body,
        organizationId: "org-1",
        createdAt: "2026-12-02T00:00:00.000Z",
      });
      return ok([]);
    },
    "ai.getAll": () => ok(inScope(ais).map(({ apiKey: _, ...row }) => row)),
    "ai.one": (_body, url) => {
      const row = ais.get(url.searchParams.get("aiId") ?? "");
      return row === undefined || row.organizationId !== "org-1"
        ? failure("ai.one", 404, "AI settings not found")
        : ok({ ...row, apiKey: MASK });
    },
    "ai.update": (body) => {
      const row = ais.get(body.aiId);
      if (row === undefined || row.organizationId !== "org-1") {
        return failure("ai.update", 404, "AI settings not found");
      }
      if (!allowed(body.apiUrl ?? row.apiUrl)) {
        return failure(
          "ai.update",
          403,
          "This API URL is not in your organization's allowed AI providers",
        );
      }
      if (body.apiKey === undefined) {
        return failedQuery("ai.update", [row.aiId, row.name, row.apiUrl, row.apiKey]);
      }
      if (body.apiKey === MASK && body.apiUrl !== row.apiUrl) {
        return failure(
          "ai.update",
          400,
          "Changing the API URL requires entering the API key again",
        );
      }
      Object.assign(row, body, body.apiKey === MASK ? { apiKey: row.apiKey } : {});
      return ok([]);
    },
    "ai.delete": (body) => {
      const row = ais.get(body.aiId);
      if (row === undefined || row.organizationId !== "org-1") {
        return failure("ai.delete", 404, "AI settings not found");
      }
      ais.delete(body.aiId);
      return ok(true);
    },
    "ai.getCustomProviders": () => ok([...allowlist]),
    "ai.saveCustomProviders": (body) => {
      allowlist.splice(0, allowlist.length, ...body.providers);
      return ok([...allowlist]);
    },
    "dnsProvider.create": (body) => {
      if (taken(dns, body.name)) {
        return failedQuery("dnsProvider.create", [next("dns"), body.name, body.config]);
      }
      const dnsProviderId = next("dns");
      const row = {
        dnsProviderId,
        name: body.name,
        providerType: body.config.providerType,
        config: body.config,
        organizationId: "org-1",
        createdAt: "2026-12-02T00:00:00.000Z",
      };
      dns.set(dnsProviderId, row);
      return ok(dnsRow(row));
    },
    "dnsProvider.all": () => ok(inScope(dns).map(dnsRow)),
    "dnsProvider.one": (_body, url) => {
      const row = owned(
        dns,
        "dnsProvider.one",
        url.searchParams.get("dnsProviderId") ?? "",
        "DNS provider not found",
        "You are not allowed to access this DNS provider",
      );
      return isReply(row) ? row : ok(dnsRow(row));
    },
    "dnsProvider.update": (body) => {
      const row = owned(
        dns,
        "dnsProvider.update",
        body.dnsProviderId,
        "DNS provider not found",
        "You are not allowed to access this DNS provider",
      );
      if (isReply(row)) return row;
      const config = Object.fromEntries(
        Object.entries(body.config).map(([key, value]) => [
          key,
          value === MASK ? row.config[key] : value,
        ]),
      );
      if (taken(dns, body.name, row)) {
        return failedQuery("dnsProvider.update", [
          body.name,
          config.providerType,
          config,
          row.dnsProviderId,
        ]);
      }
      Object.assign(row, { name: body.name, providerType: config.providerType, config });
      return ok(dnsRow(row));
    },
    "dnsProvider.remove": (body) => {
      const row = owned(
        dns,
        "dnsProvider.remove",
        body.dnsProviderId,
        "DNS provider not found",
        "You are not allowed to access this DNS provider",
      );
      if (isReply(row)) return row;
      dns.delete(body.dnsProviderId);
      return ok(true);
    },
    "vaultProvider.create": (body) => {
      if (body.assignments.some((entry: any) => !entry.projectId.startsWith("p"))) {
        return failure(
          "vaultProvider.create",
          400,
          "Assignment references a project outside this organization",
        );
      }
      if (taken(vaults, body.name)) {
        return failedQuery("vaultProvider.create", [next("vault"), body.name, body.config]);
      }
      const vaultProviderId = next("vault");
      const row = {
        vaultProviderId,
        name: body.name,
        providerType: body.config.providerType,
        config: vaultConfig(body.config),
        assignments: body.assignments.map((entry: any) => ({ environmentIds: [], ...entry })),
        organizationId: "org-1",
        createdAt: "2026-12-02T00:00:00.000Z",
      };
      vaults.set(vaultProviderId, row);
      return ok(vaultRow(row));
    },
    "vaultProvider.all": () => ok(inScope(vaults).map(vaultRow)),
    "vaultProvider.one": (_body, url) => {
      const row = owned(
        vaults,
        "vaultProvider.one",
        url.searchParams.get("vaultProviderId") ?? "",
        "Vault provider not found",
        "You are not allowed to access this vault provider",
      );
      return isReply(row) ? row : ok(vaultRow(row));
    },
    "vaultProvider.update": (body) => {
      const row = owned(
        vaults,
        "vaultProvider.update",
        body.vaultProviderId,
        "Vault provider not found",
        "You are not allowed to access this vault provider",
      );
      if (isReply(row)) return row;
      if (taken(vaults, body.name, row)) {
        return failedQuery("vaultProvider.update", [body.name, row.config, row.vaultProviderId]);
      }
      Object.assign(row, {
        name: body.name,
        providerType: body.config.providerType,
        config: vaultConfig(body.config),
        assignments: body.assignments.map((entry: any) => ({ environmentIds: [], ...entry })),
      });
      return ok(vaultRow(row));
    },
    "vaultProvider.remove": (body) => {
      const row = owned(
        vaults,
        "vaultProvider.remove",
        body.vaultProviderId,
        "Vault provider not found",
        "You are not allowed to access this vault provider",
      );
      if (isReply(row)) return row;
      vaults.delete(body.vaultProviderId);
      return ok(true);
    },
    "telemetryProvider.create": (body) => {
      const telemetryProviderId = next("telemetry");
      const row = {
        telemetryProviderId,
        name: body.name,
        providerType: body.providerType,
        signals: body.signals,
        endpoint: body.endpoint ?? null,
        apiKey: body.apiKey ?? null,
        apiSecret: body.apiSecret ?? null,
        extraConfig: body.extraConfig ?? null,
        enabled: body.enabled ?? true,
        organizationId: "org-1",
        createdAt: "2026-12-02T00:00:00.000Z",
      };
      telemetry.set(telemetryProviderId, row);
      return ok(telemetryRow(row));
    },
    "telemetryProvider.all": () => ok(inScope(telemetry).map(telemetryRow)),
    "telemetryProvider.one": (_body, url) => {
      const row = owned(
        telemetry,
        "telemetryProvider.one",
        url.searchParams.get("telemetryProviderId") ?? "",
        "Provider not found",
        "You are not allowed to access this provider",
      );
      return isReply(row) ? row : ok(telemetryRow(row));
    },
    "telemetryProvider.update": (body) => {
      const row = owned(
        telemetry,
        "telemetryProvider.update",
        body.telemetryProviderId,
        "Provider not found",
        "You are not allowed to access this provider",
      );
      if (isReply(row)) return row;
      const { telemetryProviderId, ...fields } = body;
      const shipping = SHIPPING.some(
        (key) => key in fields && JSON.stringify(fields[key]) !== JSON.stringify(row[key]),
      );
      if (fields.providerType !== undefined && fields.providerType !== row.providerType) {
        Object.assign(row, { endpoint: null, apiKey: null, apiSecret: null, extraConfig: null });
      }
      const extraConfig =
        fields.extraConfig === undefined
          ? row.extraConfig
          : fields.extraConfig === null
            ? null
            : { ...row.extraConfig, ...fields.extraConfig };
      Object.assign(row, fields, { extraConfig });
      return ok({
        ...telemetryRow(row),
        reapplied: shipping && bound.has(telemetryProviderId),
        ...(shipping ? warning(telemetryProviderId) : {}),
      });
    },
    "telemetryProvider.remove": (body) => {
      const row = owned(
        telemetry,
        "telemetryProvider.remove",
        body.telemetryProviderId,
        "Provider not found",
        "You are not allowed to access this provider",
      );
      if (isReply(row)) return row;
      telemetry.delete(body.telemetryProviderId);
      const answer = { ...telemetryRow(row), ...warning(body.telemetryProviderId) };
      bound.delete(body.telemetryProviderId);
      return ok(answer);
    },
    "telemetryProvider.serverStatus": () =>
      ok([
        {
          serverId: null,
          name: "Dokploy",
          ipAddress: null,
          telemetryProviderIds: [...bound],
          status: bound.size === 0 ? "stopped" : "running",
        },
      ]),
  };

  const fake = recordingDokploy({ ...intercepted(real, () => intercepts), ...routes });
  const reset = () => {
    for (const map of [ais, dns, vaults, telemetry]) map.clear();
    allowlist.length = 0;
    bound.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    state.ids = 0;
  };
  return { ...fake, ais, allowlist, dns, vaults, telemetry, bound, intercepts, reset };
};

export type FakeIntegrations = ReturnType<typeof fakeIntegrations>;
