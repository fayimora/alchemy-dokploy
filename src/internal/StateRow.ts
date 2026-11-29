import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import { Effect } from "effect";

/**
 * The state row the engine keeps for the resource at `fqn`, or `undefined`.
 * `read` gets the same inputs when the engine admits a fresh declaration as
 * when it recovers an attempt it recorded, during a deploy or a destroy;
 * only a recorded row tells the two apart.
 */
export const stateRow = Effect.fn(function* (fqn: string) {
  const state = yield* yield* State;
  const stack = yield* Stack;
  const stage = yield* Stage;
  return yield* state.get({ stack: stack.name, stage, fqn });
});
