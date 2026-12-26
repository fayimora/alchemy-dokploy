import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { framed } from "alchemy/CapabilityGraph";
import * as Drift from "alchemy/Drift";
import * as Nuke from "alchemy/Nuke";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { ref } from "alchemy/Ref";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import {
  Cause,
  Clock,
  Config,
  ConfigProvider,
  Context,
  Effect,
  Fiber,
  Layer,
  Redacted,
} from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { Domain, DomainProvider } from "../src/Domain.ts";
import { Environment, EnvironmentProvider } from "../src/Environment.ts";
import { Target } from "../src/internal/Target.ts";
import { MARKER_LABEL, serviceMarker, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import {
  Service,
  ServiceDeclarationUnsupported,
  ServiceResource,
  type ServiceProps,
} from "../src/Service.ts";
import {
  ServicePlanBuildLive,
  ServiceProvider,
  ServiceRolloutReads,
} from "../src/ServiceProvider.ts";
import { lost, type Intercept } from "./fakeDatabase.ts";
import { serviceBody } from "./fakeDocker.ts";
import { refusal } from "./fakeDokploy.ts";
import { blankRow, fakeService, NODE, SERVER } from "./fakeService.ts";
import { inPlan, provide, providerOf, stamp } from "./providerHarness.ts";

// The Service provider driven by the Alchemy engine, against a fake
// Dokploy that keeps application rows and domains, and a rollout whose
// upload builds at once. A deploy runs under a test clock that moves one
// second per turn of the event loop, so the settle window passes quickly.

// Every plan and deploy bundles the fixture, which a busy machine makes slow.
vi.setConfig({ testTimeout: 60_000 });

const fake = fakeService();

// Built afresh for each deploy, as each CLI run builds it: the target and
// the version it reads are never kept from one deploy to the next.
const providers = Layer.fresh(
  Layer.effect(Providers, Provider.collection([ServiceResource, Domain, Environment])).pipe(
    Layer.provide(Layer.mergeAll(ServiceProvider(), DomainProvider(), EnvironmentProvider())),
    Layer.merge(ServicePlanBuildLive),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
    Layer.provideMerge(Layer.succeed(ServiceRolloutReads, fake.readsOn)),
    Layer.provide(NodeServices.layer),
  ),
);

const { test } = Test.make({ providers: providers as never });

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures/runtime-service");
const MAIN = join(fixtures, "main.ts");

/** Write the version the fixture serves; a new one changes its bundle. */
const setVersion = (version: string) =>
  writeFileSync(
    join(fixtures, "version.ts"),
    `export const version = ${JSON.stringify(version)};\n`,
  );

/** The `Api` Service, with `props` over the fixture's. */
const declare = (props: Partial<ServiceProps> = {}) => {
  class Api extends Service<Api>()(
    "Api",
    { environmentId: "e1", main: MAIN, ...props },
    Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) }),
  ) {}
  return Api;
};

/** `Api` and a Domain that routes a host to it. */
const withDomain = (props: Partial<ServiceProps> = {}) =>
  Effect.gen(function* () {
    const api = yield* declare(props);
    yield* Domain("Route", {
      applicationId: api.applicationId,
      host: "api.example.invalid",
      port: api.port,
    });
    return api;
  });

/** The test clock's time when the last `timed` effect ended, so time only moves forward. */
let clockAt = 0;

/** Run `effect` under a test clock that moves one second per turn of the event loop. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(clockAt);
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.adjust("1 second");
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    }
    clockAt = yield* Clock.currentTimeMillis;
    return yield* Effect.flatten(Fiber.join(fiber));
  }).pipe(Effect.provide(TestClock.layer()));

const deploy = <A, E, R>(stack: ScratchStack, effect: Effect.Effect<A, E, R>) =>
  timed(stack.deploy(effect));

/** The planned action of `Api`. */
const actionOf = <A, E, R>(stack: ScratchStack, effect: Effect.Effect<A, E, R>) =>
  Effect.map(timed(stack.plan(effect)), (plan: any) => plan.resources.Api?.action as string);

/** The error the delete of `Api` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(timed(stack.destroy())),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

type Row = { readonly status: string; readonly attr: any; readonly props: any };

/** The state row of `Api`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Api" })) as unknown as
      | Row
      | undefined;
  });

const ownerOf = (stack: ScratchStack) => ({
  stack: stack.name,
  stage: stack.stage,
  logicalId: "Api",
});

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/**
 * Run `deploy` with the answer of its create lost, and every lookup of the
 * environment's applications after it.
 */
const createLost = <A, E, R>(deploy: Effect.Effect<A, E, R>) =>
  Effect.ensuring(
    Effect.suspend(() => {
      once("application.create", (_body, _url, real) => {
        real();
        fake.intercepts["project.one"] = () => lost;
        return lost;
      });
      return deploy;
    }),
    Effect.sync(() => void delete fake.intercepts["project.one"]),
  );

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** Writes and uploads since `count` of them. */
const writesSince = (count: number) => fake.writes().slice(count);

