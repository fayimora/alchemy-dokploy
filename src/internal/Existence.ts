import { Context, Effect, Layer } from "effect";
import type { ObjectGone } from "./Gone.ts";
import type { TargetStamp } from "./Target.ts";

/** Which stored object an observation is about. */
export interface ObservationKey {
  readonly object: ObjectGone["object"];
  readonly target: TargetStamp;
  readonly id: string;
}

const keyOf = ({ object, target, id }: ObservationKey) =>
  JSON.stringify([object, target.origin, target.organizationId, target.instanceId ?? null, id]);

/**
 * What `diff` saw about whether each stored object exists, kept for the
 * life of the provider layer, which is one CLI run. The engine calls
 * `diff` more than once for a resource in one plan, and every call must
 * get the same answer: a tag seen once as present and once as gone could
 * plan a no-op for a link to its old id and a replacement for the tag
 * itself. A later run builds a new layer and reads again. Reconcile always
 * reads live.
 */
export class Existence extends Context.Service<
  Existence,
  {
    /**
     * The first answer `probe` gave for `key` in this run, running it only
     * when there is none yet. A failed probe is not remembered.
     */
    readonly observe: <E, R>(
      key: ObservationKey,
      probe: Effect.Effect<boolean, E, R>,
    ) => Effect.Effect<boolean, E, R>;
  }
>()("Dokploy/Existence") {
  static readonly layer = Layer.sync(Existence, () => {
    const seen = new Map<string, boolean>();
    return {
      observe: (key, probe) =>
        Effect.suspend(() => {
          const id = keyOf(key);
          const known = seen.get(id);
          if (known !== undefined) return Effect.succeed(known);
          // Of two probes running at once, the first to finish decides for both.
          return Effect.map(probe, (exists) => {
            const first = seen.get(id);
            if (first !== undefined) return first;
            seen.set(id, exists);
            return exists;
          });
        }),
    };
  });
}
