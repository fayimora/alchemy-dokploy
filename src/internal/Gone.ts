import { Data } from "effect";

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
