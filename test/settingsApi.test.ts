import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SettingsApi from "../src/api/settings.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import {
  fakeMaintenanceSettings,
  lost,
  METRICS_CANARY,
  SECOND_KEY,
  SETTINGS_ID,
} from "./fakeMaintenanceSettings.ts";
import { secretTrail } from "./secretTrail.ts";

// The maintenance values of the instance's settings row, against the fake
// of `fakeMaintenanceSettings.ts`: one row every organization's key shares,
// with a metrics token no read may keep.

const fake = fakeMaintenanceSettings();
const run = <A, E>(call: Effect.Effect<A, E, any>, layer = fake.layer) =>
  Effect.provide(call, layer) as Effect.Effect<A, E>;
const fixture = (name: string) => fixtureReply(`settings/${name}`);

/** Answer every request to `procedure` with `reply`, after Dokploy applied it. */
const applyThen = (procedure: string, reply: Reply) => {
  fake.intercepts[procedure] = (_body, _url, respond) => {
    respond();
    return reply;
  };
};

describe("maintenance settings reads", () => {
  it.effect("reads the id and the three values, and nothing else of the row", () =>
    Effect.gen(function* () {
      fake.reset();
      const read = yield* run(SettingsApi.readMaintenance());
      expect(read).toEqual({
        id: SETTINGS_ID,
        buildsConcurrency: 1,
        enableDockerCleanup: true,
        logCleanupCron: "0 0 * * *",
      });
      expect(JSON.stringify(read)).not.toContain(METRICS_CANARY);
    }),
  );

  it.effect("reads the probed row and status", () =>
    Effect.gen(function* () {
      const row = fixture("reads/settings.getWebServerSettings");
      const id = { ...row, body: { ...(row.body as object), id: SETTINGS_ID } };
      fake.reset();
      fake.intercepts["settings.getWebServerSettings"] = () => id;
      expect(yield* run(SettingsApi.readMaintenance())).toEqual({
        id: SETTINGS_ID,
        buildsConcurrency: 1,
        enableDockerCleanup: true,
        logCleanupCron: "0 0 * * *",
      });
      fake.intercepts["settings.getLogCleanupStatus"] = () =>
        fixture("panel/settings.getLogCleanupStatus.null");
      expect(yield* run(SettingsApi.logCleanupStatus())).toEqual({
        enabled: false,
        cronExpression: null,
      });
      fake.intercepts["settings.getLogCleanupStatus"] = () =>
        fixture("panel/settings.getLogCleanupStatus.written");
      expect(yield* run(SettingsApi.logCleanupStatus())).toEqual({
        enabled: true,
        cronExpression: "17 3 * * 1",
      });
    }),
  );

  it.effect("fails on Dokploy Cloud's null row, and the id alone still serves the target", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.state.cloud = true;
      expect(yield* Effect.flip(run(SettingsApi.readMaintenance()))).toMatchObject({
        _tag: "Dokploy.UnexpectedResponse",
        path: "$.id",
      });
      fake.reset();
      fake.intercepts["settings.getWebServerSettings"] = () => ({
        status: 200,
        body: { id: SETTINGS_ID },
      });
      expect(yield* run(SettingsApi.getWebServerSettings())).toEqual({ id: SETTINGS_ID });
      const error = yield* Effect.flip(run(SettingsApi.readMaintenance()));
      expect(error).toMatchObject({
        _tag: "Dokploy.UnexpectedResponse",
        operation: "settings.getWebServerSettings",
        path: "$.buildsConcurrency",
      });
    }),
  );

  it.effect.each([
    ["a fraction", { buildsConcurrency: 2.5 }, "$.buildsConcurrency"],
    ["a numeric string", { buildsConcurrency: "3" }, "$.buildsConcurrency"],
    ["a null limit", { buildsConcurrency: null }, "$.buildsConcurrency"],
    ["a string switch", { enableDockerCleanup: "false" }, "$.enableDockerCleanup"],
    ["a numeric schedule", { logCleanupCron: 5 }, "$.logCleanupCron"],
  ] as const)("refuses a row with %s", ([, change, path]) =>
    Effect.gen(function* () {
      fake.reset();
      fake.intercepts["settings.getWebServerSettings"] = (_body, _url, respond) => {
        const reply = respond();
        return { ...reply, body: { ...(reply.body as object), ...change } };
      };
      const error = yield* Effect.flip(run(SettingsApi.readMaintenance()));
      expect(error).toMatchObject({ _tag: "Dokploy.UnexpectedResponse", path });
      expect(JSON.stringify(error)).not.toContain(METRICS_CANARY);
    }),
  );

  it.effect.each([
    ["enabled with no expression", { enabled: true, cronExpression: null }],
    ["disabled with an expression", { enabled: false, cronExpression: "0 0 * * *" }],
  ] as const)("refuses a log cleanup status %s", ([, body]) =>
    Effect.gen(function* () {
      fake.reset();
      fake.intercepts["settings.getLogCleanupStatus"] = () => ({ status: 200, body });
      const error = yield* Effect.flip(run(SettingsApi.logCleanupStatus()));
      expect(error).toMatchObject({
        _tag: "Dokploy.UnexpectedResponse",
        operation: "settings.getLogCleanupStatus",
        path: "$.enabled",
      });
    }),
  );

  it.live("retries a read that fails with a retryable status", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.once("settings.getWebServerSettings", () => ({
        status: 503,
        body: { message: "busy", code: "SERVICE_UNAVAILABLE" },
      }));
      const read = yield* run(SettingsApi.readMaintenance());
      expect(read.buildsConcurrency).toBe(1);
      expect(fake.count("settings.getWebServerSettings")).toBe(2);
    }),
  );
});

