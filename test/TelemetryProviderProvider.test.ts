import { createHash } from "node:crypto";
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
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import {
  HIDDEN_SITE,
  OWNER_KEY,
  TelemetryProvider,
  TelemetryProviderProvider,
  type TelemetryProviderAttributes,
  type TelemetryProviderProps,
} from "../src/TelemetryProvider.ts";
import { fakeIntegrations, INTEGRATION_CANARY, lost } from "./fakeIntegrations.ts";
import { failure } from "./fakeOrg.ts";
import {
  destroyFailure,
  driftWith,
  inPlan,
  providerOf,
  recordedAt,
  stamp,
} from "./providerHarness.ts";
import { appliedThenLost, ok, onceOn } from "./recordingDokploy.ts";
import {
  exported,
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// The TelemetryProvider provider driven by the Alchemy engine, against a
// fake Dokploy that keeps telemetry providers in memory, never returns
// their endpoint or credentials, merges `extraConfig` key by key, and
// reports a `warning` for a shipping change to a provider bound to an agent.

const fake = fakeIntegrations();

const layer = (dokploy: { readonly layer: Layer.Layer<any> } = fake) =>
  Layer.effect(Providers, Provider.collection([TelemetryProvider])).pipe(
    Layer.provide(TelemetryProviderProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
  );

const { test } = Test.make({ providers: layer() as never });

/** In every secret the props declare; never in attributes, errors, logs or spans. */
const CANARY = "alchemy-test-telemetry-canary-71c0";

const secret = (label: string) => Redacted.make(label + "-" + CANARY);

const loki = (change: Partial<TelemetryProviderProps> = {}): TelemetryProviderProps => ({
  name: "alchemy-test-logs",
  providerType: "loki",
  signals: ["logs"],
  endpoint: "http://127.0.0.1:1/loki",
  apiKey: secret("loki"),
  extraConfig: { username: "alchemy-test", tenantId: "alchemy-test-tenant" },
  ...change,
});

const datadog = (extraConfig: Record<string, string> = {}): TelemetryProviderProps => ({
  name: "alchemy-test-dd",
  providerType: "datadog",
  signals: ["logs"],
  apiKey: secret("dd"),
  extraConfig,
});

const declare = (props: TelemetryProviderProps = loki()) => TelemetryProvider("Logs", props);

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

const recorded = (stack: ScratchStack, fqn = "Logs") => recordedAt<Row>(stack, fqn);

const markerOf = (stack: ScratchStack, telemetryProviderId = "telemetry-1") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: "Logs" },
    "created",
    telemetryProviderId,
  );

const writes = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) => /^telemetryProvider\.(create|update|remove)$/.test(procedure));

const once = onceOn(fake.intercepts);

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

describe("TelemetryProvider create and destroy", () => {
  test.provider(
    "creates it disabled under its token, then writes every field and the marker",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const logs = yield* stack.deploy(declare());
        expect(writes()).toEqual(["telemetryProvider.create", "telemetryProvider.update"]);
        const [create] = fake.bodies("telemetryProvider.create");
        expect(create).toMatchObject({
          name: "alchemy-test-logs",
          providerType: "loki",
          signals: ["logs"],
          endpoint: "http://127.0.0.1:1/loki",
          apiKey: "loki-" + CANARY,
          enabled: false,
        });
        expect(create.extraConfig[OWNER_KEY]).toMatch(TOKEN);
        expect(fake.bodies("telemetryProvider.update")).toEqual([
          {
            telemetryProviderId: "telemetry-1",
            name: "alchemy-test-logs",
            providerType: "loki",
            signals: ["logs"],
            endpoint: "http://127.0.0.1:1/loki",
            apiKey: "loki-" + CANARY,
            extraConfig: {
              username: "alchemy-test",
              tenantId: "alchemy-test-tenant",
              [OWNER_KEY]: markerOf(stack),
            },
            enabled: true,
          },
        ]);
        expect(logs).toMatchObject({
          telemetryProviderId: "telemetry-1",
          name: "alchemy-test-logs",
          providerType: "loki",
          signals: ["logs"],
          extraConfig: { username: "alchemy-test", tenantId: "alchemy-test-tenant" },
          enabled: true,
          credentials: ["endpoint", "apiKey"],
          endpointDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
          markerValue: markerOf(stack),
          target: stamp,
        });
        expect(JSON.stringify(logs)).not.toContain(CANARY);
        expect(JSON.stringify(logs)).not.toContain("127.0.0.1");
        yield* stack.destroy();
        expect(writes().at(-1)).toBe("telemetryProvider.remove");
        expect(fake.telemetry.size).toBe(0);
      }),
  );

  test.provider("sends the signals in Dokploy's order", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const metrics = yield* stack.deploy(
        declare({
          name: "alchemy-test-dd",
          providerType: "datadog",
          signals: ["metrics", "logs"],
          apiKey: secret("dd"),
          enabled: false,
        }),
      );
      expect(fake.bodies("telemetryProvider.update")[0].signals).toEqual(["logs", "metrics"]);
      expect(metrics).toMatchObject({ signals: ["logs", "metrics"], enabled: false });
    }),
  );
});

