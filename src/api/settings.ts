import { createHash } from "node:crypto";
import * as DokployAdmin from "@distilled.cloud/dokploy/admin";
import * as DokploySettings from "@distilled.cloud/dokploy/settings";
import { Data, Effect, Schema } from "effect";
import { TraefikText } from "./application.ts";
import { UnexpectedResponse } from "./errors.ts";
import { mutation, query, queryNarrowed, type ErrorRule } from "./operation.ts";

/** The running Dokploy release, for example `v0.31.4` (`settings.getDokployVersion.json`). */
export const getDokployVersion = () =>
  DokploySettings.getSettingsDokployVersion({}).pipe(
    query("settings.getDokployVersion", Schema.String),
  );

/** Whether the instance is Dokploy Cloud (`settings.isCloud.json`). */
export const isCloud = () =>
  DokploySettings.isCloud({}).pipe(query("settings.isCloud", Schema.Boolean));

/**
 * Only the non-secret `id` of the instance's settings row
 * (`settings.getWebServerSettings.json`). The row also holds a metrics token
 * under `metricsConfig`, which this schema leaves out so it is never decoded
 * or kept. Dokploy Cloud returns `null`.
 */
export const WebServerSettings = Schema.NullOr(Schema.Struct({ id: Schema.String }));
export type WebServerSettings = typeof WebServerSettings.Type;

export const getWebServerSettings = () =>
  DokploySettings.getWebServerSettings({}).pipe(
    query("settings.getWebServerSettings", WebServerSettings),
  );

/**
 * The instance's maintenance values on the settings row, and its id: the
 * local build limit, the scheduled Docker cleanup and the Traefik
 * access-log cleanup schedule (`settings.getWebServerSettings.json`).
 * Nothing else of the row is decoded, so its metrics token is never kept.
 * Dokploy Cloud answers `null`, so there the read fails at `$`.
 */
export const MaintenanceSettings = Schema.Struct({
  id: Schema.String,
  buildsConcurrency: Schema.Int,
  enableDockerCleanup: Schema.Boolean,
  logCleanupCron: Schema.NullOr(Schema.String),
});
export type MaintenanceSettings = typeof MaintenanceSettings.Type;

export const readMaintenance = () =>
  DokploySettings.getWebServerSettings({}).pipe(
    query("settings.getWebServerSettings", MaintenanceSettings),
  );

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
  DokploySettings.getWebServerSettings({}).pipe(
    query("settings.getWebServerSettings", PanelSettings),
  );

/**
 * The stored monitoring configuration on the settings row, and its id:
 * port, refresh rates, retention and thresholds
 * (`settings-risky/reads/settings.getWebServerSettings.json`). The token,
 * the callback URL, which can carry credentials, and the container lists
 * are not decoded. From v0.31.13 on the row has no `metricsConfig`, and
 * {@link readAgent} reads what replaced it.
 */
export const MonitoringSettings = Schema.Struct({
  id: Schema.String,
  metricsConfig: Schema.optionalKey(
    Schema.Struct({
      server: Schema.Struct({
        port: Schema.Int,
        refreshRate: Schema.Number,
        retentionDays: Schema.Number,
        thresholds: Schema.Struct({ cpu: Schema.Number, memory: Schema.Number }),
      }),
      containers: Schema.Struct({ refreshRate: Schema.Number }),
    }),
  ),
});
export type MonitoringSettings = typeof MonitoringSettings.Type;

export const readMonitoring = () =>
  DokploySettings.getWebServerSettings({}).pipe(
    query("settings.getWebServerSettings", MonitoringSettings),
  );

/**
 * The settings of the monitoring agent on the Dokploy server, from v0.31.13
 * on: how often it reports, in seconds, how long reports are kept, and the
 * thresholds. Dokploy answers the agent's token beside them, or a new one
 * it does not store while none is saved (`findAgentSettings` in
 * `P/setup/monitoring-setup.ts`), and v0.31.13 its URL and headers. None
 * is decoded. Needs an owner's or an admin's API key.
 */
export const AgentSettings = Schema.Struct({
  interval: Schema.Number,
  retentionDays: Schema.Number,
  thresholds: Schema.Struct({ cpu: Schema.Number, memory: Schema.Number }),
});

export const readAgent = () =>
  DokployAdmin.getAdminAgentSettings({}).pipe(query("admin.getAgentSettings", AgentSettings));

