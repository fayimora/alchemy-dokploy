import * as Binding from "alchemy/Binding";
import { isResolved } from "alchemy/Diff";
import { isResource } from "alchemy/Resource";
import { Config, Effect, Effectable, Redacted } from "effect";

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * The value `config` resolves to here, or `config` itself when it does
 * not resolve, for the plan to report.
 */
const resolveConfig = (config: Config.Config<unknown>) =>
  Effect.orElseSucceed(config, () => config);

/**
 * `props` with each of `secrets` that is a `Config` replaced by the
 * Redacted string `checked` holds for it, the value the check saw, and
 * each of `strings` that is a `Config` by the plain string it holds. The
 * plan would evaluate the `Config` again, under whatever provider it runs
 * with, and could get another value, a plain string included. Inside a
 * Service implementation a config read belongs to the Service, so nothing
 * is replaced there.
 */
const pinChecked = (
  props: unknown,
  checked: unknown,
  secrets: ReadonlyArray<string>,
  strings: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    if (!isPlainObject(props) || !isPlainObject(checked)) return props;
    const fields = [
      ...secrets.filter((field) => {
        const value = checked[field];
        return Redacted.isRedacted(value) && typeof Redacted.value(value) === "string";
      }),
      ...strings.filter((field) => typeof checked[field] === "string"),
    ].filter((field) => Config.isConfig(props[field]));
    if (fields.length === 0 || (yield* Binding.Host) !== undefined) return props;
    return { ...props, ...Object.fromEntries(fields.map((field) => [field, checked[field]])) };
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
 * Each top-level prop named in `secrets` that is a `Config` the check saw
 * as a Redacted string is declared as that value, and each named in
 * `strings` that it saw as a string, so the plan and anything that reads
 * the declaration's props get the value that was checked.
 */
export const guardDeclaration = <C extends object, E>(
  resource: C,
  check: (props: unknown) => Effect.Effect<void, E>,
  options: {
    readonly resolved?: boolean;
    readonly secrets?: ReadonlyArray<string>;
    readonly strings?: ReadonlyArray<string>;
  } = {},
): C => {
  const verify = (props: unknown) =>
    options.resolved !== true && isResolved(props)
      ? Effect.succeed(props)
      : Effect.orDie(
          Effect.flatMap(withConfigs(props), (checked) =>
            Effect.andThen(
              check(checked),
              pinChecked(props, checked, options.secrets ?? [], options.strings ?? []),
            ),
          ),
        );
  const declare = (self: unknown, args: Array<unknown>) => {
    const [id, props, ...rest] = args;
    const construct = (...declared: Array<unknown>): Effect.Effect<{ Props: unknown }> =>
      Reflect.apply(resource as never, self, declared);
    if (typeof id !== "string") return construct(...args);
    return Effect.isEffect(props)
      ? Effect.tap(construct(...args), (declaration) =>
          Effect.map(verify(declaration.Props), (pinned) => {
            declaration.Props = pinned;
          }),
        )
      : Effect.flatMap(verify(props), (pinned) => construct(id, pinned, ...rest));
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
