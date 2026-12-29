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

/** The row of the generation `instanceId` of the resource at `fqn` while it is in flight, or `undefined`. */
const inFlightRow = Effect.fn(function* (fqn: string, resourceType: string, instanceId: string) {
  const row = yield* stateRow(fqn, resourceType);
  return row?.instanceId === instanceId && IN_FLIGHT.has(row.status) ? row : undefined;
});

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
  const row = yield* inFlightRow(fqn, resourceType, instanceId);
  if (row === undefined) return false;
  yield* state.set({ stack: stack.name, stage, fqn, value: { ...row, attr } as ResourceState });
  return true;
});

/**
 * Whether {@link checkpointAttributes} would record attributes for the
 * generation `instanceId` of the resource at `fqn` now. Not in drift
 * repair, whose rows stay `created` or `updated`, nor in a test that
 * calls a hook without the engine.
 */
export const inFlight = (fqn: string, resourceType: string, instanceId: string) =>
  Effect.map(inFlightRow(fqn, resourceType, instanceId), (row) => row !== undefined);

// The field of a `creating` row that records a create's intent.
const INTENT = "createIntent";

/**
 * Record `intent` in the state row of the generation `instanceId` of the
 * resource at `fqn`, beside its attributes, while its create runs: what a
 * later process must know about a create whose answer is lost to recover
 * it, before there are attributes to record. The engine hands attributes a
 * `creating` row records to dependents as the resource's output before its
 * reconcile returns, so a partial record cannot go there. The engine asks
 * `read` to recover a `creating` row without attributes, in a deploy and
 * in a destroy, and {@link createIntent} gives `read` the intent back. The
 * engine writes the row anew when the create returns, which drops it.
 * Written only when {@link inFlight} holds. Returns whether it wrote.
 */
export const recordCreateIntent = Effect.fn(function* (
  fqn: string,
  resourceType: string,
  instanceId: string,
  intent: object,
) {
  const state = yield* yield* State;
  const stack = yield* Stack;
  const stage = yield* Stage;
  // The row written is the row checked, never a second read that could be
  // another generation's. The state store has no conditional write, so the
  // read comes last.
  const row = yield* inFlightRow(fqn, resourceType, instanceId);
  if (row === undefined) return false;
  yield* state.set({
    stack: stack.name,
    stage,
    fqn,
    value: { ...row, [INTENT]: intent } as unknown as ResourceState,
  });
  return true;
});

/**
 * The intent {@link recordCreateIntent} recorded for the generation
 * `instanceId` of the resource at `fqn`, while its row is still `creating`,
 * or `replacing` for the create of a replacement generation, or
 * `undefined`.
 */
export const createIntent = Effect.fn(function* (
  fqn: string,
  resourceType: string,
  instanceId: string,
) {
  const row = yield* stateRow(fqn, resourceType);
  if (row === undefined || row.instanceId !== instanceId) return undefined;
  if (row.status !== "creating" && row.status !== "replacing") return undefined;
  return (row as unknown as Record<string, unknown>)[INTENT] as object | undefined;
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

// Set in the attributes a reconcile records while it runs: the props the
// engine wrote into the row before it called that reconcile are not
// applied yet.
const UNAPPLIED = "propsUnapplied";

const unapplied = (attr: unknown) =>
  (attr as Record<string, unknown> | undefined)?.[UNAPPLIED] === true;

/**
 * {@link checkpointAttributes} for a resource that compares revisions with
 * the props a row records, as {@link beginReconcile} returns them: the row
 * also records that its props are not applied until the reconcile returns.
 */
export const checkpointAttempt = (
  fqn: string,
  resourceType: string,
  instanceId: string,
  attr: object,
) => checkpointAttributes(fqn, resourceType, instanceId, { ...attr, [UNAPPLIED]: true });

/**
 * Start a reconcile of the generation `instanceId` of the resource at
 * `fqn`. Returns `output` as the provider recorded it, and the props the
 * generation last applied: `olds`, or, when the engine resumes a
 * generation whose destroy did not finish and passes no `olds`, the props
 * its row records, unless a reconcile did not return after the engine
 * wrote them. Revisions compared with applied props stay the same for a
 * value that did not change; without them, every value counts as changed.
 *
 * The engine writes the props into the row before it calls reconcile, and
 * a destroy refused after that reconcile failed keeps them. So from here
 * until the reconcile returns, the row's attributes record that its props
 * are not applied, and every checkpoint goes through
 * {@link checkpointAttempt}.
 */
export const beginReconcile = Effect.fn(function* <P, A extends object>(
  fqn: string,
  resourceType: string,
  instanceId: string,
  olds: P | undefined,
  output: A | undefined,
) {
  const row = olds === undefined ? yield* resumedDestroy(fqn, resourceType, instanceId) : undefined;
  const applied =
    olds ??
    (row === undefined || row.propsIncomplete === true || unapplied(row.attr)
      ? undefined
      : (row.props as P));
  const recorded =
    output === undefined || !unapplied(output)
      ? output
      : (Object.fromEntries(Object.entries(output).filter(([key]) => key !== UNAPPLIED)) as A);
  if (recorded !== undefined) yield* checkpointAttempt(fqn, resourceType, instanceId, recorded);
  return { olds: applied, output: recorded };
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
 * The `keySentTo` entries of the generations that a replacement of the
 * resource at `fqn` replaces, newest generation first, while that
 * replacement, generation `instanceId`, runs; `undefined` outside one. The
 * engine passes the replacement no olds, so only the state row holds them.
 */
export const replacedKeySentTo = Effect.fn(function* <KeySent>(
  fqn: string,
  resourceType: string,
  instanceId: string,
) {
  const row = yield* stateRow(fqn, resourceType);
  if (row?.status !== "replacing" || row.instanceId !== instanceId) return undefined;
  const sent: Array<KeySent> = [];
  let old: ResourceState | undefined = row.old;
  while (old !== undefined) {
    const attr = old.attr as { readonly keySentTo?: ReadonlyArray<KeySent> } | undefined;
    sent.push(...(attr?.keySentTo ?? []));
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  return sent;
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
