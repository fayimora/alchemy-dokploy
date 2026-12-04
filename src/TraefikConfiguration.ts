import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as DockerApi from "./api/docker.ts";
import * as SettingsApi from "./api/settings.ts";
import { lookupOnly, runningFrom, sameRow, selfHosted } from "./internal/InstanceLookup.ts";
import type { TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** The name of Traefik's container or Swarm service on the Dokploy host. */
const TRAEFIK = "dokploy-traefik";

/** The port Traefik's dashboard listens on, which Dokploy publishes to turn the dashboard on. */
const DASHBOARD_PORT = 8080;

/**
 * A port Traefik publishes besides 80 and 443. For a container, a binding
 * Docker published; for a Swarm service, a port its endpoint spec asks for.
 */
export interface TraefikPort {
  /** The port on the host. */
  readonly published: number;
  /** The port inside Traefik's container. */
  readonly target: number;
  /** `tcp`, `udp` or `sctp`. */
  readonly protocol: string;
  /**
   * The host address the port is bound to: one address, `0.0.0.0` for every
   * IPv4 address, or `::` for every IPv6 address. Left out when it is bound
   * to every address of both, and for a service's ports.
   */
  readonly hostIp?: string;
}

/**
 * Traefik on the Dokploy host, as a lookup reads it. A value the reads
 * could not prove is `"unknown"`, never a guess: Dokploy answers its
 * Docker reads with nothing when Docker fails.
 */
export interface TraefikConfigurationAttributes {
  /**
   * Whether Traefik runs: `true` for a running container, or from the
   * service's tasks. A container that does not run gives `"unknown"`, since
   * a service of its name may run in its place.
   */
  running: boolean | "unknown";
  /**
   * Whether Traefik is a standalone container or a Swarm service. A
   * container counts only while it runs and Docker lists no task of a
   * service by its name.
   */
  runsAs: "container" | "service" | "unknown";
  /**
   * The image reference of the container, or the one the service's spec
   * names, or `"unknown"`. No read proves that Traefik is absent.
   */
  image: string;
  /**
   * Whether port 8080, the dashboard's, is among `extraPorts`. It does not
   * check that the dashboard answers.
   */
  dashboardPublished: boolean | "unknown";
  /**
   * Whether `traefik.yml` sets a file for the access log, as Dokploy's
   * toggle does; Traefik applies it when it starts. `false` does not prove
   * that requests go unlogged: an access log without a file logs to
   * standard output.
   */
  accessLogFileConfigured: boolean;
  /**
   * The ports Traefik publishes, without those whose target is 80 or 443.
   * A container's are the bindings Docker published, known only while it
   * runs; a service's are the ports its endpoint spec asks for.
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
 * the dashboard. Traefik's environment and files never reach attributes,
 * errors or logs.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const traefik = Dokploy.TraefikConfiguration.lookup({});
 * ```
 */
export const TraefikConfiguration = Resource<TraefikConfiguration>("Dokploy.TraefikConfiguration");

/** What the reads could not prove. */
const UNKNOWN = {
  running: "unknown",
  runsAs: "unknown",
  image: "unknown",
  extraPorts: "unknown",
} as const;

/** The ports besides 80 and 443, by target port, whatever host port publishes them. */
const extra = (ports: ReadonlyArray<DockerApi.PublishedBinding>): ReadonlyArray<TraefikPort> =>
  ports.filter((port) => port.target !== 80 && port.target !== 443);

/** Whether two inspections found the same service, unchanged. */
const sameService = (
  first: Extract<DockerApi.NamedObject, { kind: "service" }>,
  second: DockerApi.NamedObject,
) =>
  second.kind === "service" &&
  second.id === first.id &&
  second.version === first.version &&
  second.image === first.image;

/**
 * How Traefik runs, from one object its name inspects as, and the tasks of
 * a Swarm service by that name.
 *
 * Dokploy takes a service named `dokploy-traefik` as Traefik before a
 * container of that name, but `docker inspect` finds the container first.
 * So a container counts only while it runs and Docker lists no task of a
 * service by its name. A listed task shows that a service exists too, and
 * a container that does not run may be one left behind when Traefik moved
 * to a service whose tasks Dokploy failed to list, which it answers like
 * no tasks. Either way nothing is known.
 *
 * A service's state comes from its tasks, so the service is inspected again
 * after them: if it changed, or the name now finds something else, nothing
 * is known.
 */
const observe = Effect.fn(function* (named: DockerApi.NamedObject) {
  if (named.kind !== "container" && named.kind !== "service") return UNKNOWN;
  const tasks = yield* DockerApi.serviceTaskStates(TRAEFIK, DockerApi.LOCAL);
  if (named.kind === "container") {
    if (tasks.length > 0 || named.running !== true) return UNKNOWN;
    return {
      running: true,
      runsAs: "container",
      image: named.image,
      extraPorts: extra(named.ports),
    } as const;
  }
  if (!sameService(named, yield* DockerApi.inspectNamed(TRAEFIK, DockerApi.LOCAL))) return UNKNOWN;
  return {
    running: runningFrom(tasks),
    runsAs: "service",
    image: named.image,
    extraPorts: extra(named.ports),
  } as const;
});

export const TraefikConfigurationProvider = () =>
  Provider.succeed(TraefikConfiguration, {
    lookup: Effect.fn(function* () {
      const { stamp, instanceId } = yield* selfHosted("TraefikConfiguration");
      const observed = yield* observe(yield* DockerApi.inspectNamed(TRAEFIK, DockerApi.LOCAL));
      const accessLogFileConfigured = yield* SettingsApi.accessLogFileConfigured();
      // The target may have been resolved long before; Docker must have
      // been read on the instance it names.
      yield* sameRow((yield* SettingsApi.getWebServerSettings())?.id, instanceId);
      const { extraPorts } = observed;
      return {
        ...observed,
        dashboardPublished:
          extraPorts === "unknown"
            ? "unknown"
            : extraPorts.some((port) => port.target === DASHBOARD_PORT),
        accessLogFileConfigured,
        target: stamp,
      } satisfies TraefikConfigurationAttributes;
    }),
    ...lookupOnly("TraefikConfiguration"),
  });