/** Drift detection or repair of `stack`, as `alchemy drift` runs it, with this file's providers. */
const drift = (run: typeof Drift.detect, stack: ScratchStack) =>
  timed(
    run({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(providers),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
    ),
  ) as Effect.Effect<Drift.DriftResult, any>;

/** The row of `app1` with its env as the dashboard saves it, without a deploy. */
const saveEnv = (change: (env: string) => string) => {
  const row = fake.rows.get("app1")!;
  row.env = change(row.env);
};

const fresh = () => {
  fake.reset();
  setVersion("a");
};

describe("Service create, update and destroy", () => {
  test.provider("creates, marks, configures and uploads once, then proves it", (stack) =>
    Effect.gen(function* () {
      fresh();
      const api = yield* deploy(stack, declare());
      expect(fake.writes()).toEqual([
        "application.create",
        "application.update",
        "application.update",
        "upload",
      ]);
      const row = fake.rows.get("app1")!;
      expect(row.labelsSwarm).toEqual({
        [MARKER_LABEL]: serviceMarker(ownerOf(stack), "app1"),
      });
      expect(row).toMatchObject({
        buildType: "dockerfile",
        dockerfile: "Dockerfile",
        createEnvFile: false,
        autoDeploy: false,
      });
      expect(row.env).toContain("PORT='3000'");
      expect(row.env).toContain("ALCHEMY_PHASE='runtime'");
      expect(api).toMatchObject({
        applicationId: "app1",
        appName: row.appName,
        environmentId: "e1",
        port: 3000,
        bundleHash: fake.uploads[0]!.bundle,
        serviceId: "svc-app1",
      });
      const before = fake.writes().length;
      yield* timed(stack.destroy());
      expect(writesSince(before)).toEqual(["application.delete"]);
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider("sends nothing on a deploy with nothing to roll out", (stack) =>
    Effect.gen(function* () {
      fresh();
      const first = yield* deploy(stack, declare());
      expect(yield* actionOf(stack, declare())).toBe("noop");
      const before = fake.writes().length;
      const again = yield* deploy(stack, declare());
      expect(writesSince(before)).toEqual([]);
      expect(again).toEqual(first);
    }),
  );

  test.provider("plans an update for a code-only change, and uploads it once", (stack) =>
    Effect.gen(function* () {
      fresh();
      const first = yield* deploy(stack, declare());
      setVersion("b");
      expect(yield* actionOf(stack, declare())).toBe("update");
      const before = fake.writes().length;
      const changed = yield* deploy(stack, declare());
      expect(writesSince(before)).toEqual(["upload"]);
      expect(changed.bundleHash).not.toBe(first.bundleHash);
      expect(changed.bundleHash).toBe(fake.running.get("app1")!.bundle);
      expect(changed.applicationId).toBe("app1");
    }),
  );

  test.provider("restarts nothing for a new main that builds the same bytes", (stack) =>
    Effect.gen(function* () {
      fresh();
      const first = yield* deploy(stack, declare());
      const task = fake.running.get("app1")!.task;
      const moved = declare({ main: pathToFileURL(MAIN).href });
      expect(yield* actionOf(stack, moved)).toBe("update");
      const before = fake.writes().length;
      const again = yield* deploy(stack, moved);
      expect(writesSince(before)).toEqual([]);
      expect(again.bundleHash).toBe(first.bundleHash);
      expect(fake.running.get("app1")!.task).toBe(task);
    }),
  );

  test.provider("uploads again for a changed env or port", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      const before = fake.writes().length;
      yield* deploy(stack, declare({ env: { GREETING: "hello" }, port: 8080 }));
      expect(writesSince(before)).toEqual(["application.update", "upload"]);
      expect(fake.rows.get("app1")!.env).toContain("GREETING='hello'");
      expect(fake.rows.get("app1")!.env).toContain("PORT='8080'");
    }),
  );

  test.provider(
    "sends what config reads captured, and refuses a key the env prop sets too",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const reading = (props: Partial<ServiceProps> = {}) => {
          class Api extends Service<Api>()(
            "Api",
            { environmentId: "e1", main: MAIN, ...props },
            Effect.gen(function* () {
              const greeting = yield* Config.String("GREETING");
              return { fetch: Effect.succeed(HttpServerResponse.text(greeting)) };
            }),
          ) {}
          return Api;
        };
        const withConfig = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { GREETING: "hi" } }),
            ),
          );
        yield* withConfig(deploy(stack, reading()));
        expect(fake.rows.get("app1")!.env).toMatch(/^GREETING=/m);
        const before = fake.writes().length;
        const error = yield* Effect.flip(
          withConfig(deploy(stack, reading({ env: { GREETING: "other" } }))),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceEnvRefused",
          key: "GREETING",
          reason: "duplicate",
        });
        expect(writesSince(before)).toEqual([]);
      }),
  );

  test.provider("sends the permissions of the program's tools, which no prop may set", (stack) =>
    Effect.gen(function* () {
      fresh();
      class Api extends Service<Api>()(
        "Api",
        { environmentId: "e1", main: MAIN },
        framed(
          "Tool",
          "Lookup",
        )(Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) })),
      ) {}
      yield* deploy(stack, Api);
      expect(fake.rows.get("app1")!.env).toMatch(/^ALCHEMY_CAPABILITIES=.*Tool:Lookup/m);
      expect(yield* actionOf(stack, Api)).toBe("noop");
      const before = fake.writes().length;
      const error = yield* Effect.flip(
        deploy(stack, declare({ env: { ALCHEMY_CAPABILITIES: "{}" } })),
      );
      expect(error).toMatchObject({ field: "env.ALCHEMY_CAPABILITIES" });
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("refuses code that changed between the plan and the deploy", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      setVersion("b");
      // The plan reads the deployment rows after it built the code.
      fake.state.onRows = () => {
        fake.state.onRows = undefined;
        setVersion("c");
      };
      const before = fake.writes().length;
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServicePlanStale" });
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("reports a rollout another writer made, until reuploadRevision changes", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      // A dashboard upload of other code.
      fake.deploy(fake.rows.get("app1")!, "f".repeat(64), clockAt, "done");
      const before = fake.writes().length;
      // The plan reports it, before any write.
      const planned = yield* Effect.flip(timed(stack.plan(declare())));
      expect(planned).toMatchObject({ _tag: "Dokploy.ServiceDrifted", applicationId: "app1" });
      expect(planned.drift).toContain("deployments");
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceDrifted", applicationId: "app1" });
      expect(writesSince(before)).toEqual([]);
      const recovered = yield* deploy(stack, declare({ reuploadRevision: "1" }));
      expect(writesSince(before)).toEqual(["upload"]);
      expect(fake.running.get("app1")!.bundle).toBe(recovered.bundleHash);
      expect(yield* actionOf(stack, declare({ reuploadRevision: "1" }))).toBe("noop");
    }),
  );

  test.provider(
    "reads again a drift reading with no container running, never taking it as clean",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, declare());
        const before = fake.writes().length;
        // The container is replaced, and runs again within the settle window.
        fake.state.hiddenContainers = 3;
        expect(yield* actionOf(stack, declare())).toBe("noop");
        expect(fake.state.hiddenContainers).toBe(0);
        // It stays down.
        fake.state.hiddenContainers = Number.POSITIVE_INFINITY;
        const error = yield* Effect.flip(timed(stack.plan(declare())));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceDriftUnverified",
          applicationId: "app1",
          reason: "no-containers",
        });
        expect(error.message).toContain("A retry usually succeeds");
        expect(writesSince(before)).toEqual([]);
      }),
  );

  test.provider(
    "writes again the env a failed deploy left, when the declaration reverts",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, declare({ env: { GREETING: "a" } }));
        fake.state.next = "build-fails";
        const error = yield* Effect.flip(deploy(stack, declare({ env: { GREETING: "b" } })));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBuildFailed" });
        expect(fake.rows.get("app1")!.env).toContain("GREETING='b'");
        expect(yield* actionOf(stack, declare({ env: { GREETING: "a" } }))).toBe("update");
        const before = fake.writes().length;
        yield* deploy(stack, declare({ env: { GREETING: "a" } }));
        expect(writesSince(before)).toEqual(["application.update", "upload"]);
        expect(fake.rows.get("app1")!.env).toContain("GREETING='a'");
      }),
  );
});

describe("Service declaration", () => {
  it("is a class declared with a logical id, the props and an inline implementation", () => {
    expect(Effect.isEffect(declare())).toBe(true);
    const impl = Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) });
    const props = { environmentId: "e1", main: MAIN };
    const call = Service as unknown as (...args: Array<unknown>) => any;
    for (const attempt of [
      () => call("Api", props, impl),
      () => call()("Api", props),
      () => call()("Api", props, impl, {}),
      () => call()("", props, impl),
    ]) {
      expect(attempt).toThrow(ServiceDeclarationUnsupported);
    }
  });

  test.provider("refuses props it cannot use, before anything is read", (stack) =>
    Effect.gen(function* () {
      fresh();
      const cases: ReadonlyArray<readonly [Partial<ServiceProps>, string, string]> = [
        [{ name: "api" } as never, "name", "is not a Service prop"],
        [{ env: { PORT: "1" } }, "env.PORT", "is reserved"],
        [{ env: { ALCHEMY_STAGE: "x" } }, "env.ALCHEMY_STAGE", "is reserved"],
        [{ env: { "1X": "x" } }, "env.1X", "is not a variable name"],
        [{ environmentId: ref<Environment>("Nowhere") }, "environmentId", "not an Environment"],
        [
          { environmentId: ref<Environment>("Env", { stage: "other" }) },
          "environmentId",
          "another stack or stage",
        ],
      ];
      for (const [props, field, reason] of cases) {
        const error = yield* Effect.flip(timed(stack.plan(declare(props))));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceInvalidProps", field });
        expect(error.reason).toContain(reason);
      }
      expect(fake.sent).toEqual([]);
    }),
  );

  test.provider("takes an environment id another resource outputs", (stack) =>
    Effect.gen(function* () {
      fresh();
      const plan: any = yield* timed(
        stack.plan(
          Effect.gen(function* () {
            const first = yield* declare();
            class Other extends Service<Other>()(
              "Other",
              { environmentId: first.environmentId, main: MAIN },
              Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) }),
            ) {}
            return yield* Other;
          }),
        ),
      );
      expect(plan.resources.Other.action).toBe("create");
    }),
  );
});

describe("Service create recovery", () => {
  test.provider("finishes a create whose answer and lookup were lost, before the marker", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* Effect.flip(deploy(stack, declare()).pipe(createLost));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", operation: "project.one" });
      expect((yield* recorded(stack))!.attr).toMatchObject({ intent: expect.anything() });
      expect(fake.rows.get("app1")!.labelsSwarm).toBeNull();
      const api = yield* deploy(stack, declare());
      expect(api.applicationId).toBe("app1");
      expect(fake.writes().filter((write) => write === "application.create")).toHaveLength(1);
      expect(fake.uploads).toHaveLength(1);
    }),
  );

  test.provider("marks the row on the next deploy when the marker write was lost", (stack) =>
    Effect.gen(function* () {
      fresh();
      once("application.update", () => lost);
      yield* Effect.flip(deploy(stack, declare()));
      expect((yield* recorded(stack))!.attr).toMatchObject({
        applicationId: "app1",
        neverDeployed: true,
      });
      const api = yield* deploy(stack, declare());
      expect(api.applicationId).toBe("app1");
      expect(fake.rows.get("app1")!.labelsSwarm).toEqual({
        [MARKER_LABEL]: serviceMarker(ownerOf(stack), "app1"),
      });
    }),
  );

  test.provider("deletes a create whose answer was lost, with no source files", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* Effect.flip(deploy(stack, declare()).pipe(createLost));
      rmSync(join(fixtures, "version.ts"));
      yield* timed(stack.destroy());
      expect(fake.rows.size).toBe(0);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("destroys a deployed Service with no source files", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      rmSync(join(fixtures, "version.ts"));
      yield* timed(stack.destroy());
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider("replaces a Service whose recorded application is gone", (stack) =>
    Effect.gen(function* () {
      fresh();
      // The marker write finds the new row gone.
      once("application.update", (_body, _url, real) => {
        fake.rows.delete("app1");
        return real();
      });
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotFound" });
      expect((yield* recorded(stack))!.attr.applicationId).toBe("app1");
      expect(yield* actionOf(stack, declare())).toBe("replace");
      const api = yield* deploy(stack, declare());
      expect(api.applicationId).not.toBe("app1");
      expect([...fake.rows.keys()]).toEqual([api.applicationId]);
    }),
  );

  test.provider("resumes a refused destroy as the same Service, sending nothing", (stack) =>
    Effect.gen(function* () {
      fresh();
      const first = yield* deploy(stack, declare());
      once("application.delete", () => refusal("application.delete", 400, "unavailable"));
      yield* destroyFailure(stack);
      expect((yield* recorded(stack))!.status).toBe("deleting");
      const before = fake.writes().length;
      const resumed = yield* deploy(stack, declare());
      expect(writesSince(before)).toEqual([]);
      expect(resumed).toEqual(first);
      expect(yield* actionOf(stack, declare())).toBe("noop");
    }),
  );

  test.provider("makes no new Service for a resumed destroy whose application is gone", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      once("application.delete", () => refusal("application.delete", 400, "unavailable"));
      yield* destroyFailure(stack);
      fake.rows.delete("app1");
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.DestroyUnfinished",
        object: "application",
        id: "app1",
      });
      expect(fake.writes().filter((write) => write === "application.create")).toHaveLength(1);
    }),
  );
});

