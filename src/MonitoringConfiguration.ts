import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as DockerApi from "./api/docker.ts";
import * as SettingsApi from "./api/settings.ts";
import { lookupOnly, runningFrom, sameRow, selfHosted } from "./internal/InstanceLookup.ts";
import type { TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** The Swarm service Dokploy runs local monitoring as, through v0.31.12. */
const MONITORING = "dokploy-monitoring";

/**
 * The Swarm service it runs the monitoring agent as from v0.31.13 on, which
 * removes the older one when it is set up (`P/setup/monitoring-setup.ts`).
 */
const AGENT = "dokploy-agent";

/**
 * The Dokploy host's local monitoring, as a lookup reads it. A state the
 * reads could not prove is `"unknown"`, never a guess: Dokploy answers its
 * Docker reads with nothing when Docker fails.
 */
export interface MonitoringConfigurationAttributes {
  /**
   * `true` when the Swarm service exists: `dokploy-monitoring`, or
   * `dokploy-agent` from Dokploy v0.31.13 on. No read Dokploy offers can
   * prove that it does not, so it is never `false`.
   */
  installed: true | "unknown";
  /**
   * Whether a task of the service runs, on any node of the Swarm; `false`
   * only when Docker listed the service's tasks and none of them runs.
   */
  running: boolean | "unknown";
  /**
   * The port the monitoring service publishes on the host. Absent from
   * v0.31.13 on, whose agent publishes none.
   */
  port?: number;
  /** How often the host's metrics are collected, in seconds. */
  refreshRate: number;
  /**
   * How often the containers' metrics are collected, in seconds. Absent
   * from v0.31.13 on, whose agent collects them with the host's.
   */
  containerRefreshRate?: number;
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
 * Dokploy's setter installs a service with the Docker socket mounted, and
 * no call removes it. Set monitoring up in the dashboard. The values are
 * the stored configuration, which reaches the service only when it is set
 * up again. Neither the token nor the callback URL is read. From v0.31.13
 * on the lookup needs an owner's or an admin's API key.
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

export const MonitoringConfigurationProvider = () =>
  Provider.succeed(MonitoringConfiguration, {
    lookup: Effect.fn(function* () {
      const { stamp, instanceId } = yield* selfHosted("MonitoringConfiguration");
      const row = yield* SettingsApi.readMonitoring();
      yield* sameRow(row.id, instanceId);
      // The row holds the configuration only on releases before the agent.
      const metrics = row.metricsConfig;
      const settings =
        metrics === undefined
          ? yield* Effect.map(SettingsApi.readAgent(), ({ interval, ...agent }) => ({
              refreshRate: interval,
              retentionDays: agent.retentionDays,
              thresholds: agent.thresholds,
            }))
          : {
              port: metrics.server.port,
              refreshRate: metrics.server.refreshRate,
              containerRefreshRate: metrics.containers.refreshRate,
              retentionDays: metrics.server.retentionDays,
              thresholds: metrics.server.thresholds,
            };
      const service = metrics === undefined ? AGENT : MONITORING;
      const named = yield* DockerApi.inspectNamed(service, DockerApi.LOCAL);
      const running = runningFrom(yield* DockerApi.serviceTaskStates(service, DockerApi.LOCAL));
      // A task listed as the service's proves the service as much as its inspection.
      const installed = named.kind === "service" || running !== "unknown" ? true : "unknown";
      return {
        installed,
        running,
        ...settings,
        target: stamp,
      } satisfies MonitoringConfigurationAttributes;
    }),
    ...lookupOnly("MonitoringConfiguration"),
  });
