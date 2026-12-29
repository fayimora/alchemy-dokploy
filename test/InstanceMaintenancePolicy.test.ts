import * as Core from "@alchemy.run/test/Core";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect } from "@effect/vitest";
import { adopt, AdoptPolicy } from "alchemy/AdoptPolicy";
import * as Drift from "alchemy/Drift";
import * as Namespace from "alchemy/Namespace";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Exit, Layer, Logger, References } from "effect";
import {
  InstanceMaintenancePolicy,
  InstanceMaintenancePolicyProvider,
  writerAddress,
  type InstanceMaintenancePolicyAttributes,
  type InstanceMaintenancePolicyProps,
} from "../src/InstanceMaintenancePolicy.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { refusal } from "./fakeDokploy.ts";
import {
  fakeMaintenanceSettings,
  lost,
  type Intercept,
  METRICS_CANARY,
  OWNER_KEY,
  SECOND_KEY,
  SETTINGS_ID,
} from "./fakeMaintenanceSettings.ts";
import { inPlan, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// The instance maintenance policy driven by the Alchemy engine, against a
// fake Dokploy whose one settings row every organization's key shares. The
// fake's settings row starts at a build limit of 1, Docker cleanup on and
// the access log trimmed at midnight, as the test instance's does.

const fake = fakeMaintenanceSettings();

/** Dokploy applies the request, and the answer never arrives. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** Dokploy applies the request, and answers `body`. */
const appliedThen =
  (body: unknown): Intercept =>
  (_body, _url, real) => {
    real();
    return { status: 200, body };
  };

/** A stand-in for any resource whose output another's props wait on. */
type Echo = Resource<"Test.Echo", { value: unknown }, { value: unknown }, never, Providers>;
const Echo = Resource<Echo>("Test.Echo");

const layer = (dokploy: Layer.Layer<any> = fake.layer) =>
  Layer.effect(Providers, Provider.collection([InstanceMaintenancePolicy, Echo])).pipe(
    Layer.provide(
      Layer.mergeAll(
        InstanceMaintenancePolicyProvider(),
        Provider.succeed(Echo, {
          reconcile: ({ news }) => Effect.succeed({ value: news.value }),
          delete: () => Effect.void,
        }),
      ),
    ),
    // A new target per deploy, as a new process resolves it.
    Layer.provideMerge(Layer.fresh(Target.layer)),
    Layer.provideMerge(dokploy),
  );

const { test } = Test.make({ providers: layer() as never, stage: "instance" });

const ADDRESS = writerAddress(SETTINGS_ID);

/** A stack with fresh state, by default at the writer address. */
const scratch = (
  options: {
    readonly name?: string;
    readonly stage?: string;
    readonly dokploy?: Layer.Layer<any>;
  } = {},
) =>
  Core.scratchStack(
    { providers: layer(options.dokploy) as never, stage: options.stage ?? ADDRESS.stage },
    options.name ?? ADDRESS.stack,
  );

const declare = (props: InstanceMaintenancePolicyProps = {}, fqn = ADDRESS.fqn) =>
  InstanceMaintenancePolicy(fqn, props);

/** The first deploy: no props, adopted. */
const claim = (stack: ScratchStack) => stack.deploy(declare().pipe(adopt(true)));

/** A claimed stack. */
const claimed = Effect.gen(function* () {
  const stack = scratch();
  yield* claim(stack);
  return stack;
});

const writes = () => fake.writes();

const values = () => ({
  buildsConcurrency: fake.row.buildsConcurrency,
  enableDockerCleanup: fake.row.enableDockerCleanup,
  logCleanupCron: fake.row.logCleanupCron,
});

const BASELINE = { buildsConcurrency: 1, enableDockerCleanup: true, logCleanupCron: "0 0 * * *" };

const claimAttributes = { settingsId: SETTINGS_ID, target: stamp, claimed: true };

type Row = { status: string; attr: any; props: any; instanceId: string };

/** The state row of `fqn` in `stack`. */
const recorded = (stack: ScratchStack, fqn = ADDRESS.fqn) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn })) as unknown as
      | Row
      | undefined;
  }).pipe(Effect.provide(stack.state));

/** Rewrite the state row of `fqn` in `stack`. */
const rewrite = (stack: ScratchStack, change: (row: Row) => Row, fqn = ADDRESS.fqn) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const key = { stack: stack.name, stage: stack.stage, fqn };
    const row = (yield* state.get(key)) as unknown as Row;
    yield* state.set({ ...key, value: change(row) as never });
  }).pipe(Effect.provide(stack.state));

/** What an effect failed or died with. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit) ? (Cause.squash(exit.cause) as any) : undefined,
  );

/** Drift detection or repair of `stack`, with the providers its deploys use. */
const drift =
  (run: typeof Drift.detect) =>
  (stack: ScratchStack): Effect.Effect<Drift.DriftResult, any> =>
    run({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );
const detect = drift(Drift.detect);
const repair = drift(Drift.repair);

/** The provider, from the collection the layer builds. */
const providerOf = () =>
  Effect.map(
    Providers,
    (collection) =>
      collection.get<InstanceMaintenancePolicy>(
        "Dokploy.InstanceMaintenancePolicy",
      ) as ProviderService<InstanceMaintenancePolicy>,
  );

/** Run a hook as the engine would, at the writer address, with `rows` in state. */
const direct =
  (rows: Record<string, unknown> = {}, dokploy: Layer.Layer<any> = fake.layer) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(layer(dokploy)),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ [ADDRESS.stack]: { [ADDRESS.stage]: rows } } as never),
      ),
      Effect.provideService(Stack, { name: ADDRESS.stack, resources: {} } as never),
      Effect.provideService(Stage, ADDRESS.stage),
    ) as Effect.Effect<A, E, never>;

