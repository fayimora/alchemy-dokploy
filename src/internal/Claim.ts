import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import type { ResourceState } from "alchemy/State";
import { Effect } from "effect";
import { stateRows } from "./StateRow.ts";
import { compareTargets, type TargetStamp } from "./Target.ts";

/** What a resource's attributes must carry for a claim to be checked against them. */
interface Recorded {
  readonly target: TargetStamp;
  readonly claimed?: boolean;
}

/**
 * The fqn of another resource of `resourceType` in this stack and stage
 * whose attributes on this target satisfy `matches`, in any generation it
 * still replaces, or `undefined`.
 */
export const recordedElsewhere = Effect.fn(function* <A extends Recorded>(
  resourceType: string,
  fqn: string,
  stamp: TargetStamp,
  matches: (attr: A) => boolean,
) {
  for (const other of yield* stateRows(resourceType)) {
    let generation: ResourceState | undefined = other.fqn === fqn ? undefined : other;
    while (generation !== undefined) {
      const attr = generation.attr as A | undefined;
      if (attr !== undefined && compareTargets(stamp, attr.target) === undefined && matches(attr)) {
        return other.fqn;
      }
      generation =
        generation.status === "replacing" || generation.status === "replaced"
          ? generation.old
          : undefined;
    }
  }
  return undefined;
});

// The engine keeps a candidate in memory until its reconcile returns, so
// two declarations can both be offered one object in the same deploy, and
// state records neither claim while the other runs. Each claim reserves
// the object here, for as long as this process runs or the claimant is
// destroyed.
const reservations = new Map<string, string>();

const reservationKey = Effect.fn(function* (resourceType: string, stamp: TargetStamp, id: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return JSON.stringify([resourceType, stamp.origin, stamp.organizationId, stack.name, stage, id]);
});

/**
 * The final check before `fqn` claims the object `id`: the fqn of another
 * resource of `resourceType` that holds it, because its state records it
 * claimed or it claimed it earlier in this process, or `undefined` once the
 * object is reserved for `fqn`. `idOf` reads the object's id from a
 * resource's attributes. Run it under the lock that serializes claims of
 * the object, right before the claim.
 */
export const finalClaim = Effect.fn(function* <A extends Recorded>(
  resourceType: string,
  fqn: string,
  stamp: TargetStamp,
  id: string,
  idOf: (attr: A) => string,
) {
  const recorded = yield* recordedElsewhere<A>(
    resourceType,
    fqn,
    stamp,
    (attr) => attr.claimed === true && idOf(attr) === id,
  );
  if (recorded !== undefined) return recorded;
  const key = yield* reservationKey(resourceType, stamp, id);
  const holder = reservations.get(key);
  if (holder !== undefined && holder !== fqn) return holder;
  reservations.set(key, fqn);
  return undefined;
});

/** Drop the reservation `fqn` holds on the object `id`, if any. */
export const releaseClaim = Effect.fn(function* (
  resourceType: string,
  fqn: string,
  stamp: TargetStamp,
  id: string,
) {
  const key = yield* reservationKey(resourceType, stamp, id);
  if (reservations.get(key) === fqn) reservations.delete(key);
});
