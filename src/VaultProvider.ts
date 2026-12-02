import { randomUUID } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect, Redacted, Result, Schema } from "effect";
import { IdsOf, query, whenNotFound } from "./api/operation.ts";
import * as UserApi from "./api/user.ts";
import * as VaultApi from "./api/vaultProvider.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import {
  isKnownType,
  MASK,
  sameConfig,
  VAULT_CONFIGS,
  type DeclaredConfig,
  type PlainConfig,
} from "./internal/MaskedConfig.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { everywhere, vaultUsers, type VaultUser, type Within } from "./internal/VaultReferences.ts";
import type { Providers } from "./Providers.ts";

export { VaultInventoryIncomplete, type VaultUser } from "./internal/VaultReferences.ts";

const TYPE = "Dokploy.VaultProvider";

type Secret = Redacted.Redacted<string>;

/**
 * Where Dokploy reads secrets from, and the credential it reads them
 * with. The credential is `Redacted`: sent with every write and never read
 * back, so one changed in the dashboard is not seen. A field left out
 * takes Dokploy's default.
 */
export type VaultConfig =
  | {
      readonly providerType: "hashicorp";
      readonly url: string;
      readonly token: Secret;
      readonly namespace?: string;
      /** Default `secret`. */
      readonly mount?: string;
    }
  | {
      readonly providerType: "infisical";
      /** Default `https://app.infisical.com`. */
      readonly siteUrl?: string;
      readonly clientId: string;
      readonly clientSecret: Secret;
      readonly projectId: string;
      readonly environmentSlug: string;
      /** Default `/`. */
      readonly secretPath?: string;
    }
  | {
      readonly providerType: "aws";
      readonly region: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: Secret;
      readonly endpoint?: string;
    }
  | {
      readonly providerType: "aws-parameter-store";
      readonly region: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: Secret;
      readonly endpoint?: string;
      /** Empty, or a path starting with `/`. */
      readonly parameterPath?: string;
    }
  | {
      readonly providerType: "doppler";
      readonly serviceToken: Secret;
      readonly project?: string;
      readonly config?: string;
    }
  | {
      readonly providerType: "azure";
      readonly vaultUri: string;
      readonly tenantId: string;
      readonly clientId: string;
      readonly clientSecret: Secret;
    }
  | {
      readonly providerType: "scaleway";
      /** Default `fr-par`. */
      readonly region?: string;
      readonly projectId: string;
      readonly secretKey: Secret;
      /** Default `https://api.scaleway.com`. */
      readonly apiUrl?: string;
    }
  | {
      readonly providerType: "phase";
      readonly token: Secret;
      readonly appId: string;
      readonly env: string;
      /** Default `/`. */
      readonly path?: string;
      /** Default `https://api.phase.dev`. */
      readonly apiUrl?: string;
    };

/** A project whose deploys may use the provider, and which of its environments: none means all. */
export interface VaultAssignment {
  readonly projectId: string;
  readonly environmentIds?: ReadonlyArray<string>;
}

export interface VaultProviderProps {
  /**
   * The name env text refers to the provider by, in
   * `${{vault.<name>.<ref>}}`: letters, digits, `-` and `_`, at most 64,
   * unique in the organization. Changing it replaces the provider; the old
   * one is deleted only once no env names it.
   */
  name: string;
  config: VaultConfig;
  /** The projects and environments whose deploys may use it. Default none. */
  assignments?: ReadonlyArray<VaultAssignment>;
  /**
   * Send the same credential when the URL moves to another host or the
   * type changes. Without it such a change needs a new credential.
   */
  reuseCredentialAtNewUrl?: boolean;
}

export interface VaultProviderAttributes {
  vaultProviderId: string;
  /** The name env text refers to the provider by. */
  name: string;
  /** The config's type, identifiers and settings, as Dokploy holds them; never a credential. */
  config: PlainConfig;
  /** Sorted by project id, each with its environment ids sorted. */
  assignments: ReadonlyArray<VaultApi.Assignment>;
  /** The Dokploy instance and organization the provider lives in. */
  target: TargetStamp;
  /** The create's random token, the row's first name, kept to find a late duplicate. */
  attempt?: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * renamed: the random token the create sends as its name, which is the
 * only thing a retry claims a provider by, and then the row's id.
 */
interface VaultAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly vaultProviderId?: string;
  readonly name?: undefined;
}

type Recorded = VaultProviderAttributes | VaultAttempt;

export type VaultProvider = Resource<
  "Dokploy.VaultProvider",
  VaultProviderProps,
  VaultProviderAttributes,
  never,
  Providers
>;

