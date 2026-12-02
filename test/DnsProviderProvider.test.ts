import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import {
  Cause,
  Config,
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Logger,
  Redacted,
  References,
} from "effect";
import {
  DnsProvider,
  DnsProviderProvider,
  type DnsProviderAttributes,
  type DnsProviderConfig,
} from "../src/DnsProvider.ts";
import { Target } from "../src/internal/Target.ts";
import { compactMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import {
  fakeIntegrations,
  INTEGRATION_CANARY,
  lost,
  OTHER_ORGANIZATION,
  type Intercept,
} from "./fakeIntegrations.ts";
import { failure } from "./fakeOrg.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exported, recordingLogger, recordingTracer, telemetryDebug } from "./telemetry.ts";

// The DnsProvider provider driven by the Alchemy engine, against a fake
// Dokploy that keeps DNS providers in memory and masks their secrets in
// every read, as Dokploy does.

const fake = fakeIntegrations();

const layer = (dokploy: { readonly layer: Layer.Layer<any> } = fake) =>
  Layer.effect(Providers, Provider.collection([DnsProvider])).pipe(
    Layer.provide(DnsProviderProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
  );

const { test } = Test.make({ providers: layer() as never });

/** In every secret the props declare; never in attributes, errors, logs or spans. */
const CANARY = "alchemy-test-dns-canary-5d21";

const secret = (label: string) => Redacted.make(label + "-" + CANARY);

const CONFIGS: Record<DnsProviderConfig["providerType"], DnsProviderConfig> = {
  cloudflare: { providerType: "cloudflare", apiToken: secret("cf") },
  route53: {
    providerType: "route53",
    accessKeyId: "alchemy-test-key-id",
    secretAccessKey: secret("aws"),
  },
  porkbun: { providerType: "porkbun", apiKey: secret("pk"), secretApiKey: secret("pks") },
  infomaniak: { providerType: "infomaniak", apiToken: secret("im") },
  ovh: {
    providerType: "ovh",
    applicationKey: "alchemy-test-app-key",
    applicationSecret: secret("ovh"),
    consumerKey: secret("ck"),
    zone: "alchemy-test.invalid",
  },
};

/** The request config of `config`, secrets unwrapped. */
const sent = (config: DnsProviderConfig) =>
  Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );

const ROUTE53 = CONFIGS.route53 as Extract<DnsProviderConfig, { providerType: "route53" }>;

const declare = (config: DnsProviderConfig = CONFIGS.cloudflare) => DnsProvider("Dns", { config });

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

const recorded = (stack: ScratchStack, fqn = "Dns") =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn,
    })) as unknown as Row | undefined;
  });

const markerOf = (stack: ScratchStack, dnsProviderId = "dns-1") =>
  compactMarker({ stack: stack.name, stage: stack.stage, logicalId: "Dns" }, dnsProviderId);

/** The writes the fake received, in order. */
const writes = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) => /^dnsProvider\.(create|update|remove)$/.test(procedure));

const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const TOKEN = /^alchemy-attempt-[0-9a-f-]{36}$/;

describe("DnsProvider of each type", () => {
  for (const [type, config] of Object.entries(CONFIGS)) {
    test.provider(
      "creates a " + type + " provider under its token, writes the marker and every secret",
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const dns = yield* stack.deploy(declare(config));
          expect(writes()).toEqual(["dnsProvider.create", "dnsProvider.update"]);
          const [create] = fake.bodies("dnsProvider.create");
          expect(create.name).toMatch(TOKEN);
          expect(create.config).toEqual(sent(config));
          expect(fake.bodies("dnsProvider.update")).toEqual([
            { dnsProviderId: "dns-1", name: markerOf(stack), config: sent(config) },
          ]);
          expect(markerOf(stack).length).toBeLessThanOrEqual(64);
          expect(dns).toMatchObject({
            dnsProviderId: "dns-1",
            providerType: type,
            markerValue: markerOf(stack),
            target: stamp,
          });
          expect(JSON.stringify(dns)).not.toContain(CANARY);
          yield* stack.destroy();
          expect(writes().at(-1)).toBe("dnsProvider.remove");
          expect(fake.dns.size).toBe(0);
        }),
    );
  }

  test.provider("records identifiers and settings, never Porkbun's API key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const route53 = yield* stack.deploy(declare(CONFIGS.route53));
      expect(route53.settings).toEqual({ accessKeyId: "alchemy-test-key-id" });
      const porkbun = yield* stack.deploy(declare(CONFIGS.porkbun));
      expect(porkbun.settings).toEqual({});
      const ovh = yield* stack.deploy(declare(CONFIGS.ovh));
      expect(ovh.settings).toEqual({
        endpoint: "ovh-eu",
        applicationKey: "alchemy-test-app-key",
        zone: "alchemy-test.invalid",
      });
    }),
  );
});

