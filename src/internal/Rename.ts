import { Stack } from "alchemy/Stack";
import { Effect } from "effect";
import { refuseTypeChange } from "./StateRow.ts";

/**
 * The former fqns the declaration at `fqn` claims with `renamedFrom(...)`.
 * The engine moves the state recorded under them to `fqn` once the deploy
 * plan is applied, before any lifecycle hook runs, and passes the hooks the
 * moved state as if it had always been at `fqn`. Only the declaration in
 * the stack still carries the former fqns, so they are read from there.
 */
const formerFqns = Effect.fn(function* (fqn: string) {
  const stack = yield* Stack;
  return (stack.resources[fqn]?.FormerFqns ?? []).filter((former) => former !== fqn);
});

/**
 * Fail with `refusal` when the declaration at `fqn` claims former fqns with
 * `renamedFrom(...)`. Called from `diff`, `read` and `reconcile`: the
 * engine plans a declaration whose state it would move with `diff`, after
 * a `read` when that state records an interrupted create, so the refusal
 * comes before the engine moves anything.
 */
export const refuseRename = <E>(fqn: string, refusal: (formerFqns: ReadonlyArray<string>) => E) =>
  Effect.flatMap(formerFqns(fqn), (former) =>
    former.length === 0 ? Effect.void : Effect.fail(refusal(former)),
  );

/**
 * The checks of the logical id of a resource of `type`. `declaration`, for
 * `diff`, `read` and `reconcile`, is {@link refuseRename} and then
 * {@link refuseTypeChange}. `type`, for `delete`, is the second alone.
 */
export const identityChecks = <R, T>(
  type: string,
  RenameUnsupported: new (fields: {
    readonly fqn: string;
    readonly formerFqns: ReadonlyArray<string>;
  }) => R,
  TypeChanged: new (fields: { readonly fqn: string; readonly recordedType: string }) => T,
) => {
  const checkType = (fqn: string) => refuseTypeChange(fqn, type, TypeChanged);
  return {
    type: checkType,
    declaration: (fqn: string) =>
      Effect.flatMap(
        refuseRename(fqn, (formerFqns) => new RenameUnsupported({ fqn, formerFqns })),
        () => checkType(fqn),
      ),
  };
};

/** The message of each resource's `RenameUnsupported` error. */
export const renameUnsupportedMessage = (
  object: string,
  fqn: string,
  formerFqns: ReadonlyArray<string>,
) =>
  `The Dokploy ${object} ${fqn} is declared with renamedFrom(${formerFqns.join(", ")}). Dokploy resources cannot move to another logical id, so nothing was changed. Remove renamedFrom and keep the old logical id.`;