/** A prop is invalid or not supported. Nothing was sent, and the value is not repeated here. */
export class VaultProviderInvalidProps extends Data.TaggedError(
  "Dokploy.VaultProviderInvalidProps",
)<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy VaultProvider ${this.reason} Nothing was written.`;
  }
}

/**
 * The props or the target ask for something this provider does not do:
 * adopt an existing vault provider, write to Dokploy Cloud, or manage one
 * with a member's API key. Nothing was written.
 */
export class VaultProviderUnsupported extends Data.TaggedError("Dokploy.VaultProviderUnsupported")<{
  readonly reason: "adoption" | "cloud" | "role";
}> {
  override get message() {
    switch (this.reason) {
      case "adoption":
        return "Adopting an existing Dokploy vault provider is not supported, so nothing was written. Remove vaultProviderId to create a new one.";
      case "cloud":
        return "This provider manages vault providers on self-hosted Dokploy only, not Dokploy Cloud, so nothing was written.";
      case "role":
        return "A Dokploy vault provider needs an owner's or an admin's API key, so that the env that names it can be read before it is deleted or narrowed. Nothing was written.";
    }
  }
}

/** Another vault provider of the organization holds the name, so nothing was written. */
export class VaultProviderNameTaken extends Data.TaggedError("Dokploy.VaultProviderNameTaken")<{
  readonly vaultName: string;
  /** The provider that holds it. */
  readonly vaultProviderId: string;
}> {
  override get message() {
    return `Dokploy vault provider ${this.vaultProviderId} already has the name ${this.vaultName}, and names are unique in an organization, so nothing was written. Choose another name, or remove that provider.`;
  }
}

/**
 * Env text names the provider where it would stop applying: deleting it
 * or dropping the assignment would fail those deploys. Nothing was
 * changed.
 */
export class VaultProviderStillReferenced extends Data.TaggedError(
  "Dokploy.VaultProviderStillReferenced",
)<{
  readonly vaultProviderId: string;
  readonly vaultName: string;
  readonly users: ReadonlyArray<VaultUser>;
}> {
  override get message() {
    const users = this.users.map((user) => `${user.kind} ${user.id}`).join(", ");
    return `The env of ${users} refers to Dokploy vault provider ${this.vaultProviderId} as ${this.vaultName}, so it was neither deleted nor narrowed: their next deploy would fail. Remove the references, then run again.`;
  }
}

/**
 * The URL moves to another host, or the type changes, and the credential
 * is not shown to be a new one, so nothing was written: Dokploy would
 * hand the old host's credential to the new one.
 */
export class VaultProviderCredentialReused extends Data.TaggedError(
  "Dokploy.VaultProviderCredentialReused",
)<{
  readonly vaultProviderId: string | undefined;
}> {
  override get message() {
    const id = this.vaultProviderId === undefined ? "" : ` ${this.vaultProviderId}`;
    return `The config of Dokploy vault provider${id} now points at another host or type, and its credential is not shown to be a new one, so nothing was written: Dokploy would send the old credential there. Give a new credential in the same change, or set reuseCredentialAtNewUrl: true.`;
  }
}

/**
 * The row no longer has the name state records, so it is not shown to
 * be this resource's. Nothing was changed.
 */
export class VaultProviderOwnershipChanged extends Data.TaggedError(
  "Dokploy.VaultProviderOwnershipChanged",
)<{
  readonly vaultProviderId: string;
}> {
  override get message() {
    return `Dokploy vault provider ${this.vaultProviderId} no longer has the name this resource gave it, so it is not shown to be this resource's. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * The provider has another name than the one declared, and this deploy
 * updates it instead of replacing it: the name was not known when the
 * deploy was planned, or the deploy resumes a destroy that did not finish.
 * Nothing was changed.
 */
export class VaultProviderNameChanged extends Data.TaggedError("Dokploy.VaultProviderNameChanged")<{
  readonly vaultProviderId: string;
}> {
  override get message() {
    return `Dokploy vault provider ${this.vaultProviderId} has another name than the one declared, which changes only by replacing it, and this deploy did not plan a replacement: the name was not known when it was planned, or it resumes a destroy that did not finish. Nothing was changed. Deploy again once the name is known, or, after a destroy that did not finish, deploy it with the name it has first.`;
  }
}

/**
 * Dokploy was sent the create, and no provider holds its token. The next
 * deploy looks for the token again and creates only if none holds it.
 */
export class VaultProviderCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.VaultProviderCreateUnconfirmed",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy was sent the create of the vault provider of ${this.fqn}, but no provider holds its token. Deploy again: it looks for the token first and creates only if none holds it.`;
  }
}

