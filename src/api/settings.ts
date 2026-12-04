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
 * The panel's identity on the settings row: its id, domain, HTTPS,
 * certificate type and the server address Dokploy puts in generated
 * domains (`settings-risky/reads/settings.getWebServerSettings.json`).
 * Nothing else is decoded: the row also holds the Let's Encrypt email and
 * the monitoring token, and some answers carry the private SSH key.
 */
export const PanelSettings = Schema.Struct({
  id: Schema.String,
  host: Schema.NullOr(Schema.String),
  https: Schema.Boolean,
  certificateType: Schema.String,
  serverIp: Schema.NullOr(Schema.String),
});
export type PanelSettings = typeof PanelSettings.Type;

export const readPanel = () =>
  Dokploy.settings
    .getWebServerSettings({})
    .pipe(query("settings.getWebServerSettings", PanelSettings));

/**
 * The stored monitoring configuration on the settings row, and its id:
 * port, refresh rates, retention and thresholds
 * (`settings-risky/reads/settings.getWebServerSettings.json`). The token,
 * the callback URL, which can carry credentials, and the container lists
 * are not decoded.
 */
export const MonitoringSettings = Schema.Struct({
  id: Schema.String,
  metricsConfig: Schema.Struct({
    server: Schema.Struct({
      port: Schema.Int,
      refreshRate: Schema.Number,
      retentionDays: Schema.Number,
      thresholds: Schema.Struct({ cpu: Schema.Number, memory: Schema.Number }),
    }),
    containers: Schema.Struct({ refreshRate: Schema.Number }),
  }),
});
export type MonitoringSettings = typeof MonitoringSettings.Type;

export const readMonitoring = () =>
  Dokploy.settings
    .getWebServerSettings({})
    .pipe(query("settings.getWebServerSettings", MonitoringSettings));

/**
 * Traefik as Dokploy finds it on the Dokploy host: the container's or the
 * Swarm task's state, start time and image reference
 * (`settings-risky/reads/settings.getTraefikOverview.json`). Dokploy
 * checks that Docker answers first and fails otherwise, so all three
 * `null` means Docker answered and has no `dokploy-traefik`. The version
 * fields are not decoded.
 */
export const TraefikOverview = Schema.Struct({
  state: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  image: Schema.NullOr(Schema.String),
});
export type TraefikOverview = typeof TraefikOverview.Type;

export const traefikOverview = () =>
  Dokploy.settings
    .getSettingsTraefikOverview({})
    .pipe(query("settings.getTraefikOverview", TraefikOverview));

/**
 * Traefik's published ports other than 80 and 443
 * (`settings-risky/recreate/settings.getTraefikPorts.dashboard.json`).
 * Dokploy reads a container's from its live network settings, so a
 * stopped container answers `[]` whatever it publishes when it runs.
 */
export const TraefikPorts = Schema.Array(
  Schema.Struct({ publishedPort: Schema.Int, targetPort: Schema.Int, protocol: Schema.String }),
);
export type TraefikPorts = typeof TraefikPorts.Type;

export const traefikPorts = () =>
  Dokploy.settings
    .getSettingsTraefikPorts({})
    .pipe(query("settings.getTraefikPorts", TraefikPorts));

/**
 * Whether `traefik.yml` turns the access log on
 * (`settings-risky/main/settings.haveActivateRequests.on.json`). Traefik
 * reads the file when it starts, and Dokploy answers `false` when the file
 * is missing.
 */
export const accessLogEnabled = () =>
  Dokploy.settings
    .haveActivateRequests({})
    .pipe(query("settings.haveActivateRequests", Schema.Boolean));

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
