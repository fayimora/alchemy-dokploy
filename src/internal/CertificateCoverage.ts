import * as DokployOrganization from "@distilled.cloud/dokploy/organization";
import * as DokployPreviewDeployment from "@distilled.cloud/dokploy/preview_deployment";
import * as DokploySettings from "@distilled.cloud/dokploy/settings";
import { Data, Effect, Schema } from "effect";
import { missingApplication } from "../api/application.ts";
import { query } from "../api/operation.ts";
import * as References from "./References.ts";

// What each Traefik of the organization may serve a certificate for, and
// whether the API key can see all of it. Only ids, hosts and servers are
// decoded.

/** A host Traefik routes; `domainId` is `null` for the panel's own host. */
export interface ServedHost {
  readonly domainId: string | null;
  readonly host: string;
  /**
   * The remote server whose Traefik routes the host, or `null` for the
   * Traefik of the Dokploy host: the server of the domain's application or
   * Compose service, and `null` for the panel's own host.
   */
  readonly serverId: string | null;
}

const Organizations = Schema.Array(Schema.Struct({ id: Schema.String }));

/**
 * How many organizations the API key's user belongs to (`organization.all`).
 * Every other read shows only the active one, while all of them share the
 * Traefik of the Dokploy server.
 */
export const organizationCount = () =>
  DokployOrganization.listOrganizations({}).pipe(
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

/**
 * The domains of an application's preview deployments, routed by the
 * Traefik of the application's server (`manageDomain` in
 * `P/services/preview-deployment.ts`), and whether one links no domain;
 * none once the application is gone.
 */
const previewRows = (applicationId: string, serverId: string | null) =>
  DokployPreviewDeployment.listPreviewDeployments({ applicationId }).pipe(
    query("previewDeployment.all", Previews, missingApplication(applicationId)),
    Effect.map((rows) => {
      const hosts = rows.flatMap(({ domain }): Array<ServedHost> =>
        domain === null ? [] : [{ domainId: domain.domainId, host: domain.host, serverId }],
      );
      return { hosts, unlinked: hosts.length < rows.length };
    }),
    Effect.catchTag("Dokploy.ApplicationNotFound", () =>
      Effect.succeed({ hosts: [] as Array<ServedHost>, unlinked: false }),
    ),
  );

/** {@link previewRows}, failing with {@link PreviewDomainUnlinked} when one links no domain. */
const previewHosts = (applicationId: string, serverId: string | null) =>
  Effect.flatMap(previewRows(applicationId, serverId), ({ hosts, unlinked }) =>
    unlinked ? Effect.fail(new PreviewDomainUnlinked({ applicationId })) : Effect.succeed(hosts),
  );

const PanelHost = Schema.NullOr(Schema.Struct({ host: Schema.NullOr(Schema.String) }));

const panelHost = () =>
  DokploySettings.getWebServerSettings({}).pipe(query("settings.getWebServerSettings", PanelHost));

/**
 * Every host a Traefik routes for the organization, with the server whose
 * Traefik routes it: each application and Compose domain (see
 * {@link References.readInventory}) on its service's server, the domains
 * of every application's preview deployments, one request per
 * application, and the panel's own host from the web server settings, on
 * the Dokploy host. Fails with {@link PreviewDomainUnlinked} when a
 * preview's host is unknown.
 */
export const servedHosts = Effect.fn(function* () {
  const inventory = yield* References.readInventory();
  const previews = yield* Effect.forEach(inventory.applications, (row) =>
    previewHosts(row.applicationId, row.serverId),
  );
  const panel = yield* panelHost();
  const domains = [...inventory.applications, ...inventory.compose].flatMap((row) =>
    row.domains.map(({ domainId, host }) => ({ domainId, host, serverId: row.serverId })),
  );
  return [
    ...domains,
    ...previews.flat(),
    ...(panel?.host ? [{ domainId: null, host: panel.host, serverId: null }] : []),
  ] satisfies ReadonlyArray<ServedHost>;
});

/** The hosts {@link routedHosts} found, and where a preview links no domain. */
export interface RoutedHosts {
  readonly hosts: ReadonlyArray<ServedHost>;
  /** The server of each application with a preview deployment that links no domain. */
  readonly unlinked: ReadonlyArray<string | null>;
}

/**
 * {@link servedHosts}, scoped to the Traefik of the Dokploy host
 * (`remote` false) or to those of remote servers (`remote` true): only
 * the domains and the previews of services placed there are read, and the
 * panel's host only for the Dokploy host. A preview that links no domain
 * is reported with its application's server instead of failing, so one
 * placed elsewhere changes nothing.
 *
 * A remote application whose previews cannot be read fails the read
 * unless `elsewhere` shows that its server runs another Traefik than the
 * one the caller judges. `elsewhere` runs at most once per server, and
 * the previews of the server's other applications are then not read.
 */
export const routedHosts = <E, R>(
  remote: boolean,
  elsewhere: (serverId: string) => Effect.Effect<boolean, E, R>,
) =>
  Effect.gen(function* () {
    const inventory = yield* References.readInventory();
    const placed = (row: { readonly serverId: string | null }) =>
      (row.serverId !== null) === remote;
    // What `elsewhere` answered for each server it was asked about.
    const known = new Map<string, boolean>();
    const previews: Array<{
      readonly hosts: ReadonlyArray<ServedHost>;
      readonly unlinked: boolean;
      readonly serverId: string | null;
    }> = [];
    for (const row of inventory.applications.filter(placed)) {
      const { serverId } = row;
      if (serverId !== null && known.get(serverId) === true) continue;
      const found = yield* Effect.result(previewRows(row.applicationId, serverId));
      if (found._tag === "Success") {
        previews.push({ ...found.success, serverId });
        continue;
      }
      if (serverId === null) return yield* found.failure;
      let other = known.get(serverId);
      if (other === undefined) {
        other = yield* elsewhere(serverId);
        known.set(serverId, other);
      }
      if (!other) return yield* found.failure;
    }
    const panel = remote ? null : yield* panelHost();
    const domains = [...inventory.applications, ...inventory.compose]
      .filter(placed)
      .flatMap((row) =>
        row.domains.map(({ domainId, host }) => ({ domainId, host, serverId: row.serverId })),
      );
    return {
      hosts: [
        ...domains,
        ...previews.flatMap((found) => found.hosts),
        ...(panel?.host ? [{ domainId: null, host: panel.host, serverId: null }] : []),
      ],
      unlinked: previews.filter((found) => found.unlinked).map((found) => found.serverId),
    } satisfies RoutedHosts;
  });