/**
 * The row's config URL carries user info, a query or a fragment, set
 * outside the stack, so it was not read: state, plans and drift reports
 * would show it in clear. Nothing was changed.
 */
export class VaultProviderUnsafeUrl extends Data.TaggedError("Dokploy.VaultProviderUnsafeUrl")<{
  readonly vaultProviderId: string;
  readonly field: string;
}> {
  override get message() {
    return `Dokploy vault provider ${this.vaultProviderId} holds a ${this.field} with user info, a query or a fragment, which state and plans would show in clear, so it was not read. Nothing was changed. Remove them in the dashboard, or deploy, which writes the declared URL.`;
  }
}

/** Dokploy accepted the write, but a read right after it does not hold every declared field. */
export class VaultProviderWriteNotApplied extends Data.TaggedError(
  "Dokploy.VaultProviderWriteNotApplied",
)<{
  readonly vaultProviderId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of vault provider ${this.vaultProviderId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/** The provider the state records no longer exists, so nothing was written to it. */
export class VaultProviderGone extends Data.TaggedError("Dokploy.VaultProviderGone")<{
  readonly vaultProviderId: string;
}> {
  override get message() {
    return `Dokploy vault provider ${this.vaultProviderId}, which the state records, no longer exists. Deploy again: the plan then replaces it. If its destroy did not finish, finish that first.`;
  }
}

/** Dokploy answered the delete, but the provider is still there. */
export class VaultProviderDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.VaultProviderDeleteUnconfirmed",
)<{
  readonly vaultProviderId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of vault provider ${this.vaultProviderId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The provider would be created where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost could
 * not be found again. Nothing was written.
 */
export class VaultProviderRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.VaultProviderRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy vault provider of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class VaultProviderTypeChanged extends Data.TaggedError("Dokploy.VaultProviderTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("VaultProvider", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class VaultProviderRenameUnsupported extends Data.TaggedError(
  "Dokploy.VaultProviderRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("VaultProvider", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in. */
export interface DesiredVault {
  readonly name: string;
  readonly config: DeclaredConfig;
  readonly assignments: ReadonlyArray<VaultApi.Assignment>;
  readonly reuseCredentialAtNewUrl: boolean;
}

const invalid = (field: string, reason: string) => new VaultProviderInvalidProps({ field, reason });

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

// Dokploy's name rule (`db/schema/vault-provider.ts`).
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** Each type's URL field: where its credential goes. */
const URL_FIELDS: Readonly<Record<string, string>> = {
  hashicorp: "url",
  infisical: "siteUrl",
  aws: "endpoint",
  "aws-parameter-store": "endpoint",
  azure: "vaultUri",
  scaleway: "apiUrl",
  phase: "apiUrl",
};

const URL_NAMES = new Set(Object.values(URL_FIELDS));

const SECRET_NAMES = new Set(
  Object.values(VAULT_CONFIGS.types).flatMap((fields) =>
    Object.entries(fields)
      .filter(([, field]) => field.kind === "secret")
      .map(([name]) => name),
  ),
);

const fieldsOf = (providerType: string) => VAULT_CONFIGS.types[providerType] ?? {};

/**
 * Why `value` is not an `http` or `https` URL without user info, query or
 * fragment, or `undefined`. A URL is a plain prop, so a credential in it
 * would sit in state and plans in clear.
 */
const urlProblem = (value: unknown): string | undefined => {
  if (!isText(value)) return "must be a non-empty string.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be an absolute http or https URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "must be an absolute http or https URL.";
  }
  if (url.username !== "" || url.password !== "" || value.includes("@")) {
    return "must not carry user info: state and plans keep a URL in clear.";
  }
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(value)) {
    return "must not carry a query or fragment: state and plans keep a URL in clear.";
  }
  return undefined;
};

/** Why `value` is not a credential this provider sends, or `undefined`. */
const secretProblem = (value: unknown): string | undefined => {
  if (!Redacted.isRedacted(value) || !isText(Redacted.value(value))) {
    return "must be a Redacted non-empty string, so it never shows in logs or plans.";
  }
  // Dokploy would keep the stored secret, and the read-back could not tell.
  if (Redacted.value(value) === MASK) return "must not be Dokploy's mask, ********.";
  return undefined;
};

/**
 * Fail on the first config field already known that a URL or secret check
 * refuses, whatever the type: the plan checks no prop of a new resource
 * until every prop is known, and would print and record it.
 */
const checkPending = Effect.fn(function* (props: unknown) {
  const config = isPlainObject(props) ? props.config : undefined;
  if (!isPlainObject(config)) return;
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined || !isResolved(value)) continue;
    const problem = URL_NAMES.has(key)
      ? urlProblem(value)
      : SECRET_NAMES.has(key)
        ? secretProblem(value)
        : undefined;
    if (problem !== undefined) return yield* invalid(`config.${key}`, problem);
  }
});

