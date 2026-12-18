/**
 * Read a project through the published SDK with its debug logging on, and
 * report whether a canary in the project's `env` reaches the log.
 *
 * Debug logging in `@distilled.cloud/core` takes two things: the
 * `TelemetryDebug.layer` from `@distilled.cloud/core/telemetry-debug`, which
 * adds the `call`/`->`/`<-`/`ok` log lines to every operation, and a
 * `References.MinimumLogLevel` of `Debug`, without which those lines are
 * dropped. The client is the SDK's own `CredentialsFromEnv`, which reads
 * `DOKPLOY_URL` and `DOKPLOY_API_KEY`.
 *
 * The captured log stays in memory. Only whether the canary and the key
 * appear in it leaves this module.
 */
import { readFileSync } from "node:fs";
import { CredentialsFromEnv } from "@distilled.cloud/dokploy/Credentials";
import * as DokployProject from "@distilled.cloud/dokploy/project";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { assertTestTarget } from "../test/guard.ts";
import { field } from "./lib.ts";

export interface SdkRunResult {
  /** Whether the SDK call itself succeeded. */
  readonly succeeded: boolean;
  /** First message of every captured log entry, for example `ok GetProject`. */
  readonly entries: ReadonlyArray<string>;
  /** The entries whose formatted output contains the canary. */
  readonly canaryEntries: ReadonlyArray<string>;
  readonly apiKeyFound: boolean;
}

export interface SdkDebugCanaryResult {
  readonly coreVersion: string;
  /** Debug lines switched on with `TelemetryDebug.layer` and `MinimumLogLevel` `Debug`. */
  readonly debug: SdkRunResult;
  /** Same call with `MinimumLogLevel` `Debug` but no `TelemetryDebug.layer`. */
  readonly control: SdkRunResult;
}

const isNeverLayer = (value: unknown): value is Layer.Layer<never> => Layer.isLayer(value);

/**
 * `@distilled.cloud/core` is not a direct dependency of this repo, so load
 * the copy the SDK itself resolves: it sits next to the SDK's package.
 */
const loadTelemetryDebug = async (): Promise<{ layer: Layer.Layer<never>; version: string }> => {
  const sdkEntry = import.meta.resolve("@distilled.cloud/dokploy");
  const sdkPackage = JSON.parse(
    readFileSync(new URL("../package.json", sdkEntry), "utf8"),
  ) as unknown;
  const coreDir = new URL("../../core/", sdkEntry);
  const corePackage = JSON.parse(readFileSync(new URL("package.json", coreDir), "utf8")) as unknown;
  const version = field(corePackage, "version");
  if (
    field(corePackage, "name") !== "@distilled.cloud/core" ||
    typeof version !== "string" ||
    field(sdkPackage, "dependencies", "@distilled.cloud/core") !== version
  ) {
    throw new Error("could not find the @distilled.cloud/core copy the SDK uses.");
  }
  const module: unknown = await import(new URL("lib/telemetry-debug.js", coreDir).href);
  const layer = field(module, "TelemetryDebug", "layer");
  if (!isNeverLayer(layer)) throw new Error("TelemetryDebug.layer is not a layer.");
  return { layer, version };
};

const readProject = async (
  projectId: string,
  canary: string,
  apiKey: string,
  debugLayer: Layer.Layer<never>,
): Promise<SdkRunResult> => {
  const entries: Array<{ readonly label: string; readonly text: string }> = [];
  const collector = Logger.make((options) => {
    const first = Array.isArray(options.message) ? options.message[0] : options.message;
    entries.push({
      label: typeof first === "string" ? first : typeof first,
      text: `${Logger.formatLogFmt.log(options)}\n${Logger.formatJson.log(options)}`,
    });
  });
  const live = Layer.mergeAll(
    FetchHttpClient.layer,
    CredentialsFromEnv,
    Logger.layer([collector]),
    Layer.succeed(References.MinimumLogLevel, "Debug"),
    debugLayer,
  );
  const exit = await Effect.runPromiseExit(
    DokployProject.getProject({ projectId }).pipe(Effect.provide(live)),
  );
  return {
    succeeded: Exit.isSuccess(exit),
    entries: entries.map((entry) => entry.label),
    canaryEntries: entries.filter((entry) => entry.text.includes(canary)).map((e) => e.label),
    apiKeyFound: entries.some((entry) => entry.text.includes(apiKey)),
  };
};

export const runSdkDebugCanary = async (input: {
  readonly projectId: string;
  readonly canary: string;
}): Promise<SdkDebugCanaryResult> => {
  const url = process.env.DOKPLOY_URL;
  const apiKey = process.env.DOKPLOY_API_KEY;
  await assertTestTarget({ url, apiKey });
  const telemetry = await loadTelemetryDebug();
  const key = apiKey ?? "";
  const control = await readProject(input.projectId, input.canary, key, Layer.empty);
  const debug = await readProject(input.projectId, input.canary, key, telemetry.layer);
  return { coreVersion: telemetry.version, debug, control };
};