describe("Service admission", () => {
  test.provider("creates nothing in an environment that does not exist", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* Effect.flip(deploy(stack, declare({ environmentId: "e9" })));
      expect(error).toMatchObject({ _tag: "Dokploy.EnvironmentNotFound" });
      expect(fake.writes()).toEqual([]);
      expect((yield* recorded(stack))?.attr).toBeUndefined();
    }),
  );

  test.provider("creates nothing with a key that cannot list containers", (stack) =>
    Effect.gen(function* () {
      fresh();
      fake.state.refuseContainers = true;
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.RolloutUnverifiable" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("adopts no application, even one that holds its marker", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      // The state is lost; the application stays.
      const state = yield* yield* State.State;
      yield* state.delete({ stack: stack.name, stage: stack.stage, fqn: "Api" });
      const api = yield* deploy(stack, declare());
      expect(api.applicationId).not.toBe("app1");
      expect(fake.rows.size).toBe(2);
      expect(fake.rows.get("app1")!.labelsSwarm).toEqual({
        [MARKER_LABEL]: serviceMarker(ownerOf(stack), "app1"),
      });
    }),
  );

  test.provider("refuses an enabled file patch, before any write or upload", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      setVersion("b");
      fake.patches.set("app1", [false, true]);
      const before = fake.writes().length;
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceUnsupported",
        applicationId: "app1",
        field: "patches",
      });
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("refuses an application relabeled as an Application, before any write", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      setVersion("b");
      fake.rows.get("app1")!.labelsSwarm = {
        [MARKER_LABEL]: workloadMarker(ownerOf(stack), "created", "app1"),
      };
      const before = fake.writes().length;
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceOwnershipChanged" });
      expect(writesSince(before)).toEqual([]);
      const refused = yield* destroyFailure(stack);
      expect(refused).toMatchObject({ _tag: "Dokploy.ServiceOwnershipChanged" });
      expect(fake.rows.has("app1")).toBe(true);
    }),
  );
});

describe("a Service on another target", () => {
  test.provider("plans, deploys and destroys nothing recorded on another target", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      const state = yield* yield* State.State;
      const row = (yield* recorded(stack))!;
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Api",
        value: {
          ...row,
          attr: { ...row.attr, target: { ...stamp, organizationId: "org-2" } },
        } as never,
      });
      const before = fake.writes().length;
      const planned = yield* Effect.flip(timed(stack.plan(declare())));
      expect(planned).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "organizationId" });
      const destroyed = yield* destroyFailure(stack);
      expect(destroyed).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "organizationId" });
      expect(writesSince(before)).toEqual([]);
      expect(fake.rows.has("app1")).toBe(true);
    }),
  );
});

describe("a Service with a Domain", () => {
  test.provider(
    "routes the Service's port, keeps the domain across rollouts, and goes after it",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, withDomain());
        expect([...fake.domains.values()]).toEqual([
          expect.objectContaining({
            applicationId: "app1",
            host: "api.example.invalid",
            port: 3000,
          }),
        ]);
        setVersion("b");
        let before = fake.writes().length;
        yield* deploy(stack, withDomain());
        expect(writesSince(before)).toEqual(["upload"]);
        before = fake.writes().length;
        yield* deploy(stack, withDomain({ port: 8080 }));
        expect(writesSince(before)).toEqual(["application.update", "upload", "domain.update"]);
        before = fake.writes().length;
        yield* timed(stack.destroy());
        expect(writesSince(before)).toEqual(["domain.delete", "application.delete"]);
      }),
  );

  test.provider("refuses to delete a domain it does not manage with the application", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      fake.domains.set("d9", {
        domainId: "d9",
        applicationId: "app1",
        host: "dashboard.example.invalid",
        path: "/",
        port: 3000,
        https: false,
        certificateType: "none",
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceHasDomains", count: 1 });
      expect(fake.rows.has("app1")).toBe(true);
      fake.domains.clear();
      yield* timed(stack.destroy());
      expect(fake.rows.size).toBe(0);
    }),
  );
});

describe("a Service's last proof", () => {
  test.provider("rolls out a port the row holds already but the service does not run", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      // The dashboard saves the new port in the row, and deploys nothing.
      saveEnv((env) => env.replace("PORT='3000'", "PORT='8080'"));
      const before = fake.writes().length;
      const api = yield* deploy(stack, declare({ port: 8080 }));
      expect(writesSince(before)).toEqual(["upload"]);
      expect(api.port).toBe(8080);
      expect(fake.running.get("app1")!.env).toContain("PORT='8080'");
    }),
  );

  test.provider("rolls out a declaration unchanged since a port changed in what runs", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      // The Swarm service spec gets another PORT, with no deploy and the same task.
      const run = fake.running.get("app1")!;
      fake.running.set("app1", { ...run, env: run.env.replace("PORT='3000'", "PORT='8080'") });
      expect(yield* actionOf(stack, declare())).toBe("update");
      const before = fake.writes().length;
      const api = yield* deploy(stack, declare());
      expect(writesSince(before)).toEqual(["upload"]);
      expect(api.port).toBe(3000);
      expect(fake.running.get("app1")!.env).toContain("PORT='3000'");
    }),
  );

  test.provider("rolls out an env the row holds already but the service does not run", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare({ env: { GREETING: "a" } }));
      saveEnv((env) => env.replace("GREETING='a'", "GREETING='b'"));
      const before = fake.writes().length;
      yield* deploy(stack, declare({ env: { GREETING: "b" } }));
      expect(writesSince(before)).toEqual(["upload"]);
      expect(fake.running.get("app1")!.env).toContain("GREETING='b'");
    }),
  );
});

describe("a Service planned before its code changed", () => {
  test.provider("refuses code edited between the plan and the first create", (stack) =>
    Effect.gen(function* () {
      fresh();
      // The first request of the deploy comes after the plan built the code.
      once("user.get", (_body, _url, real) => {
        setVersion("c");
        return real();
      });
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServicePlanStale" });
      expect(fake.writes()).toEqual([]);
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider("builds a main given as a literal Output, and refuses one not yet known", (stack) =>
    Effect.gen(function* () {
      fresh();
      const api = yield* deploy(stack, declare({ main: Output.literal(MAIN) as never }));
      expect(api.bundleHash).toBe(fake.uploads[0]!.bundle);
      expect(yield* actionOf(stack, declare())).toBe("noop");
      const error = yield* Effect.flip(
        timed(
          stack.plan(
            Effect.gen(function* () {
              const first = yield* declare();
              class Other extends Service<Other>()(
                "Other",
                { environmentId: "e1", main: first.appName as never },
                Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) }),
              ) {}
              return yield* Other;
            }),
          ),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceInvalidProps", field: "main" });
      expect(error.message).toBe(
        "The Service prop main is not known when the plan builds the code. Give the module's path, import.meta.url or Output.literal(path).",
      );
    }),
  );

  test.provider("fails the plan of a main that does not build, before any request", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* Effect.flip(
        timed(stack.plan(declare({ main: join(fixtures, "missing.ts") }))),
      );
      expect(error).toMatchObject({ _tag: "ServiceBundleError" });
      expect(fake.sent).toEqual([]);
    }),
  );
});

describe("a moved Service", () => {
  test.provider(
    "changes nothing in an application moved to another environment or organization",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, declare({ env: { TOKEN: "a" } }));
        const row = fake.rows.get("app1")!;
        row.environmentId = "e2";
        const before = fake.writes().length;
        // A rotation, then a destroy.
        const rotated = yield* Effect.flip(deploy(stack, declare({ env: { TOKEN: "b" } })));
        expect(rotated).toMatchObject({
          _tag: "Dokploy.ServiceMoved",
          applicationId: "app1",
          part: "environment",
        });
        const destroyed = yield* destroyFailure(stack);
        expect(destroyed).toMatchObject({ _tag: "Dokploy.ServiceMoved", part: "environment" });
        row.environmentId = "e1";
        row.environment = { projectId: "p1", project: { organizationId: "org-2" } };
        const moved = yield* Effect.flip(deploy(stack, declare({ env: { TOKEN: "b" } })));
        expect(moved).toMatchObject({ _tag: "Dokploy.ServiceMoved", part: "organization" });
        expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.ServiceMoved" });
        expect(writesSince(before)).toEqual([]);
        expect(fake.rows.has("app1")).toBe(true);
      }),
  );
});