const checkConfig = Effect.fn(function* (config: unknown) {
  if (!isPlainObject(config)) return yield* invalid("config", "must be an object.");
  const { providerType } = config;
  if (typeof providerType !== "string" || !isKnownType(VAULT_CONFIGS, providerType)) {
    return yield* invalid("config.providerType", "is not a vault provider type Dokploy knows.");
  }
  const fields = fieldsOf(providerType);
  for (const [key, value] of Object.entries(config)) {
    if (key === "providerType" || value === undefined) continue;
    const field = fields[key];
    if (field === undefined) {
      return yield* invalid(`config.${key}`, `is not a field of ${providerType} configs.`);
    }
    const problem =
      field.kind === "secret"
        ? secretProblem(value)
        : URL_FIELDS[providerType] === key
          ? urlProblem(value)
          : typeof value === "string" && (field.optional === true || isText(value))
            ? undefined
            : "must be a non-empty string.";
    if (problem !== undefined) return yield* invalid(`config.${key}`, problem);
  }
  for (const [key, field] of Object.entries(fields)) {
    if (config[key] === undefined && field.optional !== true) {
      return yield* invalid(`config.${key}`, "is required.");
    }
  }
  const path = config.parameterPath;
  if (
    typeof path === "string" &&
    (path.trim() !== path || (path !== "" && !path.startsWith("/")))
  ) {
    return yield* invalid(
      "config.parameterPath",
      "must be empty or a path starting with /, without surrounding blanks.",
    );
  }
  return config as DeclaredConfig;
});

const checkAssignments = Effect.fn(function* (value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return yield* invalid("assignments", "must be an array.");
  const assignments: Array<VaultApi.Assignment> = [];
  for (const [index, entry] of value.entries()) {
    const field = `assignments[${index}]`;
    if (!isPlainObject(entry) || !isText(entry.projectId)) {
      return yield* invalid(field, "must be an object with a projectId.");
    }
    const unknown = Object.keys(entry).find(
      (key) => key !== "projectId" && key !== "environmentIds",
    );
    if (unknown !== undefined) return yield* invalid(`${field}.${unknown}`, "is not a field.");
    const environmentIds = entry.environmentIds ?? [];
    if (!Array.isArray(environmentIds) || !environmentIds.every(isText)) {
      return yield* invalid(`${field}.environmentIds`, "must be an array of environment ids.");
    }
    if (assignments.some((other) => other.projectId === entry.projectId)) {
      return yield* invalid(field, "names a project another assignment names.");
    }
    assignments.push({ projectId: entry.projectId, environmentIds: [...new Set(environmentIds)] });
  }
  return VaultApi.normalizeAssignments(assignments);
});

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: VaultProviderProps) {
  if ((props as { readonly vaultProviderId?: unknown }).vaultProviderId !== undefined) {
    return yield* new VaultProviderUnsupported({ reason: "adoption" });
  }
  if (typeof props.name !== "string" || !NAME.test(props.name)) {
    return yield* invalid(
      "name",
      "must be 1 to 64 letters, digits, - or _, the names Dokploy accepts.",
    );
  }
  const config = yield* checkConfig(props.config);
  const assignments = yield* checkAssignments(props.assignments);
  const reuse = props.reuseCredentialAtNewUrl;
  if (reuse !== undefined && typeof reuse !== "boolean") {
    return yield* invalid("reuseCredentialAtNewUrl", "must be a boolean.");
  }
  return {
    name: props.name,
    config,
    assignments,
    reuseCredentialAtNewUrl: reuse === true,
  } satisfies DesiredVault;
});

/**
 * A Dokploy vault provider: a HashiCorp Vault, Infisical, AWS Secrets
 * Manager, AWS Parameter Store, Doppler, Azure Key Vault, Scaleway or
 * Phase connection that deploys of the assigned projects and environments
 * read secrets from. Env text refers to it by name, as
 * `${{vault.<name>.<ref>}}`, and Dokploy resolves the reference at each
 * deploy.
 *
 * The provider is created with a token as its name and no assignment, so
 * nothing can use it before the full write. Dokploy deletes a provider,
 * and narrows its assignments, without checking what refers to it; this
 * resource reads the env of every service, environment and project
 * concerned first and refuses while any refers to it. That needs an
 * owner's or an admin's API key. Changing the name replaces it. Existing
 * vault providers cannot be adopted, and leak scans cannot find these:
 * the row has no marker, only the id state records.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const project = yield* Dokploy.Project("App", { name: "app" });
 * const vault = yield* Dokploy.VaultProvider("Vault", {
 *   name: "team-vault",
 *   config: {
 *     providerType: "hashicorp",
 *     url: "https://vault.example.com",
 *     token: Redacted.make(process.env.VAULT_TOKEN!),
 *   },
 *   assignments: [{ projectId: project.projectId }],
 * });
 * // In an env of that project: DATABASE_URL=${{vault.team-vault.app/db:url}}
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a config URL with user info, a query or
 * a fragment, or a credential that is not `Redacted`, makes it die with
 * `VaultProviderInvalidProps` before the plan can print it.
 */