const hookArgs = (output: unknown, props: object = {}) => ({
  id: ADDRESS.fqn,
  fqn: ADDRESS.fqn,
  instanceId: "generation-1",
  olds: props as never,
  news: props as never,
  output: output as never,
  bindings: [],
  session: { note: () => Effect.void } as never,
});

/** A state row of this resource. */
const stateRowOf = (change: Partial<Row> = {}) => ({
  status: "created",
  fqn: ADDRESS.fqn,
  logicalId: ADDRESS.fqn,
  instanceId: "generation-1",
  namespace: undefined,
  resourceType: "Dokploy.InstanceMaintenancePolicy",
  props: {},
  attr: claimAttributes,
  providerVersion: 0,
  bindings: [],
  downstream: [],
  ...change,
});

describe("InstanceMaintenancePolicy claim", () => {
  test.provider("claims the settings with no props and adopt(true), writing nothing", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = scratch();
      const policy = yield* claim(stack);
      expect(policy).toEqual(claimAttributes);
      expect(writes()).toEqual([]);
      expect(values()).toEqual(BASELINE);
      expect((yield* recorded(stack))?.attr).toEqual(claimAttributes);
      // The next deploy can manage a setting.
      yield* stack.deploy(declare({ logCleanupCron: "17 3 * * 1" }));
      expect(writes()).toEqual([
        { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
      ]);
    }),
  );

  test.provider("claims the settings under the --adopt flag alone, writing nothing", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = scratch();
      const policy = yield* stack.deploy(declare()).pipe(Effect.provideService(AdoptPolicy, true));
      expect(policy).toEqual(claimAttributes);
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a claim without adoption, and records nothing", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = scratch();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "OwnedBySomeoneElse" });
      expect(yield* recorded(stack)).toBeUndefined();
      expect(writes()).toEqual([]);
    }),
  );

  for (const [title, props] of [
    ["a setting", { logCleanupCron: "17 3 * * 1" }],
    ["a setting that matches the live value", { buildsConcurrency: 1 }],
    ["a cleared schedule", { logCleanupCron: null }],
    ["the acknowledgement", { buildsConcurrency: 2, acknowledgeNoSshBuilds: true }],
  ] as const) {
    test.provider(`refuses a first claim that declares ${title}, writing nothing`, () =>
      Effect.gen(function* () {
        fake.reset();
        const stack = scratch();
        const error = yield* Effect.flip(stack.deploy(declare(props).pipe(adopt(true))));
        expect(error).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyClaimRequired",
          reason: "settings-in-claim",
        });
        expect(writes()).toEqual([]);
        expect(values()).toEqual(BASELINE);
      }),
    );
  }

  test.provider("refuses an unresolved first declaration, with or without adoption", () =>
    Effect.gen(function* () {
      fake.reset();
      const program = Effect.gen(function* () {
        const echo = yield* Echo("Echo", { value: "17 3 * * 1" });
        return yield* declare({ logCleanupCron: echo.value as never });
      });
      expect(yield* Effect.flip(scratch().deploy(program))).toMatchObject({
        _tag: "OwnedBySomeoneElse",
      });
      expect(yield* Effect.flip(scratch().deploy(program.pipe(adopt(true))))).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicyClaimRequired",
        reason: "settings-in-claim",
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("recovers from a refused first declaration by claiming or destroying", () =>
    Effect.gen(function* () {
      fake.reset();
      const program = Effect.gen(function* () {
        const echo = yield* Echo("Echo", { value: "17 3 * * 1" });
        return yield* declare({ logCleanupCron: echo.value as never });
      });
      // Refused before admission without adoption, and by reconcile with it.
      for (const refused of [program, program.pipe(adopt(true))]) {
        const claimStack = scratch();
        yield* Effect.flip(claimStack.deploy(refused));
        expect((yield* recorded(claimStack))?.props).toEqual({ logCleanupCron: "17 3 * * 1" });
        // The corrected first deploy claims, and writes nothing.
        expect(yield* claim(claimStack)).toEqual(claimAttributes);
        const destroyStack = scratch();
        yield* Effect.flip(destroyStack.deploy(refused));
        // Destroy instead forgets the refused attempt, and writes nothing.
        yield* destroyStack.destroy();
        expect(yield* recorded(destroyStack)).toBeUndefined();
      }
      expect(writes()).toEqual([]);
      expect(values()).toEqual(BASELINE);
    }),
  );

  test.provider(
    "recovers a claimed policy from a refused unresolved setting by correcting or destroying",
    () =>
      Effect.gen(function* () {
        fake.reset();
        const refused = Effect.gen(function* () {
          const echo = yield* Echo("Echo", { value: "not a schedule" });
          return yield* declare({ logCleanupCron: echo.value as never });
        });
        const correctStack = scratch();
        yield* claim(correctStack);
        expect(yield* Effect.flip(correctStack.deploy(refused))).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyInvalidProps",
        });
        expect(writes()).toEqual([]);
        // The corrected declaration deploys.
        yield* correctStack.deploy(declare({ logCleanupCron: "17 3 * * 1" }));
        expect(writes()).toEqual([
          { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
        ]);
        fake.reset();
        const destroyStack = scratch();
        yield* claim(destroyStack);
        yield* Effect.flip(destroyStack.deploy(refused));
        // Destroy forgets the claim, and writes nothing.
        yield* destroyStack.destroy();
        expect(yield* recorded(destroyStack)).toBeUndefined();
        expect(writes()).toEqual([]);
        expect(values()).toEqual(BASELINE);
      }),
  );

  test.provider("refuses a reconcile with no admitted candidate or recorded claim", () =>
    Effect.gen(function* () {
      fake.reset();
      const reconcile = (output: unknown, rows: Record<string, unknown> = {}) =>
        Effect.flip(
          Effect.flatMap(providerOf(), (provider) =>
            provider.reconcile(hookArgs(output, { logCleanupCron: "17 3 * * 1" })),
          ).pipe(direct(rows)),
        );
      // Forced with no read before it.
      expect(yield* reconcile(undefined)).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicyClaimRequired",
        reason: "not-admitted",
      });
      // A claim no state row records, or a bare creating row's.
      for (const rows of [
        {},
        { Maintenance: stateRowOf({ status: "creating", attr: undefined }) },
        { Maintenance: stateRowOf({ instanceId: "generation-0" }) },
        { Maintenance: stateRowOf({ attr: { ...claimAttributes, claimed: false } }) },
      ]) {
        expect(yield* reconcile(claimAttributes, rows)).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyClaimRequired",
          reason: "no-recorded-claim",
        });
      }
      // A candidate claims, and writes nothing, only for a declaration without settings.
      expect(yield* reconcile({ ...claimAttributes, claimed: false })).toMatchObject({
        reason: "settings-in-claim",
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a malformed record before any write", () =>
    Effect.gen(function* () {
      fake.reset();
      for (const output of [
        { settingsId: SETTINGS_ID, target: stamp },
        { ...claimAttributes, settingsId: "other" },
        { ...claimAttributes, target: { ...stamp, instanceId: undefined } },
        { ...claimAttributes, claimed: "yes" },
      ]) {
        const rows = { Maintenance: stateRowOf({ attr: output }) };
        for (const hook of ["read", "diff", "reconcile", "delete"] as const) {
          const error = yield* Effect.flip(
            Effect.flatMap(providerOf(), (provider) =>
              (provider[hook] as any)(
                hookArgs(output, { buildsConcurrency: 2, acknowledgeNoSshBuilds: true }),
              ),
            ).pipe(direct(rows)),
          );
          expect(error).toMatchObject({ _tag: "Dokploy.InstanceMaintenancePolicyStateInvalid" });
        }
      }
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a pending replacement, with or without previous attributes", () =>
    Effect.gen(function* () {
      fake.reset();
      const provider = providerOf();
      const read = yield* Effect.flip(
        Effect.flatMap(provider, (hooks) =>
          hooks.read!({ ...hookArgs(undefined), previous: claimAttributes as never }),
        ).pipe(direct()),
      );
      expect(read).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicyUnsupported",
        reason: "replacement",
      });
      for (const status of ["replacing", "replaced"]) {
        const rows = { Maintenance: stateRowOf({ status }) };
        for (const hook of ["read", "reconcile"] as const) {
          const error = yield* Effect.flip(
            Effect.flatMap(provider, (hooks) =>
              (hooks[hook] as any)(hookArgs(claimAttributes, { buildsConcurrency: 1 })),
            ).pipe(direct(rows)),
          );
          expect(error).toMatchObject({ reason: "replacement" });
        }
      }
      expect(writes()).toEqual([]);
    }),
  );
});

