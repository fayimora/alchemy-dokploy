import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Schema } from "effect";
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

/** The domains of an application's preview deployments; none once the application is gone. */
const previewHosts = (applicationId: string) =>
  Dokploy.previewDeployment.listPreviewDeployments({ applicationId }).pipe(
    query("previewDeployment.all", Previews, missingApplication(applicationId)),
    Effect.map((rows) =>
      rows.flatMap(({ domain }): Array<ServedHost> => (domain === null ? [] : [domain])),
    ),
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed([])),
  );

const PanelHost = Schema.NullOr(Schema.Struct({ host: Schema.NullOr(Schema.String) }));

/**
 * Every host Traefik routes for the organization: each application and
 * Compose domain (see {@link References.readInventory}), the domains of
 * every application's preview deployments, one request per application,
 * and the panel's own host from the web server settings.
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
