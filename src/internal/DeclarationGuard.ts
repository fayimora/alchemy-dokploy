import { isResolved } from "alchemy/Diff";
import { Effect } from "effect";

/**
 * `resource`'s constructor, which checks the props a declaration gives
 * while some of them wait on another resource. The plan checks no prop of
 * a new resource until every prop is known, and would print and record a
 * secret given in clear, so the declaration dies with what `check`
 * refuses first. Props given as an object are checked before the resource
 * is registered; props given as an Effect, as it produced them.
 */
export const guardDeclaration = <C extends object, E>(
  resource: C,
  check: (props: unknown) => Effect.Effect<void, E>,
): C => {
  const verify = (props: unknown) => (isResolved(props) ? Effect.void : Effect.orDie(check(props)));
  return new Proxy(resource, {
    apply: (target, self, args: Array<unknown>) => {
      const declared: Effect.Effect<{ readonly Props: unknown }> = Reflect.apply(
        target as never,
        self,
        args,
      );
      const [id, props] = args;
      if (typeof id !== "string") return declared;
      return Effect.isEffect(props)
        ? Effect.tap(declared, (declaration) => verify(declaration.Props))
        : Effect.andThen(verify(props), declared);
    },
  });
};