describe("DnsProvider updates", () => {
  test.provider("writes nothing for unchanged props, and writes a changed secret", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare());
      expect(writes()).toHaveLength(2);
      yield* stack.deploy(declare({ providerType: "cloudflare", apiToken: secret("rotated") }));
      expect(writes()).toHaveLength(3);
      expect(fake.dns.get("dns-1")!.config.apiToken).toBe("rotated-" + CANARY);
    }),
  );

  test.provider("switches the type in place with every new secret", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const dns = yield* stack.deploy(declare(CONFIGS.route53));
      expect(dns).toMatchObject({ dnsProviderId: "dns-1", providerType: "route53" });
      expect(fake.bodies("dnsProvider.update").at(-1)).toEqual({
        dnsProviderId: "dns-1",
        name: markerOf(stack),
        config: sent(CONFIGS.route53),
      });
      expect(writes()).not.toContain("dnsProvider.remove");
    }),
  );

  test.provider("writes back an identifier changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(CONFIGS.route53));
      fake.dns.get("dns-1")!.config.accessKeyId = "theirs";
      yield* stack.deploy(declare(CONFIGS.route53));
      expect(fake.dns.get("dns-1")!.config.accessKeyId).toBe("alchemy-test-key-id");
      expect(writes()).toHaveLength(3);
    }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(CONFIGS.route53));
      once("dnsProvider.update", (_body, _url, real) => {
        const reply = real();
        fake.dns.get("dns-1")!.config.accessKeyId = "theirs";
        return reply;
      });
      const error = yield* Effect.flip(
        stack.deploy(declare({ ...CONFIGS.route53, secretAccessKey: secret("new") } as never)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DnsProviderWriteNotApplied",
        dnsProviderId: "dns-1",
        fields: ["config.accessKeyId"],
      });
    }),
  );

  test.provider("makes a DNS provider removed outside the stack again", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.dns.clear();
      const again = yield* stack.deploy(declare());
      expect(again.dnsProviderId).toBe("dns-2");
    }),
  );

  test.provider("writes nothing to a DNS provider whose name changed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.dns.get("dns-1")!.name = "theirs";
      const error = yield* Effect.flip(stack.deploy(declare(CONFIGS.infomaniak)));
      expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderOwnershipChanged" });
      expect(writes()).toHaveLength(2);
    }),
  );
});

describe("DnsProvider interruptions", () => {
  test.provider("keeps the token in state before the create is sent, and retries it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const atSend: Array<Row | undefined> = [];
      once(
        "dnsProvider.create",
        () =>
          Effect.map(recorded(stack), (row) => {
            atSend.push(row);
            return lost;
          }) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error._tag).toBe("Dokploy.DnsProviderCreateUnconfirmed");
      const attr = (yield* recorded(stack))!.attr;
      expect(atSend).toEqual([expect.objectContaining({ attr })]);
      expect(attr.dnsProviderId).toBeUndefined();
      const dns = yield* stack.deploy(declare());
      expect(fake.bodies("dnsProvider.create").map((body) => body.name)).toEqual([
        "alchemy-attempt-" + attr.attempt,
        "alchemy-attempt-" + attr.attempt,
      ]);
      expect(dns.dnsProviderId).toBe("dns-1");
    }),
  );

  test.provider("claims the row a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("dnsProvider.create", appliedThenLost);
      once("dnsProvider.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      const dns = yield* stack.deploy(declare());
      expect(dns.dnsProviderId).toBe("dns-1");
      expect(writes().filter((write) => write === "dnsProvider.create")).toHaveLength(1);
      expect(fake.dns.get("dns-1")!.name).toBe(markerOf(stack));
    }),
  );

  test.provider("destroys the row a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("dnsProvider.create", appliedThenLost);
      once("dnsProvider.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.dns.size).toBe(0);
    }),
  );

  test.provider("finishes a row whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("dnsProvider.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const dns = yield* stack.deploy(declare());
      expect(dns.markerValue).toBe(markerOf(stack));
    }),
  );

  test.provider("resumes a refused destroy as a write to the same row", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("dnsProvider.remove", () => lost);
      yield* destroyFailure(stack);
      expect((yield* recorded(stack))!.status).toBe("deleting");
      const dns = yield* stack.deploy(declare(CONFIGS.infomaniak));
      expect(dns).toMatchObject({ dnsProviderId: "dns-1", providerType: "infomaniak" });
    }),
  );
});

