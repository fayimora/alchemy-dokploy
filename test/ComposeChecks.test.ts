import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Redacted } from "effect";
import type { ComposeDetail } from "../src/api/compose.ts";
import type { ComposeDomainRow } from "../src/api/domain.ts";
import {
  checkIntent,
  checkProps,
  checkRow,
  planDomains,
  volumeNames,
  type ComposeDomain,
  type ComposeProps,
  type Intent,
} from "../src/Compose.ts";
import { parseComposeFile } from "../src/internal/ComposeFile.ts";
import { stamp } from "./providerHarness.ts";

// The checks the Compose provider makes without a request: the props, the
// row's settings, the domain plan and the intent guard.

const ENV_CANARY = "envcanary-c4d2";
const FILE_CANARY = "filecanary-90ab";

const FILE = [
  "services:",
  "  web:",
  "    image: traefik/whoami:v1.11",
  `    environment: { TOKEN: ${FILE_CANARY} }`,
  "  box:",
  "    image: busybox:1.37",
  "    volumes: [data:/data, shared:/shared]",
  "volumes:",
  "  data: {}",
  "  shared: { external: true }",
  "  named: { name: fixed-name }",
  "",
].join("\n");

const props = (change: Partial<ComposeProps> = {}): ComposeProps => ({
  environmentId: "e1",
  composeFile: FILE,
  ...change,
});

const refusal = (change: Partial<ComposeProps>) =>
  Effect.flip(checkProps(props(change))) as Effect.Effect<any>;

describe("checkProps", () => {
  it.effect("fills in the defaults and keeps routes as Dokploy stores them", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(
        props({
          env: { TOKEN: Redacted.make(ENV_CANARY) },
          domains: { main: { service: "web", host: "Web.Example.invalid.", port: 80 } },
        }),
      );
      expect(desired.model.services.map((service) => service.name)).toEqual(["web", "box"]);
      expect(desired.domains.main).toEqual({
        service: "web",
        host: "web.example.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none",
      });
      expect(Duration.toMillis(desired.timeout)).toBe(Duration.toMillis(Duration.minutes(10)));
      expect(Redacted.value(desired.env!.text)).toBe(`TOKEN='${ENV_CANARY}'`);
    }),
  );

  for (const [title, change, field] of [
    ["an empty name", { name: " " }, "name"],
    ["runOnce", { runOnce: ["box"] }, "runOnce"],
    ["a reference in the env", { env: { TOKEN: Redacted.make("${{x}}") } }, "env.TOKEN"],
    [
      "a domain on an undeclared service",
      { domains: { a: { service: "db", host: "x.invalid", port: 80 } } },
      "domains.a.service",
    ],
    [
      "a domain with a bad port",
      { domains: { a: { service: "web", host: "x.invalid", port: 0 } } },
      "domains.a.port",
    ],
    [
      "two domains on the same route",
      {
        domains: {
          a: { service: "web", host: "x.invalid", port: 80 },
          b: { service: "box", host: "x.invalid", path: "/", port: 81 },
        },
      },
      "domains.b",
    ],
    ["a zero timeout", { rollout: { timeout: "0 seconds" } }, "rollout.timeout"],
    ["a long settle", { rollout: { settle: "6 minutes" } }, "rollout.settle"],
    ["a long queue wait", { rollout: { queueTimeout: "2 hours" } }, "rollout.queueTimeout"],
  ] as const) {
    it.effect(`refuses ${title}`, () =>
      Effect.gen(function* () {
        const error = yield* refusal(change as Partial<ComposeProps>);
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeInvalidProps", field });
        expect(JSON.stringify(error) + error.message).not.toContain(FILE_CANARY);
      }),
    );
  }

  it.effect("refuses a composeId: it adopts nothing", () =>
    Effect.gen(function* () {
      const error = yield* refusal({ composeId: "cmp9" } as never);
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeUnsupported",
        field: "adoption",
        composeId: "cmp9",
      });
      expect(error.message).toContain("cmp9");
    }),
  );

  it.effect("refuses a file Dokploy would deploy otherwise, without its text", () =>
    Effect.gen(function* () {
      const error = yield* refusal({
        composeFile: Redacted.make(`${FILE}x: [${FILE_CANARY}\n`),
      });
      expect(error._tag).toBe("Dokploy.ComposeFileInvalid");
      expect(JSON.stringify(error) + error.message).not.toContain(FILE_CANARY);
    }),
  );
});

