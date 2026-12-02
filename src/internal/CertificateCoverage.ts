import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Schema } from "effect";
import { missingApplication } from "../api/application.ts";
import { query } from "../api/operation.ts";
import * as References from "./References.ts";

// What the Traefik of the Dokploy server may serve a certificate for, and
// whether the API key can see all of it. Only ids and hosts are decoded.

/** A host Traefik routes; `domainId` is `null` for the panel's own host. */
export interface ServedHost {
  readonly domainId: string | null;
  readonly host: string;
}

const Organizations = Schema.Array(Schema.Struct({ id: Schema.String }));

/**
 * How many organizations the API key's user belongs to (`organization.all`).
 * Every other read shows only the active one, while all of them share the
 * Traefik of the Dokploy server.
 */
export const organizationCount = () =>
  Dokploy.organization.listOrganizations({}).pipe(
    query("organization.all", Organizations),
    Effect.map((rows) => rows.length),
  );

const Previews = Schema.Array(
  Schema.Struct({
    domain: Schema.NullOr(Schema.Struct({ domainId: Schema.String, host: Schema.String })),
  }),
);

/**
 * A preview deployment of the application links no domain. Dokploy writes
 * a preview's domain and its Traefik route before it links the domain, so
 * an interrupted preview create leaves a host Traefik routes that no read
 * shows.
 */
export class PreviewDomainUnlinked extends Data.TaggedError("Dokploy.PreviewDomainUnlinked")<{
  readonly applicationId: string;
}> {}

/** The domains of an application's preview deployments; none once the application is gone. */
const previewHosts = (applicationId: string) =>
  Dokploy.previewDeployment.listPreviewDeployments({ applicationId }).pipe(
    query("previewDeployment.all", Previews, missingApplication(applicationId)),
    Effect.flatMap((rows) => {
      const hosts = rows.flatMap(({ domain }): Array<ServedHost> =>
        domain === null ? [] : [domain],
      );
      return hosts.length < rows.length
        ? Effect.fail(new PreviewDomainUnlinked({ applicationId }))
        : Effect.succeed(hosts);
    }),
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed([])),
  );

const PanelHost = Schema.NullOr(Schema.Struct({ host: Schema.NullOr(Schema.String) }));

/**
 * Every host Traefik routes for the organization: each application and
 * Compose domain (see {@link References.readInventory}), the domains of
 * every application's preview deployments, one request per application,
 * and the panel's own host from the web server settings. Fails with
 * {@link PreviewDomainUnlinked} when a preview's host is unknown.
 */
export const servedHosts = Effect.fn(function* () {
  const inventory = yield* References.readInventory();
  const previews = yield* Effect.forEach(inventory.applications, (row) =>
    previewHosts(row.applicationId),
  );
  const panel = yield* Dokploy.settings
    .getWebServerSettings({})
    .pipe(query("settings.getWebServerSettings", PanelHost));
  return [
    ...References.domains(inventory).map(({ domainId, host }) => ({ domainId, host })),
    ...previews.flat(),
    ...(panel?.host ? [{ domainId: null, host: panel.host }] : []),
  ] satisfies ReadonlyArray<ServedHost>;
});