describe("TelemetryProvider updates", () => {
  test.provider("writes nothing for unchanged props, and writes a changed secret", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare());
      expect(writes()).toHaveLength(2);
      yield* stack.deploy(declare(loki({ apiKey: secret("rotated") })));
      expect(writes()).toHaveLength(3);
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe("rotated-" + CANARY);
    }),
  );

  test.provider("drops a setting by clearing the settings, then writing them back whole", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const logs = yield* stack.deploy(
        declare(loki({ extraConfig: { username: "alchemy-test" } })),
      );
      const [, reset, full] = fake.bodies("telemetryProvider.update");
      expect(reset).toEqual({
        telemetryProviderId: "telemetry-1",
        extraConfig: null,
        enabled: false,
      });
      expect(full.extraConfig).toEqual({ username: "alchemy-test", [OWNER_KEY]: markerOf(stack) });
      expect(fake.telemetry.get("telemetry-1")!.extraConfig).toEqual({
        username: "alchemy-test",
        [OWNER_KEY]: markerOf(stack),
      });
      expect(logs.extraConfig).toEqual({ username: "alchemy-test" });
      expect(logs.extraConfigReset).toBeUndefined();
    }),
  );

  test.provider(
    "records the reset before it is sent, and finishes it on the next deploy",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const atSend: Array<Row | undefined> = [];
        once(
          "telemetryProvider.update",
          (_body, _url, real) =>
            Effect.map(recorded(stack), (row) => {
              atSend.push(row);
              real();
              return lost;
            }) as never,
        );
        const dropped = loki({ extraConfig: { username: "alchemy-test" } });
        yield* Effect.flip(stack.deploy(declare(dropped)));
        expect(atSend[0]!.attr.extraConfigReset).toBe(true);
        expect(fake.telemetry.get("telemetry-1")!.extraConfig).toBeNull();
        const logs = yield* stack.deploy(declare(dropped));
        expect(logs).toMatchObject({ extraConfig: { username: "alchemy-test" } });
        expect(fake.telemetry.get("telemetry-1")!.extraConfig[OWNER_KEY]).toBe(markerOf(stack));
      }),
  );

  test.provider(
    "disables the row while a reset that removed the Datadog site is unfinished",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare(datadog({ site: "datadoghq.eu" })));
        // The reset lands; the full write with the new key never arrives.
        once("telemetryProvider.update", (_body, _url, real) => {
          once("telemetryProvider.update", () => lost);
          return real();
        });
        const rotated = { ...datadog(), apiKey: secret("dd-rotated") };
        yield* Effect.flip(stack.deploy(declare(rotated)));
        const row = fake.telemetry.get("telemetry-1")!;
        expect(row).toMatchObject({ extraConfig: null, apiKey: "dd-" + CANARY, enabled: false });
        const dd = yield* stack.deploy(declare(rotated));
        expect(dd).toMatchObject({ extraConfig: {}, enabled: true });
        expect(row).toMatchObject({ apiKey: "dd-rotated-" + CANARY, enabled: true });
      }),
  );

  test.provider("refuses to drop a setting of a type with required ones", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const splunk = (extraConfig: Record<string, string>): TelemetryProviderProps => ({
        name: "alchemy-test-splunk",
        providerType: "splunk_hec",
        signals: ["logs", "metrics"],
        endpoint: "http://127.0.0.1:1/",
        apiKey: secret("hec"),
        extraConfig,
      });
      yield* stack.deploy(declare(splunk({ metricsIndex: "m", index: "logs" })));
      const error = yield* Effect.flip(stack.deploy(declare(splunk({ metricsIndex: "m" }))));
      expect(error).toMatchObject({
        _tag: "Dokploy.TelemetryProviderInvalidProps",
        field: "extraConfig.index",
      });
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider("drops a signal and the setting only it needs in one change", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const splunk = (
        signals: TelemetryProviderProps["signals"],
        extraConfig: Record<string, string>,
      ): TelemetryProviderProps => ({
        name: "alchemy-test-splunk",
        providerType: "splunk_hec",
        signals,
        endpoint: "http://127.0.0.1:1/",
        apiKey: secret("hec"),
        extraConfig,
      });
      yield* stack.deploy(declare(splunk(["logs", "metrics"], { metricsIndex: "m", index: "l" })));
      // Dokploy refuses a write that leaves the row's signals without their required settings.
      once("telemetryProvider.update", (body, url, real) => {
        const row = fake.telemetry.get("telemetry-1")!;
        return body.extraConfig === null && (body.signals ?? row.signals).includes("metrics")
          ? failure("telemetryProvider.update", 400, "metricsIndex is required for metrics")
          : real();
      });
      const logs = yield* stack.deploy(declare(splunk(["logs"], { index: "l" })));
      expect(logs).toMatchObject({ signals: ["logs"], extraConfig: { index: "l" } });
      expect(fake.bodies("telemetryProvider.update").at(-2)).toEqual({
        telemetryProviderId: "telemetry-1",
        signals: ["logs"],
        extraConfig: null,
        enabled: false,
      });
    }),
  );

  test.provider("refuses to leave out a credential it sent before", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(stack.deploy(declare(loki({ apiKey: undefined }))));
      expect(error).toMatchObject({
        _tag: "Dokploy.TelemetryProviderInvalidProps",
        field: "apiKey",
      });
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider("switches the type in place with every new field", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const datadog = yield* stack.deploy(
        declare({
          name: "alchemy-test-logs",
          providerType: "datadog",
          signals: ["logs"],
          apiKey: secret("dd"),
        }),
      );
      expect(fake.bodies("telemetryProvider.update").at(-1)).toEqual({
        telemetryProviderId: "telemetry-1",
        name: "alchemy-test-logs",
        providerType: "datadog",
        signals: ["logs"],
        apiKey: "dd-" + CANARY,
        extraConfig: { [OWNER_KEY]: markerOf(stack) },
        enabled: true,
      });
      expect(datadog).toMatchObject({
        telemetryProviderId: "telemetry-1",
        providerType: "datadog",
        credentials: ["apiKey"],
        extraConfig: {},
      });
      expect(datadog.endpointDigest).toBeUndefined();
    }),
  );

  test.provider(
    "writes back a setting changed in the dashboard, and ignores keys no type reads",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const row = fake.telemetry.get("telemetry-1")!;
        row.extraConfig = { ...row.extraConfig, tenantId: "theirs", note: INTEGRATION_CANARY };
        const logs = yield* stack.deploy(declare());
        expect(fake.telemetry.get("telemetry-1")!.extraConfig.tenantId).toBe("alchemy-test-tenant");
        expect(JSON.stringify(logs)).not.toContain(INTEGRATION_CANARY);
      }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.update", (_body, _url, real) => {
        const reply = real();
        fake.telemetry.get("telemetry-1")!.enabled = false;
        return reply;
      });
      const error = yield* Effect.flip(
        stack.deploy(declare(loki({ name: "alchemy-test-renamed" }))),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.TelemetryProviderWriteNotApplied",
        fields: ["enabled"],
      });
    }),
  );

  test.provider("writes nothing to a provider whose marker changed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.get("telemetry-1")!.extraConfig[OWNER_KEY] = "theirs";
      const error = yield* Effect.flip(
        stack.deploy(declare(loki({ name: "alchemy-test-renamed" }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderOwnershipChanged" });
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider("makes a provider removed outside the stack again", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.clear();
      const again = yield* stack.deploy(declare());
      expect(again.telemetryProviderId).toBe("telemetry-2");
    }),
  );
});

describe("TelemetryProvider credentials at a new destination", () => {
  test.provider("refuses another endpoint origin with the same key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const moved = loki({ endpoint: "http://127.0.0.2:1/loki" });
      const error = yield* Effect.flip(stack.deploy(declare(moved)));
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderCredentialAtNewUrl" });
      expect(JSON.stringify(error) + String(error.message)).not.toContain("127.0.0");
      expect(writes()).toHaveLength(2);
      // A new key, or the explicit opt-in, goes through.
      yield* stack.deploy(declare({ ...moved, reuseCredentialAtNewUrl: true }));
      yield* stack.deploy(
        declare(loki({ endpoint: "http://127.0.0.3:1/loki", apiKey: secret("new") })),
      );
      expect(writes()).toHaveLength(4);
    }),
  );

  test.provider("refuses another Datadog site with the same key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(datadog({ site: "datadoghq.com" })));
      const error = yield* Effect.flip(stack.deploy(declare(datadog({ site: "datadoghq.eu" }))));
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderCredentialAtNewUrl" });
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider("compares with where a write whose answer was lost sent the key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.update", appliedThenLost);
      yield* Effect.flip(
        stack.deploy(declare(loki({ endpoint: "http://127.0.0.2:1/loki", apiKey: secret("b") }))),
      );
      // Dokploy may hold the first key at the first origin or the second
      // key at the second: neither moves without a new key.
      const error = yield* Effect.flip(
        stack.deploy(declare(loki({ endpoint: "http://127.0.0.2:1/loki" }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderCredentialAtNewUrl" });
    }),
  );

  test.provider("refuses the same key at a new origin for a provider made again", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.clear();
      const error = yield* Effect.flip(
        stack.deploy(declare(loki({ endpoint: "http://127.0.0.2:1/loki" }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderCredentialAtNewUrl" });
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider(
    "refuses the same replacement after a destroy that stopped once the removed row was drained",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.telemetry.clear();
        const moved = loki({ endpoint: "http://127.0.0.2:1/loki" });
        const refused = yield* Effect.flip(stack.deploy(declare(moved)));
        expect(refused._tag).toBe("Dokploy.TelemetryProviderCredentialAtNewUrl");
        // The destroy stops after it drains the removed generation, before
        // it drops the replacement's row.
        const state = yield* yield* State.State;
        const drop = state.delete;
        state.delete = () => Effect.die("stopped");
        yield* Effect.flip(stack.destroy()).pipe(
          Effect.ensuring(Effect.sync(() => (state.delete = drop))),
        );
        const row = (yield* recorded(stack))!;
        expect(row.status).toBe("deleting");
        expect((row as any).old).toBeUndefined();
        const error = yield* Effect.flip(stack.deploy(declare(moved)));
        expect(error._tag).toBe("Dokploy.TelemetryProviderCredentialAtNewUrl");
        expect(writes()).toEqual(["telemetryProvider.create", "telemetryProvider.update"]);
      }),
  );
});

describe("TelemetryProvider bound to an agent", () => {
  test.provider("renames a bound provider, and refuses a change to what it ships", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.bound.add("telemetry-1");
      const renamed = yield* stack.deploy(declare(loki({ name: "alchemy-test-renamed" })));
      expect(renamed.name).toBe("alchemy-test-renamed");
      for (const change of [
        loki({ name: "alchemy-test-renamed", endpoint: "http://127.0.0.1:1/loki2" }),
        loki({ name: "alchemy-test-renamed", apiKey: secret("rotated") }),
        loki({ name: "alchemy-test-renamed", enabled: false }),
        loki({
          name: "alchemy-test-renamed",
          extraConfig: { username: "alchemy-test", tenantId: "t" },
        }),
      ]) {
        const error = yield* Effect.flip(stack.deploy(declare(change)));
        expect(error).toMatchObject({
          _tag: "Dokploy.TelemetryProviderInUse",
          operation: "update",
          targets: ["dokploy-host"],
        });
      }
      expect(writes()).toHaveLength(3);
    }),
  );

  test.provider(
    "renames with the name alone, never restoring a key rotated in the dashboard",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const row = fake.telemetry.get("telemetry-1")!;
        row.apiKey = "dashboard-" + CANARY;
        fake.bound.add("telemetry-1");
        yield* stack.deploy(declare(loki({ name: "alchemy-test-renamed" })));
        expect(fake.bodies("telemetryProvider.update").at(-1)).toEqual({
          telemetryProviderId: "telemetry-1",
          name: "alchemy-test-renamed",
        });
        expect(row.apiKey).toBe("dashboard-" + CANARY);
      }),
  );

  test.provider("checkpoints a write whose agent rewrite failed, then reports it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      // Bound in the dashboard between the check and the write.
      once("telemetryProvider.update", (_body, _url, real) => {
        fake.bound.add("telemetry-1");
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare(loki({ enabled: false }))));
      expect(error).toMatchObject({
        _tag: "Dokploy.TelemetryAgentsNotReapplied",
        telemetryProviderId: "telemetry-1",
        targets: ["dokploy-host"],
      });
      expect(JSON.stringify(error) + String(error.message)).not.toContain(INTEGRATION_CANARY);
      expect((yield* recorded(stack))!.attr).toMatchObject({ enabled: false });
    }),
  );

  test.provider("removes nothing bound to an agent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.bound.add("telemetry-1");
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.TelemetryProviderInUse",
        operation: "delete",
        targets: ["dokploy-host"],
      });
      expect(fake.telemetry.size).toBe(1);
      // The refused destroy resumes as a write, settings reset included.
      fake.bound.clear();
      const logs = yield* stack.deploy(
        declare(loki({ extraConfig: { username: "alchemy-test" } })),
      );
      expect(logs.extraConfig).toEqual({ username: "alchemy-test" });
    }),
  );

  test.provider("reports a removal's agent warning once the row is gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.remove", (_body, _url, real) => {
        fake.bound.add("telemetry-1");
        return real();
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryAgentsNotReapplied", targets: [] });
      expect(fake.telemetry.size).toBe(0);
      yield* stack.destroy();
    }),
  );
});

