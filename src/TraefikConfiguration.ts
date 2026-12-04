import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as DockerApi from "./api/docker.ts";
import * as SettingsApi from "./api/settings.ts";
import { lookupOnly, selfHosted } from "./internal/InstanceLookup.ts";
import type { TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** The name of Traefik's container or Swarm service on the Dokploy host. */
const TRAEFIK = "dokploy-traefik";

/** The port Traefik's dashboard listens on, which Dokploy publishes to turn the dashboard on. */
const DASHBOARD_PORT = 8080;

/** A port Traefik publishes besides 80 and 443. */
export interface TraefikPort {
  /** The port on the host. */
  readonly published: number;
  /** The port inside Traefik's container. */
  readonly target: number;
  /** `tcp` or `udp`. */
  readonly protocol: string;
}

/**
 * Traefik on the Dokploy host, as a lookup reads it. A value the reads
 * could not prove is `"unknown"`, never a guess: Dokploy answers its
 * Docker reads with nothing when Docker fails.
 */
export interface TraefikConfigurationAttributes {
  /**
   * Whether Traefik runs. `false` also when Docker answered and has no
   * Traefik.
   */
  running: boolean | "unknown";
  /** Whether Traefik is a standalone container or a Swarm service. */
  runsAs: "container" | "service" | "unknown";
  /** The image reference Traefik runs, or `null` when Docker has no Traefik. */
  image: string | null;
  /**
   * Whether the dashboard's port 8080 is published. Known only while
   * Traefik runs, since a stopped container publishes nothing.
   */
  dashboard: boolean | "unknown";
  /** Whether `traefik.yml` turns the access log on; Traefik applies it when it starts. */
  accessLog: boolean;
  /**
   * The ports Traefik publishes besides 80 and 443, the dashboard's
   * included. Known only while Traefik runs.
   */
  extraPorts: ReadonlyArray<TraefikPort> | "unknown";
  /** The Dokploy instance. */
  target: TargetStamp;
}

/** Traefik on the Dokploy host; it takes no props. */
export type TraefikConfigurationLookup = Record<never, never>;

export type TraefikConfiguration = Resource<
  "Dokploy.TraefikConfiguration",
  never,
  TraefikConfigurationAttributes,
  never,
  Providers,
  TraefikConfigurationLookup
>;

/**
 * Traefik on the self-hosted Dokploy host, read without being managed.
 * Only `Dokploy.TraefikConfiguration.lookup({})` is offered: every
 * Dokploy setter of Traefik's environment, ports or dashboard recreates
 * the container and stops every route on the instance for several
 * seconds, and the main file applies only on a restart. Change Traefik in
 * the dashboard. The environment and the files are never read.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const traefik = Dokploy.TraefikConfiguration.lookup({});
 * ```
 */
export const TraefikConfiguration = Resource<TraefikConfiguration>("Dokploy.TraefikConfiguration");

/** Whether the overview shows Traefik running, given what its name inspects as. */
const runningOf = (
  overview: SettingsApi.TraefikOverview,
  named: DockerApi.NamedObject["kind"],
): boolean | "unknown" => {
  if (overview.state !== null) return overview.state === "running";
  // Docker answered and has no Traefik, unless the name inspects as something.
  if (overview.image === null) return named === "nothing" ? false : "unknown";
  return "unknown";
};

export const TraefikConfigurationProvider = () =>
  Provider.succeed(TraefikConfiguration, {
    lookup: Effect.fn(function* () {
      const { stamp } = yield* selfHosted("TraefikConfiguration");
      const before = yield* SettingsApi.traefikOverview();
      const { kind: named } = yield* DockerApi.inspectNamed(TRAEFIK);
      const accessLog = yield* SettingsApi.accessLogEnabled();
      let overview = before;
      let extraPorts: ReadonlyArray<TraefikPort> | "unknown" = "unknown";
      if (before.state === "running" && before.startedAt !== null) {
        const ports = yield* SettingsApi.traefikPorts();
        // The ports count only when Traefik ran, without a restart, from
        // before the read until after it.
        overview = yield* SettingsApi.traefikOverview();
        if (
          overview.state === "running" &&
          overview.startedAt === before.startedAt &&
          overview.image === before.image
        ) {
          extraPorts = ports.map((port) => ({
            published: port.publishedPort,
            target: port.targetPort,
            protocol: port.protocol,
          }));
        }
      }
      return {
        running: runningOf(overview, named),
        runsAs: named === "container" || named === "service" ? named : "unknown",
        image: overview.image,
        dashboard:
          extraPorts === "unknown"
            ? "unknown"
            : extraPorts.some((port) => port.target === DASHBOARD_PORT),
        accessLog,
        extraPorts,
        target: stamp,
      } satisfies TraefikConfigurationAttributes;
    }),
    ...lookupOnly("TraefikConfiguration"),
  });
