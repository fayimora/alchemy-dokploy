import { isResolved } from "alchemy/Diff";
import { Effect } from "effect";

/**
 * `resource`'s constructor, which checks the props a declaration produces
 * while some of them wait on another resource. The plan checks no prop of
 * a new resource until every prop is known, and would print and record a
 * secret given in clear, so the declaration dies with what `check`
 * refuses first. The props checked are the ones the resource holds once
 * declared, so props given as an Effect are checked as it produced them.
 */
export const guardDeclaration = <C extends object, E>(
  resource: C,
  check: (props: unknown) => Effect.Effect<void, E>,
): C =>
  new Proxy(resource, {
    apply: (target, self, args: Array<unknown>) => {
      const declared: Effect.Effect<{ readonly Props: unknown }> = Reflect.apply(
        target as never,
        self,
        args,
      );
      if (typeof args[0] !== "string") return declared;
      return Effect.tap(declared, ({ Props: props }) =>
        isResolved(props) ? Effect.void : Effect.orDie(check(props)),
      );
    },
  });