/**
 * Dokploy ran `cat` on a Traefik file of a remote server and it exited 1:
 * the file is missing, or cannot be read. `cat` exits 1 for both, and
 * Dokploy answers with only the exit code
 * (`execAsyncRemote` in `P/utils/process/execAsync.ts`).
 */
export class TraefikFileNotRead extends Data.TaggedError("Dokploy.TraefikFileNotRead")<{
  readonly serverId: string;
  readonly path: string;
}> {
  override get message() {
    return `Dokploy could not read ${this.path} in the Traefik directory of server ${this.serverId}: the file is missing or cannot be read.`;
  }
}

const catFailed =
  (serverId: string, path: string): ErrorRule<TraefikFileNotRead> =>
  (failure) =>
    failure._tag === "InternalServerError" &&
    /^Remote command failed with exit code 1$/.test(failure.message)
      ? new TraefikFileNotRead({ serverId, path })
      : undefined;

/**
 * The text of a file in the Traefik directory of the remote server
 * `serverId`, by its path in that directory, such as
 * `dynamic/<appName>.yml`, or `null` for an empty one. It needs no
 * application: Dokploy reads it over SSH by server and path
 * (`settings.readTraefikFile`, `readConfigInPath` in
 * `P/utils/traefik/application.ts`). Unlike `application.readTraefikConfig`,
 * it does not catch a failed read: `cat` exiting 1 is
 * {@link TraefikFileNotRead}, and a failed SSH connection another error.
 * Needs the Traefik files read permission and access to the server.
 */
export const readTraefikFile = (serverId: string, path: string) =>
  DokploySettings.readSettingsTraefikFile({ serverId, path }).pipe(
    query("settings.readTraefikFile", TraefikText, catFailed(serverId, path)),
  );

/**
 * What `narrow` makes of a file in the Traefik directory of the remote
 * server `serverId`, read as {@link readTraefikFile} reads it, `null` for
 * an empty one. `narrow` runs inside the operation's span, which ends with
 * its result in `Redacted`, so the span never ends with what the file
 * holds, whatever that is: a certificate's chain file may hold a private
 * key.
 */
export const traefikFileNarrowed = <B>(
  serverId: string,
  path: string,
  narrow: (text: string | null) => B,
) =>
  DokploySettings.readSettingsTraefikFile({ serverId, path }).pipe(
    queryNarrowed(
      "settings.readTraefikFile",
      TraefikText,
      (text) => Effect.succeed(narrow(text)),
      catFailed(serverId, path),
    ),
  );

/**
 * The hex SHA-256 of a file in the Traefik directory of the remote server
 * `serverId`, or `null` for an empty one, hashed inside the read's span
 * ({@link traefikFileNarrowed}).
 */
export const traefikFileSha256 = (serverId: string, path: string) =>
  traefikFileNarrowed(serverId, path, (text) =>
    text === null ? null : createHash("sha256").update(text).digest("hex"),
  );

/**
 * An entry of the tree `settings.readDirectories` answers: a file, or a
 * directory with the entries listed in it. Only names and types are
 * decoded, and a directory without its list of entries fails to decode.
 */
type TraefikEntry =
  | { readonly name: string; readonly type: "file" }
  | {
      readonly name: string;
      readonly type: "directory";
      readonly children: ReadonlyArray<TraefikEntry>;
    };

const TraefikEntry: Schema.Codec<TraefikEntry> = Schema.Union([
  Schema.Struct({ name: Schema.String, type: Schema.Literal("file") }),
  Schema.Struct({
    name: Schema.String,
    type: Schema.Literal("directory"),
    children: Schema.Array(Schema.suspend((): Schema.Codec<TraefikEntry> => TraefikEntry)),
  }),
]);

/**
 * What a listing of a remote server's Traefik directory shows of a
 * certificate's directory, `folder`, and of the chain file in it, `chain`:
 *
 * - `present`: it is listed.
 * - `absent`: it is not listed, and the directory that would hold it lists
 *   other entries, so that directory was read.
 * - `unproven`: it is not listed, and neither is anything else in the
 *   directory that would hold it. Dokploy v0.31.4 lists a directory it
 *   cannot read as empty, so that proves nothing.
 * - `unknown` (`folder` only): the tree has no `dynamic` directory, as
 *   Dokploy answers for a Traefik directory that is missing.
 */
