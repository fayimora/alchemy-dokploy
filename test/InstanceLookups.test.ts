import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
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

const overview = (change: Record<string, unknown> = {}) => ({
  state: "running",
  startedAt: "2026-12-04T15:07:48.86676369Z",
  image: "traefik:v3.8.0",
  currentVersion: "3.8.0",
  recommendedVersion: "3.7.19",
  versionStatus: "newer",
  isUpdating: false,
  lastUpdateError: null,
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

/** `docker inspect dokploy-monitoring`: the service, its config with token and callback in the env. */
const monitoringService = swarmService(
  "dokploy-monitoring",
  "dokploy/monitoring:latest",
  serviceEnv([
    `METRICS_CONFIG={"server":{"token":"${METRICS_TOKEN}","urlCallback":"${METRICS_CALLBACK}"}}`,
  ]),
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
  "settings.getTraefikOverview",
  "settings.getTraefikPorts",
  "settings.haveActivateRequests",
  "docker.getConfig",
  "docker.getServiceContainersByAppName",
]);

const BASE: Record<string, Route> = {
  "user.get": ok({ organizationId: "org-1", role: "owner" }),
  "settings.isCloud": ok(false),
  "settings.getDokployVersion": ok("v0.31.4"),
  "settings.getWebServerSettings": ok(row()),
  "settings.getTraefikOverview": ok(overview()),
  "settings.getTraefikPorts": ok([]),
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
 * recording tracer, and return its exit, its error, the names of its spans
 * and everything it left: the exit and every cause in it, each log line,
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
    const exit = yield* Effect.exit(
      lookup(kind).pipe(Effect.withTracer(traced.tracer), Effect.provide(debug)),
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
  dashboard: false,
  accessLog: false,
  extraPorts: [],
  target: stamp,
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
  it.effect("reads a running container with its image, dashboard, access log and ports", () =>
    Effect.gen(function* () {
      reset();
      expect(yield* run("TraefikConfiguration")).toEqual(TRAEFIK_FRESH);
      reset({
        "settings.haveActivateRequests": ok(true),
        "settings.getTraefikPorts": ok([
          { targetPort: 30081, publishedPort: 30081, protocol: "tcp" },
          { targetPort: 8080, publishedPort: 8080, protocol: "tcp" },
        ]),
        "docker.getConfig": inspects({ "dokploy-traefik": traefikService }),
      });
      expect(yield* run("TraefikConfiguration")).toEqual({
        ...TRAEFIK_FRESH,
        runsAs: "service",
        dashboard: true,
        accessLog: true,
        extraPorts: [
          { published: 30081, target: 30081, protocol: "tcp" },
          { published: 8080, target: 8080, protocol: "tcp" },
        ],
      });
      expectOnlyReads();
    }),
  );

  it.effect("reports the ports and dashboard of a Traefik that is not running as unknown", () =>
    Effect.gen(function* () {
      reset({ "settings.getTraefikOverview": ok(overview({ state: "exited", startedAt: null })) });
      expect(yield* run("TraefikConfiguration")).toEqual({
        ...TRAEFIK_FRESH,
        running: false,
        dashboard: "unknown",
        extraPorts: "unknown",
      });
      // A stopped container answers no ports, which must not read as none.
      expect(fake.calls["settings.getTraefikPorts"]).toBeUndefined();
    }),
  );

  it.effect("reports the ports as unknown when Traefik restarted while they were read", () =>
    Effect.gen(function* () {
      reset({
        "settings.getTraefikOverview": inTurn(
          ok(overview()),
          ok(overview({ startedAt: "2026-12-04T15:09:01.1Z" })),
        ),
        "settings.getTraefikPorts": ok([]),
      });
      expect(yield* run("TraefikConfiguration")).toMatchObject({
        running: true,
        dashboard: "unknown",
        extraPorts: "unknown",
      });
      reset({
        "settings.getTraefikOverview": inTurn(
          ok(overview()),
          ok(overview({ state: "restarting", startedAt: null })),
        ),
      });
      expect(yield* run("TraefikConfiguration")).toMatchObject({
        running: false,
        extraPorts: "unknown",
      });
    }),
  );

  it.effect("reports how Traefik runs as unknown when its name inspects as nothing", () =>
    Effect.gen(function* () {
      reset({ "docker.getConfig": inspects({}) });
      expect(yield* run("TraefikConfiguration")).toEqual({ ...TRAEFIK_FRESH, runsAs: "unknown" });
    }),
  );

  it.effect("reads no Traefik as not running only when nothing answers to its name", () =>
    Effect.gen(function* () {
      const missing = overview({ state: null, startedAt: null, image: null });
      reset({ "settings.getTraefikOverview": ok(missing), "docker.getConfig": inspects({}) });
      expect(yield* run("TraefikConfiguration")).toEqual({
        ...TRAEFIK_FRESH,
        running: false,
        runsAs: "unknown",
        image: null,
        dashboard: "unknown",
        extraPorts: "unknown",
      });
      reset({ "settings.getTraefikOverview": ok(missing) });
      expect(yield* run("TraefikConfiguration")).toMatchObject({
        running: "unknown",
        runsAs: "container",
      });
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

describe("instance lookups and secrets", () => {
  const cases: ReadonlyArray<{
    readonly kind: Kind;
    readonly malformed: Record<string, Route>;
    readonly failed: Record<string, Route>;
  }> = [
    {
      kind: "InstancePanelSettings",
      malformed: {
        "settings.getWebServerSettings": inTurn(ok(row()), ok(row({ https: TOKEN }))),
      },
      failed: {
        "settings.getWebServerSettings": inTurn(
          ok(row()),
          refusedWithMarkers("settings.getWebServerSettings"),
        ),
      },
    },
    {
      kind: "TraefikConfiguration",
      malformed: {
        "settings.getTraefikPorts": ok([{ targetPort: 1, publishedPort: ENV, protocol: "tcp" }]),
      },
      failed: { "settings.getTraefikOverview": refusedWithMarkers("settings.getTraefikOverview") },
    },
    {
      kind: "MonitoringConfiguration",
      malformed: {
        "settings.getWebServerSettings": inTurn(
          ok(row()),
          ok(row({ metricsConfig: { server: { port: CALLBACK, token: TOKEN } } })),
        ),
      },
      failed: {
        "docker.getServiceContainersByAppName": refusedWithMarkers(
          "docker.getServiceContainersByAppName",
        ),
      },
    },
  ];

  for (const { kind, malformed, failed } of cases) {
    it.effect(`${kind} keeps every secret out of its result, errors and logs`, () =>
      Effect.gen(function* () {
        const monitored = {
          "docker.getConfig": inspects({
            "dokploy-traefik": traefikContainer,
            "dokploy-monitoring": monitoringService,
          }),
          "docker.getServiceContainersByAppName": ok([
            task("dokploy-monitoring.1", "Running 2 minutes ago"),
          ]),
        };
        reset(monitored);
        const read = yield* trail(kind);
        expect(read.exit).toBe("Success");
        if (kind !== "InstancePanelSettings") {
          // The inspection ended its span with a value, which must hold no env.
          expect(read.spans).toContain("Dokploy.docker.getConfig");
        }
        expectNoMarker(read.text);

        reset({ ...monitored, ...malformed });
        const broken = yield* trail(kind);
        expect(broken.exit).toBe("Failure");
        expect(broken.error).toMatchObject({ _tag: "Dokploy.UnexpectedResponse" });
        expectNoMarker(broken.text);

        reset({ ...monitored, ...failed });
        const refused = yield* trail(kind);
        expect(refused.exit).toBe("Failure");
        expect(refused.error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Forbidden" });
        expectNoMarker(refused.text);
        expectOnlyReads();
      }),
    );
  }
});

const { test } = Test.make({
  providers: lookups.pipe(Layer.provideMerge(fake.layer)) as never,
});

describe("instance lookups through the engine", () => {
  test.provider("look up all three in a stack, and send nothing but reads", (stack) =>
    Effect.gen(function* () {
      reset();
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
        monitoring: { installed: "unknown", running: "unknown", ...MONITORING_CONFIG },
      });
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