describe("InstanceMaintenancePolicy writer address", () => {
  for (const [title, options, part] of [
    ["another stack", { name: "dokploy-maintenance-other" }, "stack"],
    ["another stage", { stage: "test" }, "stage"],
    [
      "another organization's key in another stack",
      { name: "elsewhere", dokploy: fake.layerFor(SECOND_KEY) },
      "stack",
    ],
  ] as const) {
    test.provider(`refuses a declaration in ${title}, writing nothing`, () =>
      Effect.gen(function* () {
        fake.reset();
        const stack = scratch(options);
        const error = yield* Effect.flip(claim(stack));
        expect(error).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyWrongAddress",
          part,
          ...ADDRESS,
        });
        expect(writes()).toEqual([]);
      }),
    );
  }

  test.provider("refuses another logical id, and the same one in a namespace", () =>
    Effect.gen(function* () {
      fake.reset();
      for (const declared of [
        declare({}, "Other").pipe(adopt(true)),
        Namespace.push("Team", declare().pipe(adopt(true))),
        Namespace.push("Other", declare().pipe(adopt(true))),
      ]) {
        const error = yield* Effect.flip(scratch().deploy(declared));
        expect(error).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyWrongAddress",
          part: "fqn",
        });
      }
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a write once the key, origin or settings row is another's", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ logCleanupCron: "17 3 * * 1" }));
      fake.sent.length = 0;
      // The key now acts in another organization.
      fake.members.set(OWNER_KEY, { organizationId: "org-2", userId: "user-owner", role: "owner" });
      expect(yield* Effect.flip(stack.deploy(declare({ logCleanupCron: null })))).toMatchObject({
        _tag: "Dokploy.TargetMismatch",
        part: "organizationId",
      });
      fake.reset();
      // A restored copy of the database at another settings row.
      fake.state.settingsId = "instance-2";
      expect(yield* Effect.flip(stack.deploy(declare({ logCleanupCron: null })))).toMatchObject({
        _tag: "Dokploy.TargetMismatch",
        part: "instanceId",
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a copy of the database at another origin that kept the row id", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      fake.state.url = "https://copy.dokploy.test";
      expect(yield* Effect.flip(stack.deploy(declare({ logCleanupCron: null })))).toMatchObject({
        _tag: "Dokploy.TargetMismatch",
        part: "origin",
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("refuses a settings row that changed after the target was resolved", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      fake.sent.length = 0;
      // The deploy resolves the target from the first read; the rows after it are another's.
      fake.once("settings.getWebServerSettings", (_body, _url, real) => {
        const reply = real();
        fake.state.settingsId = "instance-2";
        return reply;
      });
      expect(yield* Effect.flip(stack.deploy(declare({ logCleanupCron: null })))).toMatchObject({
        _tag: "Dokploy.TargetMismatch",
        part: "instanceId",
      });
      expect(fake.count("settings.getWebServerSettings")).toBeGreaterThan(1);
      expect(writes()).toEqual([]);
    }),
  );

  test.provider(
    "refuses a claimed reconcile once the key is no longer an owner's or an admin's",
    () =>
      Effect.gen(function* () {
        fake.reset();
        fake.members.set(OWNER_KEY, { organizationId: "org-1", userId: "user-1", role: "member" });
        const error = yield* Effect.flip(
          Effect.flatMap(providerOf(), (provider) =>
            provider.reconcile(hookArgs(claimAttributes, { enableDockerCleanup: false })),
          ).pipe(direct({ Maintenance: stateRowOf() })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyUnsupported",
          reason: "role",
        });
        expect(writes()).toEqual([]);
      }),
  );

  test.provider("refuses to write to an unsupported Dokploy release", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      fake.intercepts["settings.getDokployVersion"] = () => ok("v0.32.2");
      expect(
        yield* Effect.flip(stack.deploy(declare({ enableDockerCleanup: false }))),
      ).toMatchObject({ _tag: "Dokploy.UnsupportedDokployVersion", version: "v0.32.2" });
      expect(writes()).toEqual([]);
    }),
  );

  for (const [title, reply, expected] of [
    ["missing", ok(null), { _tag: "Dokploy.UnexpectedResponse", path: "$" }],
    [
      "unauthorized",
      { status: 401, body: { message: "Unauthorized", code: "UNAUTHORIZED" } },
      { _tag: "Dokploy.RequestFailed", reason: "Unauthorized" },
    ],
    [
      "unreadable",
      ok({
        id: SETTINGS_ID,
        buildsConcurrency: "2",
        enableDockerCleanup: true,
        logCleanupCron: null,
      }),
      { _tag: "Dokploy.UnexpectedResponse", path: "$.buildsConcurrency" },
    ],
  ] as const) {
    test.provider(`refuses a settings row that is ${title} after the target was resolved`, () =>
      Effect.gen(function* () {
        fake.reset();
        const stack = yield* claimed;
        let reads = 0;
        fake.intercepts["settings.getWebServerSettings"] = (_body, _url, real) =>
          ++reads === 1 ? real() : reply;
        const error = yield* Effect.flip(stack.deploy(declare({ enableDockerCleanup: false })));
        expect(error).toMatchObject({ ...expected, operation: "settings.getWebServerSettings" });
        expect(writes()).toEqual([]);
      }),
    );
  }

  test.provider("refuses Dokploy Cloud, and a key that is not an owner's or an admin's", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.state.cloud = true;
      expect(yield* Effect.flip(claim(scratch()))).toMatchObject({ reason: "cloud" });
      expect(
        yield* Effect.flip(
          Effect.flatMap(providerOf(), (provider) => provider.lookup!({})).pipe(direct()),
        ),
      ).toMatchObject({ reason: "cloud" });
      fake.reset();
      fake.members.set(OWNER_KEY, { organizationId: "org-1", userId: "user-1", role: "member" });
      expect(yield* Effect.flip(claim(scratch()))).toMatchObject({ reason: "role" });
      fake.members.set(OWNER_KEY, { organizationId: "org-1", userId: "user-1", role: "admin" });
      expect(yield* claim(scratch())).toEqual(claimAttributes);
      expect(writes()).toEqual([]);
    }),
  );
});

