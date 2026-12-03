import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Schema } from "effect";
import { UnexpectedResponse } from "./errors.ts";
import { mutation, query } from "./operation.ts";

/** The running Dokploy release, for example `v0.31.4` (`settings.getDokployVersion.json`). */
export const getDokployVersion = () =>
  Dokploy.settings
    .getSettingsDokployVersion({})
    .pipe(query("settings.getDokployVersion", Schema.String));

/** Whether the instance is Dokploy Cloud (`settings.isCloud.json`). */
export const isCloud = () =>
  Dokploy.settings.isCloud({}).pipe(query("settings.isCloud", Schema.Boolean));

/**
 * Only the non-secret `id` of the instance's settings row
 * (`settings.getWebServerSettings.json`). The row also holds a metrics token
 * under `metricsConfig`, which this schema leaves out so it is never decoded
 * or kept. Dokploy Cloud returns `null`.
 */
export const WebServerSettings = Schema.NullOr(Schema.Struct({ id: Schema.String }));
export type WebServerSettings = typeof WebServerSettings.Type;

export const getWebServerSettings = () =>
  Dokploy.settings
    .getWebServerSettings({})
    .pipe(query("settings.getWebServerSettings", WebServerSettings));

/**
 * The instance's maintenance values on the settings row, and its id: the
 * local build limit, the scheduled Docker cleanup and the Traefik
 * access-log cleanup schedule (`settings.getWebServerSettings.json`).
 * Nothing else of the row is decoded, so its metrics token is never kept.
 * Dokploy Cloud answers `null`, which the SDK hands over as an empty
 * object, so there the read fails at `$.id`.
 */
export const MaintenanceSettings = Schema.Struct({
  id: Schema.String,
  buildsConcurrency: Schema.Int,
  enableDockerCleanup: Schema.Boolean,
  logCleanupCron: Schema.NullOr(Schema.String),
});
export type MaintenanceSettings = typeof MaintenanceSettings.Type;

export const readMaintenance = () =>
  Dokploy.settings
    .getWebServerSettings({})
    .pipe(query("settings.getWebServerSettings", MaintenanceSettings));

/**
 * Whether the access-log cleanup is on, as Dokploy derives it from the row
 * alone: `enabled` is whether `cronExpression` is set
 * (`settings.getLogCleanupStatus.json`). An answer whose two fields
 * disagree fails at `$.enabled`.
 */
export const LogCleanupStatus = Schema.Struct({
  enabled: Schema.Boolean,
  cronExpression: Schema.NullOr(Schema.String),
});
export type LogCleanupStatus = typeof LogCleanupStatus.Type;

export const logCleanupStatus = () =>
  Dokploy.settings.getSettingsLogCleanupStatus({}).pipe(
    query("settings.getLogCleanupStatus", LogCleanupStatus),
    Effect.filterOrFail(
      (status) => status.enabled === (status.cronExpression !== null),
      () =>
        new UnexpectedResponse({ operation: "settings.getLogCleanupStatus", path: "$.enabled" }),
    ),
  );

/**
 * Set the local build limit. Dokploy answers `true`
 * (`settings.updateBuildsConcurrency.json`); any other answer fails.
 */
export const updateBuildsConcurrency = (buildsConcurrency: number) =>
  Dokploy.settings
    .updateSettingsBuildsConcurrency({ buildsConcurrency })
    .pipe(mutation("settings.updateBuildsConcurrency", Schema.Literal(true)));

/**
 * Turn the daily Docker cleanup of the Dokploy host on or off. No server id
 * is ever sent: with one, Dokploy writes that server's row instead
 * (`settings.updateDockerCleanup.json`).
 */
export const updateDockerCleanup = (enableDockerCleanup: boolean) =>
  Dokploy.settings
    .updateSettingsDockerCleanup({ enableDockerCleanup })
    .pipe(mutation("settings.updateDockerCleanup", Schema.Literal(true)));

/**
 * Set the Traefik access-log cleanup schedule, or turn it off with `null`
 * (`settings.updateLogCleanup.json`, `settings.updateLogCleanup.null.json`).
 * Dokploy stores any text it is sent, so the caller checks the expression.
 */
export const updateLogCleanup = (cronExpression: string | null) =>
  Dokploy.settings
    .updateSettingsLogCleanup({ cronExpression })
    .pipe(mutation("settings.updateLogCleanup", Schema.Literal(true)));
