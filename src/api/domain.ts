import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Schema } from "effect";
import { ApplicationNotFound, missingApplication } from "./application.ts";
import { ComposeNotFound, missingCompose } from "./compose.ts";
import { mutation, query, whenBadRequest, whenNotFound, type ErrorRule } from "./operation.ts";

/** No domain with this id exists on the instance. */
export class DomainNotFound extends Data.TaggedError("Dokploy.DomainNotFound")<{
  readonly domainId: string;
}> {
  override get message() {
    return `Dokploy has no domain ${this.domainId}.`;
  }
}

/**
 * Dokploy refused the domain with a 403. It does so only when the API key's
 * role restricts domains, and the host is outside the allowed patterns or
 * the role requires HTTPS.
 */
export class DomainNotPermitted extends Data.TaggedError("Dokploy.DomainNotPermitted")<{
  readonly operation: string;
  readonly host: string;
}> {
  override get message() {
    return `Dokploy ${this.operation} refused host ${this.host}: the role of this API key restricts domains to other hosts, or requires HTTPS. Choose an allowed host, or ask an owner to change the role.`;
  }
}

export const CertificateType = Schema.Literals(["none", "letsencrypt", "custom"]);
export type CertificateType = typeof CertificateType.Type;

/**
 * A domain row, with only the fields the provider reads. Fixtures:
 * `deploy/domain.create.json`, `deploy/domain.update.json`,
 * `deploy/domain.one.after-update.json`, `deploy/domain.delete.json`.
 * `applicationId` is `null` on a Compose or preview domain.
 */