describe("InstanceMaintenancePolicy lookup", () => {
  test.provider("reads every setting for a member, and claims nothing", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.members.set(OWNER_KEY, { organizationId: "org-1", userId: "user-1", role: "member" });
      const found = yield* scratch({ name: "consumer" }).deploy(
        Effect.succeed(InstanceMaintenancePolicy.lookup({})),
      );
      expect(found).toEqual({ settingsId: SETTINGS_ID, target: stamp, ...BASELINE });
      expect(JSON.stringify(found)).not.toContain(METRICS_CANARY);
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("is refused in the stack that manages the settings", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      const error = yield* failure(
        stack.deploy(
          Effect.gen(function* () {
            yield* declare();
            return yield* Echo("Echo", { value: InstanceMaintenancePolicy.lookup({}).settingsId });
          }),
        ),
      );
      expect(error).toMatchObject({ _tag: "LookupOfManagedResourceError" });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("hides a schedule it would not write", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.row.logCleanupCron = `not a cron ${METRICS_CANARY}`;
      const found = yield* Effect.flatMap(providerOf(), (provider) => provider.lookup!({})).pipe(
        direct(),
      );
      expect(found).toEqual({
        settingsId: SETTINGS_ID,
        target: stamp,
        buildsConcurrency: 1,
        enableDockerCleanup: true,
        invalidLogCleanupCron: true,
      });
    }),
  );
});

