import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer, Redacted } from "effect";
import type { ApplicationAttributes } from "../src/Application.ts";
import type { ComposeAttributes } from "../src/Compose.ts";
import { Target } from "../src/internal/Target.ts";
import {
  boundLogs,
  MAX_CHARACTERS,
  readApplicationLogs,
  readComposeLogs,
} from "../src/RuntimeLogs.ts";
import { serviceBody } from "./fakeDocker.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy, stamp, type Route } from "./recordingDokploy.ts";

// The log actions against a fake Dokploy that answers as v0.31.4 does
// (`routers/application.ts:1265-1298`, `routers/compose.ts:1235-1285`).
// Every log answer carries a canary, which no error or span may show.

const CANARY = "alchemy-test-logs-canary-7c1d";
const LOGS = `2026-12-13T00:00:00Z one\n2026-12-13T00:00:01Z ${CANARY}\n`;
const MARKER = "alchemy-owner/v1/created/stack/stage/Web/app1";
const APP_NAME = "web-abc123";
const TASK = (slot: number) => `${APP_NAME}.${slot}.${"t".repeat(24)}${slot}`;
/** The panel's own task container, which every listing of the Dokploy host holds. */
const PANEL = {
  containerId: "d0d0d0d0d0d0",
  name: `dokploy.1.${"p".repeat(25)}`,
  state: "running",
};

const app = (change: Partial<ApplicationAttributes> = {}) =>
  ({
    applicationId: "app1",
    appName: APP_NAME,
    environmentId: "env1",
    markerValue: MARKER,
    claimed: true,
    target: stamp,
    ...change,
  }) as ApplicationAttributes;

const appRow = (change: Record<string, unknown> = {}) => ({
  applicationId: "app1",
  appName: APP_NAME,
  environmentId: "env1",
  environment: { projectId: "p1", project: { organizationId: "org-1" } },
  serverId: null,
  labelsSwarm: { "run.alchemy.owner": MARKER },
  env: CANARY,
  ...change,
});

const SERVICE_ID = "s".repeat(25);

/** The application's Swarm service as `docker inspect` shows it. */
const service = (change: { owner?: string; marker?: string | undefined } = {}) => {
  const body = serviceBody(SERVICE_ID, APP_NAME, change.owner ?? "app1");
  const labels = body.Spec.TaskTemplate.ContainerSpec.Labels;
  const marker = "marker" in change ? change.marker : MARKER;
  if (marker !== undefined) labels["run.alchemy.owner"] = marker;
  return body;
};

/** A task container's Docker labels, by default those of the application's service. */
interface TaskLabels {
  readonly serviceId?: string;
  readonly serviceName?: string;
  readonly owner?: string;
}

const taskContainer = (short: string, labels: TaskLabels = {}) => ({
  Id: short.padEnd(64, "0"),
  Image: `sha256:${"1".repeat(64)}`,
  RestartCount: 0,
  State: { Status: "running", StartedAt: "2026-12-13T00:00:00.000Z" },
  Config: {
    Labels: {
      "com.docker.swarm.service.id": labels.serviceId ?? SERVICE_ID,
      "com.docker.swarm.service.name": labels.serviceName ?? APP_NAME,
      "com.docker.swarm.task.id": "t".repeat(25),
      "dokploy.application.id": labels.owner ?? "app1",
      SECRET_LABEL: CANARY,
    },
    Env: [`SECRET=${CANARY}`],
  },
});

/**
 * `docker inspect` on the application's Docker: the service by its id or
 * name, and each listed container by its short id, `{}` for anything
 * else, as Dokploy answers an id Docker does not know.
 */
const inspections =
  (containers: Record<string, unknown> = {}, serviceReply: unknown = service()): Route =>
  (_body, url) => {
    const asked = url.searchParams.get("containerId") ?? "";
    if (asked === APP_NAME || asked === SERVICE_ID) return ok(serviceReply);
    return ok(containers[asked] ?? {});
  };

const listing = (...names: Array<string>) =>
  ok([
    PANEL,
    ...names.map((name, i) => ({ containerId: `${i}`.repeat(12), name, state: "running" })),
  ]);

