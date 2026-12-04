import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as DockerApi from "./api/docker.ts";
import { RequestFailed } from "./api/errors.ts";
import * as SettingsApi from "./api/settings.ts";
import { lookupOnly, sameRow, selfHosted } from "./internal/InstanceLookup.ts";
import type { TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** The Swarm service Dokploy runs local monitoring as. */
const MONITORING = "dokploy-monitoring";

/** A task container of {@link MONITORING}: `<service>.<slot>.<task id>`. */
const MONITORING_CONTAINER = /^dokploy-monitoring\.\d+\.[a-z0-9]{25}$/;

/**
 * The Dokploy host's local monitoring, as a lookup reads it. A state the
 * reads could not prove is `"unknown"`, never a guess: Dokploy answers its
 * Docker reads with nothing when Docker fails.
 */
export interface MonitoringConfigurationAttributes {
  /** Whether the `dokploy-monitoring` service exists. */
  installed: boolean | "unknown";
  /** Whether a container of it runs. */
  running: boolean | "unknown";
  /** The port the monitoring service publishes on the host. */
  port: number;
  /** How often the host's metrics are collected, in seconds. */
  refreshRate: number;
  /** How often the containers' metrics are collected, in seconds. */
  containerRefreshRate: number;
  /** How many days of metrics are kept. */
  retentionDays: number;
  /** The CPU and memory use, in percent, above which Dokploy notifies; 0 is off. */
  thresholds: { readonly cpu: number; readonly memory: number };
  /** The Dokploy instance. */
  target: TargetStamp;
}

/** The instance's local monitoring; it takes no props. */
export type MonitoringConfigurationLookup = Record<never, never>;

export type MonitoringConfiguration = Resource<
  "Dokploy.MonitoringConfiguration",
  never,
  MonitoringConfigurationAttributes,
  never,
  Providers,
  MonitoringConfigurationLookup
>;

/**
 * The self-hosted Dokploy host's local monitoring, read without being
 * managed. Only `Dokploy.MonitoringConfiguration.lookup({})` is offered:
 * Dokploy's setter installs a service with the Docker socket mounted, no
 * call removes it, and the configuration cannot be set back to its
 * defaults. Set monitoring up in the dashboard. The values are the stored
 * configuration, which reaches the service only when it is set up again.
 * Neither the token nor the callback URL is read.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const monitoring = Dokploy.MonitoringConfiguration.lookup({});
 * ```
 */
export const MonitoringConfiguration = Resource<MonitoringConfiguration>(
  "Dokploy.MonitoringConfiguration",
);

/** Every container on the host; a key refused Docker reads fails as any refused read does. */
const containers = DockerApi.serverContainers().pipe(
  Effect.catchTag("Dokploy.RolloutUnverifiable", ({ operation }) =>
    Effect.fail(new RequestFailed({ operation, reason: "Forbidden" })),
  ),
);

export const MonitoringConfigurationProvider = () =>
  Provider.succeed(MonitoringConfiguration, {
    lookup: Effect.fn(function* () {
      const { stamp, instanceId } = yield* selfHosted("MonitoringConfiguration");
      const row = yield* SettingsApi.readMonitoring();
      yield* sameRow(row.id, instanceId);
      const { kind: named } = yield* DockerApi.inspectNamed(MONITORING);
      const listing = yield* containers;
      // Only a listing that holds Dokploy's own container shows Docker answered.
      const listed = listing.some(DockerApi.isDokployContainer);
      const monitors = listing.filter((container) => MONITORING_CONTAINER.test(container.name));
      const installed =
        named === "service"
          ? true
          : named === "nothing" && listed && monitors.length === 0
            ? false
            : "unknown";
      const running =
        installed === false
          ? false
          : installed === true && listed
            ? monitors.some((container) => container.state === "running")
            : "unknown";
      const { server, containers: containerMetrics } = row.metricsConfig;
      return {
        installed,
        running,
        port: server.port,
        refreshRate: server.refreshRate,
        containerRefreshRate: containerMetrics.refreshRate,
        retentionDays: server.retentionDays,
        thresholds: { cpu: server.thresholds.cpu, memory: server.thresholds.memory },
        target: stamp,
      } satisfies MonitoringConfigurationAttributes;
    }),
    ...lookupOnly("MonitoringConfiguration"),
  });
