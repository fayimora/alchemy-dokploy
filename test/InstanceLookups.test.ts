import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import * as State from "alchemy/State";
import { Cause, Effect, Exit, Layer, Logger, References } from "effect";
import {
  InstancePanelSettings,
  InstancePanelSettingsProvider,
} from "../src/InstancePanelSettings.ts";
import { Target } from "../src/internal/Target.ts";
import {
  MonitoringConfiguration,
  MonitoringConfigurationProvider,
} from "../src/MonitoringConfiguration.ts";
import { Providers } from "../src/Providers.ts";
import { TraefikConfiguration, TraefikConfigurationProvider } from "../src/TraefikConfiguration.ts";
import { fakeDokploy, type ApiCall, type Reply, type Route } from "./fakeDokploy.ts";
import { stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// The three instance-wide lookups against a fake Dokploy v0.31.4 whose
// answers carry a distinct marker in every secret-bearing field: the
// settings row's private SSH key, Let's Encrypt email, monitoring token and
// callback URL, the env of Traefik's container, and the current and
// previous env of a service, where the monitoring service keeps its token
// and callback. None may reach an attribute, an error, a log line or a
// span, whether the span ended in success or failure.

const SSH = "alchemy-test-ssh-canary-5b1e";
const EMAIL = "alchemy-test-email-canary-c6e8";
const TOKEN = "alchemy-test-token-canary-77c2";
const CALLBACK = "alchemy-test-callback-canary-0d4f";
const ENV = "alchemy-test-env-canary-a913";
const SERVICE_ENV = "alchemy-test-service-env-canary-3c0a";
const PREVIOUS_ENV = "alchemy-test-previous-env-canary-91d7";
const METRICS_TOKEN = "alchemy-test-metrics-token-canary-e24b";
const METRICS_CALLBACK = "alchemy-test-metrics-callback-canary-58f6";
const TRANSPORT = "alchemy-test-transport-canary-d07c";
const STATE = "alchemy-test-state-canary-4e1b";
const MARKERS = [
  SSH,
  EMAIL,
  TOKEN,
  CALLBACK,
  ENV,
  SERVICE_ENV,
  PREVIOUS_ENV,
  METRICS_TOKEN,
  METRICS_CALLBACK,
  TRANSPORT,
  STATE,
];

const expectNoMarker = (text: string) => {
  for (const marker of MARKERS) expect(text).not.toContain(marker);
};

/** The whole settings row, as `admin.setupMonitoring` answers it, private key included. */
const row = (change: Record<string, unknown> = {}) => ({
  id: "instance-1",
  serverIp: "192.0.2.1",
  certificateType: "none",
  https: false,
  host: null,
  letsEncryptEmail: `${EMAIL}@example.invalid`,
  sshPrivateKey: `-----BEGIN OPENSSH PRIVATE KEY----- ${SSH}`,
  enableDockerCleanup: true,
  logCleanupCron: "0 0 * * *",
  metricsConfig: {
    server: {
      type: "Dokploy",
      refreshRate: 45,
      port: 4500,
      token: TOKEN,
      urlCallback: `https://user:${CALLBACK}@monitor.invalid/callback`,
      retentionDays: 3,
      cronJob: "0 0 * * *",
      thresholds: { cpu: 80, memory: 90 },
    },
    containers: { refreshRate: 30, services: { include: [ENV], exclude: [] } },
  },
  buildsConcurrency: 1,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-12-03T00:00:00.000Z",
  ...change,
});

/** `docker inspect dokploy-traefik` of a standalone container, env included. */
const traefikContainer = {
  Id: "a".repeat(64),
  Name: "/dokploy-traefik",
  State: { Status: "running", Running: true, StartedAt: "2026-12-04T15:07:48.86676369Z" },
  Config: { Image: "traefik:v3.8.0", Env: [`ALCHEMY_TEST_SECRET=${ENV}`, "PATH=/usr/bin"] },
  HostConfig: { Binds: ["/etc/dokploy/traefik/traefik.yml:/etc/traefik/traefik.yml"] },
  NetworkSettings: {
    Ports: {
      "80/tcp": [
        { HostIp: "0.0.0.0", HostPort: "80" },
        { HostIp: "::", HostPort: "80" },
      ],
      "443/tcp": [
        { HostIp: "0.0.0.0", HostPort: "443" },
        { HostIp: "::", HostPort: "443" },
      ],
      "443/udp": [
        { HostIp: "0.0.0.0", HostPort: "443" },
        { HostIp: "::", HostPort: "443" },
      ],
    },
  },
};

/** Traefik's container after it stopped, on an older image than its service's. */
const stoppedTraefikContainer = {
  ...traefikContainer,
  State: { Status: "exited", Running: false, StartedAt: "2026-11-02T09:14:03.51276248Z" },
  Config: { ...traefikContainer.Config, Image: "traefik:v3.1.2" },
  NetworkSettings: { Ports: {} },
};

const TRAEFIK_SERVICE_ID = "u".repeat(25);
const TRAEFIK_TASK_ID = "k".repeat(25);

/** The env of a service's current and previous spec, each with its own marker. */
const serviceEnv = (current: ReadonlyArray<string>) => ({
  current: [`ALCHEMY_TEST_SECRET=${SERVICE_ENV}`, ...current],
  previous: [`ALCHEMY_TEST_SECRET=${PREVIOUS_ENV}`],
});

/** `docker inspect` of the Swarm service `name`, with its current and previous env. */
const swarmService = (
  name: string,
  image: string,
  env: { readonly current: ReadonlyArray<string>; readonly previous: ReadonlyArray<string> },
) => ({
  ID: name === "dokploy-traefik" ? "s".repeat(25) : "m".repeat(25),
  Version: { Index: 42 },
  Spec: {
    Name: name,
    TaskTemplate: { ContainerSpec: { Image: image, Env: env.current } },
    EndpointSpec: { Ports: [] },
  },
  PreviousSpec: {
    Name: name,
    TaskTemplate: { ContainerSpec: { Image: image, Env: env.previous } },
  },
});

/** `docker inspect dokploy-traefik` of a Swarm service, env included. */
const traefikService = swarmService("dokploy-traefik", "traefik:v3.8.0@sha256:0", serviceEnv([]));

/** Traefik's container, publishing `ports` besides the stock 80 and 443. */
const traefikPublishing = (ports: Record<string, unknown>) => ({
  ...traefikContainer,
  NetworkSettings: { Ports: { ...traefikContainer.NetworkSettings.Ports, ...ports } },
});

/** Traefik's service, whose endpoint spec asks for `ports`. */
const traefikServiceWith = (ports: ReadonlyArray<Record<string, unknown>>) => ({
  ...traefikService,
  Spec: { ...traefikService.Spec, EndpointSpec: { Ports: ports } },
});

/** Ports of Traefik's service: 80 and 443 for routes, and the dashboard's. */
const TRAEFIK_PORTS = [
  { Protocol: "tcp", TargetPort: 80, PublishedPort: 80, PublishMode: "host" },
  { Protocol: "tcp", TargetPort: 443, PublishedPort: 443, PublishMode: "host" },
  { Protocol: "tcp", TargetPort: 8080, PublishedPort: 8080, PublishMode: "host" },
];

/** `docker inspect dokploy-monitoring`: the service, its config with token and callback in the env. */
const monitoringService = swarmService(
  "dokploy-monitoring",
  "dokploy/monitoring:latest",
  serviceEnv([
    `METRICS_CONFIG={"server":{"token":"${METRICS_TOKEN}","urlCallback":"${METRICS_CALLBACK}"}}`,
  ]),
);

/** `docker inspect dokploy-agent`: the agent of v0.31.13 and later, with its token in the env. */
const agentService = swarmService(
  "dokploy-agent",
  "dokploy/agent:latest",
  serviceEnv([`TOKEN=${METRICS_TOKEN}`, `HEADERS=${METRICS_CALLBACK}`]),
);

/** A line of `docker service ps` as Dokploy parses it. */
const task = (name: string, currentState: string, node = "manager-1") => ({
  containerId: "gsyyke0t2uonx3sdqj66742s9",
  name,
  state: currentState.startsWith("Running") ? "Running" : "Shutdown",
  node,
  currentState,
  error: "",
});

/** Answer `docker.getConfig` by name; any other name inspects as nothing. */
const inspects =
  (byName: Record<string, unknown>) =>
  (url: URL): Reply =>
    ok(byName[url.searchParams.get("containerId") ?? ""] ?? {});

/** Answer `docker.getConfig` for `dokploy-traefik` with each body in turn, then the last again. */
const inspectsInTurn = (...bodies: ReadonlyArray<unknown>): Route => {
  let next = 0;
  return (url) =>
    url.searchParams.get("containerId") === "dokploy-traefik"
      ? ok(bodies[Math.min(next++, bodies.length - 1)])
      : ok({});
};

/** A refusal whose message quotes every marker, as an error could. */
const refusedWithMarkers = (procedure: string): Reply => ({
  status: 403,
  body: {
    message: MARKERS.join(" "),
    code: "FORBIDDEN",
    data: { code: "FORBIDDEN", httpStatus: 403, path: procedure },
  },
});

/** Every procedure a lookup may send; each is a read. */
const READS = new Set([
  "user.get",
  "settings.isCloud",
  "settings.getDokployVersion",
  "settings.getWebServerSettings",
  "settings.haveActivateRequests",
  "admin.getAgentSettings",
  "docker.getConfig",
  "docker.getServiceContainersByAppName",
]);

const BASE: Record<string, Route> = {
  "user.get": ok({ organizationId: "org-1", role: "owner" }),
  "settings.isCloud": ok(false),
  "settings.getDokployVersion": ok("v0.31.4"),
  "settings.getWebServerSettings": ok(row()),
  "settings.haveActivateRequests": ok(false),
  "docker.getConfig": inspects({ "dokploy-traefik": traefikContainer }),
  "docker.getServiceContainersByAppName": ok([]),
};

const routes: Record<string, Route> = {};
const fake = fakeDokploy(routes);

/** Start from a fresh instance, with `change` on top. */
const reset = (change: Record<string, Route> = {}) => {
  for (const key of Object.keys(routes)) delete routes[key];
  for (const key of Object.keys(fake.calls)) delete fake.calls[key];
  for (const key of Object.keys(fake.bodies)) delete fake.bodies[key];
  Object.assign(routes, BASE, change);
};

/** Fail unless only reads were sent. */
const expectOnlyReads = () => {
  expect(Object.keys(fake.calls).filter((procedure) => !READS.has(procedure))).toEqual([]);
  expect(fake.bodies).toEqual({});
};

/** Answer `procedure` with each reply in turn, then the last one again. */
const inTurn = (...replies: ReadonlyArray<Reply>): Route => {
  let next = 0;
  return () => replies[Math.min(next++, replies.length - 1)]!;
};

const lookups = Layer.effect(
  Providers,
  Provider.collection([InstancePanelSettings, TraefikConfiguration, MonitoringConfiguration]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      InstancePanelSettingsProvider(),
      TraefikConfigurationProvider(),
      MonitoringConfigurationProvider(),
    ),
  ),
  Layer.provideMerge(Target.layer),
);