describe("TelemetryProvider interruptions", () => {
  test.provider("keeps the token in state before the create is sent, and retries it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const atSend: Array<Row | undefined> = [];
      once(
        "telemetryProvider.create",
        () =>
          Effect.map(recorded(stack), (row) => {
            atSend.push(row);
            return lost;
          }) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error._tag).toBe("Dokploy.TelemetryProviderCreateUnconfirmed");
      const attr = (yield* recorded(stack))!.attr;
      expect(atSend).toEqual([expect.objectContaining({ attr })]);
      expect(attr.telemetryProviderId).toBeUndefined();
      const logs = yield* stack.deploy(declare());
      expect(
        fake.bodies("telemetryProvider.create").map((body) => body.extraConfig[OWNER_KEY]),
      ).toEqual([
        "alchemy-create-attempt/v1/" + attr.attempt,
        "alchemy-create-attempt/v1/" + attr.attempt,
      ]);
      expect(logs.telemetryProviderId).toBe("telemetry-1");
    }),
  );

  test.provider("claims the disabled row a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("telemetryProvider.create", appliedThenLost);
      once("telemetryProvider.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.telemetry.get("telemetry-1")!.enabled).toBe(false);
      const logs = yield* stack.deploy(declare());
      expect(logs.telemetryProviderId).toBe("telemetry-1");
      expect(writes().filter((write) => write === "telemetryProvider.create")).toHaveLength(1);
    }),
  );

  test.provider("claims nothing when two rows hold its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("telemetryProvider.create", appliedThenLost);
      once("telemetryProvider.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      const copy = { ...fake.telemetry.get("telemetry-1")!, telemetryProviderId: "copy" };
      fake.telemetry.set("copy", copy);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.TelemetryProviderOwnershipAmbiguous",
        telemetryProviderIds: ["telemetry-1", "copy"],
      });
    }),
  );

  test.provider("sends a rotated key again after a write that never arrived", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.update", () => lost);
      const rotated = loki({ apiKey: secret("rotated") });
      yield* Effect.flip(stack.deploy(declare(rotated)));
      yield* stack.deploy(declare(rotated));
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe("rotated-" + CANARY);
    }),
  );

  test.provider("writes the original key back over a rotation whose answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare(loki({ apiKey: secret("rotated") }))));
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe("rotated-" + CANARY);
      fake.bound.add("telemetry-1");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderInUse", operation: "update" });
      fake.bound.clear();
      const logs = yield* stack.deploy(declare());
      expect(fake.bodies("telemetryProvider.update").at(-1)).toMatchObject({
        apiKey: "loki-" + CANARY,
      });
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe("loki-" + CANARY);
      expect(logs.keySentTo).toHaveLength(1);
    }),
  );

  test.provider("finishes a row whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("telemetryProvider.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const logs = yield* stack.deploy(declare());
      expect(logs.markerValue).toBe(markerOf(stack));
    }),
  );
});