const run = <A, E>(routes: Record<string, Route>, effect: Effect.Effect<A, E, any>) => {
  const fake = recordingDokploy(routes);
  return Effect.map(
    Effect.exit(effect.pipe(Effect.provide(Target.layer.pipe(Layer.provideMerge(fake.layer))))),
    (exit) => ({ exit: exit as Exit.Exit<A, E>, fake }),
  );
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const [reason] = exit.cause.reasons;
  return reason !== undefined && reason._tag === "Fail" ? (reason.error as any) : exit.cause;
};

const appRoutes = (change: Record<string, Route> = {}): Record<string, Route> => ({
  "application.one": ok(appRow()),
  "docker.getContainersByAppNameMatch": listing(TASK(1), "other-app-xyz789.1.".padEnd(44, "x")),
  "docker.getConfig": inspections({ "000000000000": taskContainer("000000000000") }),
  "application.readLogs": ok(LOGS),
  ...change,
});

describe("readApplicationLogs", () => {
  it.effect("reads the last lines of an owned application, redacted", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(appRoutes(), readApplicationLogs(app(), { tail: 100 }));
      if (!Exit.isSuccess(exit)) throw new Error("expected success");
      const logs = exit.value;
      expect(Redacted.value(logs.text)).toBe(
        `2026-12-13T00:00:00Z one\n2026-12-13T00:00:01Z ${CANARY}`,
      );
      expect(logs).toMatchObject({ lines: 2, truncated: false });
      expect(String(logs.text)).not.toContain(CANARY);
      expect(JSON.stringify(logs)).not.toContain(CANARY);
      // The row is read before the listing and again right before the read.
      expect(fake.count("application.one")).toBe(2);
      expect(fake.count("application.readLogs")).toBe(1);
    }),
  );

  it.effect("sends the tail and the application id as query parameters", () =>
    Effect.gen(function* () {
      let asked: URL | undefined;
      const { exit } = yield* run(
        appRoutes({
          "application.readLogs": (_body, url) => {
            asked = url;
            return ok(LOGS);
          },
        }),
        readApplicationLogs(app(), { tail: 5 }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(asked?.searchParams.get("applicationId")).toBe("app1");
      expect(asked?.searchParams.get("tail")).toBe("5");
      expect(asked?.searchParams.has("search")).toBe(false);
    }),
  );

  for (const tail of [0, -1, 1.5, 1001, Number.NaN]) {
    it.effect(`refuses tail ${tail} before any request`, () =>
      Effect.gen(function* () {
        const { exit, fake } = yield* run(appRoutes(), readApplicationLogs(app(), { tail }));
        expect(failureOf(exit)).toMatchObject({
          _tag: "Dokploy.RuntimeLogsInvalidOptions",
          field: "tail",
        });
        expect(fake.sent).toHaveLength(0);
      }),
    );
  }

  it.effect("refuses an application whose attributes record no claim", () =>
    Effect.gen(function* () {
      for (const attrs of [app({ markerValue: undefined }), app({ claimed: false })]) {
        const { exit, fake } = yield* run(appRoutes(), readApplicationLogs(attrs, { tail: 10 }));
        expect(failureOf(exit)).toMatchObject({
          _tag: "Dokploy.RuntimeLogsUnavailable",
          reason: "unclaimed",
        });
        expect(fake.count("application.one")).toBe(0);
      }
    }),
  );

  it.effect("refuses another target before reading the application", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        appRoutes(),
        readApplicationLogs(app({ target: { ...stamp, organizationId: "org-2" } }), { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.TargetMismatch",
        part: "organizationId",
      });
      expect(fake.count("application.one")).toBe(0);
    }),
  );

  const drift: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, unknown>]> =
    [
      [
        "marker",
        { labelsSwarm: { "run.alchemy.owner": "other" } },
        { _tag: "Dokploy.ApplicationOwnershipChanged" },
      ],
      ["no labels", { labelsSwarm: null }, { _tag: "Dokploy.ApplicationOwnershipChanged" }],
      [
        "app name",
        { appName: "web-zzz999" },
        { _tag: "Dokploy.RuntimeLogsUnavailable", reason: "app-name" },
      ],
      [
        "organization",
        { environment: { project: { organizationId: "org-2" } } },
        { _tag: "Dokploy.ApplicationNotInOrganization" },
      ],
      ["environment", { environmentId: "env2" }, { _tag: "Dokploy.ApplicationNotInEnvironment" }],
      ["server", { serverId: "srv1" }, { _tag: "Dokploy.ApplicationNotOnServer", live: "srv1" }],
    ];
  for (const [what, change, expected] of drift) {
    it.effect(`refuses a row with another ${what}, and reads no logs`, () =>
      Effect.gen(function* () {
        const { exit, fake } = yield* run(
          appRoutes({ "application.one": ok(appRow(change)) }),
          readApplicationLogs(app(), { tail: 10 }),
        );
        expect(failureOf(exit)).toMatchObject(expected);
        expect(fake.count("application.readLogs")).toBe(0);
      }),
    );
  }

  it.effect("refuses a row that changes between the listing and the read", () =>
    Effect.gen(function* () {
      let reads = 0;
      const { exit, fake } = yield* run(
        appRoutes({
          "application.one": () =>
            ok(appRow(++reads === 1 ? {} : { labelsSwarm: { "run.alchemy.owner": "other" } })),
        }),
        readApplicationLogs(app(), { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
      expect(fake.count("docker.getContainersByAppNameMatch")).toBe(1);
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  it.effect("refuses when another container's name starts with the app name", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        appRoutes({
          "docker.getContainersByAppNameMatch": listing(
            TASK(1),
            `${APP_NAME}-copy-def456.1.${"c".repeat(25)}`,
          ),
        }),
        readApplicationLogs(app(), { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.RuntimeLogsUnavailable",
        reason: "name-collision",
      });
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  const foreignTasks: ReadonlyArray<readonly [string, TaskLabels]> = [
    ["another service's id", { serviceId: "o".repeat(25) }],
    ["another service's name", { serviceName: "web-abc123x" }],
    ["another owner", { owner: "app2" }],
  ];
  for (const [what, labels] of foreignTasks) {
    it.effect(`refuses a task-named container whose labels show ${what}`, () =>
      Effect.gen(function* () {
        const { exit, fake } = yield* run(
          appRoutes({
            "docker.getContainersByAppNameMatch": listing(TASK(1), TASK(2)),
            "docker.getConfig": inspections({
              "000000000000": taskContainer("000000000000"),
              "111111111111": taskContainer("111111111111", labels),
            }),
          }),
          readApplicationLogs(app(), { tail: 10 }),
        );
        expect(failureOf(exit)).toMatchObject({
          _tag: "Dokploy.RuntimeLogsUnavailable",
          reason: "name-collision",
        });
        expect(fake.count("application.readLogs")).toBe(0);
      }),
    );
  }

  it.effect("refuses a running container of the app name that cannot be inspected", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        appRoutes({ "docker.getConfig": inspections({}) }),
        readApplicationLogs(app(), { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "container-unverifiable" });
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  const foreignServices: ReadonlyArray<readonly [string, unknown]> = [
    ["another owner label", service({ owner: "app2" })],
    ["no ownership marker", service({ marker: undefined })],
    ["another ownership marker", service({ marker: "alchemy-owner/v1/created/x/y/Web/app1" })],
  ];
  for (const [what, reply] of foreignServices) {
    it.effect(`refuses a service of the app name with ${what}`, () =>
      Effect.gen(function* () {
        const { exit, fake } = yield* run(
          appRoutes({
            "docker.getConfig": inspections(
              { "000000000000": taskContainer("000000000000") },
              reply,
            ),
          }),
          readApplicationLogs(app(), { tail: 10 }),
        );
        expect(failureOf(exit)).toMatchObject({
          _tag: "Dokploy.RuntimeLogsUnavailable",
          reason: "service-foreign",
        });
        expect(fake.count("application.readLogs")).toBe(0);
      }),
    );
  }

  it.effect("refuses when the service is shown absent or cannot be found", () =>
    Effect.gen(function* () {
      const listings = [
        // The service listing holds the panel's own service: it worked, so
        // the service is absent.
        ok([{ ID: "d".repeat(12), Name: "dokploy" }]),
        // An empty listing proves nothing.
        ok([]),
      ];
      for (const services of listings) {
        const { exit, fake } = yield* run(
          appRoutes({
            "docker.getContainersByAppNameMatch": listing(),
            "docker.getConfig": inspections({}, {}),
            "docker.getServiceContainersByAppName": ok([]),
            "swarm.getNodeApps": services,
          }),
          readApplicationLogs(app(), { tail: 10 }),
        );
        expect(failureOf(exit)).toMatchObject({ reason: "service-unshown" });
        expect(fake.count("application.readLogs")).toBe(0);
      }
    }),
  );

  it.effect("reads the owned service when no container of it runs", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        appRoutes({
          // An exited container of the name, which `docker ps` leaves out,
          // and which Dokploy therefore never reads.
          "docker.getContainersByAppNameMatch": ok([
            PANEL,
            { containerId: "e".repeat(12), name: `${APP_NAME}-old`, state: "exited" },
          ]),
          "docker.getConfig": inspections({}),
        }),
        readApplicationLogs(app(), { tail: 10 }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(fake.count("application.readLogs")).toBe(1);
    }),
  );

  it.effect("finds the service by the recorded service id first", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const inspect = inspections({ "000000000000": taskContainer("000000000000") });
      const { exit } = yield* run(
        appRoutes({
          "docker.getConfig": (body, url) => {
            asked.push(url.searchParams.get("containerId") ?? "");
            return (inspect as (body: unknown, url: URL) => Reply)(body, url);
          },
        }),
        readApplicationLogs(app({ serviceId: SERVICE_ID }), { tail: 10 }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(asked).toEqual([SERVICE_ID, "000000000000"]);
    }),
  );

  it.effect("refuses a listing that does not hold the panel's container", () =>
    Effect.gen(function* () {
      for (const reply of [
        ok([{ containerId: "a".repeat(12), name: TASK(1), state: "running" }]),
        ok({}),
      ]) {
        const { exit, fake } = yield* run(
          appRoutes({ "docker.getContainersByAppNameMatch": reply }),
          readApplicationLogs(app(), { tail: 10 }),
        );
        expect(failureOf(exit)).toMatchObject({
          _tag: "Dokploy.RuntimeLogsUnavailable",
          reason: "listing-unwitnessed",
        });
        expect(fake.count("application.readLogs")).toBe(0);
      }
    }),
  );

  it.effect("refuses an application on a server with no recorded node", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        appRoutes({ "application.one": ok(appRow({ serverId: "srv1" })) }),
        readApplicationLogs(app({ serverId: "srv1" }), { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.RuntimeLogsUnavailable",
        reason: "node-unrecorded",
      });
      expect(fake.count("docker.getContainersByAppNameMatch")).toBe(0);
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  it.effect("refuses an app name a container filter would read as a pattern", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        appRoutes(),
        readApplicationLogs(app({ appName: "web.abc123" }), { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "app-name" });
      expect(fake.count("application.one")).toBe(0);
    }),
  );

  it.effect("reports a workload with no container without Dokploy's text, and sends it once", () =>
    Effect.gen(function* () {
      const reply: Reply = {
        status: 500,
        body: {
          message: `No container or service found for: ${APP_NAME} ${CANARY}`,
          code: "INTERNAL_SERVER_ERROR",
          data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "application.readLogs" },
        },
      };
      const { exit, fake } = yield* run(
        appRoutes({ "application.readLogs": reply }),
        readApplicationLogs(app(), { tail: 10 }),
      );
      const error = failureOf(exit);
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "application.readLogs",
        reason: "InternalServerError",
        description: "the application has no container and no Swarm service on its Docker",
      });
      expect(String(error.message)).not.toContain(CANARY);
      expect(fake.count("application.readLogs")).toBe(1);
    }),
  );

  it.effect("fails on an answer that is not text", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(
        appRoutes({ "application.readLogs": ok([CANARY]) }),
        readApplicationLogs(app(), { tail: 10 }),
      );
      const error = failureOf(exit);
      expect(error).toMatchObject({
        _tag: "Dokploy.UnexpectedResponse",
        operation: "application.readLogs",
      });
      expect(String(error.message)).not.toContain(CANARY);
    }),
  );

  it.effect("reads an empty answer as no lines", () =>
    Effect.gen(function* () {
      for (const body of ["", {}]) {
        const { exit } = yield* run(
          appRoutes({ "application.readLogs": ok(body) }),
          readApplicationLogs(app(), { tail: 10 }),
        );
        if (!Exit.isSuccess(exit)) throw new Error("expected success");
        expect(exit.value.lines).toBe(0);
        expect(Redacted.value(exit.value.text)).toBe("");
      }
    }),
  );
});

