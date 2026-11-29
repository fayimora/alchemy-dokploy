import * as Dokploy from "@distilled.cloud/dokploy";
import { Schema } from "effect";
import { query } from "./operation.ts";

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
