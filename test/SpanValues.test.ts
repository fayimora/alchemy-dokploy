import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as ComposeApi from "../src/api/compose.ts";
import * as DeploymentApi from "../src/api/deployment.ts";
import * as DnsApi from "../src/api/dnsProvider.ts";
import * as DockerApi from "../src/api/docker.ts";
import * as TelemetryApi from "../src/api/telemetryProvider.ts";
import { fakeDokploy, type ApiCall } from "./fakeDokploy.ts";
import { exportedWithValue, recordingTracer } from "./telemetry.ts";

// A span keeps the value it ended with, and a tracer may send it. Each of
// these answers holds text the provider drops, which must go before the end.

const CANARY = "alchemy-test-span-canary-52d8";

const telemetryRow = {
  telemetryProviderId: "t",
  name: "logs",
  providerType: "loki",
  signals: ["logs"],
  extraConfig: null,
  enabled: true,
  warning: `ssh: ${CANARY}`,
};

/** A row with a note typed in the dashboard. */
const noted = { ...telemetryRow, extraConfig: { note: CANARY } };

const task = {
  containerId: "t1",
  state: "Shutdown",
  currentState: "Failed 3 seconds ago",
  error: `task: non-zero exit (137) ${CANARY}`,
};

it.effect.each<readonly [string, unknown, ApiCall<unknown, unknown>]>([
  ["compose.update", { env: CANARY }, ComposeApi.update({ composeId: "c", name: "x" })],
  ["compose.delete", { env: CANARY }, ComposeApi.remove("c")],
  [
    "dnsProvider.one",
    { dnsProviderId: "d", name: "n", config: { providerType: "porkbun", apiKey: CANARY } },
    DnsApi.one("d"),
  ],
  ["deployment.readLogs", `build ${CANARY}`, DeploymentApi.readLogs("d", 10)],
  ["docker.getServiceContainersByAppName", [task], DockerApi.tasks("app", DockerApi.LOCAL)],
  ["telemetryProvider.update", telemetryRow, TelemetryApi.update("t", { name: "logs" })],
  ["telemetryProvider.one", noted, TelemetryApi.one("t")],
  ["telemetryProvider.all", [noted], TelemetryApi.all()],
  [
    "telemetryProvider.create",
    noted,
    TelemetryApi.create({ name: "logs", providerType: "loki", signals: ["logs"], enabled: true }),
  ],
])("%s ends its span without the text the provider drops", ([procedure, body, call]) =>
  Effect.gen(function* () {
    const traced = recordingTracer();
    yield* call.pipe(
      Effect.withTracer(traced.tracer),
      Effect.provide(fakeDokploy({ [procedure]: { status: 200, body } }).layer),
    );
    expect(traced.spans.map((span) => span.name)).toContain(`Dokploy.${procedure}`);
    expect(traced.spans.map(exportedWithValue).join("\n")).not.toContain(CANARY);
  }),
);