export const VaultProvider = guardDeclaration(Resource<VaultProvider>(TYPE), checkPending);

/** The name a create sends: a random token only this attempt knows, which Dokploy's name rule accepts. */
const attemptName = (token: string) => `alchemy-attempt-${token}`;

/**
 * Where a config's credential goes: its type and the origin of its URL,
 * Dokploy's default applied.
 */
const authorityOf = (config: {
  readonly providerType: string;
  readonly [field: string]: unknown;
}) => {
  const field = URL_FIELDS[config.providerType];
  const declared = field === undefined ? undefined : config[field];
  const url =
    typeof declared === "string"
      ? declared
      : field === undefined
        ? undefined
        : fieldsOf(config.providerType)[field]?.default;
  if (url === undefined) return config.providerType;
  try {
    return `${config.providerType} ${new URL(url).origin}`;
  } catch {
    return `${config.providerType} ${url}`;
  }
};

const secretsOf = (config: DeclaredConfig) =>
  Object.entries(fieldsOf(config.providerType)).flatMap(([name, field]) => {
    const value = config[name];
    return field.kind === "secret" && Redacted.isRedacted(value) ? [Redacted.value(value)] : [];
  });

/** The config a provider was last written with, as far as it is known. */
interface Before {
  readonly config: { readonly providerType: string; readonly [field: string]: unknown };
  /** The declared config, with its credential; absent when only a read of the row is known. */
  readonly declared?: DeclaredConfig;
}

/**
 * Fail when the credential would go to another host or type than the one
 * it was sent to, unless the change gives a new credential or allows the
 * reuse. Without the declared config it was sent with, the credential is
 * not shown to be new.
 */
const checkAuthority = (
  desired: DesiredVault,
  before: Before | undefined,
  vaultProviderId: string | undefined,
) => {
  if (before === undefined || desired.reuseCredentialAtNewUrl) return Effect.void;
  if (authorityOf(before.config) === authorityOf(desired.config)) return Effect.void;
  const old = before.declared === undefined ? undefined : secretsOf(before.declared);
  return old !== undefined && !secretsOf(desired.config).some((value) => old.includes(value))
    ? Effect.void
    : Effect.fail(new VaultProviderCredentialReused({ vaultProviderId }));
};

const declaredBefore = (olds: unknown): Before | undefined => {
  const config = (olds as VaultProviderProps | undefined)?.config;
  return config === undefined ? undefined : { config, declared: config };
};

/**
 * The config of what the reconcile writes over: the props last applied;
 * else the config state records, as when the engine resumes a destroy that
 * did not finish; else the props of the generation a replacement replaces.
 */
const writtenBefore = Effect.fn(function* (fqn: string, olds: unknown, recorded?: Recorded) {
  const applied = declaredBefore(olds);
  if (applied !== undefined) return applied;
  if (recorded?.name !== undefined) return { config: recorded.config } satisfies Before;
  const row = yield* stateRow(fqn, TYPE);
  return row?.status === "replacing" || row?.status === "replaced"
    ? declaredBefore(row.old.props)
    : undefined;
});

/** Whether Dokploy applies a provider with `assignments` to the project, or one of its environments. */
const covers = (
  assignments: ReadonlyArray<VaultApi.Assignment>,
  projectId: string,
  environmentId?: string,
) =>
  assignments.some(
    (entry) =>
      entry.projectId === projectId &&
      (entry.environmentIds.length === 0 ||
        environmentId === undefined ||
        entry.environmentIds.includes(environmentId)),
  );

/** Where a provider assigned to `before` stops applying once assigned to `after`. */
const lostScope =
  (before: ReadonlyArray<VaultApi.Assignment>, after: ReadonlyArray<VaultApi.Assignment>): Within =>
  (projectId, environmentId) =>
    covers(before, projectId, environmentId) && !covers(after, projectId, environmentId);