export interface CertificateListing {
  readonly folder: "present" | "absent" | "unproven" | "unknown";
  readonly chain: "present" | "absent" | "unproven";
}

const directoryIn = (entries: ReadonlyArray<TraefikEntry>, name: string) =>
  entries.find(
    (entry): entry is Extract<TraefikEntry, { readonly type: "directory" }> =>
      entry.name === name && entry.type === "directory",
  );

const ABSENT: CertificateListing = { folder: "absent", chain: "absent" };
const UNPROVEN: CertificateListing = { folder: "unproven", chain: "unproven" };

/** {@link CertificateListing} of `dynamic/certificates/<certificatePath>` in the tree `tree`. */
const listingOf = (
  tree: ReadonlyArray<TraefikEntry>,
  certificatePath: string,
): CertificateListing => {
  const dynamic = directoryIn(tree, "dynamic");
  if (dynamic === undefined) return { folder: "unknown", chain: "unproven" };
  const certificates = directoryIn(dynamic.children, "certificates");
  if (certificates === undefined) return dynamic.children.length > 0 ? ABSENT : UNPROVEN;
  const folder = certificates.children.find((entry) => entry.name === certificatePath);
  if (folder === undefined) return certificates.children.length > 0 ? ABSENT : UNPROVEN;
  if (folder.type !== "directory") return { folder: "present", chain: "unproven" };
  return {
    folder: "present",
    chain: folder.children.some((entry) => entry.name === "chain.crt")
      ? "present"
      : folder.children.length > 0
        ? "absent"
        : "unproven",
  };
};

/**
 * What the remote server `serverId` shows of the directory
 * `dynamic/certificates/<certificatePath>` in its Traefik directory, and of
 * its chain file, from the tree of names Dokploy lists there over SSH
 * (`settings.readDirectories`, `readDirectory` in
 * `P/services/settings.ts`). Dokploy's listing skips an entry it cannot
 * stat and lists a directory it cannot read as empty, so something not
 * listed counts as absent only while its directory lists something else
 * (see {@link CertificateListing}). No file is read. Needs the Traefik
 * files read permission and access to the server.
 */
export const certificateListing = (serverId: string, certificatePath: string) =>
  DokploySettings.readSettingsDirectories({ serverId }).pipe(
    query("settings.readDirectories", Schema.Array(TraefikEntry)),
    Effect.map((tree) => listingOf(tree, certificatePath)),
  );

/**
 * Whether `traefik.yml` sets `accessLog.filePath`, the file-backed access
 * log Dokploy's toggle writes
 * (`settings-risky/main/settings.haveActivateRequests.on.json`). Dokploy
 * answers `false` when the file is missing and for an access log without
 * a file path, such as `accessLog: {}`, which logs to standard output, so
 * `false` does not mean that Traefik logs no requests. Traefik reads the
 * file when it starts.
 */
export const accessLogFileConfigured = () =>
  DokploySettings.haveActivateRequests({}).pipe(
    query("settings.haveActivateRequests", Schema.Boolean),
  );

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
  DokploySettings.getSettingsLogCleanupStatus({}).pipe(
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
  DokploySettings.updateSettingsBuildsConcurrency({ buildsConcurrency }).pipe(
    mutation("settings.updateBuildsConcurrency", Schema.Literal(true)),
  );

/**
 * Turn the daily Docker cleanup of the Dokploy host on or off. No server id
 * is ever sent: with one, Dokploy writes that server's row instead
 * (`settings.updateDockerCleanup.json`).
 */
export const updateDockerCleanup = (enableDockerCleanup: boolean) =>
  DokploySettings.updateSettingsDockerCleanup({ enableDockerCleanup }).pipe(
    mutation("settings.updateDockerCleanup", Schema.Literal(true)),
  );

/**
 * Set the Traefik access-log cleanup schedule, or turn it off with `null`
 * (`settings.updateLogCleanup.json`, `settings.updateLogCleanup.null.json`).
 * Dokploy stores any text it is sent, so the caller checks the expression.
 */
export const updateLogCleanup = (cronExpression: string | null) =>
  DokploySettings.updateSettingsLogCleanup({ cronExpression }).pipe(
    mutation("settings.updateLogCleanup", Schema.Literal(true)),
  );
