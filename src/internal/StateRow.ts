import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { isActionState, State, type ResourceState } from "alchemy/State";
import { Data, Effect } from "effect";
import type { ObjectGone } from "./Gone.ts";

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

// The statuses a row has while the engine waits for a lifecycle hook of the
// generation it names to return. A `deleting` row stays so while the engine
// resumes its generation as a create, until that reconcile returns.
const IN_FLIGHT = new Set(["creating", "updating", "replacing", "replaced", "deleting"]);

/**
 * Record `attr` in the state row of the generation `instanceId` of the
 * resource at `fqn` while its reconcile runs. The engine writes attributes
 * only when reconcile returns, so a reconcile that fails after it made
 * something, such as a port row, would leave the next run with no record
 * of it. The row then keeps `attr` as its output, and the engine hands it
 * to the next run's hooks; a successful reconcile replaces it with what it
 * returns. Nothing is written unless the row is that generation's and in
 * flight, as in a test that calls a hook without the engine or in drift
 * repair, whose rows stay `created` or `updated`. Returns whether it wrote.
 */
export const checkpointAttributes = Effect.fn(function* (
  fqn: string,
  resourceType: string,
  instanceId: string,
  attr: object,
) {
  const state = yield* yield* State;
  const stack = yield* Stack;
  const stage = yield* Stage;
  const row = yield* resourceRow(fqn);
  if (
    row === undefined ||
    row.resourceType !== resourceType ||
    row.instanceId !== instanceId ||
    !IN_FLIGHT.has(row.status)
  ) {
    return false;
  }
  yield* state.set({ stack: stack.name, stage, fqn, value: { ...row, attr } as ResourceState });
  return true;
});

/**
 * The state row of the generation `instanceId` of the resource at `fqn`
 * when its destroy did not finish, or `undefined`. A deploy that declares
 * the resource again resumes that generation as a create, with the
 * attributes the destroy saw and no `olds`, and the row stays `deleting`
 * until the reconcile returns.
 */
export const resumedDestroy = Effect.fn(function* (
  fqn: string,
  resourceType: string,
  instanceId: string,
) {
  const row = yield* stateRow(fqn, resourceType);
  return row?.status === "deleting" && row.instanceId === instanceId ? row : undefined;
});

/**
 * The props the generation `instanceId` last applied: `olds`, or, when the
 * engine resumes a generation whose destroy did not finish and passes no
 * `olds`, the props its row records. Revisions compared with them stay
 * the same for a value that did not change.
 */
export const appliedProps = Effect.fn(function* <P>(
  fqn: string,
  resourceType: string,
  instanceId: string,
  olds: P | undefined,
) {
  if (olds !== undefined) return olds;
  const row = yield* resumedDestroy(fqn, resourceType, instanceId);
  return row === undefined || row.propsIncomplete === true ? undefined : (row.props as P);
});

/**
 * The Dokploy object the state records no longer exists, and its destroy
 * did not finish. A deploy that declares it again resumes that destroyed
 * generation, with the same id, so nothing is created in its place.
 */
export class DestroyUnfinished extends Data.TaggedError("Dokploy.DestroyUnfinished")<{
  readonly object: ObjectGone["object"];
  readonly id: string;
}> {
  override get message() {
    return `Dokploy ${this.object} ${this.id}, which the state records, no longer exists, and its destroy did not finish, so nothing was created in its place: every deploy resumes it with that id. Finish the destroy first, by running it again or by deploying once without this declaration, then declare the ${this.object} again.`;
  }
}

/**
 * Fail with `gone`, or with {@link DestroyUnfinished} when the object could
 * be replaced and the engine resumes the generation `instanceId` of the
 * resource at `fqn` after a destroy that did not finish. Another deploy
 * would then resume the same id again, not replace it.
 */
export const failGone = (fqn: string, resourceType: string, instanceId: string, gone: ObjectGone) =>
  Effect.flatMap(resumedDestroy(fqn, resourceType, instanceId), (row) =>
    Effect.fail(
      gone.replaceable && row !== undefined
        ? new DestroyUnfinished({ object: gone.object, id: gone.id })
        : gone,
    ),
  );

/**
 * What a refusal that would ask for another deploy says instead when the
 * engine resumes a generation whose destroy did not finish: another deploy
 * would resume it the same way and refuse again.
 */
export const destroyUnfinishedAdvice = (object: string) =>
  `The ${object}'s destroy did not finish, so every deploy resumes it as it was and refuses this change again. Clear what blocked the destroy and finish it, by running the destroy again or by deploying once without this declaration; or restore the declaration the ${object} had, deploy, and then make the change.`;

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