describe("maintenance settings writes", () => {
  it.effect("sends each setter one typed field, and every key shares the row", () =>
    Effect.gen(function* () {
      fake.reset();
      const second = fake.layerFor(SECOND_KEY);
      expect(yield* run(SettingsApi.updateBuildsConcurrency(7), second)).toBe(true);
      expect(yield* run(SettingsApi.readMaintenance())).toMatchObject({ buildsConcurrency: 7 });
      const before = fake.row.updatedAt;
      expect(yield* run(SettingsApi.updateDockerCleanup(false))).toBe(true);
      expect(yield* run(SettingsApi.updateDockerCleanup(true))).toBe(true);
      expect(yield* run(SettingsApi.updateLogCleanup("17 3 * * 1"))).toBe(true);
      expect(yield* run(SettingsApi.updateLogCleanup(null))).toBe(true);
      expect(fake.row.updatedAt).toBe(before + 4);
      expect(fake.writes()).toEqual([
        { procedure: "settings.updateBuildsConcurrency", body: { buildsConcurrency: 7 } },
        { procedure: "settings.updateDockerCleanup", body: { enableDockerCleanup: false } },
        { procedure: "settings.updateDockerCleanup", body: { enableDockerCleanup: true } },
        { procedure: "settings.updateLogCleanup", body: { cronExpression: "17 3 * * 1" } },
        { procedure: "settings.updateLogCleanup", body: { cronExpression: null } },
      ]);
      expect(yield* run(SettingsApi.readMaintenance(), second)).toEqual({
        id: SETTINGS_ID,
        buildsConcurrency: 7,
        enableDockerCleanup: true,
        logCleanupCron: null,
      });
      expect(yield* run(SettingsApi.logCleanupStatus(), second)).toEqual({
        enabled: false,
        cronExpression: null,
      });
    }),
  );

  it.effect.each([
    ["false", { status: 200, body: false }, "Dokploy.UnexpectedResponse"],
    ["an object", { status: 200, body: { id: SETTINGS_ID } }, "Dokploy.UnexpectedResponse"],
    [
      "an empty body",
      { status: 200, body: "", contentType: "application/json" },
      "Dokploy.UnexpectedResponse",
    ],
    [
      "malformed JSON",
      { status: 200, body: "{tru", contentType: "application/json" },
      "Dokploy.UnexpectedResponse",
    ],
    ["a lost answer", lost, "Dokploy.RequestFailed"],
    [
      "a retryable status",
      { status: 503, body: { message: "busy", code: "SERVICE_UNAVAILABLE" } },
      "Dokploy.RequestFailed",
    ],
  ] as const)("fails a setter applied and answered with %s, and sends it once", ([, reply, tag]) =>
    Effect.gen(function* () {
      for (const [procedure, call] of [
        ["settings.updateBuildsConcurrency", SettingsApi.updateBuildsConcurrency(4)],
        ["settings.updateDockerCleanup", SettingsApi.updateDockerCleanup(false)],
        ["settings.updateLogCleanup", SettingsApi.updateLogCleanup("17 3 * * 1")],
      ] as const) {
        fake.reset();
        applyThen(procedure, reply);
        const error = yield* Effect.flip(run(call as Effect.Effect<true, any, any>));
        expect(error).toMatchObject({ _tag: tag, operation: procedure });
        expect(fake.count(procedure)).toBe(1);
      }
    }),
  );

  it.effect("fails a refused setter as a request failure, and sends it once", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(run(SettingsApi.updateBuildsConcurrency(0)));
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "settings.updateBuildsConcurrency",
        reason: "BadRequest",
      });
      expect(fake.count("settings.updateBuildsConcurrency")).toBe(1);
      expect(fake.row.buildsConcurrency).toBe(1);
      fake.once("settings.updateLogCleanup", () =>
        refusal("settings.updateLogCleanup", 400, "Input validation failed"),
      );
      expect(yield* Effect.flip(run(SettingsApi.updateLogCleanup("17 3 * * 1")))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "BadRequest",
      });
    }),
  );

  it.effect("leaves no metrics token in results, errors, logs or spans", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.intercepts["settings.updateLogCleanup"] = () => ({
        status: 500,
        body: {
          message: `failed near ${METRICS_CANARY}`,
          code: "INTERNAL_SERVER_ERROR",
          data: {
            code: "INTERNAL_SERVER_ERROR",
            httpStatus: 500,
            path: "settings.updateLogCleanup",
          },
        },
      });
      const trail = yield* secretTrail(fake.layer, [
        SettingsApi.readMaintenance(),
        SettingsApi.logCleanupStatus(),
        SettingsApi.updateBuildsConcurrency(2),
        SettingsApi.updateDockerCleanup(false),
        SettingsApi.updateLogCleanup(null),
      ]);
      expect(trail.exits).toEqual(["Success", "Success", "Success", "Success", "Failure"]);
      expect(trail.text).not.toContain(METRICS_CANARY);
    }),
  );
});
