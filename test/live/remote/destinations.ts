import { Cause, Data, Effect, Exit } from "effect";
import * as DestinationApi from "../../../src/api/destination.ts";
import { getDokployVersion } from "../../../src/api/settings.ts";
import { backupLayout } from "../../../src/internal/BackupFolder.ts";
import { readInventory } from "../../../src/internal/BackupInventory.ts";

/** A destination the test made still has backups or volume backups, so it was kept. */
export class DestinationInUse extends Data.TaggedError("Test.DestinationInUse")<{
  readonly destinationId: string;
  readonly ids: ReadonlyArray<string>;
}> {
  override get message() {
    return `The test destination ${this.destinationId} still has backups or volume backups (${this.ids.join(", ")}), which Dokploy would delete with it, so it was kept. Remove them first, then the destination.`;
  }
}

/** How a test reads what writes to its destinations, and deletes one. */
export interface DestinationOps<E, R> {
  /** The organization's backups and volume backups: each one's id and destination. */
  readonly inventory: Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly destinationId: string }>,
    E,
    R
  >;
  readonly remove: (destinationId: string) => Effect.Effect<unknown, E, R>;
}

/** `ops`, with the errors and requirements of both operations as one. */
const destinationOps = <E1, R1, E2, R2>(ops: {
  readonly inventory: DestinationOps<E1, R1>["inventory"];
  readonly remove: DestinationOps<E2, R2>["remove"];
}): DestinationOps<E1 | E2, R1 | R2> => ops;

/** The organization's inventory and Dokploy's destination delete. */
export const liveDestinationOps = destinationOps({
  inventory: getDokployVersion().pipe(Effect.map(backupLayout), Effect.flatMap(readInventory)),
  remove: DestinationApi.remove,
});

/**
 * Remove each destination the test made, once the organization's backups
 * and volume backups show none that writes to it: Dokploy deletes those
 * with it, bypassing their own delete. A destination still in use is kept
 * with {@link DestinationInUse}. Each destination is tried, and every
 * failure is reported.
 */
export const removeDestinations = <E, R>(
  destinationIds: ReadonlyArray<string>,
  ops: DestinationOps<E, R>,
) =>
  Effect.gen(function* () {
    const failures: Array<Cause.Cause<E | DestinationInUse>> = [];
    for (const destinationId of destinationIds) {
      const removed = yield* Effect.exit(
        Effect.gen(function* () {
          const users = (yield* ops.inventory).filter((row) => row.destinationId === destinationId);
          if (users.length > 0) {
            return yield* new DestinationInUse({ destinationId, ids: users.map((row) => row.id) });
          }
          yield* ops.remove(destinationId);
        }),
      );
      if (Exit.isFailure(removed)) failures.push(removed.cause);
    }
    if (failures.length > 0) {
      return yield* Effect.failCause(failures.reduce((all, cause) => Cause.combine(all, cause)));
    }
  });

/**
 * End a test that made destinations: once its fixture `settled`, its
 * backups shown gone, or kept with its ledger, remove the destinations
 * (see {@link removeDestinations}), so a delete never takes a backup with
 * it. Fails with the fixture's failure and the removal's, either of them
 * alone, or answers the fixture's value.
 */
export const settleDestinations = <A, E, E2, R>(
  settled: Exit.Exit<A, E>,
  destinationIds: ReadonlyArray<string>,
  ops: DestinationOps<E2, R>,
) =>
  Effect.gen(function* () {
    const cleaned = yield* Effect.exit(removeDestinations(destinationIds, ops));
    if (Exit.isFailure(settled)) {
      return yield* Effect.failCause<E | E2 | DestinationInUse>(
        Exit.isFailure(cleaned) ? Cause.combine(settled.cause, cleaned.cause) : settled.cause,
      );
    }
    if (Exit.isFailure(cleaned)) return yield* Effect.failCause(cleaned.cause);
    return settled.value;
  });