type Kind = "InstancePanelSettings" | "TraefikConfiguration" | "MonitoringConfiguration";

/** The lookup of `kind`, with a target resolved for this call alone. */
const lookup = (kind: Kind) =>
  Effect.flatMap(Providers, (collection) =>
    (collection.get(`Dokploy.${kind}`) as ProviderService<any>).lookup!({} as never),
  ).pipe(Effect.provide(lookups)) as ApiCall<any, any>;

const run = (kind: Kind) => Effect.provide(lookup(kind), fake.layer);

/** An error's message, and each cause under it, as text to search. */
const causes = (error: unknown): string => {
  const parts: Array<string> = [];
  for (let next = error, depth = 0; next !== undefined && depth < 10; depth++) {
    parts.push(next instanceof Error ? `${next.name} ${next.message}` : String(next));
    next = next instanceof Error ? next.cause : undefined;
  }
  return parts.join("\n");
};

/**
 * Run `kind` once with debug logs, the SDK's debug telemetry and a
 * recording tracer, and return its exit, its value or error, the names of
 * its spans and everything it left: the exit and every cause in it, each log line,
 * and each span with the value a successful one ended with.
 */
const trail = (kind: Kind) =>
  Effect.gen(function* () {
    const { logger, logged } = recordingLogger();
    const traced = recordingTracer();
    const debug = Layer.mergeAll(
      fake.layer,
      Logger.layer([logger]),
      Layer.succeed(References.MinimumLogLevel, "Debug"),
      yield* telemetryDebug,
    );
    // The SDK retries a failed connection after a delay, which the test
    // clock never reaches, so every call gets one attempt.
    const exit = yield* Effect.exit(
      lookup(kind).pipe(Retry.none, Effect.withTracer(traced.tracer), Effect.provide(debug)),
    );
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    const text = [
      JSON.stringify(exit),
      Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
      causes(error),
      ...logged,
      ...traced.spans.map(exportedWithValue),
    ].join("\n");
    return {
      exit: exit._tag,
      value: Exit.isSuccess(exit) ? exit.value : undefined,
      error: error as any,
      spans: traced.spans.map((span) => span.name),
      text,
    };
  });