describe("DnsProvider drift repair", () => {
  const repair = (stack: ScratchStack): Effect.Effect<Drift.DriftResult, any> =>
    Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  test.provider("recreates nothing it cannot record, so a deploy makes one DNS provider", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.dns.clear();
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({ _tag: "Dokploy.DnsProviderRepairNeedsDeploy" });
      expect(writes()).toEqual(["dnsProvider.create", "dnsProvider.update"]);
    }),
  );
});

describe("DnsProvider refusals before any write", () => {
  for (const [title, config, field] of [
    [
      "a secret that is not Redacted",
      { ...CONFIGS.cloudflare, apiToken: CANARY },
      "config.apiToken",
    ],
    [
      "Dokploy's mask as a secret",
      { ...CONFIGS.cloudflare, apiToken: Redacted.make("********") },
      "config.apiToken",
    ],
    ["a missing secret", { providerType: "route53", accessKeyId: "a" }, "config.secretAccessKey"],
    ["an unknown type", { providerType: "bind9" }, "config.providerType"],
    ["a field of another type", { ...CONFIGS.cloudflare, zone: "z" }, "config.zone"],
    ["an unknown OVH endpoint", { ...CONFIGS.ovh, endpoint: "ovh-mars" }, "config.endpoint"],
  ] as const) {
    test.provider("refuses " + title, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(config as never)));
        expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderInvalidProps", field });
        expect(JSON.stringify(error) + String(error.message)).not.toContain(CANARY);
        expect(writes()).toEqual([]);
      }),
    );
  }

  test.provider("refuses to adopt a DNS provider", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(
          DnsProvider("Dns", { config: CONFIGS.cloudflare, dnsProviderId: "x" } as never),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderUnsupported", reason: "adoption" });
    }),
  );

  const cases = [
    [
      "a secret that is not Redacted",
      (later: string) =>
        declare({ ...ROUTE53, accessKeyId: later, secretAccessKey: CANARY as never }),
    ],
    [
      "a secret given as a Config of a plain string",
      (later: string) =>
        declare({
          ...ROUTE53,
          accessKeyId: later,
          secretAccessKey: Config.succeed(CANARY) as never,
        }),
    ],
    [
      "Dokploy's mask",
      (later: string) =>
        declare({
          ...ROUTE53,
          accessKeyId: later,
          secretAccessKey: Redacted.make("********"),
        }),
    ],
    [
      "a secret that is not Redacted given to the constructor yielding it gives",
      (later: string) =>
        Effect.flatMap(DnsProvider, (make) =>
          make("Dns", {
            config: { ...ROUTE53, accessKeyId: later, secretAccessKey: CANARY as never },
          } as never),
        ),
    ],
    [
      "a secret that is not Redacted in props given as an Effect",
      (later: string) =>
        DnsProvider(
          "Dns",
          Effect.succeed({
            config: { ...ROUTE53, accessKeyId: later, secretAccessKey: CANARY as never },
          }) as never,
        ),
    ],
  ] as const;
  for (const [title, declared] of cases) {
    test.provider("refuses " + title + " at declaration, recording and showing nothing", (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const { logger, logged } = recordingLogger();
        const exit = yield* Effect.exit(
          stack.deploy(
            Effect.gen(function* () {
              const upstream = yield* DnsProvider("Upstream", { config: CONFIGS.cloudflare });
              return yield* declared(upstream.dnsProviderId as never);
            }),
          ),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
        expect(error).toMatchObject({
          _tag: "Dokploy.DnsProviderInvalidProps",
          field: "config.secretAccessKey",
        });
        for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
          expect(text).not.toContain(CANARY);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(writes()).toEqual([]);
      }),
    );
  }
});