describe("InstanceMaintenancePolicy convergence", () => {
  test.provider("writes only the declared settings that differ, in a fixed order", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      const policy = yield* stack.deploy(
        declare({
          logCleanupCron: "17 3 * * 1",
          enableDockerCleanup: false,
          buildsConcurrency: 1,
        }),
      );
      expect(writes()).toEqual([
        { procedure: "settings.updateDockerCleanup", body: { enableDockerCleanup: false } },
        { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
      ]);
      expect(policy).toEqual({
        ...claimAttributes,
        buildsConcurrency: 1,
        enableDockerCleanup: false,
        logCleanupCron: "17 3 * * 1",
      });
      // Converged: nothing to write, and no request but reads.
      fake.sent.length = 0;
      yield* stack.deploy(
        declare({ logCleanupCron: "17 3 * * 1", enableDockerCleanup: false, buildsConcurrency: 1 }),
      );
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("writes the build limit, Docker cleanup and log cleanup in that order", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(
        declare({
          logCleanupCron: "17 3 * * 1",
          enableDockerCleanup: false,
          acknowledgeNoSshBuilds: true,
          buildsConcurrency: 2,
        }),
      );
      expect(writes()).toEqual([
        { procedure: "settings.updateBuildsConcurrency", body: { buildsConcurrency: 2 } },
        { procedure: "settings.updateDockerCleanup", body: { enableDockerCleanup: false } },
        { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
      ]);
    }),
  );

  test.provider("skips a setter once another writer has already set its value", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      // Another writer sets the schedule between the Docker cleanup write and its turn.
      fake.once("settings.updateDockerCleanup", (_body, _url, real) => {
        const reply = real();
        fake.row.logCleanupCron = "17 3 * * 1";
        return reply;
      });
      const policy = yield* stack.deploy(
        declare({ enableDockerCleanup: false, logCleanupCron: "17 3 * * 1" }),
      );
      expect(writes()).toEqual([
        { procedure: "settings.updateDockerCleanup", body: { enableDockerCleanup: false } },
      ]);
      expect(policy).toMatchObject({ enableDockerCleanup: false, logCleanupCron: "17 3 * * 1" });
    }),
  );

  test.provider("checks every prop before the first write", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      fake.sent.length = 0;
      const error = yield* failure(
        stack.deploy(
          declare({
            buildsConcurrency: 2,
            acknowledgeNoSshBuilds: true,
            logCleanupCron: "0 0 30 2 *",
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicyInvalidProps",
        field: "logCleanupCron",
      });
      expect(fake.sent).toEqual([]);
      expect(values()).toEqual(BASELINE);
    }),
  );

  test.provider("leaves a setting it no longer declares, and records only the declared", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ enableDockerCleanup: false, logCleanupCron: null }));
      fake.sent.length = 0;
      const policy = yield* stack.deploy(declare({ logCleanupCron: null }));
      expect(writes()).toEqual([]);
      expect(fake.row.enableDockerCleanup).toBe(false);
      expect(policy).toEqual({ ...claimAttributes, logCleanupCron: null });
      expect((yield* recorded(stack))?.attr).toEqual({ ...claimAttributes, logCleanupCron: null });
    }),
  );

  test.provider("raises the build limit only with the acknowledgement", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      const refused = yield* failure(stack.deploy(declare({ buildsConcurrency: 3 })));
      expect(refused).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicySshBuildsUnacknowledged",
        buildsConcurrency: 3,
      });
      expect(writes()).toEqual([]);
      yield* stack.deploy(declare({ buildsConcurrency: 3, acknowledgeNoSshBuilds: true }));
      expect(writes()).toEqual([
        { procedure: "settings.updateBuildsConcurrency", body: { buildsConcurrency: 3 } },
      ]);
      fake.sent.length = 0;
      // Lowering it needs none, and keeping the acknowledgement is refused.
      expect(
        yield* failure(
          stack.deploy(declare({ buildsConcurrency: 1, acknowledgeNoSshBuilds: true })),
        ),
      ).toMatchObject({ field: "acknowledgeNoSshBuilds" });
      yield* stack.deploy(declare({ buildsConcurrency: 1 }));
      expect(writes()).toEqual([
        { procedure: "settings.updateBuildsConcurrency", body: { buildsConcurrency: 1 } },
      ]);
    }),
  );

  test.provider("clears the log cleanup with null, and checks the log cleanup status", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ logCleanupCron: null }));
      expect(writes()).toEqual([
        { procedure: "settings.updateLogCleanup", body: { cronExpression: null } },
      ]);
      expect(fake.count("settings.getLogCleanupStatus")).toBe(1);
      expect(fake.row.logCleanupCron).toBeNull();
    }),
  );

  test.provider("checks the log cleanup status on every deploy that declares the schedule", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      fake.intercepts["settings.getLogCleanupStatus"] = () => ({
        status: 403,
        body: { message: "Forbidden", code: "FORBIDDEN" },
      });
      // The first deploy writes the schedule; the second finds the row
      // already holds it, and still needs the status.
      for (const attempt of [1, 2]) {
        const error = yield* failure(stack.deploy(declare({ logCleanupCron: "17 3 * * 1" })));
        expect(error, `attempt ${attempt}`).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          operation: "settings.getLogCleanupStatus",
        });
      }
      expect(writes()).toEqual([
        { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
      ]);
      expect(fake.count("settings.getLogCleanupStatus")).toBe(2);
    }),
  );

  test.provider("turns Docker cleanup off and on without a server id, once each", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ enableDockerCleanup: false }));
      yield* stack.deploy(declare({ enableDockerCleanup: false }));
      expect(fake.state.dockerJobs).toBe(0);
      yield* stack.deploy(declare({ enableDockerCleanup: true }));
      expect(fake.state.dockerJobs).toBe(1);
      expect(fake.bodies("settings.updateDockerCleanup")).toEqual([
        { enableDockerCleanup: false },
        { enableDockerCleanup: true },
      ]);
    }),
  );

  test.provider("writes from another organization's owner, to the shared row", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = scratch({ dokploy: fake.layerFor(SECOND_KEY) });
      yield* claim(stack);
      yield* stack.deploy(declare({ logCleanupCron: "17 3 * * 1" }));
      expect(fake.row.logCleanupCron).toBe("17 3 * * 1");
      expect(
        fake.sent.filter((request) => request.procedure.startsWith("settings.update")),
      ).toEqual([expect.objectContaining({ key: SECOND_KEY })]);
    }),
  );

  for (const [title, intercept, reason] of [
    [
      "refused",
      () => refusal("settings.updateDockerCleanup", 400, "Input validation failed"),
      "refused",
    ],
    ["lost", () => lost, "unanswered"],
    ["applied and lost", appliedThenLost, "unanswered"],
    ["applied and answered false", appliedThen(false), "answer"],
  ] as const) {
    test.provider(`stops at a setter that is ${title}, sending it once and nothing after`, () =>
      Effect.gen(function* () {
        fake.reset();
        const stack = yield* claimed;
        fake.once("settings.updateDockerCleanup", intercept);
        const error = yield* failure(
          stack.deploy(
            declare({ buildsConcurrency: 1, enableDockerCleanup: false, logCleanupCron: null }),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyWriteUnconfirmed",
          field: "enableDockerCleanup",
          operation: "settings.updateDockerCleanup",
          reason,
        });
        expect(fake.writes().map((write) => write.procedure)).toEqual([
          "settings.updateDockerCleanup",
        ]);
        // The claim is kept; a later deploy writes what is still different.
        expect((yield* recorded(stack))?.attr).toMatchObject({ claimed: true });
        fake.sent.length = 0;
        yield* stack.deploy(
          declare({ buildsConcurrency: 1, enableDockerCleanup: false, logCleanupCron: null }),
        );
        expect(fake.row).toMatchObject({ enableDockerCleanup: false, logCleanupCron: null });
      }),
    );
  }

  for (const field of ["buildsConcurrency", "enableDockerCleanup", "logCleanupCron"] as const) {
    test.provider(`a lost ${field} setter stops the sequence, and the next deploy converges`, () =>
      Effect.gen(function* () {
        fake.reset();
        const stack = yield* claimed;
        const desired = {
          buildsConcurrency: 2,
          acknowledgeNoSshBuilds: true,
          enableDockerCleanup: false,
          logCleanupCron: "17 3 * * 1",
        } as const;
        const procedure = {
          buildsConcurrency: "settings.updateBuildsConcurrency",
          enableDockerCleanup: "settings.updateDockerCleanup",
          logCleanupCron: "settings.updateLogCleanup",
        }[field];
        fake.once(procedure, appliedThenLost);
        const error = yield* failure(stack.deploy(declare(desired)));
        expect(error).toMatchObject({ field, reason: "unanswered" });
        // Every setter before it, in order, and none after it.
        const order = [
          "settings.updateBuildsConcurrency",
          "settings.updateDockerCleanup",
          "settings.updateLogCleanup",
        ];
        expect(fake.writes().map((write) => write.procedure)).toEqual(
          order.slice(0, order.indexOf(procedure) + 1),
        );
        fake.sent.length = 0;
        yield* stack.deploy(declare(desired));
        // The applied setter is not sent again.
        expect(fake.count(procedure)).toBe(0);
        expect(values()).toEqual({
          buildsConcurrency: 2,
          enableDockerCleanup: false,
          logCleanupCron: "17 3 * * 1",
        });
      }),
    );
  }

  test.provider("stops when the row read back does not hold the value", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      // Dokploy answers true and stores nothing.
      fake.once("settings.updateLogCleanup", () => ({ status: 200, body: true }));
      const error = yield* failure(stack.deploy(declare({ logCleanupCron: "17 3 * * 1" })));
      expect(error).toMatchObject({ field: "logCleanupCron", reason: "read-back" });
      expect(fake.row.logCleanupCron).toBe("0 0 * * *");
      fake.once("settings.updateDockerCleanup", () => ({ status: 200, body: true }));
      const docker = yield* failure(
        stack.deploy(declare({ enableDockerCleanup: false, logCleanupCron: "17 3 * * 1" })),
      );
      expect(docker).toMatchObject({ field: "enableDockerCleanup", reason: "read-back" });
      expect(fake.writes().at(-1)?.procedure).toBe("settings.updateDockerCleanup");
    }),
  );

  test.provider("reports a conflict when the log cleanup status disagrees after a write", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      fake.once("settings.getLogCleanupStatus", () =>
        ok({ enabled: true, cronExpression: "1 1 * * *" }),
      );
      const error = yield* failure(stack.deploy(declare({ logCleanupCron: "17 3 * * 1" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicyConflict",
        fields: ["logCleanupCron"],
      });
      expect(writes()).toEqual([
        { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
      ]);
    }),
  );

  test.provider("fails when the final read fails after the setters succeeded", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      // The read back right after the setter works; the final read is refused.
      fake.once("settings.updateDockerCleanup", (_body, _url, real) => {
        const reply = real();
        let reads = 0;
        fake.intercepts["settings.getWebServerSettings"] = (_b, _u, respond) =>
          ++reads === 1
            ? respond()
            : { status: 401, body: { message: "Unauthorized", code: "UNAUTHORIZED" } };
        return reply;
      });
      const error = yield* failure(stack.deploy(declare({ enableDockerCleanup: false })));
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "settings.getWebServerSettings",
        reason: "Unauthorized",
      });
      expect(writes()).toEqual([
        { procedure: "settings.updateDockerCleanup", body: { enableDockerCleanup: false } },
      ]);
      // The next deploy finds the value written and sends nothing.
      delete fake.intercepts["settings.getWebServerSettings"];
      fake.sent.length = 0;
      expect(yield* stack.deploy(declare({ enableDockerCleanup: false }))).toEqual({
        ...claimAttributes,
        enableDockerCleanup: false,
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("reports a conflict when another writer changes a written field", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      // Another writer turns Docker cleanup back on after the read-back of the
      // log schedule, before the final read.
      fake.once("settings.getLogCleanupStatus", (_body, _url, real) => {
        fake.row.enableDockerCleanup = true;
        return real();
      });
      const error = yield* failure(
        stack.deploy(declare({ enableDockerCleanup: false, logCleanupCron: "17 3 * * 1" })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicyConflict",
        fields: ["enableDockerCleanup"],
      });
      expect(fake.writes().length).toBe(2);
    }),
  );
});