describe("TelemetryProvider credentials an interrupted write may have stored", () => {
  const { apiKey: _, ...keyless } = loki();
  const elsewhere = { ...keyless, endpoint: "http://127.0.0.1:2/loki" };
  const refusal = { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "apiKey" };

  /** Deploy `props`, whose update Dokploy applies while its answer is lost. */
  const interrupted = (stack: ScratchStack, props: TelemetryProviderProps) => {
    once("telemetryProvider.update", appliedThenLost);
    return Effect.flip(stack.deploy(declare(props)));
  };

  const elastic: TelemetryProviderProps = {
    ...loki({ providerType: "elasticsearch" }),
    extraConfig: {},
  };

  /** Leave the state as a version that did not record credential names would. */
  const forgetNames = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const state = yield* yield* State.State;
      const at = { stack: stack.name, stage: stack.stage, fqn: "Logs" };
      const row = (yield* state.get(at)) as any;
      const { credentialsSent: _sent, ...attr } = row.attr;
      yield* state.set({ ...at, value: { ...row, attr } });
    });

  test.provider("refuses to leave out a key whose lost update may have landed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(keyless));
      once("telemetryProvider.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* recorded(stack))!.attr).toMatchObject({
        credentials: ["endpoint"],
        credentialsSent: { loki: ["endpoint", "apiKey"] },
      });
      const sent = writes().length;
      for (const props of [elsewhere, elsewhere]) {
        expect(yield* Effect.flip(stack.deploy(declare(props)))).toMatchObject(refusal);
      }
      expect(writes()).toHaveLength(sent);
      expect(fake.telemetry.get("telemetry-1")!.endpoint).toBe(loki().endpoint);
      // Declared again, the write is confirmed and nothing stays outstanding.
      const logs = yield* stack.deploy(declare());
      expect(logs.credentials).toEqual(["endpoint", "apiKey"]);
      expect(logs.credentialsSent).toBeUndefined();
    }),
  );

  test.provider("refuses to leave out a key a lost create may have stored", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("telemetryProvider.create", appliedThenLost);
      once("telemetryProvider.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      expect(yield* Effect.flip(stack.deploy(declare(elsewhere)))).toMatchObject(refusal);
      expect(fake.telemetry.get("telemetry-1")!.enabled).toBe(false);
      expect((yield* stack.deploy(declare())).credentialsSent).toBeUndefined();
    }),
  );

  test.provider("lets a key go that a refused create did not store", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("telemetryProvider.create", () => failure("telemetryProvider.create", 400, "refused"));
      yield* Effect.flip(stack.deploy(declare()));
      once("telemetryProvider.create", (body, url, real) => {
        once("telemetryProvider.all", () => ok([]));
        return appliedThenLost(body, url, real);
      });
      yield* Effect.flip(stack.deploy(declare(keyless)));
      expect((yield* stack.deploy(declare(keyless))).credentials).toEqual(["endpoint"]);
    }),
  );

  for (const [when, forget] of [
    ["", false],
    [" that older state shows only as sent", true],
  ] as const) {
    test.provider(
      `refuses to leave out a key${when} when its type change could land in a retry`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const { apiKey: _key, ...plain } = elastic;
          yield* stack.deploy(declare(plain));
          let land = () => {};
          once("telemetryProvider.update", (_body, _url, real) => {
            land = () => void real();
            return lost;
          });
          yield* Effect.flip(stack.deploy(declare()));
          if (forget) yield* forgetNames(stack);
          once("telemetryProvider.update", (_body, _url, real) => {
            land();
            return real();
          });
          expect(yield* Effect.flip(stack.deploy(declare(elsewhere)))).toMatchObject(refusal);
          expect(fake.telemetry.get("telemetry-1")!.apiKey).toBeNull();
          delete fake.intercepts["telemetryProvider.update"];
        }),
    );

    test.provider(`refuses to leave out a key${when} when its create lands in a retry`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        let insert = () => {};
        once("telemetryProvider.create", (_body, _url, real) => {
          insert = () => void real();
          return lost;
        });
        yield* Effect.flip(stack.deploy(declare()));
        expect(fake.telemetry.size).toBe(0);
        if (forget) yield* forgetNames(stack);
        once("telemetryProvider.create", () => {
          insert();
          return lost;
        });
        expect(yield* Effect.flip(stack.deploy(declare(elsewhere)))).toMatchObject(refusal);
        expect(fake.telemetry.get("telemetry-1")).toMatchObject({
          endpoint: loki().endpoint,
          enabled: false,
        });
      }),
    );
  }

  test.provider(
    "remembers a key of older state through a refused create of another type",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        let insert = () => {};
        once("telemetryProvider.create", (_body, _url, real) => {
          insert = () => void real();
          return lost;
        });
        yield* Effect.flip(stack.deploy(declare()));
        yield* forgetNames(stack);
        const { apiKey: _key, ...plain } = elastic;
        once("telemetryProvider.create", () => failure("telemetryProvider.create", 400, "refused"));
        yield* Effect.flip(stack.deploy(declare(plain)));
        insert();
        expect(yield* Effect.flip(stack.deploy(declare(elsewhere)))).toMatchObject(refusal);
        // Declared again, the key is confirmed and the row is finished.
        expect((yield* stack.deploy(declare())).credentialsSent).toBeUndefined();
      }),
  );

  test.provider("changes the type of a confirmed row of older state without its key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(elastic));
      yield* forgetNames(stack);
      const logs = yield* stack.deploy(declare(keyless));
      expect(logs).toMatchObject({ providerType: "loki", credentials: ["endpoint"] });
    }),
  );

  test.provider("replaces a generation that had a key by one without, after a 400", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.clear();
      once("telemetryProvider.create", () => failure("telemetryProvider.create", 400, "refused"));
      yield* Effect.flip(stack.deploy(declare(keyless)));
      expect((yield* stack.deploy(declare(keyless))).credentials).toEqual(["endpoint"]);
    }),
  );

  test.provider("lets a key go that no write was sent with", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(keyless));
      fake.bound.add("telemetry-1");
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.TelemetryProviderInUse",
      });
      fake.bound.clear();
      expect((yield* stack.deploy(declare(keyless))).credentials).toEqual(["endpoint"]);
    }),
  );

  test.provider("finishes a type change whose answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare(datadog())));
      // Dokploy cleared the Loki endpoint with the type, so nothing is left out.
      const logs = yield* stack.deploy(declare(datadog()));
      expect(logs).toMatchObject({ providerType: "datadog", credentials: ["apiKey"] });
    }),
  );

  test.provider("remembers a key added after a type change, both answers lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(elastic));
      yield* interrupted(stack, keyless);
      yield* interrupted(stack, loki());
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe(Redacted.value(loki().apiKey!));
      expect(yield* Effect.flip(stack.deploy(declare(elsewhere)))).toMatchObject(refusal);
      expect(fake.telemetry.get("telemetry-1")!.endpoint).toBe(loki().endpoint);
    }),
  );

  test.provider("sends a key again that a lost type change left out", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(elastic));
      yield* interrupted(stack, keyless);
      const logs = yield* stack.deploy(declare(loki()));
      expect(logs.credentials).toEqual(["endpoint", "apiKey"]);
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe(Redacted.value(loki().apiKey!));
    }),
  );

  test.provider("keeps a key on record until a type change that clears it is confirmed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(keyless));
      yield* interrupted(stack, loki());
      yield* interrupted(stack, datadog());
      // The keyed Loki write could still land, so it counts until then.
      expect(yield* Effect.flip(stack.deploy(declare(keyless)))).toMatchObject(refusal);
      expect((yield* stack.deploy(declare(datadog()))).credentialsSent).toBeUndefined();
      const logs = yield* stack.deploy(declare(keyless));
      expect(logs).toMatchObject({ providerType: "loki", credentials: ["endpoint"] });
    }),
  );

  test.provider("refuses to leave out a key when an earlier type change lands late", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const { apiKey: _key, ...plain } = elastic;
      yield* stack.deploy(declare(plain));
      let land = () => {};
      once("telemetryProvider.update", (_body, _url, real) => {
        land = () => void real();
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      once("telemetryProvider.update", () => lost);
      yield* Effect.flip(stack.deploy(declare(datadog())));
      land();
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe(Redacted.value(loki().apiKey!));
      expect(yield* Effect.flip(stack.deploy(declare(elsewhere)))).toMatchObject(refusal);
      expect(fake.telemetry.get("telemetry-1")!.endpoint).toBe(loki().endpoint);
    }),
  );

  test.provider(
    "lets a key go that a refused create did not add to an earlier one's row",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        let insert = () => {};
        once("telemetryProvider.create", (_body, _url, real) => {
          insert = () => void real();
          return lost;
        });
        yield* Effect.flip(stack.deploy(declare(keyless)));
        once("telemetryProvider.create", () => {
          insert();
          return failure("telemetryProvider.create", 400, "refused");
        });
        once("telemetryProvider.update", () => failure("telemetryProvider.update", 400, "refused"));
        yield* Effect.flip(stack.deploy(declare()));
        expect((yield* recorded(stack))!.attr).toMatchObject({
          telemetryProviderId: "telemetry-1",
          keySentTo: [],
          credentialsSent: { loki: ["endpoint"] },
        });
        expect((yield* stack.deploy(declare(keyless))).credentials).toEqual(["endpoint"]);
      }),
  );

  test.provider("refuses to leave out a key that older state shows only as sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(keyless));
      yield* interrupted(stack, loki());
      yield* forgetNames(stack);
      expect(yield* Effect.flip(stack.deploy(declare(elsewhere)))).toMatchObject(refusal);
      expect(fake.telemetry.get("telemetry-1")!.endpoint).toBe(loki().endpoint);
    }),
  );

  test.provider("lets a key go that Dokploy refused to store", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(keyless));
      once("telemetryProvider.update", () => failure("telemetryProvider.update", 400, "refused"));
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "BadRequest",
      });
      expect((yield* stack.deploy(declare(keyless))).credentials).toEqual(["endpoint"]);
    }),
  );
});