const PANEL = {
  settingsId: "instance-1",
  host: null,
  https: false,
  certificateType: "none",
  serverIp: "192.0.2.1",
  target: stamp,
};

const TRAEFIK_FRESH = {
  running: true,
  runsAs: "container",
  image: "traefik:v3.8.0",
  dashboardPublished: false,
  accessLogFileConfigured: false,
  extraPorts: [],
  target: stamp,
};

const UNKNOWN_TRAEFIK = {
  running: "unknown",
  runsAs: "unknown",
  image: "unknown",
  dashboardPublished: "unknown",
  extraPorts: "unknown",
};

const MONITORING_CONFIG = {
  port: 4500,
  refreshRate: 45,
  containerRefreshRate: 30,
  retentionDays: 3,
  thresholds: { cpu: 80, memory: 90 },
  target: stamp,
};

describe("InstancePanelSettings", () => {
  it.effect("reads the panel's host, HTTPS, certificate type and server address", () =>
    Effect.gen(function* () {
      reset({
        "settings.getWebServerSettings": ok(
          row({ host: "panel.alchemy-test.invalid", https: true, certificateType: "letsencrypt" }),
        ),
      });
      expect(yield* run("InstancePanelSettings")).toEqual({
        ...PANEL,
        host: "panel.alchemy-test.invalid",
        https: true,
        certificateType: "letsencrypt",
      });
      expectOnlyReads();
    }),
  );

  it.effect("fails when the settings row is not the one the target was resolved from", () =>
    Effect.gen(function* () {
      reset({
        "settings.getWebServerSettings": inTurn(ok(row()), ok(row({ id: "instance-2" }))),
      });
      const error = yield* Effect.flip(run("InstancePanelSettings"));
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "instanceId" });
    }),
  );
});

