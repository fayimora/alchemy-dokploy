import * as Binding from "alchemy/Binding";
import { isResolved } from "alchemy/Diff";
import { isResource } from "alchemy/Resource";
import { Config, Effect, Effectable, Redacted } from "effect";
import { markSecretConfig } from "./SecretConfig.ts";

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * The value the plan will resolve `config` to, or `config` itself when it
 * does not resolve, for the plan to report. One that resolves to a Redacted
 * string outside any Service implementation is recorded as a secret.
 */
const resolveConfig = (config: Config.Config<unknown>) =>
  Effect.gen(function* () {
    const resolved = yield* Effect.orElseSucceed(config, () => config);
    if (
      Redacted.isRedacted(resolved) &&
      typeof Redacted.value(resolved) === "string" &&
      (yield* Binding.Host) === undefined
    ) {
      markSecretConfig(config);
    }
    return resolved;
  });

/**
 * `value` with each `Config` in its plain data replaced by the value the
 * plan will resolve it to. A `Config` that does not resolve is kept, for
 * the plan to report.
 */
const withConfigs = (
  value: unknown,
  ancestors: ReadonlySet<unknown> = new Set(),
): Effect.Effect<unknown> => {
  if (Config.isConfig(value)) return resolveConfig(value);
  if (ancestors.has(value) || isResource(value)) return Effect.succeed(value);
  const nested = new Set(ancestors).add(value);
  if (Array.isArray(value)) return Effect.forEach(value, (item) => withConfigs(item, nested));
  if (!isPlainObject(value)) return Effect.succeed(value);
  return Effect.map(
    Effect.forEach(Object.entries(value), ([key, item]) =>
      Effect.map(withConfigs(item, nested), (resolved) => [key, resolved] as const),
    ),
    Object.fromEntries,
  );
};

/**
 * `resource`'s constructor, which checks the props a declaration gives
 * while some of them wait on another resource. The plan checks no prop of
 * a new resource until every prop is known, and would print and record a
 * secret given in clear, so the declaration dies with what `check`
 * refuses first. A `Config` is checked as the value it resolves to. Props
 * given as an object are checked before the resource is registered; props
 * given as an Effect, as it produced them. Yielding the resource gives
 * the same checked constructor. With `resolved`, props that are all known
 * are checked too, for a refusal that must come before anything reads them.
 */
export const guardDeclaration = <C extends object, E>(
  resource: C,
  check: (props: unknown) => Effect.Effect<void, E>,
  options: { readonly resolved?: boolean } = {},
): C => {
  const verify = (props: unknown) =>
    options.resolved !== true && isResolved(props)
      ? Effect.void
      : Effect.orDie(Effect.flatMap(withConfigs(props), check));
  const declare = (self: unknown, args: Array<unknown>) => {
    const declared: Effect.Effect<{ readonly Props: unknown }> = Reflect.apply(
      resource as never,
      self,
      args,
    );
    const [id, props] = args;
    if (typeof id !== "string") return declared;
    return Effect.isEffect(props)
      ? Effect.tap(declared, (declaration) => verify(declaration.Props))
      : Effect.andThen(verify(props), declared);
  };
  // The resource is an Effect too, which gives its constructor.
  const yielded = Effectable.Prototype<Effect.Effect<(id: string, props: unknown) => unknown>>({
    label: `Resource<${String(Reflect.get(resource, "Type"))}>`,
    evaluate: () => Effect.succeed((id: string, props: unknown) => declare(undefined, [id, props])),
  });
  return new Proxy(resource, {
    apply: (_target, self, args: Array<unknown>) => declare(self, args),
    get: (target, key, receiver) =>
      Object.hasOwn(yielded, key) ? Reflect.get(yielded, key) : Reflect.get(target, key, receiver),
  });
};