describe("a Service on a remote server", () => {
  const remote = (props: Partial<ServiceProps> = {}) => declare({ serverId: SERVER, ...props });

  /** Make `ids` the server's Swarm nodes. */
  const setNodes = (...ids: Array<string>) => fake.remote.nodes.splice(0, Infinity, ...ids);

  /** The placements the rollout reads were asked for since `count` of them, by server. */
  const placedOn = (count = 0) =>
    fake.placements
      .slice(count)
      .map((placement) =>
        placement._tag === "Local" ? "host" : `${placement.serverId}/${placement.nodeId}`,
      );

  test.provider(
    "creates the application on the server, reads it there and deletes it there",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const api = yield* deploy(stack, remote());
        expect(fake.rows.get("app1")!.serverId).toBe(SERVER);
        expect(fake.writes()).toEqual([
          "application.create",
          "application.update",
          "application.update",
          "upload",
        ]);
        expect(api).toMatchObject({ applicationId: "app1", serverId: SERVER, nodeId: NODE });
        expect((yield* recorded(stack))!.attr).toMatchObject({ serverId: SERVER, nodeId: NODE });
        // Every rollout read went to the server's node, none to the host.
        expect(new Set(placedOn())).toEqual(new Set([`${SERVER}/${NODE}`]));
        // The host's Swarm is never asked how many nodes it has.
        expect(fake.asked.every((call) => call.serverId === SERVER)).toBe(true);
        const before = fake.writes().length;
        yield* timed(stack.destroy());
        expect(writesSince(before)).toEqual(["application.delete"]);
        expect(fake.rows.size).toBe(0);
      }),
  );

  test.provider(
    "uploads a changed bundle once and proves it there, and nothing unchanged",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const first = yield* deploy(stack, remote());
        // Unchanged: nothing planned, nothing sent.
        expect(yield* actionOf(stack, remote())).toBe("noop");
        let before = fake.writes().length;
        expect(yield* deploy(stack, remote())).toEqual(first);
        expect(writesSince(before)).toEqual([]);
        // A new bundle: one upload, proven from the server's containers.
        setVersion("b");
        expect(yield* actionOf(stack, remote())).toBe("update");
        before = fake.writes().length;
        const count = fake.placements.length;
        const changed = yield* deploy(stack, remote());
        expect(writesSince(before)).toEqual(["upload"]);
        expect(changed.bundleHash).not.toBe(first.bundleHash);
        expect(changed.bundleHash).toBe(fake.running.get("app1")!.bundle);
        expect(changed).toMatchObject({ applicationId: "app1", serverId: SERVER, nodeId: NODE });
        expect(new Set(placedOn(count))).toEqual(new Set([`${SERVER}/${NODE}`]));
      }),
  );

  test.provider(
    "neither uploads nor reports success while the label check cannot read the server",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const first = yield* deploy(stack, remote());
        // Each reading of the containers loses the server midway, as an SSH
        // failure does: its empty answer is no proof of anything.
        fake.state.duringObserve = () => {
          fake.remote.up = false;
        };
        const reconnect = Effect.sync(() => {
          fake.remote.up = true;
        });
        const before = fake.writes().length;
        // The drift check of an unchanged deploy.
        const unchanged = yield* Effect.flip(deploy(stack, remote())).pipe(
          Effect.ensuring(reconnect),
        );
        expect(unchanged).toMatchObject({ _tag: "Dokploy.ServiceDriftUnverified" });
        expect(writesSince(before)).toEqual([]);
        // A changed bundle is not sent over what could not be checked.
        setVersion("b");
        const changed = yield* Effect.flip(deploy(stack, remote())).pipe(
          Effect.ensuring(reconnect),
        );
        expect(changed).toMatchObject({ _tag: "Dokploy.ServiceDriftUnverified" });
        expect(writesSince(before)).toEqual([]);
        expect((yield* recorded(stack))!.attr.proof).toEqual((first as any).proof);
        fake.state.duringObserve = undefined;
        // Once the server answers, the change goes out once.
        yield* deploy(stack, remote());
        expect(writesSince(before)).toEqual(["upload"]);
      }),
  );

  test.provider(
    "reads a settled Service on a server that cannot be reached as unverified, not as a failed read",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, remote());
        const before = fake.writes().length;
        // The server is already down when the plan first reads its node.
        fake.remote.up = false;
        expect(yield* Effect.flip(timed(stack.plan(remote())))).toMatchObject({
          _tag: "Dokploy.ServiceDriftUnverified",
          applicationId: "app1",
          reason: "server-unreachable",
        });
        // It drops right after that read, inside the reading of what runs.
        fake.remote.up = true;
        once("cluster.getNodes", (_body, _url, real) => {
          const reply = real();
          fake.remote.up = false;
          return reply;
        });
        expect(yield* Effect.flip(timed(stack.plan(remote())))).toMatchObject({
          _tag: "Dokploy.ServiceDriftUnverified",
          applicationId: "app1",
        });
        expect(writesSince(before)).toEqual([]);
        expect(fake.uploads).toHaveLength(1);
        // A refused permission keeps its own error.
        fake.remote.up = true;
        once("cluster.getNodes", () => ({
          status: 403,
          body: { message: "Forbidden", code: "FORBIDDEN" },
        }));
        expect(yield* Effect.flip(timed(stack.plan(remote())))).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          operation: "cluster.getNodes",
          reason: "Forbidden",
        });
        // And alchemy drift reports the unreachable server as unverified.
        fake.remote.up = false;
        const found: any = (yield* drift(Drift.detect, stack)).resources.Api;
        expect(found.attr.drift).toEqual(["unverified"]);
        fake.remote.up = true;
      }),
  );

  test.provider(
    "configures and uploads nothing until the containers are read whole before the upload",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        // The first reading of the containers loses the server midway, and
        // it stays down: every reading again proves nothing.
        let cut = false;
        fake.state.duringObserve = () => {
          if (cut) return;
          cut = true;
          fake.remote.up = false;
        };
        const error = yield* Effect.flip(deploy(stack, remote()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceContainersUnverified" });
        // The row was made and marked; no config write and no upload.
        expect(fake.writes()).toEqual(["application.create", "application.update"]);
        fake.remote.up = true;
        yield* deploy(stack, remote());
        expect(fake.uploads).toHaveLength(1);
      }),
  );

  test.provider(
    "sends nothing after a reading cut short, though the server answers its next check",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        let cut = false;
        let readings = 0;
        fake.state.beforeObserve = () => {
          readings += 1;
        };
        fake.state.duringObserve = () => {
          if (cut) return;
          cut = true;
          fake.remote.up = false;
          // The server is back by the next check of it, not by the next reading.
          once("server.one", (_body, _url, real) => {
            fake.remote.up = true;
            return real();
          });
        };
        const error = yield* Effect.flip(deploy(stack, remote()));
        expect(cut).toBe(true);
        // A server check that answers is no reading of the containers: the
        // reading is made again, whole, and none counts before the deadline.
        expect(readings).toBeGreaterThan(2);
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceContainersUnverified" });
        expect(fake.uploads).toHaveLength(0);
        expect(fake.writes()).toEqual(["application.create", "application.update"]);
      }),
  );

  test.provider("reads the containers whole again after a reading that did not count", (stack) =>
    Effect.gen(function* () {
      fresh();
      // The server drops inside the first reading and is back for the next.
      let readings = 0;
      fake.state.beforeObserve = () => {
        readings += 1;
        if (readings === 2) fake.remote.up = true;
      };
      fake.state.duringObserve = () => {
        if (readings === 1) fake.remote.up = false;
      };
      yield* deploy(stack, remote());
      expect(readings).toBeGreaterThan(2);
      expect(fake.writes()).toEqual([
        "application.create",
        "application.update",
        "application.update",
        "upload",
      ]);
    }),
  );

  test.provider("refuses an empty server id before anything is planned", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* Effect.flip(timed(stack.plan(remote({ serverId: "" }))));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceInvalidProps", field: "serverId" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("fails the plan of a changed server, or of one added or left out", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote());
      const before = fake.writes().length;
      for (const changed of [remote({ serverId: "srv-2" }), declare()]) {
        expect(yield* Effect.flip(timed(stack.plan(changed)))).toMatchObject({
          _tag: "Dokploy.ServiceReplacementRefused",
          applicationId: "app1",
          reason: "server",
        });
      }
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("resumes no interrupted create on another server, or on the host", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* Effect.flip(createLost(deploy(stack, remote())));
      expect(fake.writes()).toEqual(["application.create"]);
      for (const moved of [remote({ serverId: "srv-2" }), declare()]) {
        expect(yield* Effect.flip(deploy(stack, moved))).toMatchObject({
          _tag: "Dokploy.ServiceReplacementRefused",
          reason: "server",
        });
      }
      expect(fake.writes()).toEqual(["application.create"]);
    }),
  );

  test.provider(
    "resumes no generation on another server, as the engine resumes one without a plan",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, remote());
        const row = (yield* recorded(stack))! as Row & { readonly instanceId: string };
        const before = fake.writes().length;
        const provider = yield* providerOf("Dokploy.Service");
        const error = yield* Effect.flip(
          timed(
            provider.reconcile({
              id: "Api",
              fqn: "Api",
              instanceId: row.instanceId,
              news: { ...row.props, serverId: "srv-2" },
              olds: undefined,
              output: row.attr,
              session: { note: () => Effect.void },
              bindings: [],
            } as never),
          ).pipe(
            Effect.provide(providers),
            Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
            Effect.provideService(Stage, stack.stage),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceReplacementRefused",
          reason: "server",
        });
        expect(writesSince(before)).toEqual([]);
      }),
  );

  test.provider("fails the plan of a server added to a Service on the host", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      expect(yield* Effect.flip(timed(stack.plan(remote())))).toMatchObject({
        _tag: "Dokploy.ServiceReplacementRefused",
        reason: "server",
      });
    }),
  );

  test.provider("fails the plan of a server output not yet known for a created Service", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote());
      const before = fake.writes().length;
      // An output the deploy makes first is not known at plan time.
      const error = yield* Effect.flip(
        deploy(
          stack,
          Effect.gen(function* () {
            const env = yield* Environment("Env", { projectId: "p1", name: "staging" });
            return yield* remote({ serverId: env.environmentId as never });
          }),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceReplacementRefused", reason: "server" });
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("creates nothing on an inactive, build or keyless server", (stack) =>
    Effect.gen(function* () {
      for (const [reason, change] of [
        ["inactive", { serverStatus: "inactive" }],
        ["build", { serverType: "build" }],
        ["keyless", { sshKeyId: null }],
      ] as const) {
        fresh();
        fake.state.server = change;
        const error = yield* Effect.flip(deploy(stack, remote()));
        expect(error).toMatchObject({ _tag: "Dokploy.WorkloadServerUnusable", reason });
        expect(fake.writes()).toEqual([]);
      }
    }),
  );

  test.provider(
    "creates nothing on a server the key may not see, or Dokploy cannot reach",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        fake.state.server = undefined;
        expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
          _tag: "Dokploy.ServerNotFound",
        });
        fake.state.server = {};
        fake.remote.up = false;
        expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
          _tag: "Dokploy.RequestFailed",
        });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider("creates nothing on a server whose Swarm is not one node", (stack) =>
    Effect.gen(function* () {
      fresh();
      setNodes(NODE, "node-other");
      expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "nodes",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("writes and uploads nothing once the server's node is another", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote());
      setVersion("b");
      setNodes("node-other");
      const before = fake.writes().length;
      expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(writesSince(before)).toEqual([]);
      // Nor does a destroy delete anything by name there.
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.rows.has("app1")).toBe(true);
    }),
  );

  /** Mark the server inactive from its `nth` check on, counted from now. */
  const inactiveFrom = (nth: number) => {
    let checks = 0;
    fake.intercepts["server.one"] = (_body, _url, real) => {
      checks += 1;
      if (checks >= nth) fake.state.server = { serverStatus: "inactive" };
      return real();
    };
  };
  const unintercept = Effect.sync(() => void delete fake.intercepts["server.one"]);

  /** Forget `Api`, as a fresh stack would not know it. */
  const forget = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const state = yield* yield* State.State;
      yield* state.delete({ stack: stack.name, stage: stack.stage, fqn: "Api" });
    });

  test.provider(
    "checks the server again right before each write, the upload and the proof",
    (stack) =>
      Effect.gen(function* () {
        // The first check chooses the node; each later one guards the next step.
        for (const [nth, written] of [
          [2, []],
          [3, ["application.create"]],
          [4, ["application.create", "application.update"]],
          [5, ["application.create", "application.update", "application.update"]],
          [6, ["application.create", "application.update", "application.update", "upload"]],
        ] as const) {
          fresh();
          inactiveFrom(nth);
          const error = yield* Effect.flip(deploy(stack, remote())).pipe(
            Effect.ensuring(unintercept),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.WorkloadServerUnusable",
            reason: "inactive",
          });
          expect(fake.writes()).toEqual(written);
          expect((yield* recorded(stack))?.attr?.proof).toBeUndefined();
          yield* forget(stack);
        }
      }),
  );

  test.provider(
    "creates on the next deploy after the server dropped at its check before the create",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        // The first check chooses the node; the server drops at the one before the create.
        let checks = 0;
        fake.intercepts["server.one"] = (_body, _url, real) => {
          if (++checks === 2) fake.remote.up = false;
          return real();
        };
        expect(
          yield* Effect.flip(deploy(stack, remote()).pipe(Effect.ensuring(unintercept))),
        ).toMatchObject({ _tag: "Dokploy.RequestFailed" });
        expect(fake.writes()).toEqual([]);
        // No create was sent, so no intent is kept; the server and node are.
        const attr = (yield* recorded(stack))!.attr;
        expect(attr.intent).toBeUndefined();
        expect(attr).toMatchObject({ serverId: SERVER, nodeId: NODE });
        fake.remote.up = true;
        const api = yield* deploy(stack, remote());
        expect(api).toMatchObject({ applicationId: "app1", serverId: SERVER, nodeId: NODE });
        expect(fake.writes()).toEqual([
          "application.create",
          "application.update",
          "application.update",
          "upload",
        ]);
      }),
  );

  test.provider("checks the node again right before the create and the marker write", (stack) =>
    Effect.gen(function* () {
      fresh();
      // The node changes after the first check, before the create.
      once("environment.one", (_body, _url, real) => {
        setNodes("node-other");
        return real();
      });
      expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual([]);
      yield* forget(stack);
      fresh();
      // It changes once the row is created, before it is marked.
      once("application.create", (_body, _url, real) => {
        const reply = real();
        setNodes("node-other");
        return reply;
      });
      expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual(["application.create"]);
    }),
  );

  test.provider("deletes nothing once the server fails its check before the delete", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote());
      const before = fake.writes().length;
      inactiveFrom(2);
      const error = yield* destroyFailure(stack).pipe(Effect.ensuring(unintercept));
      expect(error).toMatchObject({ _tag: "Dokploy.WorkloadServerUnusable", reason: "inactive" });
      expect(writesSince(before)).toEqual([]);
      expect(fake.rows.has("app1")).toBe(true);
    }),
  );

  test.provider("proves no rollout while the server cannot be read", (stack) =>
    Effect.gen(function* () {
      fresh();
      // The server is cut once the build starts: no reading of it is absence.
      fake.state.beforeJob = () => {
        fake.remote.up = false;
      };
      const error = yield* Effect.flip(deploy(stack, remote()));
      expect(error._tag).not.toBe(undefined);
      expect((yield* recorded(stack))?.attr?.proof).toBeUndefined();
      expect(fake.uploads).toHaveLength(1);
      fake.remote.up = true;
    }),
  );

  test.provider(
    "takes a row already gone as deleted only once its service is shown gone there",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, remote());
        fake.rows.delete("app1");
        // The server cannot be read: that is no proof the service is gone.
        fake.remote.up = false;
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed",
          serverId: SERVER,
          nodeId: NODE,
        });
        fake.remote.up = true;
        yield* timed(stack.destroy());
        expect(yield* recorded(stack)).toBeUndefined();
      }),
  );

  test.provider("proves the service gone on the server after the delete", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote());
      once("application.delete", (_body, _url, real) => {
        const reply = real();
        fake.remote.up = false;
        return reply;
      });
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed",
        serverId: SERVER,
      });
      expect(fake.rows.has("app1")).toBe(false);
      fake.remote.up = true;
    }),
  );

  /** Run `change` on the `nth` read of the application from now on. */
  const atRead = (nth: number, change: () => void) => {
    let reads = 0;
    fake.intercepts["application.one"] = (_body, _url, real) => {
      if (++reads === nth) change();
      return real();
    };
  };
  const unwatch = Effect.sync(() => void delete fake.intercepts["application.one"]);

  test.provider(
    "keeps a Service whose row is gone at the last read until its service is shown gone",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, remote());
        const before = fake.writes().length;
        // The row goes, and the server drops, at the read right before the delete.
        atRead(3, () => {
          fake.rows.delete("app1");
          fake.remote.up = false;
        });
        const error = yield* destroyFailure(stack).pipe(Effect.ensuring(unwatch));
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed",
          serverId: SERVER,
          nodeId: NODE,
        });
        expect(writesSince(before)).toEqual([]);
        expect((yield* recorded(stack))!.attr.applicationId).toBe("app1");
        fake.remote.up = true;
        yield* timed(stack.destroy());
        expect(yield* recorded(stack)).toBeUndefined();
      }),
  );

  test.provider(
    "deletes nothing when the last read shows the application moved or renamed",
    (stack) =>
      Effect.gen(function* () {
        for (const [part, change] of [
          ["server", (row: Record<string, unknown>) => void (row.serverId = null)],
          ["server", (row: Record<string, unknown>) => void (row.serverId = "srv-2")],
          ["appName", (row: Record<string, unknown>) => void (row.appName = "other-k2m9xq")],
        ] as const) {
          fresh();
          yield* deploy(stack, remote());
          const before = fake.writes().length;
          atRead(3, () => change(fake.rows.get("app1")!));
          const error = yield* destroyFailure(stack).pipe(Effect.ensuring(unwatch));
          expect(error).toMatchObject({
            _tag: "Dokploy.ServiceMoved",
            applicationId: "app1",
            part,
          });
          expect(writesSince(before)).toEqual([]);
          expect(fake.rows.has("app1")).toBe(true);
          expect((yield* recorded(stack))!.attr.applicationId).toBe("app1");
          yield* forget(stack);
        }
      }),
  );

  test.provider(
    "shows a create that never deployed gone on its server before a retried destroy counts",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        // The marker write is lost: state records a row that never deployed.
        once("application.update", () => lost);
        yield* Effect.flip(deploy(stack, remote()));
        expect((yield* recorded(stack))!.attr.neverDeployed).toBe(true);
        // The delete answers, and the server drops before its service is shown gone.
        once("application.delete", (_body, _url, real) => {
          const reply = real();
          fake.remote.up = false;
          return reply;
        });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed",
        });
        // The row is gone now, and the server still cannot be read.
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed",
          serverId: SERVER,
          nodeId: NODE,
        });
        expect((yield* recorded(stack))!.attr.applicationId).toBe("app1");
        fake.remote.up = true;
        yield* timed(stack.destroy());
        expect(yield* recorded(stack)).toBeUndefined();
      }),
  );

  /** Fail the next deploy once its config is written and before its upload: the server drops. */
  const dropAfterConfig = () =>
    once("application.update", (_body, _url, real) => {
      const reply = real();
      fake.remote.up = false;
      return reply;
    });

  test.provider(
    "retries a rollout it never sent only while what runs is still the last proof",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, remote({ env: { GREETING: "a" } }));
        dropAfterConfig();
        yield* Effect.flip(deploy(stack, remote({ env: { GREETING: "b" } })));
        expect((yield* recorded(stack))!.attr.pending).toMatchObject({ sent: false });
        expect(fake.uploads).toHaveLength(1);
        fake.remote.up = true;
        // A dashboard upload of other code finishes before the retry.
        const dashboard = "f".repeat(64);
        fake.deploy(fake.rows.get("app1")!, dashboard, clockAt, "done");
        const before = fake.writes().length;
        const error = yield* Effect.flip(deploy(stack, remote({ env: { GREETING: "b" } })));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceDrifted", applicationId: "app1" });
        expect(error.drift).toEqual(expect.arrayContaining(["deployments", "bundle"]));
        expect(writesSince(before)).toEqual([]);
        expect(fake.running.get("app1")!.bundle).toBe(dashboard);
        // A new reuploadRevision still uploads the local code afresh.
        const api = yield* deploy(stack, remote({ env: { GREETING: "b" }, reuploadRevision: "1" }));
        expect(writesSince(before)).toEqual(["upload"]);
        expect(fake.running.get("app1")!.bundle).toBe(api.bundleHash);
      }),
  );

  /** Leave a rollout of `GREETING=b` unsent, then let a dashboard upload of other code finish. */
  const unsentThenDashboard = (stack: ScratchStack, checkPlan: boolean) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote({ env: { GREETING: "a" } }));
      dropAfterConfig();
      yield* Effect.flip(deploy(stack, remote({ env: { GREETING: "b" } })));
      fake.remote.up = true;
      const row = (yield* recorded(stack))! as Row & {
        readonly instanceId: string;
        readonly old: { readonly props: unknown };
      };
      expect(row.attr.pending).toMatchObject({ sent: false });
      // A plan made before the dashboard upload is clean.
      if (checkPlan)
        expect(yield* actionOf(stack, remote({ env: { GREETING: "b" } }))).toBe("update");
      fake.deploy(fake.rows.get("app1")!, "f".repeat(64), clockAt, "done");
      return row;
    });

  test.provider("fails a plan alone of a rollout it never sent once another runs", (stack) =>
    Effect.gen(function* () {
      yield* unsentThenDashboard(stack, false);
      const before = fake.writes().length;
      const error = yield* Effect.flip(timed(stack.plan(remote({ env: { GREETING: "b" } }))));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceDrifted", applicationId: "app1" });
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider(
    "refuses to send a rollout it never sent once another finished after a clean plan",
    (stack) =>
      Effect.gen(function* () {
        const row = yield* unsentThenDashboard(stack, true);
        const before = fake.writes().length;
        const provider = yield* providerOf("Dokploy.Service");
        const error = yield* Effect.flip(
          timed(
            inPlan(
              provider.reconcile({
                id: "Api",
                fqn: "Api",
                instanceId: row.instanceId,
                olds: row.old.props,
                news: row.props,
                output: row.attr,
                session: { note: () => Effect.void },
                bindings: [],
              } as never),
            ),
          ).pipe(
            Effect.provide(providers),
            Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
            Effect.provideService(Stage, stack.stage),
          ),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceDrifted", applicationId: "app1" });
        expect(writesSince(before)).toEqual([]);
      }),
  );

  test.provider("finishes a rollout it never sent, with one upload", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote({ env: { GREETING: "a" } }));
      dropAfterConfig();
      yield* Effect.flip(deploy(stack, remote({ env: { GREETING: "b" } })));
      fake.remote.up = true;
      expect(yield* actionOf(stack, remote({ env: { GREETING: "b" } }))).toBe("update");
      const before = fake.writes().length;
      yield* deploy(stack, remote({ env: { GREETING: "b" } }));
      expect(writesSince(before)).toEqual(["upload"]);
      expect((yield* recorded(stack))!.attr.pending).toBeUndefined();
      expect(yield* actionOf(stack, remote({ env: { GREETING: "b" } }))).toBe("noop");
    }),
  );

  /** Run `Api`'s Swarm service on the server, as Dokploy left it after deleting its row. */
  const leaveService = (api: { readonly serviceId: string; readonly appName: string }) => {
    const body = serviceBody(api.serviceId, api.appName, "app1");
    fake.remote.objects[api.appName] = body;
    fake.remote.objects[api.serviceId] = body;
    fake.remote.services.push({ ID: api.serviceId, Name: api.appName });
  };

  test.provider(
    "replaces a Service whose row is gone only once its service is shown gone there",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const api = yield* deploy(stack, remote());
        fake.rows.delete("app1");
        leaveService(api);
        const before = fake.writes().length;
        const error = yield* Effect.flip(deploy(stack, remote()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceReplacementUnproven",
          applicationId: "app1",
          serverId: SERVER,
          nodeId: NODE,
        });
        expect(writesSince(before)).toEqual([]);
        // Once the server shows it gone, the replacement goes ahead there.
        fake.remote.objects[api.appName] = undefined;
        fake.remote.objects[api.serviceId] = undefined;
        fake.remote.services.length = 0;
        const replaced = yield* deploy(stack, remote());
        expect(replaced.applicationId).not.toBe("app1");
        expect(replaced).toMatchObject({ serverId: SERVER, nodeId: NODE });
        expect(writesSince(before)).toEqual([
          "application.create",
          "application.update",
          "application.update",
          "upload",
        ]);
      }),
  );

  test.provider("replaces nothing on a server that now runs another node", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote());
      fake.rows.delete("app1");
      setNodes("new-manager");
      const before = fake.writes().length;
      const count = fake.placements.length;
      expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
        _tag: "Dokploy.ServiceReplacementUnproven",
        nodeId: NODE,
      });
      expect(writesSince(before)).toEqual([]);
      expect(placedOn(count)).not.toContain(`${SERVER}/new-manager`);
      setNodes(NODE);
    }),
  );

  test.provider(
    "resumes a replacement only once the replaced service is shown gone there",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* deploy(stack, remote());
        fake.rows.delete("app1");
        // The replacement's create answer is lost; state records its intent.
        yield* Effect.flip(createLost(deploy(stack, remote())));
        expect((yield* recorded(stack))!.status).toBe("replacing");
        const [made] = [...fake.rows.keys()];
        const before = fake.writes().length;
        // The resumed replacement admits nothing new, and the server cannot be read.
        fake.remote.up = false;
        expect(yield* Effect.flip(deploy(stack, remote()))).toMatchObject({
          _tag: "Dokploy.ServiceReplacementUnproven",
          applicationId: "app1",
        });
        expect(writesSince(before)).toEqual([]);
        fake.remote.up = true;
        const replaced = yield* deploy(stack, remote());
        // The row the lost create made, found by its token: no second create.
        expect(replaced.applicationId).toBe(made);
        expect(fake.rows.size).toBe(1);
        expect(writesSince(before)).toEqual(["application.update", "application.update", "upload"]);
      }),
  );

  test.provider("changes nothing in an application moved to another server", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, remote({ env: { TOKEN: "a" } }));
      const row = fake.rows.get("app1")!;
      row.serverId = "srv-2";
      const before = fake.writes().length;
      expect(yield* Effect.flip(deploy(stack, remote({ env: { TOKEN: "b" } })))).toMatchObject({
        _tag: "Dokploy.ServiceMoved",
        applicationId: "app1",
        part: "server",
      });
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.ServiceMoved",
        part: "server",
      });
      expect(writesSince(before)).toEqual([]);
      expect(fake.rows.has("app1")).toBe(true);
    }),
  );
});