describe("InstanceMaintenancePolicy drift and destroy", () => {
  test.provider("plans an update when a managed setting drifted, and none for others", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ logCleanupCron: "17 3 * * 1" }));
      // A write elsewhere moves only the row's timestamp.
      fake.row.updatedAt += 60;
      expect((yield* detect(stack)).resources[ADDRESS.fqn]?.action).toBe("unchanged");
      fake.row.enableDockerCleanup = false;
      expect((yield* detect(stack)).resources[ADDRESS.fqn]?.action).toBe("unchanged");
      fake.row.logCleanupCron = "0 1 * * *";
      expect((yield* detect(stack)).resources[ADDRESS.fqn]?.action).toBe("drifted");
      expect(writes()).toEqual([
        { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
      ]);
      expect((yield* repair(stack)).resources[ADDRESS.fqn]?.action).toBe("repaired");
      expect(fake.row.logCleanupCron).toBe("17 3 * * 1");
      expect(fake.row.enableDockerCleanup).toBe(false);
    }),
  );

  test.provider("reports a schedule it would not write as drift, and repair clears it", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ logCleanupCron: "17 3 * * 1" }));
      fake.row.logCleanupCron = `not a cron ${METRICS_CANARY}`;
      const found = (yield* detect(stack)).resources[ADDRESS.fqn];
      expect(found?.action).toBe("drifted");
      expect(found?.attr).toEqual({ ...claimAttributes, invalidLogCleanupCron: true });
      const repaired = (yield* repair(stack)).resources[ADDRESS.fqn];
      expect(repaired?.attr).toEqual({ ...claimAttributes, logCleanupCron: "17 3 * * 1" });
      expect((yield* recorded(stack))?.attr).toEqual(repaired?.attr);
    }),
  );

  test.provider("repair refuses a parallel limit whose acknowledgement was removed", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ buildsConcurrency: 2, acknowledgeNoSshBuilds: true }));
      yield* rewrite(stack, (row) => ({ ...row, props: { buildsConcurrency: 2 } }));
      fake.row.buildsConcurrency = 1;
      fake.sent.length = 0;
      const result = yield* failure(repair(stack));
      expect(JSON.stringify(result ?? {})).toMatch(/SshBuildsUnacknowledged/);
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("destroy writes nothing, and a new claim needs adoption", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ enableDockerCleanup: false }));
      fake.sent.length = 0;
      yield* stack.destroy();
      expect(writes()).toEqual([]);
      expect(fake.row.enableDockerCleanup).toBe(false);
      expect(
        yield* Effect.flatMap(providerOf(), (provider) => provider.list!()).pipe(direct()),
      ).toEqual([]);
      expect(yield* recorded(stack)).toBeUndefined();
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "OwnedBySomeoneElse",
      });
      expect(yield* claim(stack)).toEqual(claimAttributes);
    }),
  );

  test.provider("a retained policy is forgotten without a write, and its setting stays", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = scratch();
      yield* stack.deploy(declare().pipe(adopt(true), RemovalPolicy.retain()));
      yield* stack.deploy(declare({ enableDockerCleanup: false }).pipe(RemovalPolicy.retain()));
      fake.sent.length = 0;
      yield* stack.destroy();
      expect(writes()).toEqual([]);
      expect(fake.row.enableDockerCleanup).toBe(false);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );
});

