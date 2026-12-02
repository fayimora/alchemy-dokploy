import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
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

  for (const [field, change] of [
    ["serverId", { serverId: "srv1" }],
    ["command", { command: "up -d" }],
    ["sourceType", { sourceType: "github" }],
    ["randomize", { randomize: true }],
    ["serviceNetworks", { serviceNetworks: [{ serviceName: "web" }] }],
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
      { _tag: "Dokploy.ComposeUnsupported", field: "serverId" },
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

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing and lookup.

const hooks = providerOf<Compose>("Dokploy.Compose");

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
      expect(yield* failed).toMatchObject({
        _tag: "Dokploy.ComposeContainersLeft",
        appName: marked.appName,
        containerIds: [short],
      });
      // The row is gone; a survivor out of the project is still found by its recorded id.
      container!.name = "renamed";
      container!.labels["com.docker.compose.project"] = "other";
      expect(yield* failed).toMatchObject({ containerIds: [short] });
      fake.containers.clear();
      fake.state.dockerFails = true;
      expect(yield* failed).toMatchObject({
        _tag: "Dokploy.ComposeContainersLeft",
        containerIds: [],
      });
      fake.state.dockerFails = false;
      yield* destroy;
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