describe("boundLogs", () => {
  it("keeps the last tail lines", () => {
    const logs = boundLogs(Redacted.make("a\nb\nc\nd\n"), 2);
    expect(Redacted.value(logs.text)).toBe("c\nd");
    expect(logs).toMatchObject({ lines: 2, truncated: true });
  });

  it("drops whole lines past the character bound", () => {
    const line = "x".repeat(MAX_CHARACTERS / 2);
    const logs = boundLogs(Redacted.make(["first", line, line].join("\n")), 10);
    expect(logs).toMatchObject({ lines: 1, truncated: true });
    expect(Redacted.value(logs.text)).toBe(line);
  });

  it("keeps the end of a single line past the bound", () => {
    const logs = boundLogs(Redacted.make("y".repeat(MAX_CHARACTERS + 10)), 10);
    expect(Redacted.value(logs.text)).toHaveLength(MAX_CHARACTERS);
    expect(logs).toMatchObject({ lines: 1, truncated: true });
  });
});

const COMPOSE_MARKER = "alchemy-owner/v1/created/stack/stage/Stack/cmp1";
const PROJECT = "stack-abc123";
const fullId = (short: string) => short.padEnd(64, "0");

const compose = (change: Partial<ComposeAttributes> = {}) =>
  ({
    composeId: "cmp1",
    appName: PROJECT,
    name: "stack",
    environmentId: "env1",
    target: stamp,
    markerValue: COMPOSE_MARKER,
    services: ["web", "box"],
    volumes: [],
    revisions: {},
    domains: {},
    ...change,
  }) as ComposeAttributes;