describe("TraefikConfiguration", () => {
  it.effect("reads a running container with its image, access log and every extra binding", () =>
    Effect.gen(function* () {
      reset();
      expect(yield* run("TraefikConfiguration")).toEqual(TRAEFIK_FRESH);
      expectOnlyReads();
      reset({
        "settings.haveActivateRequests": ok(true),
        "docker.getConfig": inspects({
          "dokploy-traefik": traefikPublishing({
            // Two host ports to one target, each on IPv4 and IPv6.
            "8080/tcp": [
              { HostIp: "0.0.0.0", HostPort: "8080" },
              { HostIp: "::", HostPort: "8080" },
              { HostIp: "0.0.0.0", HostPort: "18080" },
              { HostIp: "::", HostPort: "18080" },
            ],
            "30081/udp": [{ HostIp: "127.0.0.1", HostPort: "30081" }],
            // Left out by its target, whatever host port publishes it.
            "443/tcp": [{ HostIp: "0.0.0.0", HostPort: "8443" }],
            "9000/tcp": null,
          }),
        }),
      });
      expect(yield* run("TraefikConfiguration")).toEqual({
        ...TRAEFIK_FRESH,
        dashboardPublished: true,
        accessLogFileConfigured: true,
        extraPorts: [
          { published: 8080, target: 8080, protocol: "tcp" },
          { published: 18080, target: 8080, protocol: "tcp" },
          { published: 30081, target: 30081, protocol: "udp", hostIp: "127.0.0.1" },
        ],
      });
      // A container is read in one inspection, and the tasks of a service by its name are listed.
      expect(fake.calls["docker.getConfig"]).toBe(1);
      expect(fake.calls["docker.getServiceContainersByAppName"]).toBe(1);
      expectOnlyReads();
    }),
  );

  it.effect("keeps the address family of a port bound to every address of only one", () =>
    Effect.gen(function* () {
      reset({
        "docker.getConfig": inspects({
          "dokploy-traefik": traefikPublishing({
            "8081/tcp": [{ HostIp: "0.0.0.0", HostPort: "8081" }],
            "8082/tcp": [{ HostIp: "::", HostPort: "8082" }],
            "8083/tcp": [
              { HostIp: "::", HostPort: "8083" },
              { HostIp: "0.0.0.0", HostPort: "8083" },
            ],
            // Each family on its own host port: no port is bound on both.
            "8084/tcp": [
              { HostIp: "0.0.0.0", HostPort: "18084" },
              { HostIp: "::", HostPort: "28084" },
            ],
          }),
        }),
      });
      expect(yield* run("TraefikConfiguration")).toEqual({
        ...TRAEFIK_FRESH,
        extraPorts: [
          { published: 8081, target: 8081, protocol: "tcp", hostIp: "0.0.0.0" },
          { published: 8082, target: 8082, protocol: "tcp", hostIp: "::" },
          { published: 8083, target: 8083, protocol: "tcp" },
          { published: 18084, target: 8084, protocol: "tcp", hostIp: "0.0.0.0" },
          { published: 28084, target: 8084, protocol: "tcp", hostIp: "::" },
        ],
      });
    }),
  );

  it.effect("fails when the settings row is not the one the target was resolved from", () =>
    Effect.gen(function* () {
      reset({
        "settings.getWebServerSettings": inTurn(ok(row()), ok(row({ id: "instance-2" }))),
      });
      const error = yield* Effect.flip(run("TraefikConfiguration"));
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "instanceId" });
      expectOnlyReads();
    }),
  );

  it.effect("checks the settings row again once the target was resolved and kept", () =>
    Effect.gen(function* () {
      reset();
      const { first, second } = yield* Effect.gen(function* () {
        const traefik = (yield* Providers).get(
          "Dokploy.TraefikConfiguration",
        ) as ProviderService<any>;
        const first = yield* traefik.lookup!({} as never);
        // Another instance now answers at the same origin with the same key.
        routes["settings.getWebServerSettings"] = ok(row({ id: "instance-2" }));
        const second = yield* Effect.flip(traefik.lookup!({} as never));
        return { first, second };
      }).pipe(Effect.provide(lookups), Effect.provide(fake.layer));
      expect(first).toEqual(TRAEFIK_FRESH);
      // The target was resolved once and kept for the second lookup.
      expect(fake.calls["user.get"]).toBe(1);
      expect(second).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "instanceId" });
    }),
  );

  it.effect("reports a stopped container as unknown, since a service may run in its place", () =>
    Effect.gen(function* () {
      // No task listed, which Dokploy also answers when the listing fails.
      reset({ "docker.getConfig": inspects({ "dokploy-traefik": stoppedTraefikContainer }) });
      expect(yield* run("TraefikConfiguration")).toEqual({ ...TRAEFIK_FRESH, ...UNKNOWN_TRAEFIK });
    }),
  );

  it.effect("prefers a service by Traefik's name over a container of that name", () =>
    Effect.gen(function* () {
      // A container left behind when Traefik moved to a service: `docker
      // inspect` finds it, while the service, on another image, runs.
      const service = { ...traefikService, ID: TRAEFIK_SERVICE_ID };
      const collision = {
        "docker.getConfig": inspects({
          "dokploy-traefik": stoppedTraefikContainer,
          [TRAEFIK_SERVICE_ID]: service,
          [TRAEFIK_TASK_ID]: {
            ID: TRAEFIK_TASK_ID,
            ServiceID: TRAEFIK_SERVICE_ID,
            Spec: { ContainerSpec: { Image: service.Spec.TaskTemplate.ContainerSpec.Image } },
          },
        }),
        "docker.getServiceContainersByAppName": ok([
          { ...task("dokploy-traefik.1", "Running 5 minutes ago"), containerId: TRAEFIK_TASK_ID },
        ]),
      };
      reset(collision);
      expect(yield* run("TraefikConfiguration")).toEqual({ ...TRAEFIK_FRESH, ...UNKNOWN_TRAEFIK });
      // The same, read again: the answer does not depend on timing.
      expect(yield* run("TraefikConfiguration")).toEqual({ ...TRAEFIK_FRESH, ...UNKNOWN_TRAEFIK });
      expectOnlyReads();
      // A running container beside a service of its name is no clearer.
      reset({
        ...collision,
        "docker.getConfig": inspects({ "dokploy-traefik": traefikContainer }),
      });
      expect(yield* run("TraefikConfiguration")).toEqual({ ...TRAEFIK_FRESH, ...UNKNOWN_TRAEFIK });
      // Neither is a service whose listed tasks all stopped.
      reset({
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-traefik.1", "Shutdown 1 second ago"),
        ]),
      });
      expect(yield* run("TraefikConfiguration")).toEqual({ ...TRAEFIK_FRESH, ...UNKNOWN_TRAEFIK });
    }),
  );

  it.effect("reads a service's running task, image and the ports its spec asks for", () =>
    Effect.gen(function* () {
      reset({
        "docker.getConfig": inspects({ "dokploy-traefik": traefikServiceWith(TRAEFIK_PORTS) }),
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-traefik.1", "Running 5 minutes ago", "manager-2"),
        ]),
      });
      expect(yield* run("TraefikConfiguration")).toEqual({
        ...TRAEFIK_FRESH,
        runsAs: "service",
        image: "traefik:v3.8.0@sha256:0",
        dashboardPublished: true,
        extraPorts: [{ published: 8080, target: 8080, protocol: "tcp" }],
      });
      expect(fake.calls["docker.getConfig"]).toBe(2);
      expectOnlyReads();
    }),
  );

  it.effect("reports a service whose task read failed as running unknown", () =>
    Effect.gen(function* () {
      // `docker service ps` failed, which Dokploy answers with no tasks.
      reset({
        "docker.getConfig": inspects({ "dokploy-traefik": traefikServiceWith(TRAEFIK_PORTS) }),
        "docker.getServiceContainersByAppName": ok([]),
      });
      expect(yield* run("TraefikConfiguration")).toMatchObject({
        running: "unknown",
        runsAs: "service",
        image: "traefik:v3.8.0@sha256:0",
      });
      reset({
        "docker.getConfig": inspects({ "dokploy-traefik": traefikServiceWith(TRAEFIK_PORTS) }),
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-traefik.1", "Shutdown 1 second ago"),
        ]),
      });
      expect(yield* run("TraefikConfiguration")).toMatchObject({ running: false });
    }),
  );

  it.effect("reports everything as unknown when Docker answers but the Swarm reads fail", () =>
    Effect.gen(function* () {
      // The local Docker answers, but the service's inspection and its task
      // listing fail, which Dokploy answers like a missing name.
      reset({ "docker.getConfig": inspects({}), "docker.getServiceContainersByAppName": ok([]) });
      expect(yield* run("TraefikConfiguration")).toEqual({
        ...TRAEFIK_FRESH,
        running: "unknown",
        runsAs: "unknown",
        image: "unknown",
        dashboardPublished: "unknown",
        extraPorts: "unknown",
      });
      // The name inspects as something else, such as an image.
      reset({
        "docker.getConfig": inspects({ "dokploy-traefik": { Id: "sha256:0", RepoTags: [] } }),
      });
      expect(yield* run("TraefikConfiguration")).toMatchObject(UNKNOWN_TRAEFIK);
    }),
  );

  it.effect("reports nothing it cannot tie to one object when Traefik changes between reads", () =>
    Effect.gen(function* () {
      // The service is replaced by a container after its tasks were read.
      reset({
        "docker.getConfig": inspectsInTurn(
          traefikServiceWith(TRAEFIK_PORTS),
          traefikPublishing({ "8080/tcp": [{ HostIp: "", HostPort: "8080" }] }),
        ),
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-traefik.1", "Running 5 minutes ago"),
        ]),
      });
      expect(yield* run("TraefikConfiguration")).toMatchObject(UNKNOWN_TRAEFIK);
      // The same service, now set to another image.
      const service = traefikServiceWith(TRAEFIK_PORTS);
      const updated = {
        ...service,
        Spec: {
          ...service.Spec,
          TaskTemplate: { ContainerSpec: { Image: "traefik:v3.7.19@sha256:1", Env: [] } },
        },
      };
      reset({
        "docker.getConfig": inspectsInTurn(service, updated),
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-traefik.1", "Running 5 minutes ago"),
        ]),
      });
      expect(yield* run("TraefikConfiguration")).toMatchObject(UNKNOWN_TRAEFIK);
      // Another service by the same name, or the same one updated.
      for (const change of [{ ID: "t".repeat(25) }, { Version: { Index: 43 } }]) {
        reset({
          "docker.getConfig": inspectsInTurn(service, { ...service, ...change }),
          "docker.getServiceContainersByAppName": ok([
            task("dokploy-traefik.1", "Running 5 minutes ago"),
          ]),
        });
        expect(yield* run("TraefikConfiguration")).toMatchObject(UNKNOWN_TRAEFIK);
      }
    }),
  );
});

