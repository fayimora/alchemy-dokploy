import * as Retry from "@distilled.cloud/dokploy/Retry";
import * as DokployVaultProvider from "@distilled.cloud/dokploy/vault_provider";
import { Data, Effect, Schema } from "effect";
import {
  plainConfig,
  requestConfig,
  VAULT_CONFIGS,
  type DeclaredConfig,
  type PlainConfig,
} from "../internal/MaskedConfig.ts";
import { NAME_MAY_BE_TAKEN } from "./dnsProvider.ts";
import { UnexpectedResponse } from "./errors.ts";
import {
  queryNarrowed,
  mutation,
  whenBadRequest,
  whenKnown,
  whenNotFound,
  type ErrorRule,
} from "./operation.ts";

// Vault providers of the caller's organization (`probes/fixtures/org-b/vault/`).
// As with DNS providers, reads mask the secret config fields and only the
// identifiers and settings of `VAULT_CONFIGS` are kept, and a name taken in
// the organization fails with a 500 quoting the query, secrets included,
// which becomes `RequestFailed` without that text. Deployments find a
// provider by name (`${{vault.<name>.<ref>}}`) among those assigned to the
// project and environment. Connection tests and secret listings call the
// vault itself and get no function.

/** A project the provider is assigned to, and its environments: none means all of them. */
export interface Assignment {
  readonly projectId: string;
  readonly environmentIds: ReadonlyArray<string>;
}

const AssignmentWire = Schema.Struct({
  projectId: Schema.String,
  environmentIds: Schema.Array(Schema.String),
});

const Row = Schema.Struct({
  vaultProviderId: Schema.String,
  name: Schema.String,
  config: Schema.Record(Schema.String, Schema.Unknown),
  assignments: Schema.Array(AssignmentWire),
});

/** A vault provider row: its config's identifiers and settings, no secret, and its assignments. */
export interface VaultProviderRow {
  readonly vaultProviderId: string;
  readonly name: string;
  readonly config: PlainConfig;
  /** Sorted by project id, each with its environment ids sorted. */
  readonly assignments: ReadonlyArray<Assignment>;
}

const byText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** Assignments in one order, so two lists compare by value. */
export const normalizeAssignments = (
  assignments: ReadonlyArray<Assignment>,
): ReadonlyArray<Assignment> =>
  assignments
    .map((entry) => ({
      projectId: entry.projectId,
      environmentIds: [...entry.environmentIds].sort(byText),
    }))
    .sort((left, right) => byText(left.projectId, right.projectId));

const toRow =
  (operation: string, path: string) =>
  (row: typeof Row.Type): Effect.Effect<VaultProviderRow, UnexpectedResponse> => {
    const config =
      typeof row.config.providerType === "string"
        ? plainConfig(VAULT_CONFIGS, { ...row.config, providerType: row.config.providerType })
        : undefined;
    return config === undefined
      ? Effect.fail(new UnexpectedResponse({ operation, path: `${path}.config.providerType` }))
      : Effect.succeed({
          vaultProviderId: row.vaultProviderId,
          name: row.name,
          config,
          assignments: normalizeAssignments(row.assignments),
        });
  };

/** No vault provider with this id exists. */
export class VaultProviderNotFound extends Data.TaggedError("Dokploy.VaultProviderNotFound")<{
  readonly vaultProviderId: string;
}> {
  override get message() {
    return `Dokploy has no vault provider ${this.vaultProviderId}.`;
  }
}

/** The vault provider exists but belongs to another organization. */
export class VaultProviderOfAnotherOrganization extends Data.TaggedError(
  "Dokploy.VaultProviderOfAnotherOrganization",
)<{
  readonly vaultProviderId: string;
}> {
  override get message() {
    return `Vault provider ${this.vaultProviderId} belongs to another organization than the API key's.`;
  }
}

/**
 * Dokploy refused an assignment: a project that is not in the caller's
 * organization, or an environment that is not in the assignment's project.
 * Dokploy does not say which assignment.
 */
export class VaultAssignmentRefused extends Data.TaggedError("Dokploy.VaultAssignmentRefused")<{
  readonly refused: "project" | "environment";
}> {
  override get message() {
    return this.refused === "project"
      ? "Dokploy refused a vault assignment: a project is not in this organization."
      : "Dokploy refused a vault assignment: an environment is not in the assignment's project.";
  }
}