const composeRow = (change: Record<string, unknown> = {}) => ({
  composeId: "cmp1",
  appName: PROJECT,
  description: COMPOSE_MARKER,
  environmentId: "env1",
  environment: { projectId: "p1", project: { organizationId: "org-1" } },
  serverId: null,
  composeType: "docker-compose",
  composeFile: CANARY,
  env: CANARY,
  ...change,
});

interface FakeContainer {
  readonly short: string;
  readonly service: string;
  readonly project?: string;
  readonly oneoff?: boolean;
  /** Dokploy's owner label; the Compose's id unless set. */
  readonly owner?: string;
  /** The ownership marker label; the recorded one unless set. */
  readonly marker?: string;
  /** Listed, but its inspection answers nothing. */
  readonly uninspectable?: boolean;
}

const containerRoutes = (containers: ReadonlyArray<FakeContainer>): Record<string, Route> => ({
  "docker.getContainersByAppNameMatch": ok(
    containers.map((c) => ({
      containerId: c.short,
      name: `${PROJECT}-${c.service}-1`,
      state: "running",
    })),
  ),
  "docker.getConfig": (_body, url) => {
    const asked = url.searchParams.get("containerId") ?? "";
    const container = containers.find((c) => c.short === asked);
    if (container === undefined || container.uninspectable === true) return ok({});
    return ok({
      Id: fullId(container.short),
      Created: "2026-12-13T00:00:00.000Z",
      State: { Status: "running", ExitCode: 0 },
      RestartCount: 0,
      Mounts: [],
      Config: {
        Labels: {
          "com.docker.compose.project": container.project ?? PROJECT,
          "com.docker.compose.service": container.service,
          "com.docker.compose.oneoff": container.oneoff === true ? "True" : "False",
          "dokploy.application.id": container.owner ?? "cmp1",
          "run.alchemy.owner": container.marker ?? COMPOSE_MARKER,
          SECRET_LABEL: CANARY,
        },
        Env: [`SECRET=${CANARY}`],
      },
    });
  },
});