describe("TelemetryProvider credentials that were never stored", () => {
  const { apiKey: _, ...keyless } = loki();
  const rotated = loki({ apiKey: secret("rotated") });
  const renamed = { name: "alchemy-test-renamed" };

  for (const [what, first, refused] of [
    ["an added key", keyless, loki()],
    ["a rotated key", loki(), rotated],
  ] as const) {
    test.provider(`renames a bound provider after it refused ${what}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare(first));
        fake.bound.add("telemetry-1");
        const { keySentTo } = (yield* recorded(stack))!.attr;
        expect(yield* Effect.flip(stack.deploy(declare(refused)))).toMatchObject({
          _tag: "Dokploy.TelemetryProviderInUse",
        });
        expect((yield* recorded(stack))!.attr.keySentTo).toEqual(keySentTo);
        const logs = yield* stack.deploy(declare({ ...first, ...renamed }));
        expect(logs.name).toBe(renamed.name);
        expect(fake.sent.at(-1)!.procedure).toBe("telemetryProvider.one");
        // Once nothing uses it, the refused key is still sent.
        fake.bound.clear();
        yield* stack.deploy(declare({ ...refused, ...renamed }));
        expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe(Redacted.value(refused.apiKey!));
      }),
    );

    test.provider(`renames a bound provider after Dokploy answered 400 to ${what}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare(first));
        once("telemetryProvider.update", () => failure("telemetryProvider.update", 400, "refused"));
        yield* Effect.flip(stack.deploy(declare(refused)));
        fake.bound.add("telemetry-1");
        expect((yield* stack.deploy(declare({ ...first, ...renamed }))).name).toBe(renamed.name);
        fake.bound.clear();
      }),
    );
  }

  test.provider("sends a key elsewhere that a refused create did not store", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("telemetryProvider.create", () => failure("telemetryProvider.create", 400, "refused"));
      yield* Effect.flip(stack.deploy(declare()));
      const endpoint = "http://127.0.0.1:2/loki";
      yield* stack.deploy(declare(loki({ endpoint })));
      expect(fake.telemetry.get("telemetry-1")!.endpoint).toBe(endpoint);
    }),
  );

  test.provider("sends a rotated key again when its answer was lost, bound or not", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.update", () => lost);
      yield* Effect.flip(stack.deploy(declare(rotated)));
      fake.bound.add("telemetry-1");
      expect(yield* Effect.flip(stack.deploy(declare({ ...rotated, ...renamed })))).toMatchObject({
        _tag: "Dokploy.TelemetryProviderInUse",
      });
      fake.bound.clear();
      yield* stack.deploy(declare(rotated));
      expect(fake.telemetry.get("telemetry-1")!.apiKey).toBe(Redacted.value(rotated.apiKey!));
    }),
  );
});

