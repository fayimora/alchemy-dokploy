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
  const row = yield* resourceRow(fqn);
  return row?.resourceType === resourceType ? row : undefined;
});

/** The row of any resource at `fqn`, or `undefined`; an action's does not count. */
const resourceRow = Effect.fn(function* (fqn: string) {
  const state = yield* yield* State;
  const stack = yield* Stack;
  const stage = yield* Stage;
  const row = yield* state.get({ stack: stack.name, stage, fqn });
  return row === undefined || isActionState(row) ? undefined : (row satisfies ResourceState);
});

/** Every row of a resource of `resourceType` in this stack and stage. */
export const stateRows = Effect.fn(function* (resourceType: string) {
  const state = yield* yield* State;
  const stack = yield* Stack;
  const fqns = yield* state.list({ stack: stack.name, stage: yield* Stage });
  const rows = yield* Effect.forEach(fqns, resourceRow);
  return rows.filter((row) => row?.resourceType === resourceType) as Array<ResourceState>;
});

/**
 * Fail with a `Refusal` when the state row at `fqn` is another resource
 * type's. The engine hands that row to whichever provider the declaration
 * at `fqn` names now, so its output and props would read as this
 * resource's. Called first from `diff`, `read`, `reconcile` and `delete`,
 * before any request.
 */
export const refuseTypeChange = <E>(
  fqn: string,
  resourceType: string,
  Refusal: new (fields: { readonly fqn: string; readonly recordedType: string }) => E,
) =>
  Effect.flatMap(resourceRow(fqn), (row) =>
    row === undefined || row.resourceType === resourceType
      ? Effect.void
      : Effect.fail(new Refusal({ fqn, recordedType: row.resourceType })),
  );

/** The message of each resource's `TypeChanged` error. */
export const typeChangedMessage = (object: string, fqn: string, recordedType: string) =>
  `The state at ${fqn} records a ${recordedType}, not a Dokploy ${object}, so nothing was changed. A logical id cannot change resource type: declare the ${object} under a new logical id.`;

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
