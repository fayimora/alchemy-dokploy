import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as SettingsApi from "./api/settings.ts";
import { lookupOnly, sameRow, selfHosted } from "./internal/InstanceLookup.ts";
import type { TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** How the Dokploy panel is reached, as a lookup reads it from the instance's settings row. */
export interface InstancePanelSettingsAttributes {
  /** The id of the instance's settings row, which is also `target.instanceId`. */
  settingsId: string;
  /**
   * The panel's domain, or `null` when it has none and is reached on port
   * 3000. Dokploy treats an empty string like `null`.
   */
  host: string | null;
  /** Whether Traefik serves the panel's domain over HTTPS. */
  https: boolean;
  /** Where the panel's certificate comes from: `none`, `letsencrypt` or `custom`. */
  certificateType: string;
  /** The address Dokploy uses for the server in generated domains and links. */
  serverIp: string | null;
  /** The Dokploy instance. */
  target: TargetStamp;
}

/** The instance's panel settings; it takes no props. */
export type InstancePanelSettingsLookup = Record<never, never>;

export type InstancePanelSettings = Resource<
  "Dokploy.InstancePanelSettings",
  never,
  InstancePanelSettingsAttributes,
  never,
  Providers,
  InstancePanelSettingsLookup
>;

/**
 * The self-hosted panel's domain, HTTPS, certificate type and server
 * address, read without being managed. Only
 * `Dokploy.InstancePanelSettings.lookup({})` is offered: Dokploy's setter
 * rewrites the panel's route in Traefik, can take the panel off the
 * address it is reached on, and has no way back to a panel without a
 * domain. Change them in the dashboard.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const panel = Dokploy.InstancePanelSettings.lookup({});
 * ```
 */
export const InstancePanelSettings = Resource<InstancePanelSettings>(
  "Dokploy.InstancePanelSettings",
);

export const InstancePanelSettingsProvider = () =>
  Provider.succeed(InstancePanelSettings, {
    lookup: Effect.fn(function* () {
      const { stamp, instanceId } = yield* selfHosted("InstancePanelSettings");
      const row = yield* SettingsApi.readPanel();
      yield* sameRow(row.id, instanceId);
      return {
        settingsId: row.id,
        host: row.host,
        https: row.https,
        certificateType: row.certificateType,
        serverIp: row.serverIp,
        target: stamp,
      } satisfies InstancePanelSettingsAttributes;
    }),
    ...lookupOnly("InstancePanelSettings"),
  });