describe("a Service under drift detection and repair", () => {
  test.provider("reports a dashboard upload of other code, keeping the proof it records", (stack) =>
    Effect.gen(function* () {
      fresh();
      const api = yield* deploy(stack, declare());
      expect((yield* drift(Drift.detect, stack)).resources.Api).toMatchObject({
        action: "unchanged",
      });
      fake.deploy(fake.rows.get("app1")!, "f".repeat(64), clockAt, "done");
      const before = fake.writes().length;
      const found: any = (yield* drift(Drift.detect, stack)).resources.Api;
      expect(found.action).toBe("drifted");
      expect(found.attr.drift).toEqual(expect.arrayContaining(["deployments", "bundle"]));
      expect(found.attr.bundleHash).toBe(api.bundleHash);
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("reports a missing application only once its environment lists none", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      fake.intercepts["application.one"] = () =>
        refusal("application.one", 404, "Service not found");
      const error = yield* Effect.flip(drift(Drift.detect, stack));
      expect(error.cause).toMatchObject({ _tag: "Dokploy.AbsenceNotConfirmed", id: "app1" });
      delete fake.intercepts["application.one"];
      fake.rows.delete("app1");
      fake.running.delete("app1");
      expect((yield* drift(Drift.detect, stack)).resources.Api).toMatchObject({
        action: "missing",
      });
    }),
  );

  test.provider("makes nothing it cannot record first, so a deploy makes one row", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      fake.rows.delete("app1");
      fake.running.delete("app1");
      const before = fake.writes().length;
      const error = yield* Effect.flip(drift(Drift.repair, stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.ServiceRepairNeedsDeploy", fqn: "Api" });
      expect(writesSince(before)).toEqual([]);
      const api = yield* deploy(stack, declare());
      expect([...fake.rows.keys()]).toEqual([api.applicationId]);
    }),
  );
});

describe("an interrupted Service replacement", () => {
  it.live("is read only on the target of the generation it replaces", () =>
    Effect.gen(function* () {
      fresh();
      // The new generation recorded nothing yet; only the old one has a target.
      const previous = { target: { ...stamp, organizationId: "org-2" } };
      const error = yield* Effect.flip(
        hooks((provider) => provider.read({ id: "Api", fqn: "Api", output: undefined, previous })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "organizationId" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.live(
    "is admitted only once the replaced generation's service is shown gone on its server",
    () =>
      Effect.gen(function* () {
        fresh();
        const previous = {
          target: stamp,
          environmentId: "e1",
          applicationId: "app1",
          appName: "api-k2m9xq",
          serverId: SERVER,
          nodeId: NODE,
        };
        const read = timed(
          hooks((provider) =>
            provider.read({ id: "Api", fqn: "Api", output: undefined, previous }),
          ),
        );
        // The server cannot be read: that is no proof the service is gone.
        fake.remote.up = false;
        expect(yield* Effect.flip(read)).toMatchObject({
          _tag: "Dokploy.ServiceReplacementUnproven",
          applicationId: "app1",
          serverId: SERVER,
          nodeId: NODE,
        });
        fake.remote.up = true;
        expect(yield* read).toBeUndefined();
        expect(fake.writes()).toEqual([]);
      }),
  );
});

describe("Service preflight", () => {
  test.provider("writes nothing to an unsupported release, and still plans a noop there", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      fake.state.version = "v0.99.0";
      const before = fake.writes().length;
      yield* deploy(stack, declare());
      expect(writesSince(before)).toEqual([]);
      setVersion("b");
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.UnsupportedDokployVersion",
        version: "v0.99.0",
      });
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("creates nothing on a Swarm without exactly one ready, active node", (stack) =>
    Effect.gen(function* () {
      fresh();
      fake.state.nodes = [
        { Status: "Ready", Availability: "Active" },
        { Status: "Ready", Availability: "Active" },
      ];
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceSingleNodeRequired",
        applicationId: undefined,
        nodes: 2,
        ready: 2,
      });
      expect(error.message).toContain("Swarm lists 2 nodes");
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("rolls out nothing once its one node is drained", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      fake.state.nodes = [{ Status: "Ready", Availability: "Drain" }];
      setVersion("b");
      const before = fake.writes().length;
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceSingleNodeRequired",
        applicationId: "app1",
        nodes: 1,
        ready: 0,
      });
      expect(writesSince(before)).toEqual([]);
    }),
  );
});

describe("an unchanged Service", () => {
  test.provider("refuses an enabled file patch, writing nothing", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      fake.patches.set("app1", [true]);
      const before = fake.writes().length;
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceUnsupported", field: "patches" });
      expect(writesSince(before)).toEqual([]);
    }),
  );

  test.provider("refuses a removed marker, writing nothing", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      fake.rows.get("app1")!.labelsSwarm = null;
      const before = fake.writes().length;
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceOwnershipChanged" });
      expect(writesSince(before)).toEqual([]);
    }),
  );
});