const composeRoutes = (
  containers: ReadonlyArray<FakeContainer>,
  change: Record<string, Route> = {},
): Record<string, Route> => ({
  "compose.one": ok(composeRow()),
  ...containerRoutes(containers),
  "compose.readLogs": ok(LOGS),
  ...change,
});

const STANDARD: ReadonlyArray<FakeContainer> = [
  { short: "aaaaaaaaaaaa", service: "web" },
  { short: "bbbbbbbbbbbb", service: "box" },
  { short: "cccccccccccc", service: "web", oneoff: true },
  { short: "dddddddddddd", service: "web", project: "other-project" },
];

describe("readComposeLogs", () => {
  it.effect("reads the one container of the named service by its full id", () =>
    Effect.gen(function* () {
      let asked: URL | undefined;
      const { exit, fake } = yield* run(
        composeRoutes(STANDARD, {
          "compose.readLogs": (_body, url) => {
            asked = url;
            return ok(LOGS);
          },
        }),
        readComposeLogs(compose(), { tail: 100, service: "web" }),
      );
      if (!Exit.isSuccess(exit)) throw new Error("expected success");
      expect(exit.value).toMatchObject({
        service: "web",
        containerId: fullId("aaaaaaaaaaaa"),
        lines: 2,
        truncated: false,
      });
      expect(JSON.stringify(exit.value)).not.toContain(CANARY);
      expect(Redacted.value(exit.value.text)).toContain(CANARY);
      expect(asked?.searchParams.get("composeId")).toBe("cmp1");
      expect(asked?.searchParams.get("containerId")).toBe(fullId("aaaaaaaaaaaa"));
      expect(asked?.searchParams.get("tail")).toBe("100");
      expect(fake.count("compose.one")).toBe(2);
      expect(fake.count("compose.readLogs")).toBe(1);
    }),
  );

  it.effect("reads the only service when none is named", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(
        composeRoutes(STANDARD),
        readComposeLogs(compose({ services: ["box"] }), { tail: 10 }),
      );
      if (!Exit.isSuccess(exit)) throw new Error("expected success");
      expect(exit.value).toMatchObject({ service: "box", containerId: fullId("bbbbbbbbbbbb") });
    }),
  );

  it.effect("asks for a service when the Compose has several", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        composeRoutes(STANDARD),
        readComposeLogs(compose(), { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.RuntimeLogsUnavailable",
        workload: "compose",
        reason: "service-required",
      });
      expect(fake.count("compose.one")).toBe(0);
    }),
  );

  it.effect("refuses a service the last deploy did not record, and a malformed container id", () =>
    Effect.gen(function* () {
      const unknown = yield* run(
        composeRoutes(STANDARD),
        readComposeLogs(compose(), { tail: 10, service: "db" }),
      );
      expect(failureOf(unknown.exit)).toMatchObject({ field: "service" });
      const malformed = yield* run(
        composeRoutes(STANDARD),
        readComposeLogs(compose(), { tail: 10, service: "web", containerId: "abc; rm" }),
      );
      expect(failureOf(malformed.exit)).toMatchObject({ field: "containerId" });
      expect(malformed.fake.sent).toHaveLength(0);
    }),
  );

  it.effect("needs a container id when the service has several containers", () =>
    Effect.gen(function* () {
      const scaled = [...STANDARD, { short: "eeeeeeeeeeee", service: "web" }];
      const several = yield* run(
        composeRoutes(scaled),
        readComposeLogs(compose(), { tail: 10, service: "web" }),
      );
      expect(failureOf(several.exit)).toMatchObject({ reason: "several-containers" });
      expect(several.fake.count("compose.readLogs")).toBe(0);
      const picked = yield* run(
        composeRoutes(scaled),
        readComposeLogs(compose(), { tail: 10, service: "web", containerId: "eeeeeeeeeeee" }),
      );
      if (!Exit.isSuccess(picked.exit)) throw new Error("expected success");
      expect(picked.exit.value.containerId).toBe(fullId("eeeeeeeeeeee"));
    }),
  );

  it.effect("refuses when no container of the service is found", () =>
    Effect.gen(function* () {
      for (const containers of [
        [],
        [{ short: "dddddddddddd", service: "web", project: "other" }],
      ]) {
        const { exit, fake } = yield* run(
          composeRoutes(containers),
          readComposeLogs(compose(), { tail: 10, service: "web" }),
        );
        expect(failureOf(exit)).toMatchObject({ reason: "no-container" });
        expect(fake.count("compose.readLogs")).toBe(0);
      }
    }),
  );

  const drift: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, unknown>]> =
    [
      [
        "description",
        { description: "someone else's" },
        { _tag: "Dokploy.ComposeOwnershipChanged", reason: "description" },
      ],
      [
        "appName",
        { appName: "stack-zzz999" },
        { _tag: "Dokploy.ComposeOwnershipChanged", reason: "appName" },
      ],
      [
        "organization",
        { environment: { project: { organizationId: "org-2" } } },
        { reason: "organization" },
      ],
      ["environment", { environmentId: "env2" }, { reason: "environment" }],
      ["server", { serverId: "srv1" }, { _tag: "Dokploy.ComposeNotOnServer" }],
      [
        "type",
        { composeType: "stack" },
        { _tag: "Dokploy.RuntimeLogsUnavailable", reason: "compose-type" },
      ],
    ];
  for (const [what, change, expected] of drift) {
    it.effect(`refuses a Compose row with another ${what}`, () =>
      Effect.gen(function* () {
        const { exit, fake } = yield* run(
          composeRoutes(STANDARD, { "compose.one": ok(composeRow(change)) }),
          readComposeLogs(compose(), { tail: 10, service: "web" }),
        );
        expect(failureOf(exit)).toMatchObject(expected);
        expect(fake.count("docker.getContainersByAppNameMatch")).toBe(0);
        expect(fake.count("compose.readLogs")).toBe(0);
      }),
    );
  }

  const foreignContainers: ReadonlyArray<readonly [string, Partial<FakeContainer>]> = [
    ["another owner id", { owner: "cmp2" }],
    ["another ownership marker", { marker: "alchemy-owner/v1/created/x/y/Stack/cmp1" }],
  ];
  for (const [what, change] of foreignContainers) {
    it.effect(`refuses a container of the project and service with ${what}`, () =>
      Effect.gen(function* () {
        const containers = [...STANDARD, { short: "eeeeeeeeeeee", service: "web", ...change }];
        const unnamed = yield* run(
          composeRoutes(containers),
          readComposeLogs(compose(), { tail: 10, service: "web" }),
        );
        expect(failureOf(unnamed.exit)).toMatchObject({
          _tag: "Dokploy.RuntimeLogsUnavailable",
          reason: "container-foreign",
        });
        expect(unnamed.fake.count("compose.readLogs")).toBe(0);
        // Named by id, alone, it is still refused.
        const named = yield* run(
          composeRoutes(containers),
          readComposeLogs(compose(), { tail: 10, service: "web", containerId: "eeeeeeeeeeee" }),
        );
        expect(failureOf(named.exit)).toMatchObject({ reason: "container-foreign" });
        expect(named.fake.count("compose.readLogs")).toBe(0);
      }),
    );
  }

  it.effect("refuses when a listed container that could be the one cannot be inspected", () =>
    Effect.gen(function* () {
      const containers = [
        ...STANDARD,
        { short: "eeeeeeeeeeee", service: "web", uninspectable: true },
      ];
      const { exit, fake } = yield* run(
        composeRoutes(containers),
        readComposeLogs(compose(), { tail: 10, service: "web" }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "container-unverifiable" });
      expect(fake.count("compose.readLogs")).toBe(0);
      // A container id that rules it out reads the one asked for.
      const picked = yield* run(
        composeRoutes(containers),
        readComposeLogs(compose(), { tail: 10, service: "web", containerId: "aaaaaaaaaaaa" }),
      );
      if (!Exit.isSuccess(picked.exit)) throw new Error("expected success");
      expect(picked.exit.value.containerId).toBe(fullId("aaaaaaaaaaaa"));
    }),
  );

  it.effect("drops Dokploy's text from a refusal of the read", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(
        composeRoutes(STANDARD, {
          "compose.readLogs": refusal("compose.readLogs", 400, `docker failed: ${CANARY}`),
        }),
        readComposeLogs(compose(), { tail: 10, service: "web" }),
      );
      const error = failureOf(exit);
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(JSON.stringify(error)).not.toContain(CANARY);
      expect(String(error.message)).not.toContain(CANARY);
    }),
  );
});