describe("MonitoringConfiguration", () => {
  it.effect("reports monitoring as unknown when neither read finds it", () =>
    Effect.gen(function* () {
      // A fresh instance: the name inspects as nothing and `docker service ps`
      // fails, which Dokploy answers just as it answers any Docker error.
      reset();
      expect(yield* run("MonitoringConfiguration")).toEqual({
        installed: "unknown",
        running: "unknown",
        ...MONITORING_CONFIG,
      });
      expectOnlyReads();
    }),
  );

  it.effect("reads a running task of the service on any node of the Swarm", () =>
    Effect.gen(function* () {
      reset({
        "docker.getConfig": inspects({ "dokploy-monitoring": monitoringService }),
        // The task runs on another manager than the panel's node.
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-monitoring.1", "Running 2 minutes ago", "manager-2"),
          task("dokploy-monitoring.1", "Shutdown 3 minutes ago", "manager-1"),
        ]),
      });
      expect(yield* run("MonitoringConfiguration")).toEqual({
        installed: true,
        running: true,
        ...MONITORING_CONFIG,
      });
      // No listing of the local node's containers is read.
      expect(fake.calls["docker.getContainersByAppNameMatch"]).toBeUndefined();
      expectOnlyReads();
    }),
  );

  it.effect("reads monitoring as not running only when Docker listed its tasks", () =>
    Effect.gen(function* () {
      reset({
        "docker.getConfig": inspects({ "dokploy-monitoring": monitoringService }),
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-monitoring.1", "Ready 1 second ago"),
          task("dokploy-monitoring.1", "Rejected 6 seconds ago"),
        ]),
      });
      expect(yield* run("MonitoringConfiguration")).toMatchObject({
        installed: true,
        running: false,
      });
      // The task read failed, which Dokploy answers with no tasks.
      reset({
        "docker.getConfig": inspects({ "dokploy-monitoring": monitoringService }),
        "docker.getServiceContainersByAppName": ok([]),
      });
      expect(yield* run("MonitoringConfiguration")).toMatchObject({
        installed: true,
        running: "unknown",
      });
      // A line that is not the service's own task proves nothing.
      reset({
        "docker.getConfig": inspects({ "dokploy-monitoring": monitoringService }),
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-monitoring.1", "Shutdown 1 second ago"),
          task("dokploy-monitoring-exporter.1", "Running 1 second ago"),
        ]),
      });
      expect(yield* run("MonitoringConfiguration")).toMatchObject({
        installed: true,
        running: "unknown",
      });
    }),
  );

  it.effect("takes a listed task as proof of the service when its inspection failed", () =>
    Effect.gen(function* () {
      reset({
        "docker.getServiceContainersByAppName": ok([
          task("dokploy-monitoring.1", "Running 2 minutes ago"),
        ]),
      });
      expect(yield* run("MonitoringConfiguration")).toMatchObject({
        installed: true,
        running: true,
      });
      // A container of that name hides the service from `docker inspect`.
      reset({
        "docker.getConfig": inspects({
          "dokploy-monitoring": { ...traefikContainer, Name: "/dokploy-monitoring" },
        }),
      });
      expect(yield* run("MonitoringConfiguration")).toMatchObject({
        installed: "unknown",
        running: "unknown",
      });
    }),
  );

  it.effect("fails when the settings row is not the one the target was resolved from", () =>
    Effect.gen(function* () {
      reset({
        ...WITH_SECRETS,
        "settings.getWebServerSettings": inTurn(ok(row()), ok(row({ id: "instance-2" }))),
      });
      const error = yield* Effect.flip(run("MonitoringConfiguration"));
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "instanceId" });
      // No Docker read is sent for another instance's row.
      expect(fake.calls["docker.getConfig"]).toBeUndefined();
    }),
  );

  it.effect("fails as a refused read when the key may not read Docker", () =>
    Effect.gen(function* () {
      reset({ "docker.getServiceContainersByAppName": { status: 403, body: { message: "no" } } });
      const error = yield* Effect.flip(run("MonitoringConfiguration"));
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "docker.getServiceContainersByAppName",
        reason: "Forbidden",
      });
    }),
  );
});