describe("DnsProvider admission", () => {
  for (const [title, routes, reason] of [
    ["on Dokploy Cloud", { "settings.isCloud": ok(true) }, "cloud"],
    [
      "with a member's API key",
      { "user.get": ok({ organizationId: "org-1", role: "member" }) },
      "role",
    ],
  ] as const) {
    const other = fakeIntegrations(routes);
    const { test: otherTest } = Test.make({ providers: layer(other) as never });
    otherTest.provider("refuses " + title + " before any write", (stack) =>
      Effect.gen(function* () {
        other.reset();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderUnsupported", reason });
        expect(other.sent.filter((call) => /create|update|remove/.test(call.procedure))).toEqual(
          [],
        );
      }),
    );
  }
});

describe("DnsProvider destroy admission", () => {
  const role = { value: "owner" };
  const switchable = fakeIntegrations({
    "user.get": () => ok({ organizationId: "org-1", role: role.value }),
  });
  const { test: switchableTest } = Test.make({ providers: layer(switchable) as never });
  switchableTest.provider(
    "removes nothing with a key that is not an owner's or an admin's",
    (stack) =>
      Effect.gen(function* () {
        switchable.reset();
        role.value = "owner";
        yield* stack.deploy(declare());
        role.value = "auditor";
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderUnsupported", reason: "role" });
        expect(switchable.sent.map((call) => call.procedure)).not.toContain("dnsProvider.remove");
        expect(switchable.dns.size).toBe(1);
        role.value = "owner";
        yield* stack.destroy();
        expect(switchable.dns.size).toBe(0);
      }),
  );
});

describe("DnsProvider destroy", () => {
  test.provider("removes nothing whose name is not this resource's marker", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.dns.get("dns-1")!.name = "theirs";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderOwnershipChanged" });
      expect(fake.dns.size).toBe(1);
    }),
  );

  test.provider("fails when the DNS provider is still there after the removal", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("dnsProvider.remove", () => ok(true));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderDeleteUnconfirmed" });
    }),
  );

  test.provider("counts a DNS provider removed outside the stack as deleted", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.dns.clear();
      yield* stack.destroy();
      expect(writes()).toEqual(["dnsProvider.create", "dnsProvider.update"]);
    }),
  );

  test.provider("never reads another organization's row as gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.dns.get("dns-1")!.organizationId = OTHER_ORGANIZATION;
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.DnsProviderOfAnotherOrganization" });
      expect(writes()).not.toContain("dnsProvider.remove");
    }),
  );
});

describe("DnsProvider secrets", () => {
  test.provider(
    "keeps every secret out of attributes, checkpoints, errors, logs and spans",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const { logger, logged } = recordingLogger();
        const traced = recordingTracer();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
        // A name clash answers a 500 that quotes the query, secrets included.
        once("dnsProvider.create", (body) =>
          failure(
            "dnsProvider.create",
            500,
            "Failed query: insert ... params: " + JSON.stringify(body) + "," + INTEGRATION_CANARY,
          ),
        );
        const clash = yield* telemetry(Effect.flip(stack.deploy(declare(CONFIGS.porkbun))));
        expect(clash._tag).toBe("Dokploy.DnsProviderCreateUnconfirmed");
        const checkpoint = (yield* recorded(stack))!.attr;
        const dns = yield* telemetry(stack.deploy(declare(CONFIGS.porkbun)));
        yield* telemetry(stack.destroy());
        for (const text of [
          JSON.stringify(State.encodeState(dns)),
          JSON.stringify(State.encodeState(checkpoint)),
          JSON.stringify(clash),
          String(clash.message),
          ...logged,
          ...traced.spans.map(exported),
        ]) {
          expect(text).not.toContain(CANARY);
          expect(text).not.toContain(INTEGRATION_CANARY);
        }
        expect(traced.spans.map((span) => span.name)).toContain("Dokploy.dnsProvider.one");
      }),
  );
});

