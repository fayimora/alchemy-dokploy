import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Fiber, Layer, Logger, Redacted, References } from "effect";
import { TestClock } from "effect/testing";
import {
  Compose,
  ComposeProvider,
  type ComposeAttributes,
  type ComposeProps,
} from "../src/Compose.ts";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import { composeRow, fakeCompose, lost, type Intercept } from "./fakeCompose.ts";
import { diffArgs, noteTaker, notFound, provide, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exported, recordingLogger, recordingTracer } from "./telemetry.ts";

// The Compose provider driven by the Alchemy engine, against a fake
// Dokploy that keeps Compose rows, domains, deployments and containers in
// memory. Each deploy waits one poll of the waiter, about a second.

const fake = fakeCompose();

const { test } = Test.make({
  providers: Layer.effect(Providers, Provider.collection([Compose])).pipe(
    Layer.provide(ComposeProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  ) as never,
});

const ENV_CANARY = "envcanary-7b2e";
const FILE_CANARY = "filecanary-31c9";

const file = (webName = "a", extra = "") =>
  [
    "services:",
    "  web:",
    "    image: traefik/whoami:v1.11",
    "    environment:",
    `      WHOAMI_NAME: ${webName}`,
    "      SECRET: ${SECRET:-unset}",
    "  box:",
    "    image: busybox:1.37",
    `    command: ["sh", "-c", "sleep 86400"]`,
    "    volumes:",
    "      - data:/data",
    extra,
    "volumes:",
    "  data: {}",
    "",
  ].join("\n");

const props = (change: Partial<ComposeProps> = {}): ComposeProps => ({
  environmentId: "e1",
  composeFile: file(),
  rollout: { settle: "10 millis" },
  ...change,
});

const declare = (change: Partial<ComposeProps> = {}) => Compose("Web", props(change));

type Row = { readonly status: string; readonly attr: ComposeAttributes; readonly props: unknown };

/** The state row of `Web`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Web" })) as unknown as
      | Row
      | undefined;
  });

const ownerOf = (stack: ScratchStack) => ({
  stack: stack.name,
  stage: stack.stage,
  logicalId: "Web",
});

const markerOf = (stack: ScratchStack, composeId = "cmp1") =>
  workloadMarker(ownerOf(stack), "created", composeId);

/** Answer the next request to `procedure` that `when` accepts with `answer`. */
const once = (procedure: string, answer: Intercept, when: (body: any) => boolean = () => true) => {
  fake.intercepts[procedure] = (body, url, real) => {
    if (!when(body)) return real();
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** Run `change` on the `n`th request to `procedure`, then answer it. */
const onCall = (procedure: string, n: number, change: () => void) => {
  let calls = 0;
  fake.intercepts[procedure] = (_body, _url, real) => {
    if (++calls === n) change();
    return real();
  };
};

/** The error the delete of `Web` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const containerOf = (service: string) =>
  [...fake.containers.values()].find((container) => container.service === service)!;

describe("Compose create, update and destroy", () => {
  test.provider("creates, writes the marked file, deploys once and verifies", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const web = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["compose.create", "compose.update", "compose.deploy"]);
      const marker = markerOf(stack);
      const [update] = fake.bodies("compose.update");
      expect(update).toMatchObject({ composeId: "cmp1", description: marker, autoDeploy: false });
      expect(web).toMatchObject({
        composeId: "cmp1",
        appName: web.appName,
        markerValue: marker,
        services: ["web", "box"],
        volumes: [`${web.appName}_data`],
        domains: {},
        deploymentId: "dep1",
      });
      expect(Object.keys(web.revisions)).toEqual(["web", "box"]);
      for (const service of ["web", "box"]) {
        const container = containerOf(service);
        expect(container.labels["run.alchemy.owner"]).toBe(marker);
        expect(container.labels["run.alchemy.revision"]).toBe(web.revisions[service]);
        expect(web.containers?.[service]).toEqual([container.id]);
      }
      expect(web.rolloutPending).toBeUndefined();
      expect(web.pendingRevisions).toBeUndefined();
      expect(web.neverDeployed).toBeUndefined();

      const before = fake.writes().length;
      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(before);
    }),
  );

  test.provider(
    "follows a deploy through the waiting and running states of the queue",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.state.queued = true;
        const web = yield* stack.deploy(declare());
        expect(web.deploymentId).toBe("dep1");
        const steps = fake.answered.filter((step, index, all) => step !== all[index - 1]);
        expect(steps).toEqual(["job waiting", "row running", "job active", "row done"]);
      }),
    { timeout: 15_000 },
  );

  test.provider("recreates only the service whose config changed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      const box = containerOf("box").id;
      const web = containerOf("web").id;
      const before = fake.writes().length;
      const second = yield* stack.deploy(declare({ composeFile: file("b") }));
      expect(fake.writes().slice(before)).toEqual(["compose.update", "compose.deploy"]);
      expect(second.revisions.box).toBe(first.revisions.box);
      expect(second.revisions.web).not.toBe(first.revisions.web);
      expect(containerOf("box").id).toBe(box);
      expect(containerOf("web").id).not.toBe(web);
    }),
  );

  test.provider("gives every service a new revision when the env changes", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare({ env: { SECRET: Redacted.make(ENV_CANARY) } }));
      expect(fake.rows.get("cmp1")!.env).toBe(`SECRET='${ENV_CANARY}'`);
      expect(fake.bodies("compose.saveEnvironment")[0]).toMatchObject({ createEnvFile: true });
      const box = containerOf("box").id;
      const before = fake.writes().length;
      const second = yield* stack.deploy(declare({ env: { SECRET: "other" } }));
      expect(fake.writes().slice(before)).toEqual([
        "compose.update",
        "compose.saveEnvironment",
        "compose.deploy",
      ]);
      expect(second.revisions.box).not.toBe(first.revisions.box);
      expect(second.revisions.web).not.toBe(first.revisions.web);
      expect(containerOf("box").id).not.toBe(box);
    }),
  );

  test.provider("changes the name, and only the deadlines, without a deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      const renamed = yield* stack.deploy(declare({ name: "renamed" }));
      expect(fake.writes().slice(before)).toEqual(["compose.update"]);
      expect(fake.bodies("compose.update").at(-1)).toEqual({ composeId: "cmp1", name: "renamed" });
      expect(renamed.name).toBe("renamed");
      yield* stack.deploy(declare({ name: "renamed", rollout: { settle: "20 millis" } }));
      expect(fake.writes().slice(before)).toEqual(["compose.update"]);
    }),
  );

  test.provider("deletes the Compose, keeps its volumes and notes them", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const web = yield* stack.deploy(declare());
      yield* stack.destroy();
      expect(fake.writes().at(-1)).toBe("compose.delete");
      expect(fake.bodies("compose.delete")).toEqual([{ composeId: "cmp1", deleteVolumes: false }]);
      expect(fake.rows.size).toBe(0);
      expect(fake.project(web)).toEqual([]);
    }),
  );

  test.provider("writes the drifted file back and deploys", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("cmp1")!.composeFile = file("edited");
      const before = fake.writes().length;
      yield* stack.deploy(declare());
      expect(fake.writes().slice(before)).toEqual(["compose.update", "compose.deploy"]);
    }),
  );
});

describe("Compose domains", () => {
  test.provider("creates, moves and removes a domain, verifying its labels each time", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const domain = { service: "web", host: "web.example.invalid", port: 80 };
      const web = yield* stack.deploy(declare({ domains: { main: domain } }));
      expect(fake.writes()).toEqual([
        "compose.create",
        "compose.update",
        "domain.create",
        "compose.deploy",
      ]);
      expect(web.domains.main).toMatchObject({
        domainId: "dom2",
        uniqueConfigKey: 501,
        service: "web",
        host: "web.example.invalid",
        path: "/",
      });
      const router = `traefik.http.routers.${web.appName}-501-web.rule`;
      expect(containerOf("web").labels[router]).toBe("Host(`web.example.invalid`)");
      expect(containerOf("box").labels[router]).toBeUndefined();

      let before = fake.writes().length;
      const moved = { ...domain, host: "moved.example.invalid" };
      yield* stack.deploy(declare({ domains: { main: moved } }));
      expect(fake.writes().slice(before)).toEqual(["domain.update", "compose.deploy"]);
      expect(fake.bodies("domain.update").at(-1)).toMatchObject({
        domainId: "dom2",
        serviceName: "web",
        host: "moved.example.invalid",
        enabled: true,
      });
      expect(containerOf("web").labels[router]).toBe("Host(`moved.example.invalid`)");

      before = fake.writes().length;
      const removed = yield* stack.deploy(declare());
      expect(fake.writes().slice(before)).toEqual(["domain.delete", "compose.deploy"]);
      expect(removed.domains).toEqual({});
      expect(containerOf("web").labels[router]).toBeUndefined();
    }),
  );

  test.provider("finishes a domain move whose update answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const domain = { service: "web", host: "web.example.invalid", port: 80 };
      const web = yield* stack.deploy(declare({ domains: { main: domain } }));
      const moved = { ...domain, host: "moved.example.invalid" };
      once("domain.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ domains: { main: moved } })));
      expect((yield* recorded(stack))!.attr.domains.main?.host).toBe("web.example.invalid");
      const before = fake.writes().length;
      const retried = yield* stack.deploy(declare({ domains: { main: moved } }));
      expect(fake.writes().slice(before)).toEqual(["compose.deploy"]);
      expect(retried.domains.main).toMatchObject({
        domainId: "dom2",
        host: "moved.example.invalid",
      });
      const router = `traefik.http.routers.${web.appName}-501-web.rule`;
      expect(containerOf("web").labels[router]).toBe("Host(`moved.example.invalid`)");
    }),
  );

  test.provider("deploys a recorded route that changed even when its row holds it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const domain = { service: "web", host: "web.example.invalid", port: 80 };
      const web = yield* stack.deploy(declare({ domains: { main: domain } }));
      fake.domains.get("dom2")!.host = "moved.example.invalid";
      const before = fake.writes().length;
      const moved = yield* stack.deploy(
        declare({ domains: { main: { ...domain, host: "moved.example.invalid" } } }),
      );
      expect(fake.writes().slice(before)).toEqual(["compose.deploy"]);
      expect(moved.domains.main?.host).toBe("moved.example.invalid");
      const router = `traefik.http.routers.${web.appName}-501-web.rule`;
      expect(containerOf("web").labels[router]).toBe("Host(`moved.example.invalid`)");
    }),
  );

  test.provider("refuses a domain row it does not record before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.domains.set("foreign", {
        domainId: "foreign",
        composeId: "cmp1",
        serviceName: "web",
        host: "other.example.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none",
        uniqueConfigKey: 900,
        enabled: true,
      });
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeUnmanagedDomain",
        domainIds: ["foreign"],
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  test.provider("claims no row an interrupted domain create may have made", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const domain = { service: "web", host: "web.example.invalid", port: 80 };
      once("domain.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ domains: { main: domain } })));
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ domains: { main: domain } })));
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeUnmanagedDomain", domainIds: ["dom2"] });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );
});

describe("Compose refusals before any write", () => {
  for (const [title, change, expected] of [
    ["runOnce", { runOnce: ["box"] }, { _tag: "Dokploy.ComposeInvalidProps", field: "runOnce" }],
    [
      "an existing Compose's id",
      { composeId: "cmpx" } as never,
      { _tag: "Dokploy.ComposeUnsupported", field: "adoption", composeId: "cmpx" },
    ],
    [
      "a relative bind mount",
      { composeFile: file("a", "      - ./data:/more") },
      { _tag: "Dokploy.ComposeFileInvalid", reason: "bind-relative" },
    ],
    [
      "a reference in an env value",
      { env: { SECRET: "${{project.SECRET}}" } },
      { _tag: "Dokploy.ComposeInvalidProps", field: "env.SECRET" },
    ],
    [
      "two domains on one route",
      {
        domains: {
          a: { service: "web", host: "x.invalid", port: 80 },
          b: { service: "box", host: "X.invalid.", port: 81 },
        },
      },
      { _tag: "Dokploy.ComposeInvalidProps", field: "domains.b" },
    ],
    [
      "a domain on an undeclared service",
      { domains: { a: { service: "db", host: "x.invalid", port: 80 } } },
      { _tag: "Dokploy.ComposeInvalidProps", field: "domains.a.service" },
    ],
  ] as const) {
    test.provider(`refuses ${title} before any request`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as Partial<ComposeProps>)));
        expect(error).toMatchObject(expected);
        expect(fake.sent.filter((call) => /^(compose|domain)\./.test(call.procedure))).toEqual([]);
      }),
    );
  }

  test.provider("creates nothing and writes nothing unless Swarm lists exactly one node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.state.nodes = 2;
      const refused = yield* Effect.flip(stack.deploy(declare()));
      expect(refused).toMatchObject({
        _tag: "Dokploy.ComposeSingleNodeRequired",
        composeId: undefined,
        nodes: 2,
      });
      expect(fake.writes()).toEqual([]);
      fake.state.nodes = 1;
      yield* stack.deploy(declare());
      fake.state.nodes = undefined;
      const before = fake.writes().length;
      const unread = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(unread).toMatchObject({ composeId: "cmp1", nodes: undefined });
      expect(fake.writes().slice(before)).toEqual([]);
      const kept = yield* destroyFailure(stack);
      expect(kept._tag).toBe("Dokploy.ComposeSingleNodeRequired");
      expect(fake.rows.size).toBe(1);
      fake.state.nodes = 1;
    }),
  );

  test.provider("refuses a row moved to a remote server before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("cmp1")!.serverId = "srv1";
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeNotOnServer",
        serverId: null,
        live: "srv1",
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  for (const [field, change] of [
    ["command", { command: "up -d" }],
    ["sourceType", { sourceType: "github" }],
    ["randomize", { randomize: true }],
    [
      "serviceNetworks",
      {
        serviceNetworks: [
          {
            serviceName: "web",
            networkIds: [],
            detachDokployNetwork: false,
            attachDokployNetwork: true,
          },
        ],
      },
    ],
    ["mounts", { mounts: [{ mountId: "m1" }] }],
    ["composePath", { composePath: "./other.yml" }],
  ] as const) {
    test.provider(`refuses a row with ${field} set before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        Object.assign(fake.rows.get("cmp1")!, change);
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeUnsupported", field });
        expect(fake.writes().slice(before)).toEqual([]);
      }),
    );
  }

  test.provider("sends nothing once another writer changes the description", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("cmp1")!.description = "someone else's";
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeOwnershipChanged",
        reason: "description",
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  test.provider("writes and deploys nothing while the project directory may hold data", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const web = yield* stack.deploy(declare());
      containerOf("box").mounts.push({
        Type: "bind",
        Source: `/etc/dokploy/compose/${web.appName}/code/data`,
        Destination: "/data",
      });
      let before = fake.writes().length;
      const bound = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(bound).toMatchObject({
        _tag: "Dokploy.ComposeProjectFilesAtRisk",
        reason: "bind",
        withheld: "deploy",
        containerIds: [containerOf("box").id.slice(0, 12)],
      });
      expect(fake.writes().slice(before)).toEqual([]);
      containerOf("box").mounts.pop();

      // A relative bind added in the dashboard keeps its data under the project.
      const row = fake.rows.get("cmp1")!;
      const rendered = row.composeFile;
      row.composeFile = rendered.replace("- data:/data", "- ./data:/data");
      before = fake.writes().length;
      const relative = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(relative).toMatchObject({ reason: "file", withheld: "deploy" });
      expect(fake.writes().slice(before)).toEqual([]);
      row.composeFile = rendered;
      yield* stack.deploy(declare({ composeFile: file("b") }));
    }),
  );

  for (const source of ["/etc/dokploy/compose", "/etc/dokploy", "/"]) {
    test.provider(`writes and deploys nothing while a container binds ${source}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        containerOf("box").mounts.push({ Type: "bind", Source: source, Destination: "/host" });
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeProjectFilesAtRisk",
          reason: "bind",
          withheld: "deploy",
        });
        expect(fake.writes().slice(before)).toEqual([]);
      }),
    );
  }

  test.provider("creates nothing where Docker lists no Dokploy panel container", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.intercepts["docker.getContainersByAppNameMatch"] = (_body, url, answer) =>
        url.searchParams.get("appName") === "." ? ok([]) : answer();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ComposePanelContainerMissing" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("deploys over no container that is not this Compose's", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const web = yield* stack.deploy(declare());
      const stray = { ...containerOf("box"), id: `e${"0".repeat(63)}` };
      stray.labels = { ...stray.labels, "dokploy.application.id": "other" };
      fake.containers.set(stray.id, stray);
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeContainersUnverifiable",
        reason: "foreign",
        withheld: "deploy",
        appName: web.appName,
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );
});

describe("Compose guards before the send and before success", () => {
  test.provider("sends no deploy once the file changes after its write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      // The drain reads the queue first, then the rollout right before the send.
      onCall("deployment.queueList", 2, () => {
        fake.rows.get("cmp1")!.composeFile = file("someone");
      });
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeConfigChanged", at: "send" });
      expect(fake.writes().slice(before)).toEqual(["compose.update"]);
      expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
    }),
  );

  for (const [title, change] of [
    ["the env", () => void (fake.rows.get("cmp1")!.env = "SECRET='x'")],
    ["the env file setting", () => void (fake.rows.get("cmp1")!.createEnvFile = false)],
    ["the command", () => void (fake.rows.get("cmp1")!.command = "up")],
    ["deploy on push", () => void (fake.rows.get("cmp1")!.autoDeploy = true)],
    [
      "a domain row",
      () =>
        void fake.domains.set("late", {
          domainId: "late",
          composeId: "cmp1",
          serviceName: "web",
          host: "late.invalid",
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
          uniqueConfigKey: 999,
          enabled: false,
        }),
    ],
  ] as const) {
    test.provider(`fails a deploy whose ${title} changes while it runs`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare({ env: { SECRET: Redacted.make(ENV_CANARY) } }));
        once("compose.deploy", (_body, _url, real) => {
          const answer = real();
          change();
          return answer;
        });
        const error = yield* Effect.flip(
          stack.deploy(declare({ composeFile: file("b"), env: { SECRET: ENV_CANARY } })),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeConfigChanged", at: "success" });
        expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
      }),
    );
  }
  test.provider(
    "fails a deploy whose env changes while it runs, also when the props leave it alone",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.rows.get("cmp1")!.env = "SECRET='dashboard'";
        onCall("deployment.queueList", 2, () => {
          fake.rows.get("cmp1")!.env = "SECRET='late'";
        });
        const before = fake.writes().length;
        const send = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
        expect(send).toMatchObject({ _tag: "Dokploy.ComposeConfigChanged", at: "send" });
        expect(fake.writes().slice(before)).toEqual(["compose.update"]);
        delete fake.intercepts["deployment.queueList"];
        once("compose.deploy", (_body, _url, real) => {
          const answer = real();
          fake.rows.get("cmp1")!.env = "SECRET='later'";
          return answer;
        });
        const success = yield* Effect.flip(stack.deploy(declare({ composeFile: file("b") })));
        expect(success).toMatchObject({ _tag: "Dokploy.ComposeConfigChanged", at: "success" });
        expect(fake.writes()).not.toContain("compose.saveEnvironment");
        expect(JSON.stringify((yield* recorded(stack))!.attr)).not.toContain("later");
      }),
  );
});

describe("Compose interruptions", () => {
  test.provider("finds a Compose whose create answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("compose.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* recorded(stack))?.attr).toBeUndefined();
      const web = yield* stack.deploy(declare());
      expect(web.composeId).toBe("cmp1");
      expect(fake.writes().filter((write) => write === "compose.create")).toHaveLength(1);
    }),
  );

  test.provider("claims no row that holds another resource's description", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("compose.create", (_body, _url, real) => {
        real();
        fake.rows.get("cmp1")!.description = "someone else's";
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const web = yield* stack.deploy(declare());
      expect(web.composeId).toBe("cmp2");
      expect(fake.rows.get("cmp1")!.description).toBe("someone else's");
    }),
  );

  test.provider("clears neverDeployed in state before the deploy is sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("compose.create", (_body, _url, real) => real());
      once("compose.deploy", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const attr = (yield* recorded(stack))!.attr;
      expect(attr).toMatchObject({ rolloutPending: true, revisions: {} });
      expect(attr.neverDeployed).toBeUndefined();
      // Nothing proves the project empty now: Dokploy answers an empty list
      // on any Docker error, so the retry refuses.
      fake.state.dockerFails = true;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeContainersUnverifiable",
        reason: "absence-unproven",
      });
      fake.state.dockerFails = false;
      yield* stack.deploy(declare());
    }),
  );

  test.provider("keeps unfinished revisions apart and reuses them for the same file", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      fake.state.missingImages.add("busybox:1.38");
      const changed = file("a").replace("busybox:1.37", "busybox:1.38");
      const error = yield* Effect.flip(stack.deploy(declare({ composeFile: changed })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentFailed",
        reason: "deployment-error",
      });
      const attr = (yield* recorded(stack))!.attr;
      expect(attr.revisions).toEqual(first.revisions);
      expect(attr.pendingRevisions?.web).toBe(first.revisions.web);
      expect(attr.pendingRevisions?.box).not.toBe(first.revisions.box);
      fake.state.missingImages.clear();
      const before = fake.writes().length;
      const retried = yield* stack.deploy(declare({ composeFile: changed }));
      expect(fake.writes().slice(before)).toEqual(["compose.deploy"]);
      expect(retried.revisions).toEqual(attr.pendingRevisions);
      expect(retried.pendingRevisions).toBeUndefined();
    }),
  );

  test.provider(
    "records a domain it made while resuming a refused destroy, so a retry owns it",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.dependents.schedules.set("cmp1", ["sch1"]);
        yield* destroyFailure(stack);
        fake.dependents.schedules.clear();
        expect((yield* recorded(stack))!.status).toBe("deleting");
        // The next deploy resumes the Compose; its rollout fails after the
        // domain is made.
        const domain = { service: "web", host: "web.example.invalid", port: 80 };
        const changed = file("a").replace("busybox:1.37", "busybox:1.38");
        fake.state.missingImages.add("busybox:1.38");
        const error = yield* Effect.flip(
          stack.deploy(declare({ composeFile: changed, domains: { main: domain } })),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeDeploymentFailed" });
        expect((yield* recorded(stack))!.attr.domains.main).toMatchObject({ domainId: "dom2" });
        fake.state.missingImages.clear();
        const retried = yield* stack.deploy(
          declare({ composeFile: changed, domains: { main: domain } }),
        );
        expect(retried.domains.main).toMatchObject({ domainId: "dom2" });
        expect(fake.writes().filter((write) => write === "domain.create")).toHaveLength(1);
      }),
  );

  test.provider("restarts nothing that did not change when resuming a refused destroy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const env = { SECRET: Redacted.make(ENV_CANARY) };
      const first = yield* stack.deploy(declare({ env }));
      fake.dependents.schedules.set("cmp1", ["sch1"]);
      yield* destroyFailure(stack);
      fake.dependents.schedules.clear();
      const box = containerOf("box").id;
      const before = fake.writes().length;
      const resumed = yield* stack.deploy(declare({ env, name: "renamed" }));
      expect(fake.writes().slice(before)).toEqual(["compose.update"]);
      expect(resumed.revisions).toEqual(first.revisions);
      expect(containerOf("box").id).toBe(box);
    }),
  );

  test.provider(
    "restarts nothing when resuming a refused destroy after a failed deploy and its retry",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const env = { SECRET: Redacted.make(ENV_CANARY) };
        const first = yield* stack.deploy(declare({ env }));
        const renamed = declare({ env, name: "renamed" });
        once("deployment.queueList", () => ({
          status: 400,
          body: {
            message: "unavailable",
            code: "BAD_REQUEST",
            data: { code: "BAD_REQUEST", httpStatus: 400, path: "deployment.queueList" },
          },
        }));
        yield* Effect.flip(stack.deploy(renamed));
        expect((yield* recorded(stack))!.status).toBe("updating");
        yield* stack.deploy(renamed);
        fake.dependents.schedules.set("cmp1", ["sch1"]);
        yield* destroyFailure(stack);
        fake.dependents.schedules.clear();
        const box = containerOf("box").id;
        const before = fake.writes().length;
        const resumed = yield* stack.deploy(renamed);
        expect(fake.writes().slice(before)).toEqual([]);
        expect(resumed.revisions).toEqual(first.revisions);
        expect(containerOf("box").id).toBe(box);
      }),
  );

  test.provider("makes no new Compose for a resumed destroy whose Compose is gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      // A Compose with no volumes may be replaced when it is gone.
      const plain = declare({
        composeFile: "services:\n  web:\n    image: traefik/whoami:v1.11\n",
      });
      yield* stack.deploy(plain);
      fake.dependents.schedules.set("cmp1", ["sch1"]);
      yield* destroyFailure(stack);
      fake.dependents.schedules.clear();
      fake.rows.delete("cmp1");
      fake.containers.clear();
      const error = yield* Effect.flip(stack.deploy(plain));
      expect(error).toMatchObject({
        _tag: "Dokploy.DestroyUnfinished",
        object: "compose",
        id: "cmp1",
      });
      expect(fake.writes().filter((write) => write === "compose.create")).toHaveLength(1);
      yield* stack.destroy();
      const web = yield* stack.deploy(plain);
      expect(web.composeId).not.toBe("cmp1");
    }),
  );

  test.provider("fails a deploy whose containers crash, and deploys again next time", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.state.crash = true;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeDeploymentFailed", reason: "exited" });
      fake.state.crash = false;
      for (const container of fake.containers.values()) container.config = undefined;
      const before = fake.writes().length;
      yield* stack.deploy(declare());
      expect(fake.writes().slice(before)).toEqual(["compose.deploy"]);
    }),
  );
});

describe("Compose destroy", () => {
  test.provider("refuses to delete a Compose with rows it does not manage", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.dependents.schedules.set("cmp1", ["sch1"]);
      fake.dependents.volumeBackups.set("cmp1", ["vb1"]);
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeHasDependents",
        scheduleIds: ["sch1"],
        volumeBackupIds: ["vb1"],
        patchIds: [],
        domainIds: [],
        nuke: false,
      });
      expect(fake.writes()).not.toContain("compose.delete");
      fake.dependents.schedules.clear();
      fake.dependents.volumeBackups.clear();
      yield* stack.destroy();
    }),
  );

  test.provider(
    "refuses to delete a Compose whose containers bind its project directory",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const web = yield* stack.deploy(declare());
        containerOf("box").mounts.push({
          Type: "bind",
          Source: `/etc/dokploy/compose/${web.appName}/code/data`,
          Destination: "/data",
        });
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeProjectFilesAtRisk", reason: "bind" });
        expect(fake.writes()).not.toContain("compose.delete");
        containerOf("box").mounts.pop();
        fake.rows.get("cmp1")!.composeFile =
          "services:\n  x:\n    image: a\n    volumes: [./d:/d]\n";
        const edited = yield* destroyFailure(stack);
        expect(edited).toMatchObject({ _tag: "Dokploy.ComposeProjectFilesAtRisk", reason: "file" });
        fake.rows.get("cmp1")!.composeFile = "";
        yield* stack.destroy();
      }),
  );

  for (const [title, change, expected] of [
    [
      "a stack",
      { composeType: "stack" },
      { _tag: "Dokploy.ComposeUnsupported", field: "composeType" },
    ],
    [
      "bound to a remote server",
      { serverId: "srv1" },
      { _tag: "Dokploy.ComposeNotOnServer", serverId: null, live: "srv1" },
    ],
    [
      "part of another environment",
      { environmentId: "e2" },
      { _tag: "Dokploy.ComposeOwnershipChanged", reason: "environment" },
    ],
  ] as const) {
    test.provider(`deletes nothing that became ${title} while earlier deploys drained`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const row = fake.rows.get("cmp1")!;
        const kept = Object.fromEntries(Object.keys(change).map((key) => [key, row[key]]));
        onCall("deployment.queueList", 1, () => Object.assign(row, change));
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject(expected);
        expect(fake.writes()).not.toContain("compose.delete");
        delete fake.intercepts["deployment.queueList"];
        Object.assign(row, kept);
        yield* stack.destroy();
      }),
    );
  }

  test.provider("deletes nothing whose description no longer is this resource's marker", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("cmp1")!.description = "";
      const error = yield* destroyFailure(stack);
      expect(error._tag).toBe("Dokploy.ComposeOwnershipChanged");
      expect(fake.rows.size).toBe(1);
      fake.rows.get("cmp1")!.description = markerOf(stack);
      yield* stack.destroy();
    }),
  );

  test.provider("deletes nothing while its containers cannot be shown to be its own", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.state.dockerFails = true;
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeContainersUnverifiable",
        reason: "absence-unproven",
        withheld: "delete",
      });
      expect(fake.rows.size).toBe(1);
      fake.state.dockerFails = false;
      yield* stack.destroy();
    }),
  );

  test.provider("destroys a Compose whose create stopped before its marker", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("compose.update", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.rows.get("cmp1")!.description).toBeNull();
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );
});

describe("Compose plans", () => {
  test.provider("replaces a gone Compose only when its file declares no volumes", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.delete("cmp1");
      fake.containers.clear();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeReplacementRefused",
        reason: "gone-with-volumes",
      });
    }),
  );

  test.provider("makes a gone Compose again when it has no volumes", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const plain = "services:\n  web:\n    image: traefik/whoami:v1.11\n";
      const first = yield* stack.deploy(declare({ composeFile: plain }));
      fake.rows.delete(first.composeId);
      fake.containers.clear();
      const again = yield* stack.deploy(declare({ composeFile: plain }));
      expect(again.composeId).not.toBe(first.composeId);
      expect(fake.rows.has(again.composeId)).toBe(true);
    }),
  );

  test.provider("refuses to move a Compose to another environment", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.sent.length;
      const error = yield* Effect.flip(stack.deploy(declare({ environmentId: "e2" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeReplacementRefused",
        reason: "environment",
      });
      expect(
        fake.sent.slice(before).filter((call) => call.procedure.startsWith("compose.")),
      ).toEqual([]);
    }),
  );
});

describe("Compose secrets", () => {
  test.provider("keeps env and file secrets out of state, errors, logs and spans", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
      const secretFile = Redacted.make(file(FILE_CANARY));
      const env = { SECRET: Redacted.make(ENV_CANARY) };
      const web = yield* telemetry(stack.deploy(declare({ composeFile: secretFile, env })));
      expect(fake.rows.get("cmp1")!.composeFile).toContain(FILE_CANARY);
      fake.state.crash = true;
      const changed = Redacted.make(file(`${FILE_CANARY}-2`));
      const error = yield* telemetry(
        Effect.flip(stack.deploy(declare({ composeFile: changed, env }))),
      );
      expect(error._tag).toBe("Dokploy.ComposeDeploymentFailed");
      fake.state.crash = false;
      const attr = (yield* recorded(stack))!.attr;
      for (const text of [
        JSON.stringify(State.encodeState(web)),
        JSON.stringify(attr),
        JSON.stringify(error),
        String(error.message),
        ...logged,
        ...traced.spans.map(exported),
      ]) {
        expect(text).not.toContain(ENV_CANARY);
        expect(text).not.toContain(FILE_CANARY);
      }
      expect(traced.spans.length).toBeGreaterThan(0);
    }),
  );
});

const SERVER = "srv-1";
const NODE = "node-remote";
const remote = (change: Partial<ComposeProps> = {}) => declare({ serverId: SERVER, ...change });
const ROUTE = { main: { service: "web", host: "web.remote.invalid", port: 80 } };

/** The Docker and node reads that went anywhere but {@link SERVER}. */
const elsewhere = () => fake.asked.filter((call) => call.serverId !== SERVER);

describe("Compose registry logins", () => {
  const registry = (registryId: string, registryUrl: string) => ({
    registryId,
    registryUrl,
    registryName: "private-name",
    username: "private-user",
    organizationId: stamp.organizationId,
    registryType: "cloud",
    imagePrefix: null,
  });

  const onRelease = (version: string) => {
    fake.reset();
    fake.addServer(SERVER);
    fake.intercepts["settings.getDokployVersion"] = () => ok(version);
  };

  test.provider("checks every saved destination before a remote create from v0.31.6", (stack) =>
    Effect.gen(function* () {
      for (const [version, address] of [
        ["v0.31.6", "localhost:5000"],
        ["v0.31.7", "10.2.3.4"],
        ["v0.31.8", "images.internal"],
        ["v0.31.9", "169.254.1.2"],
        ["v0.31.10", "registry"],
        ["v0.31.11", "127.1:1234"],
        ["v0.31.12", "http://private-user:secret@registry.example.com"],
        ["v0.31.13", "registry"],
        ["v0.32.0", "10.2.3.4"],
      ] as const) {
        onRelease(version);
        fake.intercepts["registry.all"] = () =>
          ok([registry("hub", ""), registry("public", "ghcr.io"), registry("unsafe", address)]);
        const error = yield* Effect.flip(stack.deploy(remote()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeRemoteCredentialRefused",
          serverId: SERVER,
          registryId: "unsafe",
        });
        expect(JSON.stringify(error) + error.message).not.toMatch(
          /private-user|private-name|secret/,
        );
        expect(fake.writes()).toEqual([]);
      }
    }),
  );

  test.provider("does not list registries before v0.31.6 or on the Dokploy host", (stack) =>
    Effect.gen(function* () {
      onRelease("v0.31.4");
      yield* stack.deploy(remote());
      fake.intercepts["settings.getDokployVersion"] = () => ok("v0.31.5");
      yield* stack.deploy(remote({ composeFile: file("b") }));
      yield* stack.destroy();
      fake.intercepts["settings.getDokployVersion"] = () => ok("v0.31.12");
      yield* stack.deploy(declare());
      expect(fake.count("compose.deploy")).toBe(3);
      expect(fake.count("registry.all")).toBe(0);
      yield* stack.destroy();
    }),
  );

  test.provider(
    "checks again before updates and before sending a rollout, never on delete",
    (stack) =>
      Effect.gen(function* () {
        onRelease("v0.31.12");
        fake.intercepts["registry.all"] = () =>
          ok([registry("hub", ""), registry("public", "registry.example.com:5000")]);
        yield* stack.deploy(remote());
        const before = fake.writes().length;
        const change = () => stack.deploy(remote({ composeFile: file("b") }));
        once("registry.all", () => notFound("registry.all", "unavailable"));
        expect(yield* Effect.flip(change())).toMatchObject({ operation: "registry.all" });
        expect(fake.writes()).toHaveLength(before);

        once("compose.update", (_body, _url, real) => {
          fake.intercepts["registry.all"] = () => ok([registry("added", "localhost:5000")]);
          return real();
        });
        expect(yield* Effect.flip(change())).toMatchObject({
          _tag: "Dokploy.ComposeRemoteCredentialRefused",
          registryId: "added",
        });
        expect(fake.writes().slice(before)).toEqual(["compose.update"]);
        expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
        const reads = fake.count("registry.all");
        yield* stack.destroy();
        expect(fake.count("registry.all")).toBe(reads);
      }),
  );
});

describe("Compose on a remote server", () => {
  test.provider(
    "creates, deploys, updates and destroys on the server, with every Docker read there",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        const web = yield* stack.deploy(remote({ domains: ROUTE }));
        expect(fake.bodies("compose.create")[0]).toMatchObject({ serverId: SERVER });
        expect(web).toMatchObject({
          composeId: "cmp1",
          serverId: SERVER,
          nodeId: NODE,
          services: ["web", "box"],
          volumes: [`${web.appName}_data`],
        });
        expect((yield* recorded(stack))!.attr).toMatchObject({ serverId: SERVER, nodeId: NODE });
        for (const container of fake.project(web)) expect(container.serverId).toBe(SERVER);
        // The server's Traefik routes the domain by the labels on the container.
        const rules = Object.entries(containerOf("web").labels).filter(([key]) =>
          key.endsWith(".rule"),
        );
        expect(rules.map(([, rule]) => rule).join()).toContain("web.remote.invalid");
        expect(fake.asked.length).toBeGreaterThan(0);
        expect(elsewhere()).toEqual([]);

        const box = containerOf("box").id;
        const updated = yield* stack.deploy(remote({ domains: ROUTE, composeFile: file("b") }));
        expect(updated.revisions.web).not.toBe(web.revisions.web);
        expect(containerOf("box").id).toBe(box);

        yield* stack.destroy();
        expect(fake.bodies("compose.delete")).toEqual([
          { composeId: "cmp1", deleteVolumes: false },
        ]);
        expect(fake.rows.size).toBe(0);
        expect(fake.project(web)).toEqual([]);
        expect(elsewhere()).toEqual([]);
      }),
  );

  test.provider("fails a deploy whose containers crash on the server", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      fake.state.crash = true;
      const error = yield* Effect.flip(stack.deploy(remote()));
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeDeploymentFailed", reason: "exited" });
      fake.state.crash = false;
      expect(elsewhere()).toEqual([]);
    }),
  );

  test.provider("creates nothing on a server that cannot take the Compose", (stack) =>
    Effect.gen(function* () {
      for (const [change, expected] of [
        [
          { serverStatus: "inactive" },
          { _tag: "Dokploy.WorkloadServerUnusable", reason: "inactive" },
        ],
        [
          { nodes: ["a", "b"] as Array<string> },
          { _tag: "Dokploy.WorkloadServerUnusable", reason: "nodes" },
        ],
        [{ traefik: false }, { _tag: "Dokploy.ComposePanelContainerMissing", serverId: SERVER }],
      ] as const) {
        fake.reset();
        fake.addServer(SERVER, change);
        const error = yield* Effect.flip(stack.deploy(remote()));
        expect(error).toMatchObject(expected);
        expect(fake.writes()).toEqual([]);
      }
    }),
  );

  test.provider("never moves a Compose to, from or between servers", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      fake.addServer("srv-2");
      yield* stack.deploy(remote());
      const before = fake.writes().length;
      for (const moved of [declare(), remote({ serverId: "srv-2" })]) {
        const error = yield* Effect.flip(stack.deploy(moved));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeReplacementRefused",
          composeId: "cmp1",
          reason: "server",
        });
      }
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  test.provider(
    "writes and deletes nothing once Dokploy moved the Compose to another server",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        fake.addServer("srv-2");
        yield* stack.deploy(remote());
        fake.rows.get("cmp1")!.serverId = "srv-2";
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(remote({ composeFile: file("b") })));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeNotOnServer",
          serverId: SERVER,
          live: "srv-2",
        });
        const kept = yield* destroyFailure(stack);
        expect(kept).toMatchObject({ _tag: "Dokploy.ComposeNotOnServer", live: "srv-2" });
        expect(fake.writes().slice(before)).toEqual([]);
        fake.rows.get("cmp1")!.serverId = SERVER;
      }),
  );

  test.provider("writes nothing once the server's address reaches another node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      yield* stack.deploy(remote());
      server.nodes = ["node-other"];
      const before = fake.writes().length;
      // The plan reads the node before the deploy would.
      const error = yield* Effect.flip(stack.deploy(remote({ composeFile: file("b") })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeNodeChanged",
        serverId: SERVER,
        recordedNodeId: NODE,
        nodeId: "node-other",
        withheld: "plan",
      });
      const kept = yield* destroyFailure(stack);
      expect(kept).toMatchObject({
        _tag: "Dokploy.ComposeContainersUnverifiable",
        reason: "server-unproven",
        withheld: "delete",
      });
      expect(fake.writes().slice(before)).toEqual([]);
      server.nodes = [NODE];
    }),
  );

  test.provider(
    "deletes nothing while the server cannot be reached, and deletes once it can",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const server = fake.addServer(SERVER);
        const web = yield* stack.deploy(remote());
        server.serverStatus = "inactive";
        const inactive = yield* destroyFailure(stack);
        expect(inactive).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          reason: "inactive",
        });
        server.serverStatus = "active";
        server.up = false;
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeContainersUnverifiable",
          reason: "server-unproven",
          withheld: "delete",
        });
        expect(error.message).toContain("Nothing was deleted.");
        expect(fake.writes()).not.toContain("compose.delete");
        expect(fake.rows.size).toBe(1);
        expect((yield* recorded(stack))!.attr).toMatchObject({ serverId: SERVER, nodeId: NODE });
        server.up = true;
        yield* stack.destroy();
        expect(fake.rows.size).toBe(0);
        expect(fake.project(web)).toEqual([]);
      }),
  );

  it.effect("deletes nothing on a server whose project name lacks Dokploy's suffix", () =>
    Effect.gen(function* () {
      for (const appName of ["..", "web"]) {
        fake.reset();
        fake.addServer(SERVER);
        const output = attributes({ appName, serverId: SERVER, nodeId: NODE });
        fake.rows.set(
          "cmp1",
          composeRow({
            composeId: "cmp1",
            appName,
            description: output.markerValue!,
            serverId: SERVER,
          }),
        );
        const error = yield* Effect.flip(
          Effect.flatMap(hooks, (provider) =>
            provider.delete({
              id: "Res",
              fqn: "Res",
              instanceId: "instance",
              output,
              session: noteTaker().session,
              bindings: [],
            } as never),
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeOwnershipChanged", reason: "appName" });
        expect(fake.writes()).toEqual([]);
      }
    }),
  );

  test.provider("deletes nothing once the row names another project than its create got", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      yield* stack.deploy(remote());
      const row = fake.rows.get("cmp1")!;
      const appName = row.appName;
      row.appName = "someone-elses-compose";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeOwnershipChanged", reason: "appName" });
      expect(error.message).toContain("Nothing was changed.");
      expect(fake.writes()).not.toContain("compose.delete");
      row.appName = appName;
      yield* stack.destroy();
    }),
  );

  it.effect(
    "deletes nothing while a failed filter leaves out a foreign container of the project",
    () =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        const output = attributes({ serverId: SERVER, nodeId: NODE });
        const row = composeRow({
          composeId: "cmp1",
          appName: output.appName,
          description: output.markerValue!,
          serverId: SERVER,
          composeFile: "services:\n  web:\n    image: traefik/whoami:v1.11\n",
        });
        fake.rows.set("cmp1", row);
        fake.up(row, "earlier");
        // Someone else's container in the project, with a name of its own.
        const [foreign] = fake.project(row);
        foreign!.name = "debug";
        foreign!.labels["run.alchemy.owner"] = "someone-else";
        // The project's filter fails, and Dokploy answers no container.
        once("docker.getContainersByAppNameMatch", () => ok([]));
        const error = yield* Effect.flip(deleteHook(output));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeContainersUnverifiable",
          reason: "foreign",
          withheld: "delete",
          containerIds: [foreign!.id.slice(0, 12)],
        });
        expect(fake.writes()).toEqual([]);
        expect(fake.containers.has(foreign!.id)).toBe(true);
      }),
  );

  it.effect(
    "deletes nothing while a listing holding its own container leaves out a foreign one",
    () =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        const output = attributes({ serverId: SERVER, nodeId: NODE });
        const row = composeRow({
          composeId: output.composeId,
          appName: output.appName,
          description: output.markerValue!,
          serverId: SERVER,
          composeFile: `services:\n  web:\n    image: nginx\n    labels:\n      run.alchemy.owner: "${output.markerValue}"\n`,
        });
        fake.rows.set(row.composeId, row);
        fake.up(row, "before");
        const [own] = fake.project(row);
        // Another workload's container in the project, with a name of its own.
        const id = "fedcba987654".padEnd(64, "0");
        fake.containers.set(id, {
          ...own!,
          id,
          name: "debug",
          labels: { ...own!.labels, "run.alchemy.owner": "foreign" },
        });
        // The project's listing answers only the Compose's own container.
        once("docker.getContainersByAppNameMatch", () =>
          ok([{ containerId: own!.id.slice(0, 12), name: own!.name, state: "running" }]),
        );
        const error = yield* Effect.flip(deleteHook(output));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeContainersUnverifiable",
          reason: "foreign",
          withheld: "delete",
          containerIds: [id.slice(0, 12)],
        });
        expect(fake.count("compose.delete")).toBe(0);
        expect(fake.containers.has(id)).toBe(true);
      }),
  );

  test.provider("deploys nothing while a failed filter leaves out a foreign container", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const single = "services:\n  web:\n    image: traefik/whoami:v1.11\n";
      yield* stack.deploy(remote({ composeFile: single }));
      const foreign = containerOf("web");
      foreign.name = "debug";
      foreign.labels["run.alchemy.owner"] = "someone-else";
      once("docker.getContainersByAppNameMatch", () => ok([]));
      const before = fake.writes().length;
      const error = yield* Effect.flip(
        stack.deploy(remote({ composeFile: single.replace("v1.11", "v1.10") })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeContainersUnverifiable",
        reason: "foreign",
        withheld: "deploy",
        containerIds: [foreign.id.slice(0, 12)],
      });
      expect(fake.writes().slice(before)).toEqual([]);
      fake.containers.clear();
    }),
  );

  for (const where of ["the Dokploy server", "a remote server"] as const) {
    const declared = (change: Partial<ComposeProps> = {}) =>
      where === "a remote server" ? remote(change) : declare(change);
    test.provider(`keeps the volumes a failed first rollout may have made, on ${where}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        fake.state.crash = true;
        const error = yield* Effect.flip(stack.deploy(declared()));
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeDeploymentFailed" });
        const first = (yield* recorded(stack))!.attr;
        expect(first.volumes).toEqual([]);
        expect(first.pendingVolumes).toEqual([`${first.appName}_data`]);
        // Removed in the dashboard with its volumes kept.
        fake.rows.delete(first.composeId);
        fake.containers.clear();
        fake.state.crash = false;
        const refused = yield* Effect.flip(stack.deploy(declared({ composeFile: single })));
        expect(refused).toMatchObject({
          _tag: "Dokploy.ComposeReplacementRefused",
          reason: "gone-with-volumes",
        });
        expect(fake.count("compose.create")).toBe(1);
      }),
    );
  }

  test.provider("confirms the volumes a rollout was sent for once it succeeds", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      fake.state.crash = true;
      yield* Effect.flip(stack.deploy(remote()));
      fake.state.crash = false;
      fake.containers.clear();
      const deployed = yield* stack.deploy(remote());
      expect(deployed.volumes).toEqual([`${deployed.appName}_data`]);
      expect(deployed.pendingVolumes).toBeUndefined();
      // A file without the volume leaves Docker's volume; state keeps its name.
      const dropped = yield* stack.deploy(remote({ composeFile: single }));
      expect(dropped.volumes).toEqual([]);
      expect(dropped.pendingVolumes).toEqual([`${deployed.appName}_data`]);
      fake.containers.clear();
    }),
  );

  test.provider("refuses an unchanged plan once the server reports another node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      yield* stack.deploy(remote());
      server.nodes = ["new-node"];
      const reads = fake.count("cluster.getNodes");
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(remote()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeNodeChanged",
        recordedNodeId: NODE,
        nodeId: "new-node",
        withheld: "plan",
      });
      expect(fake.count("cluster.getNodes")).toBeGreaterThan(reads);
      expect(fake.writes().slice(before)).toEqual([]);
      server.nodes = [NODE];
      fake.containers.clear();
    }),
  );

  const single = "services:\n  web:\n    image: traefik/whoami:v1.11\n";

  test.provider("makes a gone Compose again only once its project is shown gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const first = yield* stack.deploy(remote({ composeFile: single }));
      // The row is gone, and so is its project.
      fake.rows.delete(first.composeId);
      fake.containers.clear();
      // Which project each listing asks for, and how many creates came before it.
      const listings: Array<{ appName: string | null; creates: number }> = [];
      fake.intercepts["docker.getContainersByAppNameMatch"] = (_body, url, real) => {
        listings.push({
          appName: url.searchParams.get("appName"),
          creates: fake.count("compose.create"),
        });
        return real();
      };
      const second = yield* stack.deploy(remote({ composeFile: single }));
      expect(second.composeId).not.toBe(first.composeId);
      // The old project is shown gone on the recorded node before the create.
      expect(listings).toContainEqual({ appName: first.appName, creates: 1 });
      expect(fake.asked.every((call) => call.serverId === SERVER)).toBe(true);
      fake.containers.clear();
    }),
  );

  test.provider(
    "refuses a file it cannot deploy as written before reading an existing row",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        yield* stack.deploy(remote({ composeFile: single }));
        const composeFile = file().replace("data: {}", 'data: {name: "${STORE_VOLUME}"}');
        const nodes = fake.count("cluster.getNodes");
        const rows = fake.count("compose.one");
        const writes = fake.writes().length;
        expect(yield* Effect.flip(stack.deploy(remote({ composeFile })))).toMatchObject({
          _tag: "Dokploy.ComposeFileInvalid",
          reason: "volume-name-interpolated",
        });
        expect(fake.count("cluster.getNodes")).toBe(nodes);
        expect(fake.count("compose.one")).toBe(rows);
        expect(fake.writes().length).toBe(writes);
        fake.containers.clear();
      }),
  );

  test.provider("sends nothing for a volume whose Docker name only the env would give", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const composeFile = file().replace("data: {}", 'data: {name: "${STORE_VOLUME}"}');
      const error = yield* Effect.flip(
        stack.deploy(remote({ composeFile, env: { STORE_VOLUME: "actual-store" } })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeFileInvalid",
        reason: "volume-name-interpolated",
      });
      expect(fake.asked).toEqual([]);
      expect(fake.writes()).toEqual([]);
      expect((yield* recorded(stack))?.attr).toBeUndefined();
    }),
  );

  test.provider("creates no replacement while the old project still runs on the server", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const first = yield* stack.deploy(remote({ composeFile: single }));
      // Dokploy removed the row but could not take the project down.
      fake.rows.delete(first.composeId);
      const left = fake.project(first).map((container) => container.id);
      const failed = yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.flip(stack.deploy(remote({ composeFile: single }))),
        );
        for (let second = 0; second < 60 && fiber.pollUnsafe() === undefined; second++) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 second");
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()));
      expect(failed).toMatchObject({
        _tag: "Dokploy.ComposeContainersLeft",
        survivors: left,
      });
      expect(fake.count("compose.create")).toBe(1);
      expect(fake.count("compose.deploy")).toBe(1);
      expect(fake.project(first).map((container) => container.id)).toEqual(left);
      fake.containers.clear();
    }),
  );

  test.provider("makes a retained Compose again only once its old project is shown gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      // The engine skips the old generation's delete for a retained resource.
      const retained = () => remote({ composeFile: single }).pipe(RemovalPolicy.retain());
      const first = yield* stack.deploy(retained());
      fake.rows.delete(first.composeId);
      const left = fake.project(first).map((container) => container.id);
      expect(left).toHaveLength(1);
      const failed = yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.flip(stack.deploy(retained())));
        for (let second = 0; second < 60 && fiber.pollUnsafe() === undefined; second++) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 second");
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()));
      expect(failed).toMatchObject({
        _tag: "Dokploy.ComposeContainersLeft",
        composeId: first.composeId,
        survivors: left,
        serverId: SERVER,
        nodeId: NODE,
      });
      expect(fake.count("compose.create")).toBe(1);
      expect(fake.count("compose.deploy")).toBe(1);
      expect(fake.project(first).map((container) => container.id)).toEqual(left);
      // Once the old project is gone, the replacement is made.
      fake.containers.clear();
      const second = yield* stack.deploy(retained());
      expect(second.composeId).not.toBe(first.composeId);
      fake.containers.clear();
    }),
  );

  test.provider("makes a refused remote replacement on no other server or the panel", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      fake.addServer("srv-other");
      const retained = (change: Partial<ComposeProps>) =>
        declare({ composeFile: single, ...change }).pipe(RemovalPolicy.retain());
      const first = yield* stack.deploy(retained({ serverId: SERVER }));
      fake.rows.delete(first.composeId);
      const left = fake.project(first).map((container) => container.id);
      const refused = yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.flip(stack.deploy(retained({ serverId: SERVER }))),
        );
        for (let second = 0; second < 60 && fiber.pollUnsafe() === undefined; second++) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 second");
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()));
      expect(refused).toMatchObject({ _tag: "Dokploy.ComposeContainersLeft" });
      // The retry resumes the replacement with its own props.
      for (const serverId of [undefined, "srv-other"]) {
        const error = yield* Effect.flip(stack.deploy(retained({ serverId })));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeReplacementRefused",
          composeId: first.composeId,
          reason: "server",
        });
      }
      expect(fake.count("compose.create")).toBe(1);
      expect(fake.count("compose.deploy")).toBe(1);
      expect(fake.project(first).map((container) => container.id)).toEqual(left);
      fake.containers.clear();
    }),
  );

  test.provider("plans no replacement once the server reports another node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const first = yield* stack.deploy(remote({ composeFile: single }));
      fake.rows.delete(first.composeId);
      fake.containers.clear();
      server.nodes = ["new-node"];
      const error = yield* Effect.flip(stack.deploy(remote({ composeFile: single })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeNodeChanged",
        withheld: "plan",
      });
      expect(fake.count("compose.create")).toBe(1);
      server.nodes = [NODE];
    }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing and lookup.

const hooks = providerOf<Compose>("Dokploy.Compose");

/** The delete hook of a managed destroy of `output`, with `change` applied to its arguments. */
const deleteHook = (output: ComposeAttributes, change: Record<string, unknown> = {}) =>
  Effect.flatMap(hooks, (provider) =>
    provider.delete({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      output,
      session: noteTaker().session,
      bindings: [],
      ...change,
    } as never),
  ).pipe(provide(fake));

const attributes = (change: Partial<ComposeAttributes> = {}): ComposeAttributes => ({
  composeId: "cmp1",
  appName: "web-x1y2z3",
  name: "web",
  environmentId: "e1",
  target: stamp,
  markerValue: workloadMarker(
    { stack: "test-stack", stage: "test", logicalId: "Res" },
    "created",
    "cmp1",
  ),
  services: [],
  volumes: [],
  revisions: {},
  domains: {},
  ...change,
});

describe("Compose hooks", () => {
  it.effect("lists only Compose services a stack created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = attributes();
      fake.rows.set(
        "cmp1",
        composeRow({ composeId: "cmp1", appName: "web-x1y2z3", description: created.markerValue! }),
      );
      fake.rows.set(
        "cmp2",
        composeRow({
          composeId: "cmp2",
          appName: "copy-x1y2z3",
          description: created.markerValue!,
        }),
      );
      fake.rows.set(
        "cmp3",
        composeRow({
          composeId: "cmp3",
          appName: "plain-x1y2z3",
          description: `${ENV_CANARY} notes`,
          env: `SECRET=${ENV_CANARY}`,
        }),
      );
      const refused = yield* Effect.flip(
        Effect.flatMap(hooks, (provider) => provider.list!()).pipe(provide(fake)),
      );
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* Effect.flatMap(hooks, (provider) => provider.list!()).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide(fake),
      );
      expect(listed.map((item) => item.composeId)).toEqual(["cmp1"]);
      expect(JSON.stringify(listed)).not.toContain(ENV_CANARY);
    }),
  );

  it.effect("deletes a listed Compose under nuke only while it has no domain, and says why", () =>
    Effect.gen(function* () {
      fake.reset();
      const output = attributes();
      fake.rows.set(
        "cmp1",
        composeRow({
          composeId: "cmp1",
          appName: output.appName,
          description: output.markerValue!,
        }),
      );
      fake.domains.set("d1", {
        domainId: "d1",
        composeId: "cmp1",
        serviceName: "web",
        host: "x.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none",
        uniqueConfigKey: 1,
        enabled: true,
      });
      const destroy = (attrs: ComposeAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            output: attrs,
            session: noteTaker().session,
            force: true,
            bindings: [],
          } as never),
        ).pipe(provide(fake));
      const error = yield* Effect.flip(destroy(output));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeHasDependents",
        domainIds: ["d1"],
        nuke: true,
      });
      expect(error.message).toContain("Destroy that stack with alchemy destroy");
      fake.domains.clear();
      const copied = yield* Effect.flip(destroy({ ...output, markerValue: "alchemy-owner/v1/x" }));
      expect(copied._tag).toBe("Dokploy.ComposeOwnershipChanged");
      const { notes, session } = noteTaker();
      yield* Effect.flatMap(hooks, (provider) =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          output: { ...output, volumes: ["web-x1y2z3_data"] },
          session,
          force: true,
          bindings: [],
        } as never),
      ).pipe(provide(fake));
      expect(fake.rows.size).toBe(0);
      expect(notes.join("\n")).toContain("web-x1y2z3_data");
    }),
  );

  it.effect("reads a gone Compose as gone only when a new one would lose no volume", () =>
    Effect.gen(function* () {
      fake.reset();
      const plain = props({ composeFile: "services:\n  web:\n    image: traefik/whoami:v1.11\n" });
      const read = (output: ComposeAttributes, olds: unknown) =>
        Effect.flatMap(hooks, (provider) =>
          provider.read!({ id: "Res", fqn: "Res", instanceId: "instance", olds, output } as never),
        ).pipe(provide(fake));
      // Drift repair makes a resource read as gone again, with no diff.
      expect(yield* read(attributes(), plain)).toBeUndefined();
      const recordedVolumes = yield* Effect.flip(
        read(attributes({ volumes: ["web-x1y2z3_data"] }), plain),
      );
      expect(recordedVolumes).toMatchObject({
        _tag: "Dokploy.ComposeReplacementRefused",
        reason: "gone-with-volumes",
      });
      const declaredVolumes = yield* Effect.flip(read(attributes(), props()));
      expect(declaredVolumes).toMatchObject({ reason: "gone-with-volumes" });
      // A listing that still shows it outweighs the 404.
      fake.rows.set("cmp1", composeRow({ composeId: "cmp1", appName: "web-x1y2z3" }));
      fake.intercepts["compose.one"] = () => notFound("compose.one", "Service not found");
      const unconfirmed = yield* Effect.flip(read(attributes(), plain));
      expect(unconfirmed._tag).toBe("Dokploy.AbsenceNotConfirmed");
    }),
  );

  it.effect("plans no replacement of a gone Compose whose file is not known yet", () =>
    Effect.gen(function* () {
      fake.reset();
      const unresolved = props({ composeFile: Effect.succeed("services: {}") as never });
      const error = yield* Effect.flip(
        Effect.flatMap(hooks, (provider) =>
          provider.diff!(diffArgs(attributes(), unresolved) as never),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeReplacementRefused",
        reason: "gone-file-unknown",
      });
    }),
  );

  it.effect("plans a gone Compose again when only props other than its file are unresolved", () =>
    Effect.gen(function* () {
      fake.reset();
      const pending = props({
        composeFile: "services:\n  web:\n    image: traefik/whoami:v1.11\n",
        env: { TOKEN: Effect.succeed("x") as never },
      });
      const result = yield* Effect.exit(
        Effect.flatMap(hooks, (provider) =>
          provider.diff!(diffArgs(attributes(), pending) as never),
        ).pipe(provide(fake)),
      );
      expect(result._tag).toBe("Success");
    }),
  );

  it.effect("fails a destroy whose containers outlive the row, also once the row is gone", () =>
    Effect.gen(function* () {
      fake.reset();
      const marked = attributes();
      const row = composeRow({
        composeId: "cmp1",
        appName: marked.appName,
        description: marked.markerValue!,
        composeFile: `services:\n  web:\n    image: traefik/whoami:v1.11\n    labels:\n      run.alchemy.owner: "${marked.markerValue}"\n`,
      });
      fake.rows.set("cmp1", row);
      fake.up(row, "t");
      const [container] = fake.project(row);
      const output = { ...marked, containers: { web: [container!.id] } };
      const destroy = Effect.flatMap(hooks, (provider) =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          output,
          session: noteTaker().session,
          bindings: [],
        } as never),
      ).pipe(provide(fake));
      const failed = Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.flip(destroy));
        yield* TestClock.adjust("31 seconds");
        return (yield* Fiber.join(fiber)) as any;
      });
      // Dokploy deletes the row and swallows a failed `docker compose down`.
      once("compose.delete", () => {
        fake.rows.delete("cmp1");
        return ok(row);
      });
      const short = container!.id.slice(0, 12);
      const left = yield* failed;
      expect(left).toMatchObject({
        _tag: "Dokploy.ComposeContainersLeft",
        appName: marked.appName,
        survivors: [container!.id],
        ambiguous: [],
      });
      // Only a container shown to be this Compose's is to be removed.
      expect(left.message).toContain(`docker rm -f ${container!.id}`);
      // The row is gone; a container out of the project is still found by
      // its recorded id, but it is not shown to be this Compose's.
      container!.name = "renamed";
      container!.labels["com.docker.compose.project"] = "other";
      const moved = yield* failed;
      expect(moved).toMatchObject({ survivors: [], ambiguous: [short] });
      expect(moved.message).not.toContain("docker rm");
      expect(moved.message).toContain("do not remove them");
      fake.containers.clear();
      fake.state.dockerFails = true;
      expect(yield* failed).toMatchObject({
        _tag: "Dokploy.ComposeContainersLeft",
        survivors: [],
        ambiguous: [],
      });
      fake.state.dockerFails = false;
      yield* destroy;
    }),
  );

  it.effect(
    "gives up on a deleted Compose's containers 30 seconds on, however slow each read",
    () =>
      Effect.gen(function* () {
        fake.reset();
        const output = attributes();
        const row = composeRow({
          composeId: output.composeId,
          appName: output.appName,
          description: output.markerValue!,
          composeFile: `services:\n  web:\n    image: traefik/whoami:v1.11\n    labels:\n      run.alchemy.owner: "${output.markerValue}"\n`,
        });
        fake.rows.set(output.composeId, row);
        fake.up(row, "t");
        const [container] = fake.project(row);
        // Dokploy deletes the row and leaves the project up.
        once("compose.delete", () => {
          fake.rows.delete(output.composeId);
          return ok(row);
        });
        // Every container listing takes 12 seconds.
        let listings = 0;
        fake.intercepts["docker.getContainersByAppNameMatch"] = (_body, _url, real) => {
          listings++;
          return { ...real(), delay: "12 seconds" };
        };
        const fiber = yield* Effect.forkChild(Effect.flip(deleteHook(output)));
        // The inventory before the delete reads the project's listing, then
        // the listing of every container.
        yield* TestClock.adjust("12 seconds");
        expect(listings).toBe(2);
        yield* TestClock.adjust("12 seconds");
        yield* TestClock.adjust("29 seconds");
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        expect(fiber.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(fiber)).toMatchObject({
          _tag: "Dokploy.ComposeContainersLeft",
          survivors: [container!.id],
        });
        // After the delete: one read of both listings, then one of the project's cut short.
        expect(listings).toBe(5);
      }),
  );

  it.effect("finds a container left by a delete by its project label when the filter fails", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const output = attributes({ serverId: SERVER, nodeId: NODE });
      const row = composeRow({
        composeId: output.composeId,
        appName: output.appName,
        description: output.markerValue!,
        serverId: SERVER,
        composeFile: `services:\n  web:\n    image: traefik/whoami:v1.11\n    labels:\n      run.alchemy.owner: "${output.markerValue}"\n`,
      });
      fake.rows.set(output.composeId, row);
      fake.up(row, "t");
      const [container] = fake.project(row);
      // A container of the project with a name of its own, which state does not record.
      container!.name = "debug";
      // Dokploy deletes the row and leaves the project up; from then on
      // the project's filter fails, and Dokploy answers no container.
      once("compose.delete", () => {
        fake.rows.delete(output.composeId);
        fake.intercepts["docker.getContainersByAppNameMatch"] = (_body, url, real) =>
          url.searchParams.get("appName") === "." ? real() : ok([]);
        return ok(row);
      });
      const fiber = yield* Effect.forkChild(Effect.flip(deleteHook(output)));
      yield* TestClock.adjust("31 seconds");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        _tag: "Dokploy.ComposeContainersLeft",
        survivors: [container!.id],
        ambiguous: [],
      });
    }),
  );

  it.effect("looks a Compose up without its env or file", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "cmp1",
        composeRow({
          composeId: "cmp1",
          appName: "web-x1y2z3",
          env: `SECRET=${ENV_CANARY}`,
          composeFile: `services: {x: {image: ${FILE_CANARY}}}`,
        }),
      );
      const found = yield* Effect.flatMap(hooks, (provider) =>
        provider.lookup!({ composeId: "cmp1" }),
      ).pipe(provide(fake));
      expect(found).toMatchObject({ composeId: "cmp1", appName: "web-x1y2z3" });
      const text = JSON.stringify(found);
      expect(text).not.toContain(ENV_CANARY);
      expect(text).not.toContain(FILE_CANARY);
    }),
  );
});

// The create intent, recovery after a lost answer and the proofs after a
// delete, through the hooks with the engine's rows given.

const remoteProps = props({
  serverId: SERVER,
  composeFile: "services:\n  web:\n    image: traefik/whoami:v1.11\n",
});

/** The engine's row of `Res` with `status`, `attr` and the create intent, if any. */
const engineRow = (status: string, attr?: ComposeAttributes, createIntent?: object) => ({
  Res: {
    status,
    fqn: "Res",
    logicalId: "Res",
    instanceId: "instance",
    namespace: undefined,
    resourceType: "Dokploy.Compose",
    props: remoteProps,
    attr,
    providerVersion: 0,
    bindings: [],
    downstream: [],
    ...(createIntent === undefined ? {} : { createIntent }),
  },
});

const reconcileHook = (
  rows: Record<string, unknown>,
  output?: ComposeAttributes,
  news: ComposeProps = remoteProps,
) =>
  Effect.flatMap(hooks, (provider) =>
    provider.reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      news,
      olds: output === undefined ? undefined : news,
      output,
      session: noteTaker().session,
      bindings: [],
    } as never),
  ).pipe(provide(fake, rows));

const readHook = (rows: Record<string, unknown>) =>
  Effect.flatMap(hooks, (provider) =>
    provider.read!({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      olds: remoteProps,
      output: undefined,
    } as never),
  ).pipe(provide(fake, rows));

describe("Compose on a remote server, through the hooks", () => {
  it.effect(
    "warns that a deploy already running can still start a Compose whose row was gone",
    () =>
      Effect.gen(function* () {
        for (const where of ["remote", "panel"] as const) {
          fake.reset();
          fake.addServer(SERVER);
          const output = attributes(where === "remote" ? { serverId: SERVER, nodeId: NODE } : {});
          // Deleted in the dashboard while a deploy of it runs. Dokploy lists
          // no job of a Compose whose row is gone, so destroy cannot see it.
          fake.queue.push({
            id: "running-job",
            composeId: output.composeId,
            title: "active deploy",
            description: "",
            state: "active",
          });
          const { logger, logged } = recordingLogger();
          yield* deleteHook(output).pipe(Effect.provide(Logger.layer([logger])));
          const warned = logged.filter((line) => line.includes("level=WARN"));
          expect(warned).toHaveLength(1);
          expect(warned[0]).toContain(output.composeId);
          expect(warned[0]).toContain(output.appName);
          expect(warned[0]).toContain(
            where === "remote" ? `server ${SERVER}, Swarm node ${NODE}` : "the Dokploy server",
          );
          expect(fake.count("compose.delete")).toBe(0);
        }
      }),
  );

  it.effect("creates no replacement while an earlier generation ran on another node", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const rows: Record<string, any> = engineRow("replacing");
      // The newest earlier generation's project is gone; the one before
      // it ran on a node the server no longer reports.
      rows.Res.old = {
        status: "replaced",
        attr: attributes({
          composeId: "old2",
          appName: "web-old222",
          serverId: SERVER,
          nodeId: NODE,
        }),
        old: {
          status: "created",
          attr: attributes({
            composeId: "old1",
            appName: "web-old111",
            serverId: SERVER,
            nodeId: "node-gone",
          }),
        },
      };
      const error = yield* Effect.flip(reconcileHook(rows));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeNodeChanged",
        composeId: "old1",
        recordedNodeId: "node-gone",
        nodeId: NODE,
        withheld: "create",
      });
      expect(fake.count("compose.create")).toBe(0);
    }),
  );

  it.effect(
    "finds an interrupted create by its generated name after a rename in the dashboard",
    () =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        const rows: Record<string, any> = engineRow("creating");
        once("compose.create", (_body, _url, real) => {
          real();
          return notFound("compose.create", "unavailable");
        });
        yield* Effect.flip(reconcileHook(rows));
        expect(rows.Res).toMatchObject({ createIntent: { serverId: SERVER, nodeId: NODE } });
        const row = fake.rows.get("cmp1")!;
        row.name = "renamed-in-dashboard";
        expect(yield* readHook(structuredClone(rows))).toMatchObject({
          composeId: "cmp1",
          serverId: SERVER,
          nodeId: NODE,
        });
        // Another description under the generated name is refused, not read as absent.
        row.description = "someone else's";
        expect(yield* Effect.flip(readHook(structuredClone(rows)))).toMatchObject({
          _tag: "Dokploy.ComposeOwnershipChanged",
          composeId: "cmp1",
          reason: "description",
        });
        expect(rows.Res.createIntent).toEqual({ serverId: SERVER, nodeId: NODE });
        expect(fake.rows.has("cmp1")).toBe(true);
      }),
  );

  it.effect(
    "reads the recorded node for drift on a server, and nothing of Docker on the panel",
    () =>
      Effect.gen(function* () {
        fake.reset();
        const server = fake.addServer(SERVER);
        const read = (output: ComposeAttributes) =>
          Effect.flatMap(hooks, (provider) =>
            provider.read!({
              id: "Res",
              fqn: "Res",
              instanceId: "instance",
              olds: remoteProps,
              output,
            } as never),
          ).pipe(provide(fake));
        const output = attributes({ serverId: SERVER, nodeId: NODE });
        fake.rows.set(
          "cmp1",
          composeRow({ composeId: "cmp1", appName: output.appName, serverId: SERVER }),
        );
        expect(yield* read(output)).toMatchObject({ composeId: "cmp1", nodeId: NODE });
        server.nodes = ["new-node"];
        expect(yield* Effect.flip(read(output))).toMatchObject({
          _tag: "Dokploy.ComposeNodeChanged",
          withheld: "plan",
        });
        // A Compose on the Dokploy server reads no node and no Docker.
        fake.rows.set("cmp1", composeRow({ composeId: "cmp1", appName: output.appName }));
        fake.asked.length = 0;
        const serverReads = fake.count("server.one");
        expect(yield* read(attributes())).toMatchObject({ composeId: "cmp1" });
        expect(fake.asked).toEqual([]);
        expect(fake.count("server.one")).toBe(serverReads);
      }),
  );

  it.live("recovers a create whose answer was lost, on the server and node it recorded first", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const rows: Record<string, any> = engineRow("creating");
      let intent: unknown;
      once("compose.create", (body, url, real) => {
        intent = structuredClone(rows.Res.createIntent);
        return appliedThenLost(body, url, real);
      });
      const result = yield* reconcileHook(rows);
      expect(intent).toEqual({ serverId: SERVER, nodeId: NODE });
      expect(result).toMatchObject({ composeId: "cmp1", serverId: SERVER, nodeId: NODE });
      expect(fake.count("compose.create")).toBe(1);
      expect(elsewhere()).toEqual([]);
    }),
  );

  it.effect("recovers an interrupted create only where state recorded it was sent", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      once("compose.create", (_body, _url, real) => {
        real();
        return notFound("compose.create", "unavailable");
      });
      yield* Effect.flip(reconcileHook(engineRow("creating")));
      expect(fake.rows.get("cmp1")).toMatchObject({ serverId: SERVER });
      for (const rows of [{}, engineRow("creating")]) {
        const error = yield* Effect.flip(readHook(rows));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeCreateUnrecorded",
          composeId: "cmp1",
          serverId: SERVER,
        });
      }
      const refused = yield* Effect.flip(reconcileHook(engineRow("creating")));
      expect(refused).toMatchObject({ _tag: "Dokploy.ComposeCreateUnrecorded" });
      const other = yield* Effect.flip(
        readHook(engineRow("creating", undefined, { serverId: "srv-2", nodeId: NODE })),
      );
      expect(other).toMatchObject({
        _tag: "Dokploy.ComposeNotOnServer",
        serverId: "srv-2",
        live: SERVER,
      });
      const found = yield* readHook(
        engineRow("creating", undefined, { serverId: SERVER, nodeId: NODE }),
      );
      expect(found).toMatchObject({ composeId: "cmp1", serverId: SERVER, nodeId: NODE });
      expect(fake.writes()).toEqual(["compose.create"]);
    }),
  );

  it.effect("creates nothing on a server where state cannot record the create first", () =>
    Effect.gen(function* () {
      const settled = engineRow(
        "created",
        attributes({ composeId: "cmp9", serverId: SERVER, nodeId: NODE }),
      );
      fake.reset();
      fake.addServer(SERVER, { nodes: ["node-other"] });
      const moved = yield* Effect.flip(reconcileHook(settled));
      expect(moved).toMatchObject({
        _tag: "Dokploy.ComposeNodeChanged",
        composeId: "cmp9",
        serverId: SERVER,
        recordedNodeId: NODE,
        nodeId: "node-other",
      });
      expect(moved.message).toContain("ordinary deploy");
      fake.servers.get(SERVER)!.nodes = [NODE];
      for (const rows of [settled, {}]) {
        const error = yield* Effect.flip(reconcileHook(rows));
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeRepairNeedsDeploy", serverId: SERVER });
      }
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect(
    "keeps state while a delete Dokploy could not take down on the server leaves its containers",
    () =>
      Effect.gen(function* () {
        fake.reset();
        const server = fake.addServer(SERVER);
        const marked = attributes({
          serverId: SERVER,
          nodeId: NODE,
          volumes: ["web-x1y2z3_data"],
        });
        const row = composeRow({
          composeId: "cmp1",
          appName: marked.appName,
          description: marked.markerValue!,
          serverId: SERVER,
          composeFile: `services:\n  web:\n    image: traefik/whoami:v1.11\n    labels:\n      run.alchemy.owner: "${marked.markerValue}"\n`,
        });
        fake.rows.set("cmp1", row);
        fake.up(row, "t");
        const [container] = fake.project(row);
        const output = { ...marked, containers: { web: [container!.id] } };
        const { notes, session } = noteTaker();
        const destroy = Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            output,
            session,
            bindings: [],
          } as never),
        ).pipe(provide(fake));
        const failed = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.flip(destroy));
          yield* TestClock.adjust("31 seconds");
          return (yield* Fiber.join(fiber)) as any;
        });
        // Dokploy cannot reach the server for the delete: the row goes, the project stays.
        once("compose.delete", (_body, _url, real) => {
          server.up = false;
          return real();
        });
        const unproven = yield* failed;
        expect(unproven).toMatchObject({
          _tag: "Dokploy.ComposeContainersLeft",
          survivors: [],
          ambiguous: [],
          serverId: SERVER,
          nodeId: NODE,
        });
        expect(unproven.message).toContain(`on server ${SERVER}`);
        expect(unproven.message).toContain(NODE);
        expect(fake.rows.size).toBe(0);
        expect(notes.join("\n")).toContain(`on server ${SERVER}: web-x1y2z3_data`);
        // Once the row is gone, the next destroy reads the recorded node.
        server.up = true;
        expect(yield* failed).toMatchObject({ survivors: [container!.id], ambiguous: [] });
        fake.containers.clear();
        // An empty listing from another machine at the address shows nothing.
        server.nodes = ["node-other"];
        expect(yield* failed).toMatchObject({ survivors: [], ambiguous: [], serverId: SERVER });
        server.nodes = [NODE];
        yield* destroy;
        expect(fake.writes().filter((call) => call === "compose.delete")).toHaveLength(1);
        expect(elsewhere()).toEqual([]);
      }),
  );

  it.live("records no Compose whose create answered with a row on another server", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      once("compose.create", (_body, _url, real) => {
        const reply = real();
        fake.rows.get("cmp1")!.serverId = "srv-2";
        return reply;
      });
      const rows: Record<string, any> = engineRow("creating");
      const error = yield* Effect.flip(reconcileHook(rows));
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeNotOnServer", live: "srv-2" });
      expect(rows.Res.attr).toBeUndefined();
      expect(fake.writes()).toEqual(["compose.create"]);
    }),
  );

  it.effect("plans no move to or from a server, and no replacement of one moved by Dokploy", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const plan = (output: ComposeAttributes, news: ComposeProps) =>
        Effect.flatMap(hooks, (provider) => provider.diff!(diffArgs(output, news) as never)).pipe(
          provide(fake),
        );
      const local = attributes();
      const onServer = attributes({ serverId: SERVER, nodeId: NODE });
      for (const [output, news] of [
        [local, remoteProps],
        [onServer, props()],
        [onServer, props({ ...remoteProps, serverId: Effect.succeed(SERVER) as never })],
      ] as const) {
        const error = yield* Effect.flip(plan(output, news));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeReplacementRefused",
          reason: "server",
        });
      }
      fake.rows.set(
        "cmp1",
        composeRow({ composeId: "cmp1", appName: onServer.appName, serverId: "srv-2" }),
      );
      const moved = yield* Effect.flip(plan(onServer, remoteProps));
      expect(moved).toMatchObject({ _tag: "Dokploy.ComposeNotOnServer", live: "srv-2" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.live("refuses a move to or from a server before anything is read", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const local = attributes();
      const onServer = attributes({ serverId: SERVER, nodeId: NODE });
      for (const [output, news] of [
        [local, remoteProps],
        [onServer, props()],
        [onServer, props({ ...remoteProps, serverId: "srv-2" })],
      ] as const) {
        const error = yield* Effect.flip(reconcileHook({}, output, news));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeReplacementRefused",
          reason: "server",
        });
      }
      expect(fake.sent.filter((call) => call.procedure.startsWith("compose."))).toEqual([]);
    }),
  );

  it.live("writes nothing to a Compose moved to another server, also mid-deploy", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      fake.addServer("srv-2");
      const output = attributes({ serverId: SERVER, nodeId: NODE, rolloutPending: true });
      const row = composeRow({
        composeId: "cmp1",
        appName: output.appName,
        description: output.markerValue!,
        serverId: "srv-2",
      });
      fake.rows.set("cmp1", row);
      const moved = yield* Effect.flip(reconcileHook({}, output));
      expect(moved).toMatchObject({ _tag: "Dokploy.ComposeNotOnServer", live: "srv-2" });
      // Moved after the checks, before the first write.
      row.serverId = SERVER;
      once("docker.getContainersByAppNameMatch", (_body, _url, real) => {
        row.serverId = "srv-2";
        return real();
      });
      const midway = yield* Effect.flip(reconcileHook({}, output));
      expect(midway).toMatchObject({ _tag: "Dokploy.ComposeNotOnServer", live: "srv-2" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect("lists and looks up a Compose with its server, and nuke leaves it there", () =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const created = attributes();
      fake.rows.set(
        "cmp1",
        composeRow({
          composeId: "cmp1",
          appName: created.appName,
          description: created.markerValue!,
          serverId: SERVER,
        }),
      );
      const nuking = Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
      );
      const [listed] = yield* Effect.flatMap(hooks, (provider) => provider.list!()).pipe(
        nuking,
        provide(fake),
      );
      expect(listed).toMatchObject({ composeId: "cmp1", serverId: SERVER });
      const found = yield* Effect.flatMap(hooks, (provider) =>
        provider.lookup!({ composeId: "cmp1" }),
      ).pipe(provide(fake));
      expect(found).toMatchObject({ composeId: "cmp1", serverId: SERVER });
      // Nuke has no node recorded for it, and the delete would also remove
      // the directory of its name on the Dokploy server.
      const error = yield* Effect.flip(deleteHook(listed, { force: true }));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeNukeRemoteRefused",
        composeId: "cmp1",
        serverId: SERVER,
        appName: created.appName,
      });
      expect(error.message).toContain(`/etc/dokploy/compose/${created.appName}`);
      expect(fake.writes()).toEqual([]);
      expect(fake.rows.size).toBe(1);
      // Also once the server reports another node than when nuke listed it.
      server.nodes = ["node-other"];
      expect(yield* Effect.flip(deleteHook(listed, { force: true }))).toMatchObject({
        _tag: "Dokploy.ComposeNukeRemoteRefused",
      });
      expect(fake.count("compose.delete")).toBe(0);
    }),
  );

  it.effect(
    "sends no delete for a Compose transferred to another server while destroy read it",
    () =>
      Effect.gen(function* () {
        fake.reset();
        fake.addServer(SERVER);
        fake.addServer("srv-2");
        const output = attributes({ serverId: SERVER, nodeId: NODE });
        const row = composeRow({
          composeId: output.composeId,
          appName: output.appName,
          description: output.markerValue!,
          serverId: SERVER,
          composeFile: "services:\n  web:\n    image: nginx\n",
        });
        fake.rows.set(output.composeId, row);
        fake.up(row, "before");
        // The transfer completes after the dependents are read and before the
        // containers are: they are gone from the recorded server.
        once("schedule.list", (_body, _url, real) => {
          fake.containers.clear();
          row.serverId = "srv-2";
          fake.up(row, "transfer");
          return real();
        });
        const error = yield* Effect.flip(deleteHook(output));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeNotOnServer",
          serverId: SERVER,
          live: "srv-2",
        });
        expect(fake.count("compose.delete")).toBe(0);
        expect(fake.containers.size).toBe(1);
      }),
  );

  for (const where of ["the Dokploy server", "a remote server"] as const) {
    it.effect(
      `sends no delete once a dependent appears while destroy reads the containers, on ${where}`,
      () =>
        Effect.gen(function* () {
          const placed = where === "a remote server" ? { serverId: SERVER } : {};
          for (const appear of ["backup", "schedule"] as const) {
            fake.reset();
            fake.addServer(SERVER);
            const output = attributes(
              where === "a remote server" ? { serverId: SERVER, nodeId: NODE } : {},
            );
            const row = composeRow({
              composeId: output.composeId,
              appName: output.appName,
              description: output.markerValue!,
              ...placed,
            });
            fake.rows.set(row.composeId, row);
            // Made in the dashboard while the containers are read.
            once("docker.getContainersByAppNameMatch", (_body, _url, real) => {
              if (appear === "backup") row.backups.push("new-backup");
              else fake.dependents.schedules.set(row.composeId, ["new-schedule"]);
              return real();
            });
            const error = yield* Effect.flip(deleteHook(output));
            expect(error).toMatchObject(
              appear === "backup"
                ? { _tag: "Dokploy.ComposeHasDependents", backupIds: ["new-backup"] }
                : { _tag: "Dokploy.ComposeHasDependents", scheduleIds: ["new-schedule"] },
            );
            expect(fake.count("compose.delete")).toBe(0);
            expect(fake.rows.has(row.composeId)).toBe(true);
          }
        }),
    );
  }

  it.effect("sends no delete once the file changes while destroy reads the containers", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const output = attributes({ serverId: SERVER, nodeId: NODE });
      const row = composeRow({
        composeId: output.composeId,
        appName: output.appName,
        description: output.markerValue!,
        serverId: SERVER,
        composeFile: "services:\n  web:\n    image: nginx\n",
      });
      fake.rows.set(output.composeId, row);
      once("docker.getContainersByAppNameMatch", (_body, _url, real) => {
        row.composeFile = "services:\n  web:\n    image: nginx\n    volumes:\n      - /srv:/srv\n";
        return real();
      });
      expect(yield* Effect.flip(deleteHook(output))).toMatchObject({
        _tag: "Dokploy.ComposeProjectFilesAtRisk",
        reason: "changed",
        withheld: "delete",
      });
      expect(fake.count("compose.delete")).toBe(0);
    }),
  );

  it.live("writes no env once the Compose moved to another environment after a write", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const output = attributes({ serverId: SERVER, nodeId: NODE, rolloutPending: true });
      const row = composeRow({
        composeId: output.composeId,
        appName: output.appName,
        description: output.markerValue!,
        serverId: SERVER,
      });
      fake.rows.set(row.composeId, row);
      once("compose.update", (_body, _url, real) => {
        const answer = real();
        row.environmentId = "e2";
        return answer;
      });
      const error = yield* Effect.flip(
        reconcileHook({}, output, { ...remoteProps, env: { COLOR: "blue" } }),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeOwnershipChanged",
        reason: "environment",
      });
      expect(fake.count("compose.saveEnvironment")).toBe(0);
      expect(row.env ?? "").not.toContain("blue");
    }),
  );

  it.live("writes nothing more once the server reports another node after a write", () =>
    Effect.gen(function* () {
      fake.reset();
      const server = fake.addServer(SERVER);
      const output = attributes({ serverId: SERVER, nodeId: NODE, rolloutPending: true });
      const row = composeRow({
        composeId: output.composeId,
        appName: output.appName,
        description: output.markerValue!,
        serverId: SERVER,
      });
      fake.rows.set(row.composeId, row);
      once("compose.update", (_body, _url, real) => {
        const answer = real();
        server.nodes = ["new-node"];
        return answer;
      });
      const error = yield* Effect.flip(
        reconcileHook({}, output, { ...remoteProps, env: { COLOR: "blue" } }),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.count("compose.saveEnvironment")).toBe(0);
      expect(fake.count("compose.deploy")).toBe(0);
    }),
  );

  it.live("writes no domain once the row stops being one this provider supports", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const output = attributes({ serverId: SERVER, nodeId: NODE, rolloutPending: true });
      const row = composeRow({
        composeId: output.composeId,
        appName: output.appName,
        description: output.markerValue!,
        serverId: SERVER,
      });
      fake.rows.set(row.composeId, row);
      once("compose.update", (_body, _url, real) => {
        const answer = real();
        row.command = "up -d --build";
        return answer;
      });
      const error = yield* Effect.flip(
        reconcileHook({}, output, {
          ...remoteProps,
          domains: { main: { service: "web", host: "web.example.com", port: 80 } },
        }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeUnsupported", field: "command" });
      expect(fake.count("domain.create")).toBe(0);
    }),
  );

  it.effect("refuses to delete a Compose on a server that takes its file from Git", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addServer(SERVER);
      const output = attributes({ serverId: SERVER, nodeId: NODE });
      fake.rows.set(
        output.composeId,
        composeRow({
          composeId: output.composeId,
          appName: output.appName,
          description: output.markerValue!,
          serverId: SERVER,
          sourceType: "git",
          composeFile: "services:\n  web:\n    image: nginx\n",
        }),
      );
      expect(yield* Effect.flip(deleteHook(output))).toMatchObject({
        _tag: "Dokploy.ComposeUnsupported",
        field: "sourceType",
      });
      expect(fake.count("compose.delete")).toBe(0);
    }),
  );
});
