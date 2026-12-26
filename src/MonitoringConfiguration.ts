import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as DockerApi from "./api/docker.ts";
import * as SettingsApi from "./api/settings.ts";
import { lookupOnly, runningFrom, sameRow, selfHosted } from "./internal/InstanceLookup.ts";
import type { TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** The Swarm service Dokploy runs its monitoring agent as (`P/setup/monitoring-setup.ts`). */
const AGENT = "dokploy-agent";

/**
 * The Dokploy host's local monitoring, as a lookup reads it. A state the
 * reads could not prove is `"unknown"`, never a guess: Dokploy answers its
 * Docker reads with nothing when Docker fails.
 */
export interface MonitoringConfigurationAttributes {
  /**
   * `true` when the Swarm service `dokploy-agent` exists. No read Dokploy
   * offers can prove that it does not, so it is never `false`.
   */
  installed: true | "unknown";
  /**
   * Whether a task of the service runs, on any node of the Swarm; `false`
   * only when Docker listed the service's tasks and none of them runs.
   */
  running: boolean | "unknown";
  /** How often the host's and the containers' metrics are collected, in seconds. */
  refreshRate: number;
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
 * up again. The token is not read. The lookup needs an owner's or an
 * admin's API key.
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
      yield* sameRow((yield* SettingsApi.getWebServerSettings())?.id, instanceId);
      const { interval, retentionDays, thresholds } = yield* SettingsApi.readAgent();
      const named = yield* DockerApi.inspectNamed(AGENT, DockerApi.LOCAL);
      const running = runningFrom(yield* DockerApi.serviceTaskStates(AGENT, DockerApi.LOCAL));
      // A task listed as the service's proves the service as much as its inspection.
      const installed = named.kind === "service" || running !== "unknown" ? true : "unknown";
      return {
        installed,
        running,
        refreshRate: interval,
        retentionDays,
        thresholds,
        target: stamp,
      } satisfies MonitoringConfigurationAttributes;
    }),
    ...lookupOnly("MonitoringConfiguration"),
  });