export const DomainRow = Schema.Struct({
  domainId: Schema.String,
  applicationId: Schema.NullOr(Schema.String),
  host: Schema.String,
  path: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  https: Schema.Boolean,
  certificateType: CertificateType,
  domainType: Schema.NullOr(Schema.Literals(["compose", "application", "preview"])),
  enabled: Schema.Boolean,
  /** The number Dokploy names the domain's Traefik router and service with. */
  uniqueConfigKey: Schema.optional(Schema.Number),
  /** An entrypoint set in the dashboard, which takes the place of `web` and `websecure`. */
  customEntrypoint: Schema.optional(Schema.NullOr(Schema.String)),
  /** Middlewares set in the dashboard, which Dokploy appends to the router that serves the domain. */
  middlewares: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
export type DomainRow = typeof DomainRow.Type;

/**
 * A domain row of a Compose service, with the service it routes to and the
 * key Dokploy names its Traefik router with:
 * `<appName>-<uniqueConfigKey>-<entrypoint>`. Fixtures:
 * `compose/deploy/domain.create.compose.json`, `compose/deploy/domain.byComposeId.json`.
 */
export const ComposeDomainRow = Schema.Struct({
  domainId: Schema.String,
  composeId: Schema.String,
  serviceName: Schema.String,
  host: Schema.String,
  path: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  https: Schema.Boolean,
  certificateType: CertificateType,
  uniqueConfigKey: Schema.Number,
  enabled: Schema.Boolean,
});
export type ComposeDomainRow = typeof ComposeDomainRow.Type;

/**
 * A route as `domain.byApplicationId` lists it, narrowed to what a
 * conflict check reads, and what names its Traefik routers: the key, and
 * whether it is enabled and serves HTTPS on the default entrypoints
 * (`remote/main/domain.byApplicationId.after-cut.json`).
 */
export const DomainRoute = Schema.Struct({
  domainId: Schema.String,
  host: Schema.String,
  path: Schema.NullOr(Schema.String),
  uniqueConfigKey: Schema.optional(Schema.Number),
  enabled: Schema.optional(Schema.Boolean),
  https: Schema.optional(Schema.Boolean),
  customEntrypoint: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DomainRoute = typeof DomainRoute.Type;

/** The routing fields the provider manages; `domain.update` gets all of them every time. */
export interface DomainTuple {
  readonly host: string;
  readonly path: string;
  readonly port: number;
  readonly https: boolean;
  readonly certificateType: "none" | "letsencrypt";
}

// `domain.one`, `domain.update` and `domain.delete` look the row up first,
// and a missing id is a 404 "Domain not found" (`findDomainById` in
// Dokploy v0.31.4). Checked live; there is no fixture.
const missing = (domainId: string) =>
  whenNotFound(/^Domain not found$/, () => new DomainNotFound({ domainId }));

// A role's domain restriction is the only 403 these procedures give.
const forbidden =
  (host: string): ErrorRule<DomainNotPermitted> =>
  (failure, operation) =>
    failure._tag === "Forbidden" ? new DomainNotPermitted({ operation, host }) : undefined;

/**
 * Add a domain to an application. Traefik serves it as soon as the call
 * returns (probe 6); there is no deploy. Sent once, never retried: Dokploy
 * has no unique constraint on a route. `domain.create` turns every failure
 * but a 403 into a 400 with the inner message, so a missing application is
 * a 400 "Service not found" (checked live; there is no fixture).
 */
export const create = (input: DomainTuple & { readonly applicationId: string }) =>
  Dokploy.domain
    .createDomain({
      ...input,
      domainType: "application",
      stripPath: false,
      internalPath: "/",
    })
    .pipe(
      mutation(
        "domain.create",
        DomainRow,
        whenBadRequest(
          /^Service not found$/,
          () => new ApplicationNotFound({ applicationId: input.applicationId }),
        ),
        forbidden(input.host),
      ),
    );

/**
 * Add a domain to a service of a Compose. Nothing serves it until the next
 * deploy writes its Traefik labels into the file. Sent once, never retried,
 * as for an application. A missing Compose is a 400 "Service not found",
 * as `domain.create` turns every failure but a 403 into a 400.
 */
export const createForCompose = (
  input: DomainTuple & { readonly composeId: string; readonly serviceName: string },
) =>
  Dokploy.domain
    .createDomain({
      ...input,
      domainType: "compose",
      stripPath: false,
      internalPath: "/",
    })
    .pipe(
      mutation(
        "domain.create",
        ComposeDomainRow,
        whenBadRequest(
          /^Service not found$/,
          () => new ComposeNotFound({ composeId: input.composeId }),
        ),
        forbidden(input.host),
      ),
    );

export const one = (domainId: string) =>
  Dokploy.domain.getDomain({ domainId }).pipe(query("domain.one", DomainRow, missing(domainId)));

/** Every domain of an application. A missing application is a 404 "Service not found". */
export const byApplicationId = (applicationId: string) =>
  Dokploy.domain
    .listDomainsByApplicationId({ applicationId })
    .pipe(
      query("domain.byApplicationId", Schema.Array(DomainRoute), missingApplication(applicationId)),
    );

/**
 * Every domain row of a Compose, disabled ones included: Dokploy still
 * attaches their service to its networks at deploy.
 */
export const byComposeId = (composeId: string) =>
  Dokploy.domain
    .listDomainsByComposeId({ composeId })
    .pipe(query("domain.byComposeId", Schema.Array(ComposeDomainRow), missingCompose(composeId)));

/**
 * Replace a domain's routing fields. Fields left out of the request, such
 * as `stripPath` or `enabled`, keep their value. Takes effect at once.
 */
export const update = (input: DomainTuple & { readonly domainId: string }) =>
  Dokploy.domain
    .updateDomain(input)
    .pipe(mutation("domain.update", DomainRow, missing(input.domainId), forbidden(input.host)));

/**
 * Replace a Compose domain's routing fields and service, and enable it.
 * The labels change only at the next deploy. The answer is the whole row,
 * of which nothing is kept.
 */
export const updateForCompose = (
  input: DomainTuple & { readonly domainId: string; readonly serviceName: string },
) =>
  Dokploy.domain
    .updateDomain({ ...input, enabled: true })
    .pipe(
      mutation("domain.update", Schema.Unknown, missing(input.domainId), forbidden(input.host)),
      Effect.asVoid,
    );

/** Delete a domain and its Traefik router. Answers with the deleted row. */
export const remove = (domainId: string) =>
  Dokploy.domain
    .deleteDomain({ domainId })
    .pipe(mutation("domain.delete", DomainRow, missing(domainId)));