const missing = (vaultProviderId: string) =>
  whenNotFound(/^Vault provider not found$/, () => new VaultProviderNotFound({ vaultProviderId }));

const foreign =
  (vaultProviderId: string): ErrorRule<VaultProviderOfAnotherOrganization> =>
  (failure) =>
    failure._tag === "Unauthorized" &&
    /^You are not allowed to access this vault provider$/.test(failure.message)
      ? new VaultProviderOfAnotherOrganization({ vaultProviderId })
      : undefined;

const assignmentRefused = [
  whenBadRequest(
    /^Assignment references a project outside this organization$/,
    () => new VaultAssignmentRefused({ refused: "project" }),
  ),
  whenBadRequest(
    /^Assignment references an environment outside the selected project$/,
    () => new VaultAssignmentRefused({ refused: "environment" }),
  ),
] as const;

const nameTaken = [
  whenKnown("InternalServerError", /[\s\S]*/, NAME_MAY_BE_TAKEN),
  whenKnown(
    "Conflict",
    /^A vault provider named .* already exists in this organization$/s,
    NAME_MAY_BE_TAKEN,
  ),
] as const;

// The SDK's config cases type `providerType` as `string`, so no value
// narrows to one; `VAULT_CONFIGS` decides the fields instead.
const configBody = (config: DeclaredConfig) =>
  requestConfig(
    VAULT_CONFIGS,
    config,
  ) as unknown as DokployVaultProvider.CreateVaultProviderRequest["config"];

/** What every vault write sends; secrets are unwrapped only into the request. */
export interface VaultFields {
  /** Letters, digits, `-` and `_`, at most 64, unique in the organization. */
  readonly name: string;
  readonly config: DeclaredConfig;
  readonly assignments: ReadonlyArray<Assignment>;
}

const assignmentsBody = (assignments: ReadonlyArray<Assignment>) =>
  assignments.map((entry) => ({
    projectId: entry.projectId,
    environmentIds: [...entry.environmentIds],
  }));

/** Create a vault provider. Answers the row. Sent once. */
export const create = (fields: VaultFields) =>
  DokployVaultProvider.createVaultProvider({
    name: fields.name,
    config: configBody(fields.config),
    assignments: assignmentsBody(fields.assignments),
  }).pipe(
    Retry.none,
    queryNarrowed(
      "vaultProvider.create",
      Row,
      toRow("vaultProvider.create", "$"),
      ...assignmentRefused,
      ...nameTaken,
    ),
  );

/** Every vault provider of the caller's organization. */
export const all = () =>
  DokployVaultProvider.listVaultProviders({}).pipe(
    queryNarrowed("vaultProvider.all", Schema.Array(Row), (rows) =>
      Effect.forEach(rows, (row, index) => toRow("vaultProvider.all", `$[${index}]`)(row)),
    ),
  );

/** Read one vault provider. */
export const one = (vaultProviderId: string) =>
  DokployVaultProvider.getVaultProvider({ vaultProviderId }).pipe(
    queryNarrowed(
      "vaultProvider.one",
      Row,
      toRow("vaultProvider.one", "$"),
      missing(vaultProviderId),
      foreign(vaultProviderId),
    ),
  );

/**
 * Write the name, the whole config with every secret, and the assignments.
 * Answers the row. Sent once.
 */
export const update = (vaultProviderId: string, fields: VaultFields) =>
  DokployVaultProvider.updateVaultProvider({
    vaultProviderId,
    name: fields.name,
    config: configBody(fields.config),
    assignments: assignmentsBody(fields.assignments),
  }).pipe(
    Retry.none,
    queryNarrowed(
      "vaultProvider.update",
      Row,
      toRow("vaultProvider.update", "$"),
      missing(vaultProviderId),
      foreign(vaultProviderId),
      ...assignmentRefused,
      ...nameTaken,
    ),
  );

/**
 * Delete a vault provider. Dokploy does not check references to it: they
 * stay in the env and the next deploy that resolves one fails. Sent once.
 */
export const remove = (vaultProviderId: string) =>
  DokployVaultProvider.deleteVaultProvider({ vaultProviderId }).pipe(
    mutation(
      "vaultProvider.remove",
      Schema.Boolean,
      missing(vaultProviderId),
      foreign(vaultProviderId),
    ),
    Effect.asVoid,
  );
