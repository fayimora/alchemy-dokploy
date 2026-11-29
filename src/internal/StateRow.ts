import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { isActionState, State, type ResourceState } from "alchemy/State";
import { Effect } from "effect";

/**
 * The state row the engine keeps for a resource of `resourceType` at `fqn`,
 * or `undefined`. `read` gets the same inputs when the engine admits a
 * fresh declaration as when it recovers an attempt it recorded, during a
 * deploy or a destroy; only a recorded row tells the two apart. A row of
 * another kind at the same fqn, such as an action's or another resource
 * type's, records no attempt of this resource, so it does not count.
 */
export const stateRow = Effect.fn(function* (fqn: string, resourceType: string) {
  const state = yield* yield* State;
  const stack = yield* Stack;
  const stage = yield* Stage;
  const row = yield* state.get({ stack: stack.name, stage, fqn });
  return row === undefined || isActionState(row) || row.resourceType !== resourceType
    ? undefined
    : (row satisfies ResourceState);
});

/**
 * Whether `read` runs while a replacement of the resource at `fqn` is
 * pending, so that what it finds would become the replacement. The engine
 * passes `previous` when it admits a replacement whose replaced generation
 * has attributes. When that generation has none, as after a replacement
 * that failed before its reconcile returned, only the state row says so:
 * it is `replacing` until the new generation exists and `replaced` until
 * the old ones are cleaned up.
 */
export const duringReplacement = Effect.fn(function* (
  fqn: string,
  resourceType: string,
  previous: unknown,
) {
  if (previous !== undefined) return true;
  const row = yield* stateRow(fqn, resourceType);
  return row?.status === "replacing" || row?.status === "replaced";
});