const hooks = providerOf<DnsProvider>("Dokploy.DnsProvider");

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, env: Record<string, string> = {}) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

describe("DnsProvider hooks", () => {
  it.effect("lists only DNS providers a stack created, for the nuke origin", () =>
    Effect.gen(function* () {
      fake.reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Dns" };
      const add = (dnsProviderId: string, name: string) =>
        fake.dns.set(dnsProviderId, {
          dnsProviderId,
          name,
          providerType: "cloudflare",
          config: { providerType: "cloudflare", apiToken: INTEGRATION_CANARY },
          organizationId: "org-1",
        });
      add("d1", compactMarker(owner, "d1"));
      add("copy", compactMarker(owner, "d1"));
      add("plain", "alchemy-test-plain");
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      expect((yield* Effect.flip(provide(listing)))._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed: Array<DnsProviderAttributes> = yield* provide(listing, {
        DOKPLOY_NUKE_ORIGIN: stamp.origin,
      });
      expect(listed.map((item) => item.dnsProviderId)).toEqual(["d1"]);
      expect(JSON.stringify(listed)).not.toContain(INTEGRATION_CANARY);
      const nuke = (output: DnsProviderAttributes) =>
        provide(
          Effect.flatMap(hooks, (provider) =>
            provider.delete({
              id: "Dns",
              fqn: "Dns",
              instanceId: "i",
              olds: {} as never,
              output,
              session: {} as never,
              bindings: [],
              force: true,
            } as never),
          ),
        );
      const copy = { ...listed[0]!, dnsProviderId: "copy" };
      expect(yield* Effect.flip(nuke(copy))).toMatchObject({
        _tag: "Dokploy.DnsProviderOwnershipChanged",
      });
      yield* nuke(listed[0]!);
      expect([...fake.dns.keys()].toSorted()).toEqual(["copy", "plain"]);
    }),
  );
});

const provideRows =
  (rows: Record<string, unknown>, resources: Record<string, unknown> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(layer()),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(State.State, State.InMemoryService({ nuke: { test: rows } } as never)),
      Effect.provideService(Stack, { name: "nuke", resources } as never),
      Effect.provideService(Stage, "test"),
    );

describe("DnsProvider state it does not own", () => {
  const output = {
    dnsProviderId: "dns-1",
    providerType: "cloudflare",
    settings: {},
    target: stamp,
    markerValue: "alchemy-o1-x-dns-1",
  } satisfies DnsProviderAttributes;
  const props = { config: CONFIGS.cloudflare };
  const args = {
    id: "Res",
    fqn: "Res",
    instanceId: "instance",
    olds: props as never,
    news: props as never,
    output: output as never,
    oldBindings: [],
    newBindings: [],
    bindings: [],
    session: undefined as never,
  };
  const calls = {
    diff: (provider: any) => provider.diff(args),
    read: (provider: any) => provider.read(args),
    reconcile: (provider: any) => provider.reconcile(args),
    delete: (provider: any) => provider.delete(args),
  } as const;
  const otherType = {
    status: "created",
    fqn: "Res",
    logicalId: "Res",
    instanceId: "instance",
    namespace: undefined,
    resourceType: "Dokploy.Tag",
    props: {},
    attr: undefined,
    providerVersion: 0,
    bindings: [],
    downstream: [],
  };

  for (const [hook, call] of Object.entries(calls)) {
    it.effect(hook + " refuses a state row of another resource type before any request", () =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(
          Effect.flatMap(hooks, call).pipe(provideRows({ Res: otherType })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DnsProviderTypeChanged",
          fqn: "Res",
          recordedType: "Dokploy.Tag",
        });
        expect(fake.sent).toEqual([]);
      }),
    );
  }

  for (const [hook, call] of Object.entries(calls).filter(([hook]) => hook !== "delete")) {
    it.effect(hook + " refuses a declaration that claims a former fqn before any request", () =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(
          Effect.flatMap(hooks, call).pipe(provideRows({}, { Res: { FormerFqns: ["Old"] } })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DnsProviderRenameUnsupported",
          fqn: "Res",
          formerFqns: ["Old"],
        });
        expect(fake.sent).toEqual([]);
      }),
    );
  }
});
