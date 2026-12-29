import { Redacted } from "effect";

// The typed configs of DNS and vault providers. Dokploy stores each as
// `jsonb`, masks the secret fields as `********` in every read, returns
// the other fields in plain text, fills some defaults and drops keys it does
// not know. The tables below say, per type, which fields are secrets, which
// are identifiers Dokploy shows in plain text, which are settings, and
// Dokploy's defaults. Secrets are sent with every write and never read
// back: a read keeps only the identifiers and settings, so a read-back
// compares those alone.

/** What Dokploy shows in place of a stored secret. */
export const MASK = "********";

/**
 * `secret`: masked in reads, or (Porkbun's `apiKey`) a credential this
 * provider never reads back. `id`: an identifier Dokploy shows in plain
 * text. `setting`: anything else.
 */
export type FieldKind = "secret" | "id" | "setting";

export interface Field {
  readonly kind: FieldKind;
  /** Dokploy accepts the config without it. */
  readonly optional?: true;
  /** The value Dokploy stores when the field is left out. */
  readonly default?: string;
}

export interface ConfigTable {
  /** Dokploy trims every string of these configs before storing it. */
  readonly trims: boolean;
  readonly types: Readonly<Record<string, Readonly<Record<string, Field>>>>;
}

const secret: Field = { kind: "secret" };
const id: Field = { kind: "id" };
const setting: Field = { kind: "setting" };
const optional: Field = { kind: "setting", optional: true };
const defaulted = (value: string): Field => ({ kind: "setting", optional: true, default: value });

/**
 * DNS provider configs (`db/schema/dns-provider.ts`). Porkbun's `apiKey`
 * is shown in plain text but is a credential, so it is a secret here.
 */
export const DNS_CONFIGS: ConfigTable = {
  trims: true,
  types: {
    cloudflare: { apiToken: secret },
    route53: { accessKeyId: id, secretAccessKey: secret },
    porkbun: { apiKey: secret, secretApiKey: secret },
    infomaniak: { apiToken: secret },
    ovh: {
      endpoint: defaulted("ovh-eu"),
      applicationKey: id,
      applicationSecret: secret,
      consumerKey: secret,
      zone: optional,
    },
  },
};

/** Vault provider configs (`db/schema/vault-provider.ts`). */
export const VAULT_CONFIGS: ConfigTable = {
  trims: false,
  types: {
    hashicorp: { url: setting, token: secret, namespace: optional, mount: defaulted("secret") },
    infisical: {
      siteUrl: defaulted("https://app.infisical.com"),
      clientId: id,
      clientSecret: secret,
      projectId: setting,
      environmentSlug: setting,
      secretPath: defaulted("/"),
    },
    aws: { region: setting, accessKeyId: id, secretAccessKey: secret, endpoint: optional },
    "aws-parameter-store": {
      region: setting,
      accessKeyId: id,
      secretAccessKey: secret,
      endpoint: optional,
      parameterPath: optional,
    },
    doppler: { serviceToken: secret, project: optional, config: optional },
    azure: { vaultUri: setting, tenantId: setting, clientId: id, clientSecret: secret },
    scaleway: {
      region: defaulted("fr-par"),
      projectId: setting,
      secretKey: secret,
      apiUrl: defaulted("https://api.scaleway.com"),
    },
    phase: {
      token: secret,
      appId: setting,
      env: setting,
      path: defaulted("/"),
      apiUrl: defaulted("https://api.phase.dev"),
    },
    onepassword: { serviceAccountToken: secret, environmentId: setting },
  },
};

/** A declared config: its type and its fields, secrets as `Redacted`. */
export interface DeclaredConfig {
  readonly providerType: string;
  readonly [field: string]: string | Redacted.Redacted<string> | undefined;
}

/** A config as a read shows it: the type and its identifiers and settings only. */
export interface PlainConfig {
  readonly providerType: string;
  readonly [field: string]: string | undefined;
}

const fieldsOf = (table: ConfigTable, providerType: string) =>
  Object.hasOwn(table.types, providerType) ? table.types[providerType] : undefined;

const plainText = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

/** Whether `table` knows `providerType`. */
export const isKnownType = (table: ConfigTable, providerType: string) =>
  fieldsOf(table, providerType) !== undefined;

/**
 * The secret fields of `declared` whose value is the mask. Dokploy would
 * keep the stored secret for those, so a declared mask is refused.
 */
export const maskedSecrets = (table: ConfigTable, declared: DeclaredConfig) =>
  Object.entries(fieldsOf(table, declared.providerType) ?? {})
    .filter(([name, field]) => {
      const value = declared[name];
      return field.kind === "secret" && value !== undefined && plainText(value) === MASK;
    })
    .map(([name]) => name);

/**
 * The config to send: the type and every field the table lists that is
 * declared, secrets unwrapped. Use it only to build a request body.
 */
export const requestConfig = (table: ConfigTable, declared: DeclaredConfig) => {
  const body: Record<string, string> = { providerType: declared.providerType };
  for (const name of Object.keys(fieldsOf(table, declared.providerType) ?? {})) {
    const value = declared[name];
    if (value !== undefined) body[name] = plainText(value);
  }
  return body;
};

/**
 * A stored config's identifiers and settings, without a secret, or
 * `undefined` for a type the table does not know. Non-string values are
 * left out.
 */
export const plainConfig = (
  table: ConfigTable,
  stored: { readonly providerType: string; readonly [field: string]: unknown },
): PlainConfig | undefined => {
  const fields = fieldsOf(table, stored.providerType);
  if (fields === undefined) return undefined;
  const plain: Record<string, string> = { providerType: stored.providerType };
  for (const [name, field] of Object.entries(fields)) {
    const value = stored[name];
    if (field.kind !== "secret" && typeof value === "string") plain[name] = value;
  }
  return plain as PlainConfig;
};

/** The identifiers and settings of a declared config, as Dokploy would store them. */
export const expectedConfig = (table: ConfigTable, declared: DeclaredConfig): PlainConfig => {
  const fields = fieldsOf(table, declared.providerType) ?? {};
  const plain: Record<string, string> = { providerType: declared.providerType };
  for (const [name, field] of Object.entries(fields)) {
    if (field.kind === "secret") continue;
    const value = declared[name];
    const text = value === undefined ? undefined : plainText(value);
    const stored = text === undefined ? field.default : table.trims ? text.trim() : text;
    if (stored !== undefined) plain[name] = stored;
  }
  return plain as PlainConfig;
};

/**
 * The fields of `declared` a read does not show as stored, Dokploy's
 * defaults applied on both sides, as `config.<field>`: the type alone when
 * it differs. Secrets are not compared; a read never shows them.
 */
export const unappliedConfig = (
  table: ConfigTable,
  declared: DeclaredConfig,
  read: PlainConfig,
) => {
  if (declared.providerType !== read.providerType) return ["config.providerType"];
  const expected = expectedConfig(table, declared);
  return Object.entries(fieldsOf(table, declared.providerType) ?? {})
    .filter(
      ([name, field]) =>
        field.kind !== "secret" &&
        (expected[name] ?? field.default) !== (read[name] ?? field.default),
    )
    .map(([name]) => `config.${name}`);
};

/** Whether a read shows what `declared` would store, as {@link unappliedConfig} compares them. */
export const sameConfig = (table: ConfigTable, declared: DeclaredConfig, read: PlainConfig) =>
  unappliedConfig(table, declared, read).length === 0;