/** Whether `after` drops a project or an environment `before` gives. */
const narrows = (
  before: ReadonlyArray<VaultApi.Assignment>,
  after: ReadonlyArray<VaultApi.Assignment>,
) =>
  before.some((entry) => {
    const kept = after.find((other) => other.projectId === entry.projectId);
    if (kept === undefined) return true;
    if (kept.environmentIds.length === 0) return false;
    return (
      entry.environmentIds.length === 0 ||
      entry.environmentIds.some((environmentId) => !kept.environmentIds.includes(environmentId))
    );
  });

/** Fail while env text within `within` refers to the provider by `name`. */
const refuseReferenced = Effect.fn(function* (
  vaultProviderId: string,
  name: string,
  within: Within,
) {
  const users = yield* vaultUsers(name, within);
  if (users.length > 0) {
    return yield* new VaultProviderStillReferenced({ vaultProviderId, vaultName: name, users });
  }
});

const findProvider = (vaultProviderId: string) =>
  VaultApi.one(vaultProviderId).pipe(
    Effect.catchTag("Dokploy.VaultProviderNotFound", () => Effect.undefined),
  );

/**
 * Whether the provider exists, read once per deploy plan and its apply, so
 * every `diff` of the resource gets the same answer.
 */
const providerExists = (target: TargetStamp, vaultProviderId: string) =>
  Effect.map(findProvider(vaultProviderId), (row) => row !== undefined).pipe(
    cached(
      JSON.stringify([
        "exists",
        "vault-provider",
        target.origin,
        target.organizationId,
        target.instanceId,
        vaultProviderId,
      ]),
    ),
  );

/** The provider an interrupted create made: names are unique, so at most one holds the token. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return undefined;
  const name = attemptName(recorded.attempt);
  return (yield* VaultApi.all()).find((row) => row.name === name);
});

/**
 * Whether the row's name is this resource's witness: the name state
 * records, or, before one is recorded, the create's token or the declared
 * name a write whose answer was lost gave it.
 */
const witnessed = (name: string, recorded: Recorded, declared: string | undefined) =>
  recorded.name !== undefined
    ? name === recorded.name
    : (recorded.attempt !== undefined && name === attemptName(recorded.attempt)) ||
      (declared !== undefined && name === declared);

/** The fields of the full write the row does not hold, secrets aside. */
const unapplied = (row: VaultApi.VaultProviderRow, desired: DesiredVault) => [
  ...(row.name === desired.name ? [] : ["name"]),
  ...(sameConfig(VAULT_CONFIGS, desired.config, row.config) ? [] : ["config"]),
  ...(JSON.stringify(row.assignments) === JSON.stringify(desired.assignments)
    ? []
    : ["assignments"]),
];