describe("MonitoringConfiguration from Dokploy v0.31.13 on", () => {
  /** The settings row without the dropped `metricsConfig`. */
  const agentRow = () => {
    const { metricsConfig: _, ...rest } = row();
    return rest;
  };

  /** What `admin.getAgentSettings` answers: v0.31.13 has `url` and `headers` too. */
  const AGENT = {
    url: `https://user:${CALLBACK}@monitor.invalid/api/agent/metrics`,
    headers: ENV,
    token: TOKEN,
    interval: 60,
    retentionDays: 30,
    thresholds: { cpu: 80, memory: 90 },
  };

  const AGENT_ATTRIBUTES = {
    refreshRate: 60,
    retentionDays: 30,
    thresholds: { cpu: 80, memory: 90 },
    target: stamp,
  };

  const release = (change: Record<string, Route> = {}) =>
    reset({
      "settings.getDokployVersion": ok("v0.32.0"),
      "settings.getWebServerSettings": ok(agentRow()),
      "admin.getAgentSettings": ok(AGENT),
      ...change,
    });

  it.effect("reads the agent's settings, without a port or a container rate", () =>
    Effect.gen(function* () {
      release();
      expect(yield* run("MonitoringConfiguration")).toEqual({
        installed: "unknown",
        running: "unknown",
        ...AGENT_ATTRIBUTES,
      });
      expectOnlyReads();
    }),
  );

  it.effect("proves the agent's service, and keeps its token out of everything it leaves", () =>
    Effect.gen(function* () {
      release({
        "docker.getConfig": inspects({
          "dokploy-agent": agentService,
          // Left from before the upgrade: no proof of the agent.
          "dokploy-monitoring": monitoringService,
        }),
        "docker.getServiceContainersByAppName": (url) =>
          ok(
            url.searchParams.get("appName") === "dokploy-agent"
              ? [task("dokploy-agent.1", "Running 2 minutes ago")]
              : [],
          ),
      });
      const left = yield* trail("MonitoringConfiguration");
      expect(left.value).toEqual({ installed: true, running: true, ...AGENT_ATTRIBUTES });
      expectNoMarker(left.text);
      expectOnlyReads();
    }),
  );

  it.effect("does not count the service of an earlier release", () =>
    Effect.gen(function* () {
      release({ "docker.getConfig": inspects({ "dokploy-monitoring": monitoringService }) });
      expect(yield* run("MonitoringConfiguration")).toMatchObject({
        installed: "unknown",
        running: "unknown",
      });
    }),
  );

  it.effect("fails without Dokploy's text when the key may not read the agent's settings", () =>
    Effect.gen(function* () {
      release({ "admin.getAgentSettings": refusedWithMarkers("admin.getAgentSettings") });
      const left = yield* trail("MonitoringConfiguration");
      expect(left.error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "admin.getAgentSettings",
      });
      expectNoMarker(left.text);
    }),
  );
});

