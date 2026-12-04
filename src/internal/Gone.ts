import { cached } from "alchemy/Artifacts";
import { Data, Effect } from "effect";
import type { Engine } from "../api/database.ts";
import type { TargetStamp } from "./Target.ts";

/**
 * The Dokploy object a resource's state records no longer exists. Its id is
 * stable across updates, so an update never makes a new one in its place:
 * the plan replaces it instead, which also replans everything that uses the
 * old id.
 */
export class ObjectGone extends Data.TaggedError("Dokploy.ObjectGone")<{
  readonly object:
    | "tag"
    | "project"
    | "environment"
    | "application"
    | "domain"
    | "compose"
    | "schedule"
    | "backup"
    | "volume-backup"
    | "network"
    | "notification"
    | "ssh-key"
    | "ai-provider"
    | "dns-provider"
    | "telemetry-provider"
    | "vault-provider"
    | "server"
    | Engine;
  readonly id: string;
  /**
   * Whether a new object may take its place; not when it was adopted or the
   * declaration names it by id.
   */
  readonly replaceable: boolean;
}> {
  override get message() {
    const gone = `Dokploy ${this.object} ${this.id}, which the state records, no longer exists`;
    return this.replaceable
      ? `${gone}. Deploy again: the plan then replaces it with a new ${this.object}.`
      : `${gone}. It was adopted or the declaration names it by id, so it is never replaced. Remove the declaration, or declare another ${this.object} by id under a new logical id.`;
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
 * Whether a stored object exists, read now. A direct read that finds it
 * settles it; one that reports it gone is checked against a listing, which
 * has no 404 to misread, and the two must agree. Nothing is kept, so a
 * read after a removal sees the removal.
 */
export const existsNow = <E1, R1, E2, R2>(
  object: ObjectGone["object"],
  id: string,
  found: Effect.Effect<boolean, E1, R1>,
  listed: Effect.Effect<boolean, E2, R2>,
) =>
  Effect.flatMap(found, (exists) =>
    exists
      ? Effect.succeed(true)
      : Effect.flatMap(listed, (still) =>
          still ? Effect.fail(new AbsenceNotConfirmed({ object, id })) : Effect.succeed(false),
        ),
  );

/**
 * Whether a stored object on `target` exists, as {@link existsNow} reads
 * it, for planning.
 *
 * The answer is kept in the resource's artifacts, which the engine keeps
 * for one deploy plan and the apply that follows it. It calls `diff` more
 * than once for a resource in one deploy plan, and every call must get the
 * same answer: a tag seen once as present and once as gone could get a
 * no-op for a link to its old id and a replacement for the tag itself. The
 * next deploy plan starts with fresh artifacts and reads again. A failed
 * check is not kept. A cached answer from before a removal says nothing
 * about after it: read that with {@link existsNow}.
 */
export const confirmedExists = <E1, R1, E2, R2>(
  object: ObjectGone["object"],
  target: TargetStamp,
  id: string,
  found: Effect.Effect<boolean, E1, R1>,
  listed: Effect.Effect<boolean, E2, R2>,
) =>
  existsNow(object, id, found, listed).pipe(
    cached(
      JSON.stringify([
        "exists",
        object,
        target.origin,
        target.organizationId,
        target.instanceId,
        id,
      ]),
    ),
  );
