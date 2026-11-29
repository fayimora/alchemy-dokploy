import { Data, Effect } from "effect";

/**
 * The Dokploy object a resource's state records no longer exists. Its id is
 * stable across updates, so an update never makes a new one in its place:
 * the plan replaces it instead, which also replans everything that uses the
 * old id.
 */
export class ObjectGone extends Data.TaggedError("Dokploy.ObjectGone")<{
  readonly object: "tag" | "project" | "environment";
  readonly id: string;
  /** Whether a new object may take its place; not when the declaration names this one by id. */
  readonly replaceable: boolean;
}> {
  override get message() {
    const gone = `Dokploy ${this.object} ${this.id}, which the state records, no longer exists`;
    return this.replaceable
      ? `${gone}. Deploy again: the plan then replaces it with a new ${this.object}.`
      : `${gone}, and the declaration names it by id, so nothing can take its place. Remove the declaration, or declare another ${this.object} by id under a new logical id.`;
  }
}

/**
 * A direct read of a stored object said it is gone, and a listing that
 * cannot answer "not found" still shows it. Nothing is planned on either
 * answer.
 */
export class AbsenceNotConfirmed extends Data.TaggedError("Dokploy.AbsenceNotConfirmed")<{
  readonly object: ObjectGone["object"];
  readonly id: string;
}> {
  override get message() {
    return `Dokploy reported ${this.object} ${this.id} as missing, but a listing still shows it, so nothing was planned for it. Run the deploy again.`;
  }
}

/**
 * Whether a stored object exists. A direct read that finds it settles it;
 * one that reports it gone is checked against a listing, which has no 404
 * to misread, and the two must agree.
 */
export const confirmedExists = <E1, R1, E2, R2>(
  object: ObjectGone["object"],
  id: string,
  found: Effect.Effect<boolean, E1, R1>,
  listed: Effect.Effect<boolean, E2, R2>,
): Effect.Effect<boolean, E1 | E2 | AbsenceNotConfirmed, R1 | R2> =>
  Effect.flatMap(found, (exists) =>
    exists
      ? Effect.succeed(true)
      : Effect.flatMap(listed, (still) =>
          still ? Effect.fail(new AbsenceNotConfirmed({ object, id })) : Effect.succeed(false),
        ),
  );
