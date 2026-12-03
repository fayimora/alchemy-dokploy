import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { lost, type Intercept } from "./fakeOrg.ts";
import { ok } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance with its one settings row in memory, answering as
// Dokploy v0.31.4 does (`probes/fixtures/settings/`). Every organization's
// key reads and writes the same row, and every write moves `updatedAt`.
// The row carries {@link METRICS_CANARY} as its metrics token, so a test
// can search for it. Each request is recorded with the key that sent it.

export const METRICS_CANARY = "alchemy-test-metrics-canary-3e9a";

/** The settings row's id, which the fake's target stamp carries as its instance id. */
export const SETTINGS_ID = "instance-1";

/** The key of the first organization's owner, and of a second organization's owner. */
export const OWNER_KEY = "fake-key";
export const SECOND_KEY = "fake-key-second";

/** The member each key acts as. */
export interface Membership {
  organizationId: string;
  userId: string;
  role: string;
}

/** A request the fake received: its procedure, its JSON body and the key that sent it. */
export interface Sent {
  readonly procedure: string;
  readonly body: any;
  readonly key: string;
}

/** The setters of the maintenance values. */
export const SETTERS = [
  "settings.updateBuildsConcurrency",
  "settings.updateDockerCleanup",
  "settings.updateLogCleanup",
] as const;

const BASELINE = {
  buildsConcurrency: 1,
  enableDockerCleanup: true,
  logCleanupCron: "0 0 * * *" as string | null,
};

const invalid = (procedure: string) => refusal(procedure, 400, "Input validation failed");