describe("InstanceMaintenancePolicy props", () => {
  for (const [field, value, label = JSON.stringify(value).slice(0, 20)] of [
    ["buildsConcurrency", 0],
    ["buildsConcurrency", 101],
    ["buildsConcurrency", 1.5],
    ["buildsConcurrency", "2"],
    ["buildsConcurrency", null],
    ["buildsConcurrency", Number.NaN, "NaN"],
    ["buildsConcurrency", Number.POSITIVE_INFINITY, "positive infinity"],
    ["enableDockerCleanup", null],
    ["enableDockerCleanup", 0],
    ["enableDockerCleanup", "true"],
    ["logCleanupCron", ""],
    ["logCleanupCron", "0 0 * *"],
    ["logCleanupCron", "0 0 * * * *"],
    ["logCleanupCron", "0  0 * * *"],
    ["logCleanupCron", "@daily"],
    ["logCleanupCron", " "],
    ["logCleanupCron", "0 0 * * *\n"],
    ["logCleanupCron", "2026-01-01T00:00:00Z"],
    ["logCleanupCron", 17],
    ["logCleanupCron", "60 0 * * *"],
    ["logCleanupCron", "*/0 * * * *"],
    ["logCleanupCron", "1,,2 * * * *"],
    ["logCleanupCron", "0 0 * JAN *"],
    ["logCleanupCron", "0 0 30 2 *"],
    ["logCleanupCron", "0 0 31 4 *"],
    ["logCleanupCron", "5/2 * * * *"],
    ["logCleanupCron", `0 0 * * * ${"x".repeat(300)}`],
    ["acknowledgeNoSshBuilds", false],
    ["serverId", "server-1"],
  ] as const) {
    test.provider(`refuses ${field} ${label} before any request`, () =>
      Effect.gen(function* () {
        fake.reset();
        const stack = yield* claimed;
        fake.sent.length = 0;
        const error = yield* failure(stack.deploy(declare({ [field]: value } as never)));
        expect(error).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyInvalidProps",
          field,
        });
        if (typeof value === "string" && value.length > 5) {
          expect(error.message).not.toContain(value);
        }
        expect(fake.sent).toEqual([]);
      }),
    );
  }

  test.provider("accepts the bounds of the build limit, false and null", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(declare({ buildsConcurrency: 100, acknowledgeNoSshBuilds: true }));
      expect(fake.row.buildsConcurrency).toBe(100);
      yield* stack.deploy(
        declare({ buildsConcurrency: 1, enableDockerCleanup: false, logCleanupCron: null }),
      );
      expect(values()).toEqual({
        buildsConcurrency: 1,
        enableDockerCleanup: false,
        logCleanupCron: null,
      });
    }),
  );

  test.provider("accepts the schedules Dokploy runs", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      for (const cron of ["*/15 * * * *", "0 0 29 2 *", "0 0 * * 7", "0,30 8-18/2 1-7 1-12 1-5"]) {
        yield* stack.deploy(declare({ logCleanupCron: cron }));
        expect(fake.row.logCleanupCron).toBe(cron);
      }
    }),
  );

  test.provider("refuses a schedule Dokploy refuses, and says what to change", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      for (const cron of ["*,5 * * * *", "0 0 * * 0,7"]) {
        const error = yield* failure(stack.deploy(declare({ logCleanupCron: cron })));
        expect(error).toMatchObject({
          _tag: "Dokploy.InstanceMaintenancePolicyInvalidProps",
          field: "logCleanupCron",
        });
        expect(error.message).toContain("Name each value once");
      }
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("checks resolved props while others wait on a resource", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      fake.sent.length = 0;
      const error = yield* failure(
        stack.deploy(
          Effect.gen(function* () {
            const echo = yield* Echo("Echo", { value: null });
            return yield* declare({
              logCleanupCron: echo.value as never,
              buildsConcurrency: 4,
            });
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.InstanceMaintenancePolicySshBuildsUnacknowledged",
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("writes a value that waited on another resource", () =>
    Effect.gen(function* () {
      fake.reset();
      const stack = yield* claimed;
      yield* stack.deploy(
        Effect.gen(function* () {
          const echo = yield* Echo("Echo", { value: "17 3 * * 1" });
          return yield* declare({ logCleanupCron: echo.value as never });
        }),
      );
      expect(fake.row.logCleanupCron).toBe("17 3 * * 1");
    }),
  );
});

describe("InstanceMaintenancePolicy telemetry", () => {
  test.provider(
    "keeps the metrics token and a hidden schedule out of state, drift results, errors, logs and spans",
    () =>
      Effect.gen(function* () {
        fake.reset();
        fake.row.logCleanupCron = `hidden ${METRICS_CANARY}`;
        const { logger, logged } = recordingLogger();
        const traced = recordingTracer();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
        const stack = scratch();
        yield* telemetry(claim(stack));
        fake.once("settings.updateLogCleanup", appliedThenLost);
        const lostError = yield* telemetry(
          failure(stack.deploy(declare({ logCleanupCron: null }))),
        );
        fake.row.logCleanupCron = `hidden ${METRICS_CANARY}`;
        const policy = yield* telemetry(stack.deploy(declare({ logCleanupCron: "17 3 * * 1" })));
        fake.row.logCleanupCron = `hidden ${METRICS_CANARY}`;
        const detected = yield* telemetry(detect(stack));
        expect(detected.resources[ADDRESS.fqn]?.action).toBe("drifted");
        const persisted = yield* recorded(stack);
        expect(persisted?.attr).toEqual({ ...claimAttributes, logCleanupCron: "17 3 * * 1" });
        const found = yield* telemetry(
          Effect.flatMap(providerOf(), (provider) => provider.lookup!({})).pipe(direct()),
        );
        yield* telemetry(stack.destroy());
        for (const text of [
          JSON.stringify(policy),
          JSON.stringify(detected),
          JSON.stringify(persisted),
          JSON.stringify(found),
          JSON.stringify(lostError),
          String(lostError.message),
          ...logged,
          ...traced.spans.map(exportedWithValue),
        ]) {
          expect(text).not.toContain(METRICS_CANARY);
          expect(text).not.toContain(OWNER_KEY);
        }
        expect(traced.spans.map((span) => span.name)).toContain(
          "Dokploy.settings.updateLogCleanup",
        );
      }),
  );
});
