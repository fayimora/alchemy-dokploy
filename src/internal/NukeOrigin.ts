import { Config, Data, Effect } from "effect";
import { parseInstanceUrl } from "./InstanceUrl.ts";
import type { TargetStamp } from "./Target.ts";

export const NUKE_ORIGIN_ENV = "DOKPLOY_NUKE_ORIGIN";

/** An account-wide scan was refused: `DOKPLOY_NUKE_ORIGIN` does not name the target. */
export class NukeOriginMismatch extends Data.TaggedError("Dokploy.NukeOriginMismatch")<{
  readonly reason: "unset" | "different";
}> {
  override get message() {
    const why = this.reason === "unset" ? "is not set" : "names another origin";
    return `${NUKE_ORIGIN_ENV} ${why}. Set it to the origin of DOKPLOY_URL to list resources for deletion.`;
  }
}

/**
 * Fail unless `DOKPLOY_NUKE_ORIGIN` is the origin of the target, so an
 * account-wide delete only runs against the instance it names.
 */
export const checkNukeOrigin = Effect.fn(function* (stamp: TargetStamp) {
  const named = yield* Config.String(NUKE_ORIGIN_ENV).pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
  );
  if (named.trim() === "") return yield* new NukeOriginMismatch({ reason: "unset" });
  const parsed = parseInstanceUrl(named);
  if (!parsed.ok || parsed.origin !== stamp.origin) {
    return yield* new NukeOriginMismatch({ reason: "different" });
  }
});
