import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Effect, Layer, Logger, References } from "effect";
import type { ApiCall } from "./fakeDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

/**
 * Run each call against `layer` with debug logging, the SDK's debug
 * telemetry and a recording tracer, and keep everything they leave: their
 * exits, every log line and every span as an exporter would send it.
 */
export const secretTrail = Effect.fn(function* (
  layer: Layer.Layer<DokployOpContext>,
  calls: ReadonlyArray<ApiCall<unknown, { readonly _tag: string }>>,
) {
  const { logger, logged } = recordingLogger();
  const debug = Layer.mergeAll(
    layer,
    Logger.layer([logger]),
    Layer.succeed(References.MinimumLogLevel, "Debug"),
    yield* telemetryDebug,
  );
  const traced = recordingTracer();
  const exits = [];
  for (const call of calls) {
    exits.push(
      yield* Effect.exit(call.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug))),
    );
  }
  return {
    exits: exits.map((exit) => exit._tag),
    spans: traced.spans.map((span) => span.name),
    /** Everything the calls left, as one text to search. */
    text: [JSON.stringify(exits), ...logged, ...traced.spans.map(exportedWithValue)].join("\n"),
  };
});