export const fakeMaintenanceSettings = () => {
  const row = { ...BASELINE, updatedAt: 0 };
  const members = new Map<string, Membership>();
  const intercepts: Record<string, Intercept> = {};
  const sent: Array<Sent> = [];
  const state = {
    cloud: false,
    dockerJobs: 1,
    settingsId: SETTINGS_ID,
    logJob: BASELINE.logCleanupCron,
    /** The URL the keys are sent to, read each time a layer is built. */
    url: "https://dokploy.test",
  };

  const touch = () => {
    row.updatedAt += 1;
  };

  const seed = () => {
    Object.assign(row, BASELINE, { updatedAt: 0 });
    members.clear();
    members.set(OWNER_KEY, { organizationId: "org-1", userId: "user-owner", role: "owner" });
    members.set(SECOND_KEY, { organizationId: "org-2", userId: "user-owner", role: "owner" });
    state.cloud = false;
    state.dockerJobs = 1;
    state.settingsId = SETTINGS_ID;
    state.logJob = BASELINE.logCleanupCron;
    state.url = "https://dokploy.test";
  };

  /** The whole row as `settings.getWebServerSettings` answers an owner. */
  const wireRow = () => ({
    id: state.settingsId,
    serverIp: "192.0.2.1",
    certificateType: "none",
    https: false,
    host: null,
    letsEncryptEmail: null,
    enableDockerCleanup: row.enableDockerCleanup,
    logCleanupCron: row.logCleanupCron,
    telemetryProviderIds: [],
    vectorAgentOrganizationId: null,
    metricsConfig: {
      server: {
        type: "Dokploy",
        refreshRate: 60,
        port: 4500,
        token: METRICS_CANARY,
        urlCallback: "",
        retentionDays: 2,
        cronJob: "",
        thresholds: { cpu: 0, memory: 0 },
      },
      containers: { refreshRate: 60, services: { include: [], exclude: [] } },
    },
    whitelabelingConfig: null,
    remoteServersOnly: false,
    buildsConcurrency: row.buildsConcurrency,
    enforceSSO: false,
    cleanupCacheApplications: false,
    cleanupCacheOnPreviews: false,
    cleanupCacheOnCompose: false,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: new Date(Date.UTC(2026, 11, 3) + row.updatedAt * 1000).toISOString(),
  });

  const real: Record<string, (body: any, member: Membership) => Reply> = {
    "user.get": (_body, member) =>
      ok({
        id: `member-${member.organizationId}`,
        organizationId: member.organizationId,
        userId: member.userId,
        role: member.role,
      }),
    "settings.isCloud": () => ok(state.cloud),
    "settings.getDokployVersion": () => ok("v0.31.4"),
    "settings.getWebServerSettings": () => ok(state.cloud ? null : wireRow()),
    "settings.getLogCleanupStatus": () =>
      ok({ enabled: row.logCleanupCron !== null, cronExpression: row.logCleanupCron }),
    "server.getServerTime": () => ok({ time: "2026-12-03T12:00:00.000Z", timezone: "UTC" }),
    // Dokploy's schema coerces a numeric string, and refuses anything else
    // outside the integers 1 to 100.
    "settings.updateBuildsConcurrency": (body) => {
      const value =
        typeof body?.buildsConcurrency === "string" && body.buildsConcurrency.trim() !== ""
          ? Number(body.buildsConcurrency)
          : body?.buildsConcurrency;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) {
        return invalid("settings.updateBuildsConcurrency");
      }
      row.buildsConcurrency = value;
      touch();
      return ok(true);
    },
    // Any non-empty string reads as true. Turning it on schedules another
    // job without cancelling one already scheduled; turning it off cancels
    // the newest only.
    "settings.updateDockerCleanup": (body) => {
      if (body?.enableDockerCleanup === undefined) {
        return invalid("settings.updateDockerCleanup");
      }
      const enabled = Boolean(body.enableDockerCleanup);
      if (enabled) state.dockerJobs += 1;
      else state.dockerJobs = Math.max(0, state.dockerJobs - 1);
      row.enableDockerCleanup = enabled;
      touch();
      return ok(true);
    },
    // Any text is stored; an empty string and null both turn it off. The
    // job is rescheduled, as `state.logJob` records, before the row is written.
    "settings.updateLogCleanup": (body) => {
      const value = body?.cronExpression;
      if (value !== null && typeof value !== "string") return invalid("settings.updateLogCleanup");
      state.logJob = value === "" ? null : value;
      row.logCleanupCron = state.logJob;
      touch();
      return ok(true);
    },
  };

  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const procedure = url.pathname.replace(/^\/api\//, "");
      const key = request.headers["x-api-key"] ?? "";
      const raw =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const body = raw === "" ? undefined : JSON.parse(raw);
      sent.push({ procedure, body, key });
      const member = members.get(key);
      const answer = real[procedure];
      const respond = (): Reply =>
        answer === undefined
          ? { status: 404, body: "<html>no such route</html>" }
          : member === undefined
            ? { status: 401, body: { message: "Unauthorized", code: "UNAUTHORIZED" } }
            : answer(body, member);
      const intercept = intercepts[procedure];
      const reply = intercept === undefined ? respond() : intercept(body, url, respond);
      const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      const contentType =
        reply.contentType ?? (typeof reply.body === "string" ? "text/html" : "application/json");
      return HttpClientResponse.fromWeb(
        request,
        new Response(text, { status: reply.status, headers: { "content-type": contentType } }),
      );
    }),
  );

  /** The SDK's services, sending `key`. */
  const layerFor = (key: string) =>
    Layer.mergeAll(
      Layer.succeed(HttpClient.HttpClient, client),
      Layer.succeed(
        Credentials,
        Effect.sync(() => ({ url: state.url, apiKey: Redacted.make(key) })),
      ),
    );

  /** Answer the next request to `procedure` with `answer`. */
  const once = (procedure: string, answer: Intercept) => {
    intercepts[procedure] = (body, url, respond) => {
      delete intercepts[procedure];
      return answer(body, url, respond);
    };
  };

  const reset = () => {
    sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    seed();
  };
  seed();

  /** Requests to `procedure`. */
  const count = (procedure: string) => sent.filter((call) => call.procedure === procedure).length;
  const bodies = (procedure: string) =>
    sent.filter((call) => call.procedure === procedure).map((call) => call.body);
  /** The setters sent, in order, with their bodies. */
  const writes = () =>
    sent
      .filter((call) => (SETTERS as ReadonlyArray<string>).includes(call.procedure))
      .map((call) => ({ procedure: call.procedure, body: call.body }));

  return {
    layer: layerFor(OWNER_KEY),
    layerFor,
    row,
    members,
    state,
    intercepts,
    sent,
    once,
    reset,
    count,
    bodies,
    writes,
  };
};

export type FakeMaintenanceSettings = ReturnType<typeof fakeMaintenanceSettings>;
