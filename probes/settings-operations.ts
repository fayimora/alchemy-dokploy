/**
 * Every Dokploy v0.31.4 operation that reads or writes an instance or host
 * setting, sorted into four classes before any of them is called:
 *
 * - `read`: no side effect;
 * - `reversible`: a stored value that reads back exactly and can be written
 *   back, with no restart, no file under Traefik's main configuration and no
 *   effect on reaching the panel;
 * - `risky`: restarts or reloads Traefik or the panel, rewrites Traefik's
 *   main or panel configuration, changes the panel's host, port, HTTPS or
 *   certificate, changes SSH or the firewall, installs or removes containers,
 *   or prunes Docker objects;
 * - `forbidden`: could lock the API key or the tunnel out of the instance.
 *
 * probes/settings.ts calls only `read` and `reversible` operations, and
 * `settings.updateTraefikFile` on a new file of its own. The table is built
 * from Dokploy's source (routers `settings`, `admin`, `server`,
 * `serverSecurity` and `whitelabeling`); whether the published SDK has each
 * operation is read from `node_modules` when the table is written.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PROBES_DIR } from "./lib.ts";

export type OperationClass = "read" | "reversible" | "risky" | "forbidden";

export interface SettingsOperation {
  readonly operation: string;
  /** Who may call it, from the procedure the router uses. */
  readonly caller: string;
  readonly licensed: boolean;
  readonly class: OperationClass;
  readonly what: string;
}

const MEMBER = "any member";
const ADMIN = "owner or admin";
const PUBLIC = "anyone, no key";
const traefikFiles = (action: string) => `member with \`traefikFiles.${action}\``;
const server = (action: string) => `member with \`server.${action}\``;

