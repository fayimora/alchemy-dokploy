import { POLICY_KEY } from "alchemy/CapabilityGraph";
import * as Output from "alchemy/Output";
import { createHostRuntimeContext, type HostRuntimeContext } from "alchemy/Runtime/Process";
import { packEnvValueKeepRedacted } from "alchemy/RuntimeContext";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

// The runtime context of a Dokploy Service: Alchemy's host context, which
// collects the program's HTTP handler and background work, with a stricter
// env writer and a check that the program serves HTTP. The deployed
// process runs it too, so it imports nothing but Alchemy's runtime.

/** Why an env key cannot reach a Service's process. */
export type ServiceEnvRefusal = "name" | "reserved" | "duplicate" | "nested-redacted";

const ENV_REFUSALS: Record<ServiceEnvRefusal, string> = {
  name: "is not a variable name: a letter or _, then letters, digits or _",
  reserved:
    "is reserved: the Service sets PORT and the ALCHEMY_ keys itself and reserves HOST, DOKPLOY_ keys belong to the deployer, and loader settings such as NODE_OPTIONS are refused",
  duplicate:
    "is set twice, by two config reads with different values or by a config read and the env prop. Give each value its own name",
  "nested-redacted":
    "holds a Redacted value inside another value, which would reach the process as a placeholder. Read the secret as a config of its own",
};

/** An env key of a Service that cannot reach its process. Names the key, never a value. */
export class ServiceEnvRefused extends Data.TaggedError("Dokploy.ServiceEnvRefused")<{
  readonly key: string;
  readonly reason: ServiceEnvRefusal;
}> {
  override get message() {
    return `The Service env key ${this.key} ${ENV_REFUSALS[this.reason]}.`;
  }
}

/** The Service implementation does not return what a Service serves. */
export class ServiceProgramRefused extends Data.TaggedError("Dokploy.ServiceProgramRefused")<{
  readonly reason: "no-fetch" | "rpc";
}> {
  override get message() {
    return this.reason === "no-fetch"
      ? "The Service implementation returns no fetch handler. Return { fetch } from it: a Service serves HTTP."
      : "The Service implementation returns methods besides fetch. A Service serves one fetch handler; RPC methods are not supported.";
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_KEYS = new Set([
  "PORT",
  "HOST",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
]);
const RESERVED_PREFIXES = ["ALCHEMY_", "DOKPLOY_"];

/** Why `key` may not be set by the env prop or a config read, or `undefined`. */
export const envKeyRefusal = (key: string): ServiceEnvRefusal | undefined => {
  if (!ENV_NAME.test(key)) return "name";
  const upper = key.toUpperCase();
  return RESERVED_KEYS.has(upper) || RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ? "reserved"
    : undefined;
};

/**
 * Why `key` may not be among the values the plan captured, or `undefined`.
 * Alchemy captures one reserved key itself: which bindings each tool of the
 * program may use, read back by the running process.
 */
export const capturedKeyRefusal = (key: string): ServiceEnvRefusal | undefined =>
  key === POLICY_KEY ? undefined : envKeyRefusal(key);

/** The value of a literal Output, as a config read registers it, or nothing. */
const literalOf = (output: Output.Output): { readonly value: unknown } | undefined =>
  Output.isLiteralExpr(output) ? { value: output.value } : undefined;

/** Whether a Redacted value sits anywhere inside `value`, a plain value. */
const containsRedacted = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.values(value).some((field) => Redacted.isRedacted(field) || containsRedacted(field));

/**
 * Whether a Redacted value sits anywhere inside `value`, below its top: in
 * its fields or, for a Redacted top, in the payload it wraps. The payload
 * is only inspected, never printed.
 */
const holdsRedacted = (value: unknown): boolean => {
  const payload = Redacted.isRedacted(value) ? Redacted.value(value) : value;
  return Redacted.isRedacted(payload) || containsRedacted(payload);
};

/** Pack a config read's value as {@link packEnvValueKeepRedacted} does, refusing a nested secret. */
const packCapture = (key: string) => (value: unknown) => {
  if (holdsRedacted(value)) throw new ServiceEnvRefused({ key, reason: "nested-redacted" });
  return packEnvValueKeepRedacted(value);
};

const sameValue = (a: unknown, b: unknown) =>
  Redacted.isRedacted(a) && Redacted.isRedacted(b)
    ? Redacted.value(a) === Redacted.value(b)
    : !Redacted.isRedacted(a) && !Redacted.isRedacted(b) && a === b;

/**
 * The runtime context of one Service. A config read during the plan lands
 * in `env` packed so that a Redacted value stays Redacted on the outside
 * until the request that writes the env; a value with a Redacted value
 * inside it is refused, as packing would turn that into a placeholder.
 * Each key is checked as it is written; a key written again must carry the same value, as when the
 * program reads one config twice, since two config paths can normalize to
 * one key and their source can no longer be told apart. `exports` fails
 * unless the program served one `fetch` handler and no RPC methods.
 */
export const createServiceRuntimeContext =
  (type: string) =>
  (id: string): HostRuntimeContext => {
    const base = createHostRuntimeContext(type)(id);
    const written = new Map<string, Output.Output>();
    let served = false;
    return {
      ...base,
      set: (key: string, output: Output.Output) =>
        Effect.suspend(() => {
          const refusal = capturedKeyRefusal(key);
          if (refusal !== undefined) {
            return Effect.die(new ServiceEnvRefused({ key, reason: refusal }));
          }
          const literal = literalOf(output);
          if (literal !== undefined && holdsRedacted(literal.value)) {
            return Effect.die(new ServiceEnvRefused({ key, reason: "nested-redacted" }));
          }
          const earlier = written.get(key);
          if (earlier !== undefined) {
            const [a, b] = [literalOf(earlier), literalOf(output)];
            return a !== undefined && b !== undefined && sameValue(a.value, b.value)
              ? Effect.succeed(key)
              : Effect.die(new ServiceEnvRefused({ key, reason: "duplicate" }));
          }
          written.set(key, output);
          base.env[key] = output.pipe(Output.map(packCapture(key)));
          return Effect.succeed(key);
        }),
      serve: ((handler, options) =>
        Effect.suspend(() => {
          const shape = options?.shape ?? {};
          if (shape.fetch === undefined || Object.keys(shape).some((key) => key !== "fetch")) {
            return Effect.die(
              new ServiceProgramRefused({ reason: shape.fetch === undefined ? "no-fetch" : "rpc" }),
            );
          }
          served = true;
          return base.serve(handler, options);
        })) as HostRuntimeContext["serve"],
      exports: Effect.suspend(() =>
        served ? base.exports : Effect.die(new ServiceProgramRefused({ reason: "no-fetch" })),
      ),
    };
  };
