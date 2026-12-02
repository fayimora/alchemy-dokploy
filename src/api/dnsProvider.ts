import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Schema } from "effect";
import {
  DNS_CONFIGS,
  plainConfig,
  requestConfig,
  type DeclaredConfig,
  type PlainConfig,
} from "../internal/MaskedConfig.ts";
import { UnexpectedResponse } from "./errors.ts";
import { mutation, query, whenKnown, whenNotFound, type ErrorRule } from "./operation.ts";

// DNS providers of the caller's organization (`probes/fixtures/org-b/dns/`).
// Reads mask the secret config fields and show the others; only the
// identifiers and settings of `DNS_CONFIGS` are kept, so Porkbun's
// `apiKey`, shown in plain text, is never decoded. A name taken in the
// organization fails with a 500 whose message quotes the query, secrets
// included; it becomes `RequestFailed` with a description written here and
// none of that text. Record, zone and connection-test procedures call the
// DNS service itself and get no function.

const Row = Schema.Struct({
  dnsProviderId: Schema.String,
  name: Schema.String,
  config: Schema.Record(Schema.String, Schema.Unknown),
});

/** A DNS provider row: its config's identifiers and settings, no secret. */
export interface DnsProviderRow {
  readonly dnsProviderId: string;
  readonly name: string;
  readonly config: PlainConfig;
}

const toRow =
  (operation: string, path: string) =>
  (row: typeof Row.Type): Effect.Effect<DnsProviderRow, UnexpectedResponse> => {
    const config =
      typeof row.config.providerType === "string"
        ? plainConfig(DNS_CONFIGS, { ...row.config, providerType: row.config.providerType })
        : undefined;
    return config === undefined
      ? Effect.fail(new UnexpectedResponse({ operation, path: `${path}.config.providerType` }))
      : Effect.succeed({ dnsProviderId: row.dnsProviderId, name: row.name, config });
  };

/** No DNS provider with this id exists. */
export class DnsProviderNotFound extends Data.TaggedError("Dokploy.DnsProviderNotFound")<{
  readonly dnsProviderId: string;
}> {
  override get message() {
    return `Dokploy has no DNS provider ${this.dnsProviderId}.`;
  }
}

/** The DNS provider exists but belongs to another organization. */
export class DnsProviderOfAnotherOrganization extends Data.TaggedError(
  "Dokploy.DnsProviderOfAnotherOrganization",
)<{
  readonly dnsProviderId: string;
}> {
  override get message() {
    return `DNS provider ${this.dnsProviderId} belongs to another organization than the API key's.`;
  }
}

const missing = (dnsProviderId: string) =>
  whenNotFound(/^DNS provider not found$/, () => new DnsProviderNotFound({ dnsProviderId }));

const foreign =
  (dnsProviderId: string): ErrorRule<DnsProviderOfAnotherOrganization> =>
  (failure) =>
    failure._tag === "Unauthorized" &&
    /^You are not allowed to access this DNS provider$/.test(failure.message)
      ? new DnsProviderOfAnotherOrganization({ dnsProviderId })
      : undefined;

/** The database refused the write; its message, which quotes secrets, is dropped. */
export const NAME_MAY_BE_TAKEN = "refused by the database (a name may be taken)";

const nameTaken = [
  whenKnown("InternalServerError", /[\s\S]*/, NAME_MAY_BE_TAKEN),
  whenKnown(
    "Conflict",
    /^A DNS provider named .* already exists in this organization$/s,
    NAME_MAY_BE_TAKEN,
  ),
] as const;

// The SDK's config cases type `providerType` as `string`, so no value
// narrows to one; `DNS_CONFIGS` decides the fields instead.
const configBody = (config: DeclaredConfig) =>
  requestConfig(
    DNS_CONFIGS,
    config,
  ) as unknown as Dokploy.dnsProvider.CreateDnsProviderRequest["config"];

/**
 * Create a DNS provider. `name` takes letters, digits, `-` and `_`, at
 * most 64, unique in the organization. Secrets are unwrapped only into the
 * request. Answers the row. Sent once.
 */
export const create = (input: { readonly name: string; readonly config: DeclaredConfig }) =>
  Dokploy.dnsProvider
    .createDnsProvider({
      name: input.name,
      config: configBody(input.config),
    })
    .pipe(
      mutation("dnsProvider.create", Row, ...nameTaken),
      Effect.flatMap(toRow("dnsProvider.create", "$")),
    );

/** Every DNS provider of the caller's organization. */
export const all = () =>
  Dokploy.dnsProvider.listDnsProviders({}).pipe(
    query("dnsProvider.all", Schema.Array(Row)),
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row, index) => toRow("dnsProvider.all", `$[${index}]`)(row)),
    ),
  );

/** Read one DNS provider. */
export const one = (dnsProviderId: string) =>
  Dokploy.dnsProvider
    .getDnsProvider({ dnsProviderId })
    .pipe(
      query("dnsProvider.one", Row, missing(dnsProviderId), foreign(dnsProviderId)),
      Effect.flatMap(toRow("dnsProvider.one", "$")),
    );

/**
 * Write the name and the whole config, every secret included, so Dokploy
 * never keeps a stored one in place of a mask. Answers the row. Sent once.
 */
export const update = (
  dnsProviderId: string,
  input: { readonly name: string; readonly config: DeclaredConfig },
) =>
  Dokploy.dnsProvider
    .updateDnsProvider({
      dnsProviderId,
      name: input.name,
      config: configBody(input.config),
    })
    .pipe(
      mutation(
        "dnsProvider.update",
        Row,
        missing(dnsProviderId),
        foreign(dnsProviderId),
        ...nameTaken,
      ),
      Effect.flatMap(toRow("dnsProvider.update", "$")),
    );

/** Delete a DNS provider. Records made through it stay in the zone. Sent once. */
export const remove = (dnsProviderId: string) =>
  Dokploy.dnsProvider
    .deleteDnsProvider({ dnsProviderId })
    .pipe(
      mutation(
        "dnsProvider.remove",
        Schema.Boolean,
        missing(dnsProviderId),
        foreign(dnsProviderId),
      ),
      Effect.asVoid,
    );