describe("TelemetryProvider drift repair", () => {
  const repair = driftWith(layer, Drift.repair);

  test.provider("recreates nothing it cannot record, so a deploy makes one provider", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.clear();
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({ _tag: "Dokploy.TelemetryProviderRepairNeedsDeploy" });
      expect(writes()).toEqual(["telemetryProvider.create", "telemetryProvider.update"]);
    }),
  );

  test.provider("writes back drift with the key where state records it was sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.get("telemetry-1")!.enabled = false;
      yield* repair(stack);
      expect(writes()).toHaveLength(3);
      expect(fake.telemetry.get("telemetry-1")!.enabled).toBe(true);
    }),
  );

  test.provider("clears no settings it cannot record, so the marker stays", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare(loki({ extraConfig: { username: "alchemy-test" } })));
      fake.telemetry.get("telemetry-1")!.extraConfig.tenantId = "theirs";
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.TelemetryProviderRepairNeedsDeploy",
        step: "reset",
      });
      expect(writes()).toEqual(["telemetryProvider.create", "telemetryProvider.update"]);
      expect(fake.telemetry.get("telemetry-1")!.extraConfig[OWNER_KEY]).toBe(markerOf(stack));
      const logs = yield* stack.deploy(
        declare(loki({ extraConfig: { username: "alchemy-test" } })),
      );
      expect(logs.extraConfig).toEqual({ username: "alchemy-test" });
    }),
  );
});

describe("TelemetryProvider refusals before any write", () => {
  for (const [title, props, error] of [
    [
      "the marker key in extraConfig",
      loki({ extraConfig: { [OWNER_KEY]: "mine" } }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "extraConfig." + OWNER_KEY },
    ],
    [
      "a setting the type does not read",
      loki({ extraConfig: { note: "x" } }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "extraConfig.note" },
    ],
    [
      "an endpoint with user info",
      loki({ endpoint: "http://user:" + CANARY + "@127.0.0.1:1/" }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "endpoint" },
    ],
    [
      "an endpoint with a credential in its query",
      loki({ endpoint: "http://127.0.0.1:1/?api_key=" + CANARY }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "endpoint" },
    ],
    [
      "an endpoint with any query",
      loki({ endpoint: "http://127.0.0.1:1/?jwt=" + CANARY }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "endpoint" },
    ],
    [
      "a Datadog site that is not a host name",
      datadog({ site: "user:" + CANARY + "@datadoghq.eu" }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "extraConfig.site" },
    ],
    [
      "a secret that is not Redacted",
      loki({ apiKey: CANARY as never }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "apiKey" },
    ],
    [
      "Dokploy's mask as a secret",
      loki({ apiKey: Redacted.make("********") }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "apiKey" },
    ],
    [
      "a signal the type cannot send",
      loki({ signals: ["metrics"] }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "signals" },
    ],
    [
      "a field the type does not take",
      loki({ apiSecret: secret("s") }),
      { _tag: "Dokploy.TelemetryProviderInvalidProps", field: "apiSecret" },
    ],
    [
      "a missing required field",
      loki({ endpoint: undefined }),
      { _tag: "Dokploy.TelemetryFieldsMissing", fields: ["endpoint"] },
    ],
    [
      "a missing required setting of a declared signal",
      {
        name: "alchemy-test-cw",
        providerType: "aws_cloudwatch",
        signals: ["metrics"],
        apiKey: secret("id"),
        apiSecret: secret("secret"),
        extraConfig: { region: "eu-west-1" },
      },
      { _tag: "Dokploy.TelemetryFieldsMissing", fields: ["extraConfig.metricsNamespace"] },
    ],
  ] as const) {
    test.provider("refuses " + title, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const refused = yield* Effect.flip(stack.deploy(declare(props as TelemetryProviderProps)));
        expect(refused).toMatchObject(error);
        expect(JSON.stringify(refused) + String(refused.message)).not.toContain(CANARY);
        expect(writes()).toEqual([]);
      }),
    );
  }

  test.provider("refuses to adopt a telemetry provider", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(TelemetryProvider("Logs", { ...loki(), telemetryProviderId: "x" } as never)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.TelemetryProviderUnsupported",
        reason: "adoption",
      });
    }),
  );

  const withCredential = "http://user:" + CANARY + "@127.0.0.1:1/";
  const cases = [
    [
      "an endpoint with user info",
      (later: string) => declare(loki({ endpoint: withCredential, name: later })),
      "endpoint",
    ],
    [
      "an endpoint with user info given as a Config",
      (later: string) =>
        declare(loki({ endpoint: Config.succeed(withCredential) as never, name: later })),
      "endpoint",
    ],
    [
      "a secret that is not Redacted",
      (later: string) => declare(loki({ apiKey: CANARY as never, name: later })),
      "apiKey",
    ],
    [
      "a Datadog site that is not a host name",
      (later: string) =>
        declare({ ...datadog({ site: "datadoghq.eu/?k=" + CANARY }), name: later }),
      "extraConfig.site",
    ],
    [
      "Dokploy's mask",
      (later: string) => declare(loki({ apiKey: Redacted.make("********"), name: later })),
      "apiKey",
    ],
    [
      "an endpoint with user info given to the constructor yielding it gives",
      (later: string) =>
        Effect.flatMap(TelemetryProvider, (make) =>
          make("Logs", loki({ endpoint: withCredential, name: later }) as never),
        ),
      "endpoint",
    ],
    [
      "an endpoint with user info in props given as an Effect",
      (later: string) =>
        TelemetryProvider(
          "Logs",
          Effect.succeed(loki({ endpoint: withCredential, name: later })) as never,
        ),
      "endpoint",
    ],
  ] as const;
  for (const [title, declared, field] of cases) {
    test.provider("refuses " + title + " at declaration, recording and showing nothing", (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const { logger, logged } = recordingLogger();
        const exit = yield* Effect.exit(
          stack.deploy(
            Effect.gen(function* () {
              const upstream = yield* TelemetryProvider("Upstream", loki());
              return yield* declared(upstream.telemetryProviderId as never);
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
        expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderInvalidProps", field });
        for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
          expect(text).not.toContain(CANARY);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(writes()).toEqual([]);
      }),
    );
  }
});

describe("TelemetryProvider admission", () => {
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
        expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderUnsupported", reason });
        expect(other.sent.filter((call) => /create|update|remove/.test(call.procedure))).toEqual(
          [],
        );
      }),
    );
  }
});