/** The config field whose URL carries user info, a query or a fragment, if any. */
const unsafeUrl = (config: PlainConfig) => {
  const field = URL_FIELDS[config.providerType];
  const value = field === undefined ? undefined : config[field];
  return typeof value === "string" && /[@?#]/.test(value) ? `config.${field}` : undefined;
};

const toAttributes = (
  row: VaultApi.VaultProviderRow,
  target: TargetStamp,
  attempt: string | undefined,
): VaultProviderAttributes => ({
  vaultProviderId: row.vaultProviderId,
  name: row.name,
  config: row.config,
  assignments: row.assignments,
  target,
  ...(attempt === undefined ? {} : { attempt }),
});

/**
 * The providers other than `own` that still hold this resource's create
 * token and no assignment: made by a create whose answer was lost, landing
 * after a retry made and renamed its own. No env can name a token.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string | undefined) {
  if (recorded.attempt === undefined) return [];
  const name = attemptName(recorded.attempt);
  return (yield* VaultApi.all()).filter(
    (row) => row.name === name && row.vaultProviderId !== own && row.assignments.length === 0,
  );
});

/** Remove each of {@link strays}, and read it gone. */
const removeStrays = Effect.fn(function* (recorded: Recorded, own: string | undefined) {
  const found = yield* strays(recorded, own);
  if (found.length > 0) yield* (yield* Target).assertDeletable;
  for (const { vaultProviderId } of found) {
    yield* VaultApi.remove(vaultProviderId).pipe(
      Effect.catchTag("Dokploy.VaultProviderNotFound", () => Effect.void),
    );
    if ((yield* findProvider(vaultProviderId)) !== undefined) {
      return yield* new VaultProviderDeleteUnconfirmed({ vaultProviderId });
    }
  }
});

/** Refuse Dokploy Cloud and a member's API key before any write. */
const admit = Effect.fn(function* (stamp: TargetStamp) {
  if (stamp.instanceId === undefined) {
    return yield* new VaultProviderUnsupported({ reason: "cloud" });
  }
  const { role } = yield* UserApi.get();
  if (role !== "owner" && role !== "admin") {
    return yield* new VaultProviderUnsupported({ reason: "role" });
  }
});

const refusedProject = () => new VaultApi.VaultAssignmentRefused({ refused: "project" });

/**
 * The environment ids of a project of the organization. Dokploy answers a
 * missing project with a 404 and another organization's with a 401.
 */
const projectEnvironments = (projectId: string) =>
  Dokploy.project
    .getProject({ projectId })
    .pipe(
      query(
        "project.one",
        Schema.Struct({ environments: IdsOf("environmentId") }),
        whenNotFound(/^Project not found$/, refusedProject),
        (failure) =>
          failure._tag === "Unauthorized" &&
          /^You are not authorized to access this project$/.test(failure.message)
            ? refusedProject()
            : undefined,
      ),
    );

/** Fail unless each assignment names a project of the organization and environments of that project. */
const checkAssigned = Effect.fn(function* (assignments: ReadonlyArray<VaultApi.Assignment>) {
  for (const entry of assignments) {
    const { environments } = yield* projectEnvironments(entry.projectId);
    if (entry.environmentIds.some((environmentId) => !environments.includes(environmentId))) {
      return yield* new VaultApi.VaultAssignmentRefused({ refused: "environment" });
    }
  }
});

/**
 * Bring the provider to the props: read it, check the witness, the name
 * and what a narrowing would leave without the provider, then write the
 * name, the config with its credential and the assignments, and read it
 * back. The credential is never read, so the write is sent every time.
 */
const converge = Effect.fn(function* (input: {
  readonly current: Recorded & { readonly vaultProviderId: string };
  readonly desired: DesiredVault;
}) {
  const { current, desired } = input;
  const { vaultProviderId } = current;
  const readLive = Effect.flatMap(findProvider(vaultProviderId), (row) =>
    row === undefined
      ? Effect.fail(new VaultProviderGone({ vaultProviderId }))
      : Effect.succeed(row),
  );
  const live = yield* readLive;
  if (!witnessed(live.name, current, desired.name)) {
    return yield* new VaultProviderOwnershipChanged({ vaultProviderId });
  }
  if (live.name !== desired.name) {
    // A taken name fails the write with a 500 that quotes the credential.
    const holder = (yield* VaultApi.all()).find(
      (row) => row.name === desired.name && row.vaultProviderId !== vaultProviderId,
    );
    if (holder !== undefined) {
      return yield* new VaultProviderNameTaken({
        vaultName: desired.name,
        vaultProviderId: holder.vaultProviderId,
      });
    }
  }
  if (narrows(live.assignments, desired.assignments)) {
    yield* refuseReferenced(
      vaultProviderId,
      live.name,
      lostScope(live.assignments, desired.assignments),
    );
  }
  yield* (yield* Target).assertWritable;
  yield* VaultApi.update(vaultProviderId, desired);
  const written = yield* readLive;
  const fields = unapplied(written, desired);
  if (fields.length > 0)
    return yield* new VaultProviderWriteNotApplied({ vaultProviderId, fields });
  return toAttributes(written, current.target, current.attempt);
});

export const VaultProviderProvider = () =>
  Provider.succeed(VaultProvider, {
    stables: ["vaultProviderId"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new VaultProviderRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, VaultProviderTypeChanged);
      // Checked before any replacement returns, so the plan never prints a
      // credential in a field it shows. Props not resolved yet are checked
      // at apply.
      const desired = isResolved(news) ? yield* checkProps(news as VaultProviderProps) : undefined;
      if (desired === undefined) yield* checkPending(news);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      const stamp = yield* (yield* Target).bind(recorded.target);
      if (desired !== undefined) {
        yield* checkAuthority(desired, declaredBefore(olds), recorded.vaultProviderId);
      }
      if (recorded.vaultProviderId === undefined) return undefined;
      const replace = { action: "replace" } as const;
      // A name not known yet is no change: the update refuses one that
      // resolves to another, before any write. The name state records is
      // compared, so the next deploy replaces after such a refusal.
      const name = (news as { readonly name?: unknown }).name;
      if (isResolved(name) && name !== (recorded.name ?? olds.name)) return replace;
      if (!(yield* providerExists(stamp, recorded.vaultProviderId))) return replace;
      if (desired === undefined) return undefined;
      const live = yield* findProvider(recorded.vaultProviderId);
      // Undefined leaves the engine to compare the props, Redacted values
      // included, so a changed credential is written without being read.
      // A late duplicate of the create is removed by an update.
      return live === undefined ||
        unapplied(live, desired).length > 0 ||
        (yield* strays(recorded, recorded.vaultProviderId)).length > 0
        ? ({ action: "update" } as const)
        : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new VaultProviderRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, VaultProviderTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.vaultProviderId === undefined) return output;
        // The live row, so drift sees a config or an assignment changed in
        // the dashboard; one no longer shown to be this resource's fails.
        const live = yield* findProvider(recorded.vaultProviderId);
        if (live === undefined) return undefined;
        if (!witnessed(live.name, recorded, (olds as VaultProviderProps | undefined)?.name)) {
          return yield* new VaultProviderOwnershipChanged({
            vaultProviderId: live.vaultProviderId,
          });
        }
        const field = unsafeUrl(live.config);
        if (field !== undefined) {
          return yield* new VaultProviderUnsafeUrl({
            vaultProviderId: live.vaultProviderId,
            field,
          });
        }
        return toAttributes(live, recorded.target, recorded.attempt);
      }
      if (
        (olds as { readonly vaultProviderId?: unknown } | undefined)?.vaultProviderId !== undefined
      ) {
        return yield* new VaultProviderUnsupported({ reason: "adoption" });
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here: a credential in a
      // field the plan prints never reaches it. With a row, it recovers a
      // create that was recorded, and the props are the ones it was sent with.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as VaultProviderProps);
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no provider is claimed by its name.
      return undefined;
    }),

    /**
     * Always empty: a vault provider's name is the handle env text refers
     * to, so it has no place for an ownership marker, and an account-wide
     * scan cannot tell this provider's rows from anyone else's.
     */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, olds, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new VaultProviderRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, VaultProviderTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      // A name changes only by a replacement. The engine updates instead
      // when the name was not known at plan, and when it resumes a provider
      // it was deleting.
      if (recorded?.name !== undefined && recorded.name !== desired.name) {
        return yield* new VaultProviderNameChanged({ vaultProviderId: recorded.vaultProviderId });
      }
      yield* admit(stamp);
      yield* checkAssigned(desired.assignments);
      yield* checkAuthority(
        desired,
        yield* writtenBefore(fqn, olds, recorded),
        recorded?.vaultProviderId,
      );
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      let current =
        recorded?.vaultProviderId === undefined
          ? undefined
          : { ...recorded, vaultProviderId: recorded.vaultProviderId };
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          current = { ...recorded, vaultProviderId: found.vaultProviderId };
          yield* checkpoint(current);
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID();
        const attempt: VaultAttempt = { attempt: token, target: stamp };
        yield* target.assertWritable;
        if (!(yield* checkpoint(attempt))) {
          return yield* new VaultProviderRepairNeedsDeploy({ fqn });
        }
        // No assignment until the full write, so nothing resolves through
        // a provider whose create answer was lost.
        const sent = yield* Effect.result(
          VaultApi.create({ name: attemptName(token), config: desired.config, assignments: [] }),
        );
        let made =
          Result.isSuccess(sent) && sent.success.name === attemptName(token)
            ? sent.success
            : undefined;
        if (made === undefined) {
          const refused = Result.isFailure(sent) ? sent.failure : undefined;
          // A 400 is an answer: Dokploy refused, and inserted nothing.
          if (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
            return yield* refused;
          }
          made = yield* findAttempt(attempt);
          if (made === undefined) return yield* new VaultProviderCreateUnconfirmed({ fqn });
        }
        current = { ...attempt, vaultProviderId: made.vaultProviderId };
        yield* checkpoint(current);
      }
      yield* removeStrays(current, current.vaultProviderId);
      return yield* converge({ current, desired });
    }),

    delete: Effect.fn(function* ({ fqn, olds, output }) {
      yield* refuseTypeChange(fqn, TYPE, VaultProviderTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const vaultProviderId =
        recorded.vaultProviderId ?? (yield* findAttempt(recorded))?.vaultProviderId;
      const live = vaultProviderId === undefined ? undefined : yield* findProvider(vaultProviderId);
      if (live !== undefined) {
        if (!witnessed(live.name, recorded, (olds as VaultProviderProps | undefined)?.name)) {
          return yield* new VaultProviderOwnershipChanged({
            vaultProviderId: live.vaultProviderId,
          });
        }
        yield* refuseReferenced(live.vaultProviderId, live.name, everywhere);
        yield* target.assertDeletable;
        yield* VaultApi.remove(live.vaultProviderId).pipe(
          Effect.catchTag("Dokploy.VaultProviderNotFound", () => Effect.void),
        );
        if ((yield* findProvider(live.vaultProviderId)) !== undefined) {
          return yield* new VaultProviderDeleteUnconfirmed({
            vaultProviderId: live.vaultProviderId,
          });
        }
      }
      yield* removeStrays(recorded, vaultProviderId);
    }),
  });