describe("a Service in an Environment of its stack", () => {
  /** \`Api\` in the Environment \`Env\`, which another resource's output places in its project. */
  const inEnvironment = (pick: Effect.Effect<Environment>) =>
    Effect.gen(function* () {
      const first = yield* declare();
      yield* Environment("Env", { projectId: first.appName, name: "staging" });
      class Other extends Service<Other>()(
        "Other",
        { environmentId: yield* pick, main: MAIN },
        Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("ok")) }),
      ) {}
      return yield* Other;
    });

  test.provider("takes Environment.ref as the Environment's id", (stack) =>
    Effect.gen(function* () {
      fresh();
      const plan: any = yield* timed(stack.plan(inEnvironment(Environment.ref("Env"))));
      const environmentId = plan.resources.Other.props.environmentId;
      expect(Output.isRefExpr(environmentId)).toBe(false);
      expect([environmentId.kind, environmentId.identifier]).toEqual(["PropExpr", "environmentId"]);
    }),
  );

  test.provider("refuses Environment.ref of another stage or of no Environment", (stack) =>
    Effect.gen(function* () {
      fresh();
      const cases: ReadonlyArray<readonly [Effect.Effect<Environment>, string]> = [
        [Environment.ref("Env", { stage: "other" }), "another stack or stage"],
        [Environment.ref("Nowhere"), "not an Environment declared earlier"],
      ];
      for (const [pick, reason] of cases) {
        const error = yield* Effect.flip(timed(stack.plan(inEnvironment(pick))));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceInvalidProps",
          field: "environmentId",
        });
        expect(error.reason).toContain(reason);
      }
    }),
  );
});