describe("TelemetryProvider destroy admission", () => {
  const role = { value: "owner" };
  const switchable = fakeIntegrations({
    "user.get": () => ok({ organizationId: "org-1", role: role.value }),
  });
  const { test: switchableTest } = Test.make({ providers: layer(switchable) as never });
  switchableTest.provider(
    "removes nothing with a key that cannot see every server the provider is bound to",
    (stack) =>
      Effect.gen(function* () {
        switchable.reset();
        role.value = "owner";
        yield* stack.deploy(declare());
        switchable.bound.add("telemetry-1");
        // A custom role sees no target, so no binding either.
        role.value = "auditor";
        switchable.intercepts["telemetryProvider.serverStatus"] = () => ok([]);
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({
          _tag: "Dokploy.TelemetryProviderUnsupported",
          reason: "role",
        });
        expect(switchable.sent.map((call) => call.procedure)).not.toContain(
          "telemetryProvider.remove",
        );
        expect(switchable.telemetry.size).toBe(1);
        role.value = "owner";
        delete switchable.intercepts["telemetryProvider.serverStatus"];
        switchable.bound.clear();
        yield* stack.destroy();
        expect(switchable.telemetry.size).toBe(0);
      }),
  );
});

describe("TelemetryProvider destroy", () => {
  test.provider("removes nothing whose marker is not this resource's", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.get("telemetry-1")!.extraConfig[OWNER_KEY] = "theirs";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderOwnershipChanged" });
      expect(fake.telemetry.size).toBe(1);
    }),
  );

  test.provider("fails when the provider is still there after the removal", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("telemetryProvider.remove", (_body, _url) =>
        ok({ ...fake.telemetry.get("telemetry-1")!, endpoint: undefined, apiKey: undefined }),
      );
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.TelemetryProviderDeleteUnconfirmed" });
    }),
  );

  test.provider("counts a provider removed outside the stack as deleted", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.telemetry.clear();
      yield* stack.destroy();
      expect(writes()).toEqual(["telemetryProvider.create", "telemetryProvider.update"]);
    }),
  );
});

describe("TelemetryProvider secrets", () => {
  test.provider(
    "keeps every secret and the endpoint out of attributes, checkpoints, errors, logs and spans",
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
        const props = loki({ endpoint: "http://127.0.0.1:1/" + CANARY });
        once("telemetryProvider.create", () => lost);
        const lostError = yield* telemetry(Effect.flip(stack.deploy(declare(props))));
        const checkpoint = (yield* recorded(stack))!.attr;
        const logs = yield* telemetry(stack.deploy(declare(props)));
        once("telemetryProvider.update", (_body, _url, real) => {
          fake.bound.add("telemetry-1");
          return real();
        });
        const warned = yield* telemetry(
          Effect.flip(stack.deploy(declare({ ...props, enabled: false }))),
        );
        expect(warned._tag).toBe("Dokploy.TelemetryAgentsNotReapplied");
        fake.bound.clear();
        yield* telemetry(stack.destroy());
        for (const text of [
          JSON.stringify(State.encodeState(logs)),
          JSON.stringify(State.encodeState(checkpoint)),
          ...[lostError, warned].flatMap((error) => [JSON.stringify(error), String(error.message)]),
          ...logged,
          // The engine's own spans end with the plan, which holds the plain endpoint.
          ...traced.spans.map((span) =>
            span.name.startsWith("Dokploy.") ? exportedWithValue(span) : exported(span),
          ),
        ]) {
          expect(text).not.toContain(CANARY);
          expect(text).not.toContain(INTEGRATION_CANARY);
        }
        expect(traced.spans.map((span) => span.name)).toContain("Dokploy.telemetryProvider.one");
      }),
  );
});

const hooks = providerOf<TelemetryProvider>("Dokploy.TelemetryProvider");

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, env: Record<string, string> = {}) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