export const SETTINGS_OPERATIONS: ReadonlyArray<SettingsOperation> = [
  // Panel settings: the one web server settings row.
  {
    operation: "settings.getWebServerSettings",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The instance's one settings row without `sshPrivateKey`; a member who is not owner or admin gets the monitoring token blanked.",
  },
  {
    operation: "settings.getIp",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The row's `serverIp`.",
  },
  {
    operation: "settings.updateServerIp",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Stores `serverIp`, which generated domains and server links use. The suite's rules never change it.",
  },
  {
    operation: "settings.assignDomainServer",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Stores the panel's host, HTTPS and certificate type, rewrites the panel's Traefik file `dokploy.yml` and, with an email, the Let's Encrypt resolver in `traefik.yml`.",
  },
  {
    operation: "settings.togglePanelPort",
    caller: ADMIN,
    licensed: false,
    class: "forbidden",
    what: "Publishes or removes port 3000 on the `dokploy` service with `docker service update`; removing it cuts the tunnel to the panel.",
  },
  {
    operation: "settings.getPanelPortStatus",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Whether port 3000 is published, the panel host, and the recovery command.",
  },
  {
    operation: "settings.saveSSHPrivateKey",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Stores a private key in the row. No read returns it, so the value before cannot be written back.",
  },
  {
    operation: "settings.cleanSSHPrivateKey",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Sets the row's private key to null; the key before cannot be restored.",
  },
  {
    operation: "settings.updateBuildsConcurrency",
    caller: ADMIN,
    licensed: false,
    class: "reversible",
    what: "Stores `buildsConcurrency` (1 to 100), which the local build queue reads for each job.",
  },
  {
    operation: "settings.updateRemoteServersOnly",
    caller: ADMIN,
    licensed: true,
    class: "risky",
    what: "Stores `remoteServersOnly`; when set, every workload must name a remote server, so the suite's local deploys stop.",
  },
  {
    operation: "settings.updateEnforceSSO",
    caller: ADMIN,
    licensed: true,
    class: "forbidden",
    what: "Stores `enforceSSO`, which turns password sign-in off for every user.",
  },
  {
    operation: "settings.reloadServer",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Restarts the `dokploy` service.",
  },
  {
    operation: "settings.updateServer",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Moves the `dokploy` service to the latest image, which changes the version the suite is tested on.",
  },
  {
    operation: "settings.getUpdateData",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "A POST that looks up the latest release; it changes nothing.",
  },
  {
    operation: "settings.getDokployVersion",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The version string.",
  },
  {
    operation: "settings.getReleaseTag",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The image tag.",
  },
  {
    operation: "settings.isCloud",
    caller: PUBLIC,
    licensed: false,
    class: "read",
    what: "Whether the instance is Dokploy Cloud.",
  },
  {
    operation: "settings.health",
    caller: PUBLIC,
    licensed: false,
    class: "read",
    what: "A database ping.",
  },
  {
    operation: "settings.checkInfrastructureHealth",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Postgres and Traefik health.",
  },
  {
    operation: "settings.getOpenApiDocument",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The OpenAPI document the running instance builds from its routers.",
  },
  {
    operation: "settings.getPostHogConfig",
    caller: PUBLIC,
    licensed: false,
    class: "read",
    what: "The analytics key for the UI, or null.",
  },
  {
    operation: "settings.isUserSubscribed",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "Whether the organization has servers or projects.",
  },
  {
    operation: "settings.getDokployCloudIps",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Cloud egress addresses; an empty list when self-hosted.",
  },
  {
    operation: "settings.setupGPU",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Installs GPU support on the host and changes the Docker daemon configuration.",
  },
  {
    operation: "settings.checkGPUStatus",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Runs read-only GPU and driver checks on the host.",
  },
  {
    operation: "whitelabeling.get",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The row's `whitelabelingConfig`, or null without a license.",
  },
  {
    operation: "whitelabeling.getPublic",
    caller: PUBLIC,
    licensed: false,
    class: "read",
    what: "The branding fields the sign-in pages use.",
  },
  {
    operation: "whitelabeling.update",
    caller: "owner",
    licensed: true,
    class: "reversible",
    what: "Replaces `whitelabelingConfig` whole. Needs a license, so it was not called.",
  },
  {
    operation: "whitelabeling.reset",
    caller: "owner",
    licensed: true,
    class: "reversible",
    what: "Writes an all-null `whitelabelingConfig`: an explicit clear. Needs a license, so it was not called.",
  },
  // Maintenance: cleanup schedules and one-off cleanups.
  {
    operation: "settings.updateDockerCleanup",
    caller: ADMIN,
    licensed: false,
    class: "reversible",
    what: "Without `serverId`, stores `enableDockerCleanup` and schedules or cancels the daily prune at 23:50; nothing is pruned when it is written. With `serverId` it writes that server's row instead.",
  },
  {
    operation: "settings.updateLogCleanup",
    caller: ADMIN,
    licensed: false,
    class: "reversible",
    what: "Stores `logCleanupCron` and reschedules the job that trims Traefik's access log and signals Traefik to reopen it; null or an empty string stops the job.",
  },
  {
    operation: "settings.getLogCleanupStatus",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "`{enabled, cronExpression}` from the row.",
  },
  {
    operation: "settings.cleanUnusedImages",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Prunes Docker images.",
  },
  {
    operation: "settings.cleanUnusedVolumes",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Prunes Docker volumes.",
  },
  {
    operation: "settings.cleanStoppedContainers",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Prunes stopped containers.",
  },
  {
    operation: "settings.cleanDockerBuilder",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Prunes the build cache.",
  },
  {
    operation: "settings.cleanDockerPrune",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Runs `docker system prune` and prunes the build cache.",
  },
  {
    operation: "settings.cleanAll",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Runs every prune in the background.",
  },
  {
    operation: "settings.cleanAllDeploymentQueue",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Drops every queued deployment of every organization.",
  },
  {
    operation: "settings.getDockerDiskUsage",
    caller: "member with `docker.read`",
    licensed: false,
    class: "read",
    what: "`docker system df`.",
  },
  // Monitoring.
  {
    operation: "admin.setupMonitoring",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Stores `metricsConfig` and creates or updates the `dokploy-monitoring` service with the Docker socket mounted. There is no call that removes it.",
  },
  {
    operation: "settings.cleanMonitoring",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Deletes and recreates the monitoring data directory.",
  },
  {
    operation: "settings.readStats",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Request statistics from Traefik's access log. Left out of the OpenAPI document.",
  },
  {
    operation: "settings.readStatsLogs",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Pages of Traefik's access log. Left out of the OpenAPI document.",
  },
  {
    operation: "server.setupMonitoring",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Stores a remote server's `metricsConfig` and deploys the monitoring service there.",
  },
  {
    operation: "server.getServerMetrics",
    caller: "member with `monitoring.read`",
    licensed: false,
    class: "read",
    what: "Fetches metrics from a monitoring endpoint with a token the caller sends.",
  },
  // Traefik.
  {
    operation: "settings.readTraefikConfig",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Traefik's main file `traefik.yml`. Not called: the probes never read it.",
  },
  {
    operation: "settings.updateTraefikConfig",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Replaces `traefik.yml`; Traefik applies it only on its next restart.",
  },
  {
    operation: "settings.readWebServerTraefikConfig",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "The panel's file `dynamic/dokploy.yml`. Not called: the probes never read it.",
  },
  {
    operation: "settings.updateWebServerTraefikConfig",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Replaces `dynamic/dokploy.yml`, the panel's route.",
  },
  {
    operation: "settings.readMiddlewareTraefikConfig",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "`dynamic/middlewares.yml`. Not called: the probes read only files they made.",
  },
  {
    operation: "settings.updateMiddlewareTraefikConfig",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Replaces `dynamic/middlewares.yml`, which every application's middlewares live in.",
  },
  {
    operation: "settings.readDirectories",
    caller: traefikFiles("read"),
    licensed: false,
    class: "read",
    what: "The tree of file names under the Traefik directory.",
  },
  {
    operation: "settings.readTraefikFile",
    caller: traefikFiles("read"),
    licensed: false,
    class: "read",
    what: "Any file under the Traefik directory. Called only on files the probe made.",
  },
  {
    operation: "settings.updateTraefikFile",
    caller: traefikFiles("write"),
    licensed: false,
    class: "risky",
    what: "Writes any file under the Traefik directory, `traefik.yml` and `dokploy.yml` included. Called only to make a new `alchemy-test-` file under `dynamic/` whose one router matches an `.invalid` host.",
  },
  {
    operation: "settings.readTraefikEnv",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "The `dokploy-traefik` container's environment as text, values included.",
  },
  {
    operation: "settings.writeTraefikEnv",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Recreates the Traefik container with a new environment.",
  },
  {
    operation: "settings.getTraefikPorts",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Traefik's published ports beyond 80 and 443.",
  },
  {
    operation: "settings.updateTraefikPorts",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Recreates the Traefik container with a new list of extra ports.",
  },
  {
    operation: "settings.haveTraefikDashboardPortEnabled",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Whether port 8080 is among Traefik's ports.",
  },
  {
    operation: "settings.toggleDashboard",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Recreates the Traefik container with port 8080 added or removed.",
  },
  {
    operation: "settings.haveActivateRequests",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "Whether `traefik.yml` has an access log; answers a boolean only.",
  },
  {
    operation: "settings.toggleRequests",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Adds or removes the access log in `traefik.yml`.",
  },
  {
    operation: "settings.reloadTraefik",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Restarts the Traefik container in the background.",
  },
  {
    operation: "settings.getTraefikOverview",
    caller: ADMIN,
    licensed: false,
    class: "read",
    what: "Traefik's image, state, start time and version status.",
  },
  {
    operation: "settings.updateTraefik",
    caller: ADMIN,
    licensed: false,
    class: "risky",
    what: "Pulls the recommended Traefik image and recreates the container.",
  },
  // Host security of a remote server.
  {
    operation: "server.getServerTime",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The Dokploy host's clock and time zone.",
  },
  {
    operation: "server.publicIp",
    caller: MEMBER,
    licensed: false,
    class: "read",
    what: "The host's public address, looked up from outside.",
  },
  {
    operation: "server.security",
    caller: server("read"),
    licensed: false,
    class: "read",
    what: "Runs an audit of UFW, SSH, fail2ban and unattended upgrades on a remote server.",
  },
  {
    operation: "server.update",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Rewrites a remote server's row, its SSH address, port, user and key among them, and its cleanup schedule.",
  },
  {
    operation: "server.updateBuildsConcurrency",
    caller: server("create"),
    licensed: false,
    class: "reversible",
    what: "Stores a remote server's `buildsConcurrency`. The instance has no remote server, so it was not called.",
  },
  {
    operation: "serverSecurity.fail2banStatus",
    caller: server("read"),
    licensed: false,
    class: "read",
    what: "fail2ban's state and jails on a remote server, over SSH.",
  },
  {
    operation: "serverSecurity.sshSecurity",
    caller: server("read"),
    licensed: false,
    class: "read",
    what: "sshd settings and authorized keys on a remote server, over SSH.",
  },
  {
    operation: "serverSecurity.exposedPorts",
    caller: server("read"),
    licensed: false,
    class: "read",
    what: "Listening ports on a remote server, over SSH.",
  },
  {
    operation: "serverSecurity.pendingUpdates",
    caller: server("read"),
    licensed: false,
    class: "read",
    what: "Pending OS updates on a remote server, over SSH.",
  },
  {
    operation: "serverSecurity.activity",
    caller: server("read"),
    licensed: false,
    class: "read",
    what: "Sessions and recent logins on a remote server, over SSH.",
  },
  {
    operation: "serverSecurity.configureFail2ban",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Rewrites fail2ban's SSH jail on a remote server.",
  },
  {
    operation: "serverSecurity.setFail2banEnabled",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Starts or stops fail2ban on a remote server.",
  },
  {
    operation: "serverSecurity.banIp",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Bans an address on a remote server.",
  },
  {
    operation: "serverSecurity.unbanIp",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Lifts a ban on a remote server.",
  },
  {
    operation: "serverSecurity.updateSshSettings",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Rewrites sshd's password, root login and retry settings on a remote server and reloads sshd; the server reverts the change by itself when Dokploy cannot connect again.",
  },
  {
    operation: "serverSecurity.removeAuthorizedKey",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Removes a key from a remote server's `authorized_keys`. Dokploy refuses its own key, but an operator's key can go.",
  },
  {
    operation: "serverSecurity.disconnectSession",
    caller: server("create"),
    licensed: false,
    class: "risky",
    what: "Kills an SSH session on a remote server and can ban its address.",
  },
];

const SDK_DIR = join(
  PROBES_DIR,
  "..",
  "node_modules",
  "@distilled.cloud",
  "dokploy",
  "src",
  "services",
);

/** Every operation path the published SDK defines, such as `settings.isCloud`. */
export const sdkOperations = (): ReadonlySet<string> => {
  const operations = new Set<string>();
  for (const file of readdirSync(SDK_DIR)) {
    const text = readFileSync(join(SDK_DIR, file), "utf8");
    for (const match of text.matchAll(/uri: "\/([^"]+)"/g)) operations.add(match[1] ?? "");
  }
  return operations;
};

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** The classification as Markdown table rows, with whether the SDK has each operation. */
export const classificationTable = (): ReadonlyArray<string> => {
  const defined = sdkOperations();
  return [
    "| Operation | Caller (source) | License | In the SDK | Class | What it does (source) |",
    "|---|---|---|---|---|---|",
    ...SETTINGS_OPERATIONS.map(
      (item) =>
        `| \`${item.operation}\` | ${item.caller} | ${item.licensed ? "yes" : "no"} | ${defined.has(item.operation) ? "yes" : "no"} | ${item.class} | ${cell(item.what)} |`,
    ),
  ];
};