describe("volumeNames", () => {
  it.effect("names the volumes the file makes and leaves external ones out", () =>
    Effect.gen(function* () {
      const model = yield* parseComposeFile(FILE);
      expect(volumeNames(model, "web-x1y2z3")).toEqual(["web-x1y2z3_data", "fixed-name"]);
    }),
  );
});

const live = (change: Partial<ComposeDetail> = {}): ComposeDetail => ({
  composeId: "cmp1",
  name: "web",
  appName: "web-x1y2z3",
  description: "marker",
  environmentId: "e1",
  environment: { projectId: "p1", project: { organizationId: stamp.organizationId } },
  serverId: null,
  sourceType: "raw",
  composeType: "docker-compose",
  composeFile: Redacted.make(FILE),
  env: Redacted.make(`TOKEN='${ENV_CANARY}'`),
  createEnvFile: true,
  composePath: "./docker-compose.yml",
  command: "",
  autoDeploy: false,
  randomize: false,
  isolatedDeployment: false,
  serviceNetworkCount: 0,
  mountCount: 0,
  domainIds: [],
  backupIds: [],
  ...change,
});

describe("checkRow", () => {
  for (const [field, change] of [
    ["composeType", { composeType: "stack" }],
    ["sourceType", { sourceType: "git" }],
    ["command", { command: "up" }],
    ["randomize", { randomize: true }],
    ["isolatedDeployment", { isolatedDeployment: true }],
    ["serviceNetworks", { serviceNetworkCount: 1 }],
    ["mounts", { mountCount: 2 }],
    ["composePath", { composePath: "./compose.yml" }],
    ["createEnvFile", { createEnvFile: false }],
  ] as const) {
    it.effect(`refuses a row with ${field} changed`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(checkRow(live(change as Partial<ComposeDetail>), false));
        expect(error).toMatchObject({ field, composeId: "cmp1" });
        expect(error.message).not.toContain(ENV_CANARY);
      }),
    );
  }

  it.effect("accepts a .env that is off when the env write turns it on", () =>
    checkRow(live({ createEnvFile: false }), true),
  );

  it.effect("leaves where the row runs to the placement checks", () =>
    checkRow(live({ serverId: "srv1" }), false),
  );
});

const row = (change: Partial<ComposeDomainRow> = {}): ComposeDomainRow => ({
  domainId: "d1",
  composeId: "cmp1",
  serviceName: "web",
  host: "x.invalid",
  path: "/",
  port: 80,
  https: false,
  certificateType: "none",
  uniqueConfigKey: 7,
  enabled: true,
  ...change,
});

const recorded: ComposeDomain = {
  domainId: "d1",
  uniqueConfigKey: 7,
  service: "web",
  host: "x.invalid",
  path: "/",
  port: 80,
  https: false,
  certificateType: "none",
};