describe("task and container states", () => {
  // A state is read as running, as a state Docker gives a task or container
  // that does not run, or as unknown; its text never reaches a span.
  const TASKS: ReadonlyArray<{ name: string; currentState: string; running: boolean | "unknown" }> =
    [
      { name: "an empty task state", currentState: "", running: "unknown" },
      {
        name: "an unfamiliar task state",
        currentState: "Hibernating 2 minutes ago",
        running: "unknown",
      },
      { name: "a marker in place of a task state", currentState: STATE, running: "unknown" },
      {
        name: "a marker after a running task state",
        currentState: `Running ${STATE}`,
        running: true,
      },
      {
        name: "a marker after a stopped task state",
        currentState: `Shutdown ${STATE}`,
        running: false,
      },
    ];
  for (const { name, currentState, running } of TASKS) {
    it.effect(`reads ${name} as running ${running}, and keeps its text out of every span`, () =>
      Effect.gen(function* () {
        for (const [kind, service, inspection] of [
          ["MonitoringConfiguration", "dokploy-monitoring", monitoringService],
          ["TraefikConfiguration", "dokploy-traefik", traefikService],
        ] as const) {
          reset({
            "docker.getConfig": inspects({ [service]: inspection }),
            "docker.getServiceContainersByAppName": ok([task(`${service}.1`, currentState)]),
          });
          const read = yield* trail(kind);
          expect(read.exit).toBe("Success");
          expect(read.value.running).toBe(running);
          expect(read.spans).toContain("Dokploy.docker.getServiceContainersByAppName");
          expectNoMarker(read.text);
        }
      }),
    );
  }

  const CONTAINERS: ReadonlyArray<{ name: string; status: string }> = [
    { name: "an empty container state", status: "" },
    { name: "an unfamiliar container state", status: "hibernating" },
    { name: "a marker in place of a container state", status: STATE },
    { name: "a marker after a container state", status: `running ${STATE}` },
  ];
  for (const { name, status } of CONTAINERS) {
    it.effect(`reads ${name} as running unknown, and keeps its text out of every span`, () =>
      Effect.gen(function* () {
        reset({
          "docker.getConfig": inspects({
            "dokploy-traefik": {
              ...traefikContainer,
              State: { ...traefikContainer.State, Status: status },
            },
          }),
        });
        const read = yield* trail("TraefikConfiguration");
        expect(read.exit).toBe("Success");
        expect(read.value).toMatchObject(UNKNOWN_TRAEFIK);
        expect(read.spans).toContain("Dokploy.docker.getConfig");
        expectNoMarker(read.text);
      }),
    );
  }
});

/** The answers to read Traefik as a Swarm service with a running task. */
const TRAEFIK_AS_SERVICE: Record<string, Route> = {
  "docker.getConfig": inspects({
    "dokploy-traefik": traefikService,
    "dokploy-monitoring": monitoringService,
  }),
  "docker.getServiceContainersByAppName": (url) =>
    ok([task(`${url.searchParams.get("appName")}.1`, "Running 2 minutes ago")]),
};

/** Every secret-bearing answer at once: the row, Traefik's container and the monitoring service. */
const WITH_SECRETS: Record<string, Route> = {
  "docker.getConfig": inspects({
    "dokploy-traefik": traefikContainer,
    "dokploy-monitoring": monitoringService,
  }),
  "docker.getServiceContainersByAppName": (url) =>
    ok(
      url.searchParams.get("appName") === "dokploy-monitoring"
        ? [task("dokploy-monitoring.1", "Running 2 minutes ago")]
        : [],
    ),
};

/** An inspection whose shape the lookups do not read, env and previous env included. */
const malformedService = (name: string) => ({
  ...swarmService(name, "image:v1", serviceEnv([`METRICS_CONFIG={"token":"${METRICS_TOKEN}"}`])),
  Version: { Index: `${SERVICE_ENV}` },
});

/** A connection that fails, with a marker two causes down. */
const unreachable = (): Reply => ({
  status: 0,
  body: null,
  unreachable: new Error("socket closed", { cause: new Error(`peer sent ${TRANSPORT}`) }),
});

/** The second settings read, after the target's own. */
const secondRow = (reply: Reply): Route => inTurn(ok(row()), reply);

type Outcome = "Success" | "Dokploy.UnexpectedResponse" | "Dokploy.RequestFailed";

const SCENARIOS: Record<
  Kind,
  ReadonlyArray<{
    readonly name: string;
    readonly routes: Record<string, Route>;
    readonly outcome: Outcome;
  }>
> = {
  InstancePanelSettings: [
    { name: "a successful read", routes: {}, outcome: "Success" },
    {
      name: "a malformed settings row",
      routes: { "settings.getWebServerSettings": ok(row({ https: "yes" })) },
      outcome: "Dokploy.UnexpectedResponse",
    },
    {
      name: "a refused settings read",
      routes: {
        "settings.getWebServerSettings": secondRow(
          refusedWithMarkers("settings.getWebServerSettings"),
        ),
      },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a failed connection",
      routes: { "settings.getWebServerSettings": secondRow(unreachable()) },
      outcome: "Dokploy.RequestFailed",
    },
  ],
  TraefikConfiguration: [
    { name: "a successful read of a container", routes: {}, outcome: "Success" },
    { name: "a successful read of a service", routes: TRAEFIK_AS_SERVICE, outcome: "Success" },
    {
      name: "a malformed access log answer",
      // The whole row where a boolean belongs.
      routes: { "settings.haveActivateRequests": ok(row()) },
      outcome: "Dokploy.UnexpectedResponse",
    },
    {
      name: "a malformed settings row",
      routes: { "settings.getWebServerSettings": secondRow(ok(row({ id: 7 }))) },
      outcome: "Dokploy.UnexpectedResponse",
    },
    {
      name: "a refused access log read",
      routes: {
        "settings.haveActivateRequests": refusedWithMarkers("settings.haveActivateRequests"),
      },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a refused settings read",
      routes: {
        "settings.getWebServerSettings": secondRow(
          refusedWithMarkers("settings.getWebServerSettings"),
        ),
      },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a malformed inspection",
      routes: {
        "docker.getConfig": inspects({ "dokploy-traefik": malformedService("dokploy-traefik") }),
      },
      outcome: "Success",
    },
    {
      name: "a refused inspection",
      routes: { "docker.getConfig": refusedWithMarkers("docker.getConfig") },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a refused task read",
      routes: {
        ...TRAEFIK_AS_SERVICE,
        "docker.getServiceContainersByAppName": refusedWithMarkers(
          "docker.getServiceContainersByAppName",
        ),
      },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a failed connection",
      routes: { "docker.getConfig": unreachable() },
      outcome: "Dokploy.RequestFailed",
    },
  ],
  MonitoringConfiguration: [
    { name: "a successful read", routes: {}, outcome: "Success" },
    {
      name: "a malformed settings row",
      routes: {
        "settings.getWebServerSettings": ok(
          row({
            metricsConfig: {
              ...row().metricsConfig,
              server: { ...row().metricsConfig.server, port: "not-a-port" },
            },
          }),
        ),
      },
      outcome: "Dokploy.UnexpectedResponse",
    },
    {
      name: "a refused settings read",
      routes: {
        "settings.getWebServerSettings": secondRow(
          refusedWithMarkers("settings.getWebServerSettings"),
        ),
      },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a malformed inspection",
      routes: {
        "docker.getConfig": inspects({
          "dokploy-monitoring": malformedService("dokploy-monitoring"),
        }),
      },
      outcome: "Success",
    },
    {
      name: "a refused inspection",
      routes: { "docker.getConfig": refusedWithMarkers("docker.getConfig") },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a refused task read",
      routes: {
        "docker.getServiceContainersByAppName": refusedWithMarkers(
          "docker.getServiceContainersByAppName",
        ),
      },
      outcome: "Dokploy.RequestFailed",
    },
    {
      name: "a failed connection",
      routes: { "docker.getServiceContainersByAppName": unreachable() },
      outcome: "Dokploy.RequestFailed",
    },
  ],
};