describe("Service env and journal edges", () => {
  /** \`Api\` that reads \`GREETING\` from config, with \`props\` over the fixture's. */
  const reading = (props: Partial<ServiceProps> = {}) => {
    class Api extends Service<Api>()(
      "Api",
      { environmentId: "e1", main: MAIN, ...props },
      Effect.gen(function* () {
        const greeting = yield* Config.String("GREETING");
        return { fetch: Effect.succeed(HttpServerResponse.text(greeting)) };
      }),
    ) {}
    return Api;
  };
  const withGreeting =
    (greeting: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { GREETING: greeting } }),
        ),
      );

  test.provider("refuses a key the env prop and a config read both set to one value", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* Effect.flip(
        withGreeting("hi")(deploy(stack, reading({ env: { GREETING: "hi" } }))),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceEnvRefused",
        key: "GREETING",
        reason: "duplicate",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses Dokploy interpolation in plain, Redacted and captured values", (stack) =>
    Effect.gen(function* () {
      fresh();
      const interpolated = "\${{project.SECRET}}";
      for (const effect of [
        deploy(stack, declare({ env: { GREETING: interpolated } })),
        deploy(stack, declare({ env: { GREETING: Redacted.make(interpolated) } })),
        withGreeting(interpolated)(deploy(stack, reading())),
      ]) {
        const error = yield* Effect.flip(effect);
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceInvalidProps", field: "env.GREETING" });
        expect(error.reason).toContain("interpolation");
      }
      expect(fake.writes()).toEqual([]);
      expect(fake.uploads).toEqual([]);
    }),
  );

  test.provider("clears the create token once Dokploy refuses the create", (stack) =>
    Effect.gen(function* () {
      fresh();
      once("application.create", () =>
        refusal("application.create", 400, "Input validation failed"),
      );
      yield* Effect.flip(deploy(stack, declare()));
      const row = yield* recorded(stack);
      expect(row?.attr?.intent).toBeUndefined();
      expect(row?.attr?.applicationId).toBeUndefined();
      const api = yield* deploy(stack, declare());
      expect([...fake.rows.keys()]).toEqual([api.applicationId]);
    }),
  );

  test.provider(
    "keeps a send pending, with no new proof, when the upload's answer is lost",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const first = yield* deploy(stack, declare());
        const proven = (yield* recorded(stack))!.attr.proof;
        setVersion("b");
        fake.state.next = "unknown";
        const error = yield* Effect.flip(deploy(stack, declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceUploadUnconfirmed",
          codeObserved: true,
        });
        // The new code runs, yet only a confirmed upload is proof of it.
        expect(fake.running.get("app1")!.bundle).not.toBe(first.bundleHash);
        const row = yield* recorded(stack);
        expect(row?.attr?.pending).toMatchObject({ sent: true });
        expect(row?.attr?.pending.bundleHash).toBe(fake.running.get("app1")!.bundle);
        expect(row?.attr?.proof).toEqual(proven);
      }),
  );

  test.provider("refuses a changed or unresolved environment before any write", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      const before = fake.writes().length;
      const moved = yield* Effect.flip(deploy(stack, declare({ environmentId: "e2" })));
      expect(moved).toMatchObject({
        _tag: "Dokploy.ServiceReplacementRefused",
        applicationId: "app1",
      });
      // An environment the deploy makes first is not known at plan time.
      const unresolved = yield* Effect.flip(
        deploy(
          stack,
          Effect.gen(function* () {
            const env = yield* Environment("Env", { projectId: "p1", name: "staging" });
            return yield* declare({ environmentId: env });
          }),
        ),
      );
      expect(unresolved).toMatchObject({ _tag: "Dokploy.ServiceReplacementRefused" });
      expect(writesSince(before)).toEqual([]);
    }),
  );
});