describe("readApplicationLogs on a server", () => {
  const NODE = "n".repeat(25);
  const node = {
    ID: NODE,
    Spec: { Role: "manager", Availability: "active" },
    Status: { State: "ready" },
  };
  const serverRoutes = (nodes: Route): Record<string, Route> =>
    appRoutes({
      "application.one": ok(appRow({ serverId: "srv1" })),
      "server.one": ok({
        serverId: "srv1",
        name: "remote",
        description: null,
        ipAddress: "192.0.2.1",
        port: 22,
        username: "root",
        sshKeyId: "key1",
        serverType: "deploy",
        serverStatus: "active",
        enableDockerCleanup: false,
        command: "",
      }),
      "cluster.getNodes": nodes,
      // A server runs no panel; its listing holds Traefik instead.
      "docker.getContainersByAppNameMatch": ok([
        { containerId: "f".repeat(12), name: "dokploy-traefik", state: "running" },
        { containerId: "a".repeat(12), name: TASK(1), state: "running" },
      ]),
      "docker.getConfig": inspections({ aaaaaaaaaaaa: taskContainer("aaaaaaaaaaaa") }),
    });
  const onServer = app({ serverId: "srv1", nodeId: NODE });

  it.effect(
    "reads the service, containers and inspections between two node reads, and the node again before the read",
    () =>
      Effect.gen(function* () {
        const { exit, fake } = yield* run(
          serverRoutes(ok([node])),
          readApplicationLogs(onServer, { tail: 10 }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        const order = fake.sent
          .map((call) => call.procedure)
          .filter((procedure) => /^(cluster|docker|application)\./.test(procedure));
        expect(order).toEqual([
          "application.one",
          "cluster.getNodes",
          "cluster.getNodes",
          "docker.getConfig",
          "docker.getContainersByAppNameMatch",
          "docker.getConfig",
          "cluster.getNodes",
          "application.one",
          "cluster.getNodes",
          "application.readLogs",
        ]);
      }),
  );

  it.effect("refuses a server whose node is not shown right before the read", () =>
    Effect.gen(function* () {
      let reads = 0;
      const { exit, fake } = yield* run(
        serverRoutes(() => (++reads < 4 ? ok([node]) : ok([]))),
        readApplicationLogs(onServer, { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "node-unshown" });
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  it.effect("refuses a listing the node reads do not bracket", () =>
    Effect.gen(function* () {
      let reads = 0;
      const { exit, fake } = yield* run(
        serverRoutes(() => (++reads === 3 ? ok([]) : ok([node]))),
        readApplicationLogs(onServer, { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "listing-unwitnessed" });
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  it.effect("refuses a task-named container on the server that belongs to another service", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        {
          ...serverRoutes(ok([node])),
          "docker.getConfig": inspections({
            aaaaaaaaaaaa: taskContainer("aaaaaaaaaaaa", {
              serviceId: "o".repeat(25),
              owner: "app2",
            }),
          }),
        },
        readApplicationLogs(onServer, { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "name-collision" });
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  it.effect("reads the owned service on the server when no container of it runs", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        {
          ...serverRoutes(ok([node])),
          "docker.getContainersByAppNameMatch": ok([
            { containerId: "f".repeat(12), name: "dokploy-traefik", state: "running" },
          ]),
        },
        readApplicationLogs(onServer, { tail: 10 }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(fake.count("application.readLogs")).toBe(1);
    }),
  );

  it.effect("refuses a foreign service on the server", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        {
          ...serverRoutes(ok([node])),
          "docker.getConfig": inspections(
            { aaaaaaaaaaaa: taskContainer("aaaaaaaaaaaa") },
            service({ owner: "app2" }),
          ),
        },
        readApplicationLogs(onServer, { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "service-foreign" });
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );

  it.effect("refuses a Compose container on the server that is not the Compose's", () =>
    Effect.gen(function* () {
      const server = serverRoutes(ok([node]));
      const onServerCompose = compose({ serverId: "srv1", nodeId: NODE });
      const routes = (containers: ReadonlyArray<FakeContainer>) =>
        composeRoutes(containers, {
          "compose.one": ok(composeRow({ serverId: "srv1" })),
          "server.one": server["server.one"]!,
          "cluster.getNodes": server["cluster.getNodes"]!,
        });
      const own = yield* run(
        routes(STANDARD),
        readComposeLogs(onServerCompose, { tail: 10, service: "web" }),
      );
      if (!Exit.isSuccess(own.exit)) throw new Error("expected success");
      expect(own.exit.value.containerId).toBe(fullId("aaaaaaaaaaaa"));
      const foreign = yield* run(
        routes([{ short: "aaaaaaaaaaaa", service: "web", owner: "cmp2" }]),
        readComposeLogs(onServerCompose, { tail: 10, service: "web" }),
      );
      expect(failureOf(foreign.exit)).toMatchObject({ reason: "container-foreign" });
      expect(foreign.fake.count("compose.readLogs")).toBe(0);
    }),
  );

  it.effect("refuses a server that now runs another node", () =>
    Effect.gen(function* () {
      const { exit, fake } = yield* run(
        serverRoutes(ok([{ ...node, ID: "m".repeat(25) }])),
        readApplicationLogs(onServer, { tail: 10 }),
      );
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.count("application.readLogs")).toBe(0);
    }),
  );
});
