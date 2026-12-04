import { Cause, Effect, Exit, type Layer, Logger, Tracer } from "effect";

/** The debug layer of the `@distilled.cloud/core` copy the SDK uses, which logs each call. */
export const telemetryDebug = Effect.promise(async () => {
  const coreDir = new URL("../../core/", import.meta.resolve("@distilled.cloud/dokploy"));
  const module = (await import(new URL("lib/telemetry-debug.js", coreDir).href)) as {
    readonly TelemetryDebug: { readonly layer: Layer.Layer<never> };
  };
  return module.TelemetryDebug.layer;
});

/** A logger that keeps every line, in both formats an exporter could use. */
export const recordingLogger = () => {
  const logged: Array<string> = [];
  const logger = Logger.make((options) => {
    logged.push(`${Logger.formatLogFmt.log(options)}\n${Logger.formatJson.log(options)}`);
  });
  return { logger, logged };
};

/** A tracer that keeps every span it records, as an exporter would receive them. */
export const recordingTracer = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { tracer, spans };
};

/** Everything an exporter would send for a span: name, attributes, events and how it ended. */
export const exported = (span: Tracer.NativeSpan): string => {
  const ended =
    span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
      ? Cause.pretty(span.status.exit.cause)
      : "";
  const attributes = JSON.stringify([...span.attributes], (_, value: unknown) =>
    typeof value === "bigint" ? String(value) : value,
  );
  const events = JSON.stringify(span.events, (_, value: unknown) =>
    typeof value === "bigint" ? String(value) : value,
  );
  return `${span.name} ${attributes} ${events} ${ended}`;
};

/**
 * {@link exported}, and the value a span that succeeded ended with: the span
 * keeps it, so a custom exporter could send it.
 */
export const exportedWithValue = (span: Tracer.NativeSpan): string => {
  const value =
    span.status._tag === "Ended" && Exit.isSuccess(span.status.exit)
      ? JSON.stringify(span.status.exit.value, (_, value: unknown) =>
          typeof value === "bigint" ? String(value) : value,
        )
      : "";
  return `${exported(span)} ${value}`;
};