describe("a Service upload Dokploy did not build as sent", () => {
  test.provider("proves nothing when other code replaced the upload before its job ran", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* deploy(stack, declare());
      const proven = (yield* recorded(stack))!.attr.proof;
      setVersion("b");
      // A dashboard upload lands between the store and the build.
      fake.state.beforeJob = (applicationId) => {
        fake.state.beforeJob = undefined;
        fake.stored.set(applicationId, "e".repeat(64));
      };
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(fake.running.get("app1")!.bundle).toBe("e".repeat(64));
      expect(error._tag).toBe("Dokploy.ServiceRolloutFailed");
      expect(error.message).toContain("runs another bundle");
      const row = yield* recorded(stack);
      expect(row?.attr?.proof).toEqual(proven);
      expect(row?.attr?.pending).toMatchObject({ sent: true });
    }),
  );

  test.provider("makes no row when Dokploy refuses to extract the upload", (stack) =>
    Effect.gen(function* () {
      fresh();
      const first = yield* deploy(stack, declare());
      const rows = fake.deployments.get("app1")!.length;
      setVersion("b");
      fake.state.next = "refused";
      const error = yield* Effect.flip(deploy(stack, declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceUploadRefused", applicationId: "app1" });
      expect(error.message).toContain("never deploy the application from the dashboard");
      expect(fake.deployments.get("app1")!.length).toBe(rows);
      // The old code still runs, and no archive is left stored to build.
      expect(fake.running.get("app1")!.bundle).toBe(first.bundleHash);
      expect(fake.stored.has("app1")).toBe(false);
    }),
  );
});

/** Run `use` on the provider of `Dokploy.Service`, with `origin` as the nuke origin. */
const hooks = (use: (provider: any) => Effect.Effect<any, any, any>, origin?: string) =>
  Effect.flatMap(providerOf("Dokploy.Service"), use).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: origin === undefined ? {} : { DOKPLOY_NUKE_ORIGIN: origin } }),
    ),
    provide(fake),
  ) as Effect.Effect<any, any>;

describe("Service nuke", () => {
  it.live("lists only applications a Service created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      fresh();
      const owner = { stack: "s", stage: "prod", logicalId: "Api" };
      const add = (applicationId: string, value: string) =>
        fake.rows.set(
          applicationId,
          blankRow({
            applicationId,
            name: "api",
            appName: `api-${applicationId}`,
            environmentId: "e1",
            labelsSwarm: { [MARKER_LABEL]: value },
          }) as never,
        );
      add("a1", serviceMarker(owner, "a1"));
      add("a2", serviceMarker(owner, "a1"));
      add("a3", workloadMarker(owner, "created", "a3"));
      const refused = yield* Effect.flip(hooks((provider) => provider.list()));
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* hooks((provider) => provider.list(), stamp.origin);
      expect(listed.map((item: any) => item.applicationId)).toEqual(["a1"]);
    }),
  );

  it.live("deletes a listed application only while its marker names it and it has no domain", () =>
    Effect.gen(function* () {
      fresh();
      const owner = { stack: "s", stage: "prod", logicalId: "Api" };
      fake.rows.set(
        "a1",
        blankRow({
          applicationId: "a1",
          name: "api",
          appName: "api-x1y2z3",
          environmentId: "e1",
          labelsSwarm: { [MARKER_LABEL]: serviceMarker(owner, "a1") },
        }) as never,
      );
      fake.domains.set("d1", {
        domainId: "d1",
        applicationId: "a1",
        host: "api.example.invalid",
        path: "/",
        port: 3000,
        https: false,
        certificateType: "none",
      });
      const [listed] = yield* hooks((provider) => provider.list(), stamp.origin);
      const destroy = (output: object) =>
        timed(
          hooks((provider) =>
            provider.delete({
              id: "Api",
              fqn: "Api",
              instanceId: "instance",
              output,
              session: { note: () => Effect.void },
              force: true,
              bindings: [],
            }),
          ),
        );
      const withDomain = yield* Effect.flip(destroy(listed));
      expect(withDomain).toMatchObject({ _tag: "Dokploy.ServiceHasDomains", count: 1 });
      fake.domains.clear();
      const copied = yield* Effect.flip(
        destroy({ ...listed, markerValue: serviceMarker(owner, "a2") }),
      );
      expect(copied._tag).toBe("Dokploy.ServiceOwnershipChanged");
      const unmarked = yield* Effect.flip(destroy({ ...listed, markerValue: undefined }));
      expect(unmarked._tag).toBe("Dokploy.ServiceOwnershipChanged");
      expect(fake.rows.has("a1")).toBe(true);
      yield* destroy(listed);
      expect(fake.rows.size).toBe(0);
    }),
  );

  it.live("lists an application on a server, and deletes nothing of it", () =>
    Effect.gen(function* () {
      fresh();
      const owner = { stack: "s", stage: "prod", logicalId: "Api" };
      fake.rows.set(
        "a1",
        blankRow({
          applicationId: "a1",
          name: "api",
          appName: "api-x1y2z3",
          environmentId: "e1",
          serverId: SERVER,
          labelsSwarm: { [MARKER_LABEL]: serviceMarker(owner, "a1") },
        }) as never,
      );
      const [listed] = yield* hooks((provider) => provider.list(), stamp.origin);
      expect(listed).toMatchObject({ applicationId: "a1", serverId: SERVER });
      const error = yield* Effect.flip(
        timed(
          hooks((provider) =>
            provider.delete({
              id: "Api",
              fqn: "Api",
              instanceId: "instance",
              output: listed,
              session: { note: () => Effect.void },
              force: true,
              bindings: [],
            }),
          ),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceNukeRemoteRefused",
        applicationId: "a1",
        serverId: SERVER,
      });
      expect(fake.writes()).toEqual([]);
      expect(fake.rows.has("a1")).toBe(true);
    }),
  );

  it.live(
    "deletes Domains first, and Services before their environment, project and database",
    () =>
      Effect.gen(function* () {
        const order: Array<string> = [];
        const target = (providerId: string, provider: object) => ({
          key: providerId,
          providerId,
          displayName: providerId,
          attributes: {},
          provider: provider as never,
        });
        const types = [
          "Dokploy.Domain",
          "Dokploy.Service",
          "Dokploy.Project",
          "Dokploy.Environment",
          "Dokploy.Postgres",
        ];
        // The harness has no Domain provider; this file's providers have it.
        const nukeOf = (type: string) =>
          Effect.map(providerOf(type), (provider: any) => provider.nuke);
        const domain = yield* hooks(() => nukeOf("Dokploy.Domain").pipe(Effect.provide(providers)));
        const others = yield* hooks(() => Effect.forEach(types.slice(1), nukeOf));
        const nukes = [domain, ...others];
        yield* Nuke.destroy({
          // Listed last first, each delete taking less time than the one before.
          targets: types.toReversed().map((type, index) =>
            target(type, {
              nuke: nukes[types.indexOf(type)],
              delete: () =>
                Effect.sleep(`${10 * (index + 1)} millis`).pipe(
                  Effect.andThen(Effect.sync(() => void order.push(type))),
                ),
            }),
          ),
          context: Context.empty() as Context.Context<never>,
          strategy: { type: "coordinated" },
        });
        expect(order.slice(0, 2)).toEqual(["Dokploy.Domain", "Dokploy.Service"]);
        expect(order).toHaveLength(5);
      }),
  );
});