describe("planDomains", () => {
  it.effect("creates and drops routes whose keys name what every object inherits", () =>
    Effect.gen(function* () {
      const { domainId: _, uniqueConfigKey: __, ...wanted } = recorded;
      const keys = ["constructor", "toString"];
      const declared = Object.fromEntries(keys.map((key) => [key, wanted]));
      const plan = yield* planDomains("cmp1", declared, {}, []);
      expect(plan.create.map(([key]) => key)).toEqual(keys);
      const dropped = yield* planDomains("cmp1", {}, { constructor: recorded }, [row()]);
      expect(dropped).toMatchObject({ remove: [recorded], update: [], create: [] });
    }),
  );

  it.effect("keeps a row that holds its route and writes nothing", () =>
    Effect.gen(function* () {
      const { domainId: _, uniqueConfigKey: __, ...wanted } = recorded;
      const plan = yield* planDomains("cmp1", { main: wanted }, { main: recorded }, [row()]);
      expect(plan).toEqual({ remove: [], update: [], create: [], keep: { main: recorded } });
    }),
  );

  it.effect(
    "updates a changed or disabled row, recreates a gone one and drops an undeclared one",
    () =>
      Effect.gen(function* () {
        const { domainId: _, uniqueConfigKey: __, ...wanted } = recorded;
        const moved = { ...wanted, service: "box" };
        const plan = yield* planDomains(
          "cmp1",
          { moved, off: wanted, gone: wanted, fresh: wanted },
          {
            moved: recorded,
            off: { ...recorded, domainId: "d2" },
            gone: { ...recorded, domainId: "d3" },
            dropped: { ...recorded, domainId: "d4" },
          },
          [row(), row({ domainId: "d2", enabled: false }), row({ domainId: "d4" })],
        );
        expect(plan.update.map(([key]) => key)).toEqual(["moved", "off"]);
        expect(plan.update[0]![1]).toMatchObject({ domainId: "d1", service: "box" });
        expect(plan.create.map(([key]) => key)).toEqual(["gone", "fresh"]);
        expect(plan.remove.map((domain) => domain.domainId)).toEqual(["d4"]);
        expect(plan.keep).toEqual({});
      }),
  );

  it.effect("refuses a row state does not record", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(planDomains("cmp1", {}, {}, [row({ domainId: "x" })]));
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeUnmanagedDomain", domainIds: ["x"] });
    }),
  );
});

const intent: Intent = {
  marker: "marker",
  environmentId: "e1",
  serverId: null,
  stamp,
  file: Redacted.make(FILE),
  env: Redacted.make(`TOKEN='${ENV_CANARY}'`),
  domains: { main: recorded },
};

describe("checkIntent", () => {
  it.effect("passes while the row and domains hold what was written", () =>
    checkIntent(live(), [row()], intent, "send"),
  );

  it.effect("passes while an env left to the dashboard stays empty", () =>
    checkIntent(live({ env: null }), [row()], { ...intent, env: null }, "send"),
  );

  for (const [title, change, rows] of [
    ["the file", { composeFile: Redacted.make(`${FILE}\n# edit`) }, [row()]],
    ["the env", { env: Redacted.make("TOKEN=other") }, [row()]],
    ["deploy on push", { autoDeploy: true }, [row()]],
    ["a null deploy on push", { autoDeploy: null }, [row()]],
    ["the command", { command: "up" }, [row()]],
    ["a domain's port", {}, [row({ port: 81 })]],
    ["a disabled domain", {}, [row({ enabled: false })]],
    ["an extra domain", {}, [row(), row({ domainId: "d9", uniqueConfigKey: 9 })]],
    ["a recreated domain", {}, [row({ domainId: "d9" })]],
  ] as const) {
    it.effect(`fails once ${title} changes`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          checkIntent(live(change as Partial<ComposeDetail>), rows, intent, "success"),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeConfigChanged", at: "success" });
        expect(JSON.stringify(error) + error.message).not.toContain(ENV_CANARY);
        expect(JSON.stringify(error) + error.message).not.toContain(FILE_CANARY);
      }),
    );
  }

  for (const [reason, change] of [
    ["description", { description: "other" }],
    ["environment", { environmentId: "e2" }],
    [
      "organization",
      { environment: { projectId: "p1", project: { organizationId: "org-other" } } },
    ],
  ] as const) {
    it.effect(`fails as an ownership change when the ${reason} changes`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          checkIntent(live(change as Partial<ComposeDetail>), [row()], intent, "send"),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeOwnershipChanged", reason });
      }),
    );
  }

  it.effect("fails when the row runs on another server than the deploy's", () =>
    Effect.gen(function* () {
      const moved = yield* Effect.flip(
        checkIntent(live({ serverId: "srv2" }), [row()], intent, "send"),
      );
      expect(moved).toMatchObject({
        _tag: "Dokploy.ComposeNotOnServer",
        serverId: null,
        live: "srv2",
      });
      const back = yield* Effect.flip(
        checkIntent(live(), [row()], { ...intent, serverId: "srv1" }, "success"),
      );
      expect(back).toMatchObject({ _tag: "Dokploy.ComposeNotOnServer", serverId: "srv1" });
      yield* checkIntent(
        live({ serverId: "srv1" }),
        [row()],
        { ...intent, serverId: "srv1" },
        "send",
      );
    }),
  );
});