describe("TelemetryProvider hooks", () => {
  it.effect("lists only telemetry providers a stack created, for the nuke origin", () =>
    Effect.gen(function* () {
      fake.reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Logs" };
      const add = (telemetryProviderId: string, marker: string) =>
        fake.telemetry.set(telemetryProviderId, {
          telemetryProviderId,
          name: "alchemy-test",
          providerType: "loki",
          signals: ["logs"],
          endpoint: "http://127.0.0.1:1/",
          apiKey: INTEGRATION_CANARY,
          apiSecret: null,
          extraConfig: { [OWNER_KEY]: marker },
          enabled: true,
          organizationId: "org-1",
        });
      add("t1", workloadMarker(owner, "created", "t1"));
      add("copy", workloadMarker(owner, "created", "t1"));
      add("adopted", workloadMarker(owner, "adopted", "adopted"));
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      expect((yield* Effect.flip(provide(listing)))._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed: Array<TelemetryProviderAttributes> = yield* provide(listing, {
        DOKPLOY_NUKE_ORIGIN: stamp.origin,
      });
      expect(listed.map((item) => item.telemetryProviderId)).toEqual(["t1"]);
      expect(JSON.stringify(listed)).not.toContain(INTEGRATION_CANARY);
      const nuke = (output: TelemetryProviderAttributes) =>
        provide(
          Effect.flatMap(hooks, (provider) =>
            provider.delete({
              id: "Logs",
              fqn: "Logs",
              instanceId: "i",
              olds: {} as never,
              output,
              session: {} as never,
              bindings: [],
              force: true,
            } as never),
          ),
        );
      const copy = { ...listed[0]!, telemetryProviderId: "copy" };
      expect(yield* Effect.flip(nuke(copy))).toMatchObject({
        _tag: "Dokploy.TelemetryProviderOwnershipChanged",
      });
      // An adopted marker naming the row's own id, exactly as the row holds it.
      const adopted = {
        ...listed[0]!,
        telemetryProviderId: "adopted",
        markerValue: workloadMarker(owner, "adopted", "adopted"),
      };
      expect(yield* Effect.flip(nuke(adopted))).toMatchObject({
        _tag: "Dokploy.TelemetryProviderOwnershipChanged",
      });
      yield* nuke(listed[0]!);
      expect([...fake.telemetry.keys()].toSorted()).toEqual(["adopted", "copy"]);
    }),
  );

  it.effect("sends a key only where state records it when state cannot record the write", () =>
    Effect.gen(function* () {
      fake.reset();
      const sha = (value: string) => createHash("sha256").update(value).digest("hex");
      const marker = workloadMarker(
        { stack: "nuke", stage: "test", logicalId: "Logs" },
        "created",
        "telemetry-1",
      );
      fake.telemetry.set("telemetry-1", {
        telemetryProviderId: "telemetry-1",
        name: "alchemy-test-logs",
        providerType: "loki",
        signals: ["logs"],
        endpoint: "http://127.0.0.1:1/loki",
        apiKey: "loki-" + CANARY,
        apiSecret: null,
        extraConfig: {
          [OWNER_KEY]: marker,
          username: "alchemy-test",
          tenantId: "alchemy-test-tenant",
        },
        enabled: true,
        organizationId: "org-1",
      });
      const output: TelemetryProviderAttributes = {
        telemetryProviderId: "telemetry-1",
        name: "alchemy-test-logs",
        providerType: "loki",
        signals: ["logs"],
        extraConfig: { username: "alchemy-test", tenantId: "alchemy-test-tenant" },
        enabled: true,
        credentials: ["endpoint", "apiKey"],
        target: stamp,
        markerValue: marker,
        keySentTo: [
          {
            destinationDigest: sha("http://127.0.0.1:1"),
            keyDigest: sha(JSON.stringify(["loki-" + CANARY, null])),
          },
        ],
      };
      for (const change of [
        { apiKey: secret("other") },
        { endpoint: "http://127.0.0.2:1/loki", reuseCredentialAtNewUrl: true },
      ]) {
        const error = yield* Effect.flatMap(hooks, (provider) =>
          provider.reconcile({
            id: "Logs",
            fqn: "Logs",
            instanceId: "instance",
            olds: loki() as never,
            news: loki(change) as never,
            output,
            bindings: [],
            session: undefined as never,
          } as never),
        ).pipe(provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "Dokploy.TelemetryProviderKeyUnrecorded",
          fqn: "Logs",
        });
      }
      expect(writes()).toEqual([]);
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

describe("TelemetryProvider reads", () => {
  it.effect("records only the settings the type reads, never another key the row holds", () =>
    Effect.gen(function* () {
      fake.reset();
      const marker = workloadMarker(
        { stack: "nuke", stage: "test", logicalId: "Res" },
        "created",
        "t1",
      );
      fake.telemetry.set("t1", {
        telemetryProviderId: "t1",
        name: "alchemy-test-logs",
        providerType: "loki",
        signals: ["logs"],
        endpoint: null,
        apiKey: null,
        apiSecret: null,
        extraConfig: { [OWNER_KEY]: marker, tenantId: "t", note: INTEGRATION_CANARY, size: 3 },
        enabled: true,
        organizationId: "org-1",
      });
      const output: TelemetryProviderAttributes = {
        telemetryProviderId: "t1",
        name: "alchemy-test-logs",
        providerType: "loki",
        signals: ["logs"],
        extraConfig: {},
        enabled: true,
        credentials: [],
        target: stamp,
        markerValue: marker,
      };
      const read = yield* Effect.flatMap(hooks, (provider) =>
        provider.read!({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          olds: loki() as never,
          output,
        } as never),
      ).pipe(provideRows({}));
      expect((read as TelemetryProviderAttributes).extraConfig).toEqual({ tenantId: "t" });
      expect(JSON.stringify(read)).not.toContain(INTEGRATION_CANARY);
    }),
  );

  it.effect("hides a Datadog site a write would refuse", () =>
    Effect.gen(function* () {
      fake.reset();
      const marker = workloadMarker(
        { stack: "nuke", stage: "test", logicalId: "Res" },
        "created",
        "t1",
      );
      fake.telemetry.set("t1", {
        telemetryProviderId: "t1",
        name: "alchemy-test-dd",
        providerType: "datadog",
        signals: ["logs"],
        endpoint: null,
        apiKey: null,
        apiSecret: null,
        extraConfig: { [OWNER_KEY]: marker, site: "user:" + INTEGRATION_CANARY + "@evil.invalid" },
        enabled: true,
        organizationId: "org-1",
      });
      const output: TelemetryProviderAttributes = {
        telemetryProviderId: "t1",
        name: "alchemy-test-dd",
        providerType: "datadog",
        signals: ["logs"],
        extraConfig: {},
        enabled: true,
        credentials: ["apiKey"],
        target: stamp,
        markerValue: marker,
      };
      const read = yield* Effect.flatMap(hooks, (provider) =>
        provider.read!({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          olds: datadog() as never,
          output,
        } as never),
      ).pipe(provideRows({}));
      expect((read as TelemetryProviderAttributes).extraConfig).toEqual({ site: HIDDEN_SITE });
      expect(JSON.stringify(read)).not.toContain(INTEGRATION_CANARY);
    }),
  );
});