describe("instance lookups and secrets", () => {
  for (const [kind, scenarios] of Object.entries(SCENARIOS) as Array<
    [Kind, (typeof SCENARIOS)[Kind]]
  >) {
    for (const { name, routes: change, outcome } of scenarios) {
      it.effect(
        `${kind} keeps every secret out of its result, errors, logs and spans after ${name}`,
        () =>
          Effect.gen(function* () {
            reset({ ...WITH_SECRETS, ...change });
            const read = yield* trail(kind);
            expect(read.exit === "Success" ? "Success" : read.error?._tag).toBe(outcome);
            if (outcome === "Dokploy.RequestFailed") {
              // Dokploy's message and the transport's cause are both dropped.
              expect(Object.keys(read.error).sort()).toEqual(["_tag", "operation", "reason"]);
            }
            expect(read.spans.length).toBeGreaterThan(0);
            expectNoMarker(read.text);
            expectOnlyReads();
          }),
      );
    }
  }
});

/** Everything the engine recorded for `stack`: each resource's state and the stack output. */
const recordedState = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const key = { stack: stack.name, stage: stack.stage };
    const fqns = yield* state.list(key);
    const rows = yield* Effect.forEach(fqns, (fqn) => state.get({ ...key, fqn }));
    return { fqns, text: JSON.stringify({ rows, output: yield* state.getOutput(key) }) };
  }).pipe(Effect.provide(stack.state));

const { test } = Test.make({
  providers: lookups.pipe(Layer.provideMerge(fake.layer)) as never,
});

describe("instance lookups through the engine", () => {
  test.provider(
    "look up all three in a stack, and deploy and destroy it with reads alone",
    (stack) =>
      Effect.gen(function* () {
        reset(WITH_SECRETS);
        const found = yield* stack.deploy(
          Effect.sync(() => ({
            panel: InstancePanelSettings.lookup({}),
            traefik: TraefikConfiguration.lookup({}),
            monitoring: MonitoringConfiguration.lookup({}),
          })),
        );
        expect(found).toEqual({
          panel: PANEL,
          traefik: TRAEFIK_FRESH,
          monitoring: { installed: true, running: true, ...MONITORING_CONFIG },
        });
        expectNoMarker(JSON.stringify(found));
        const deployed = yield* recordedState(stack);
        // A lookup records no resource; the stack output keeps what it read.
        expect(deployed.fqns).toEqual([]);
        expect(deployed.text).toContain('"settingsId":"instance-1"');
        expectNoMarker(deployed.text);
        expectOnlyReads();

        reset(WITH_SECRETS);
        yield* stack.destroy();
        expectNoMarker((yield* recordedState(stack)).text);
        expectOnlyReads();
      }),
  );

  test.provider("refuse a declaration, and on Dokploy Cloud a lookup, writing nothing", (stack) =>
    Effect.gen(function* () {
      const declarations: ReadonlyArray<readonly [Kind, Effect.Effect<unknown, any, any>]> = [
        ["InstancePanelSettings", InstancePanelSettings("Instance", {} as never)],
        ["TraefikConfiguration", TraefikConfiguration("Instance", {} as never)],
        ["MonitoringConfiguration", MonitoringConfiguration("Instance", {} as never)],
      ];
      for (const [kind, declaration] of declarations) {
        reset();
        const declared = yield* Effect.flip(stack.deploy(declaration as never));
        expect(declared).toMatchObject({
          _tag: "Dokploy.InstanceLookupUnsupported",
          resource: kind,
          reason: "declared",
          fqn: "Instance",
        });
        // Checked before the next reset, which clears the call log.
        expectOnlyReads();
        reset({ "settings.isCloud": ok(true), "settings.getWebServerSettings": ok(null) });
        const cloud = yield* Effect.flip(run(kind));
        expect(cloud).toMatchObject({
          _tag: "Dokploy.InstanceLookupUnsupported",
          resource: kind,
          reason: "cloud",
        });
        expectOnlyReads();
      }
    }),
  );
});
