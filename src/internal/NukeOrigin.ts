import { Config, Data, Effect } from "effect";
import { parseInstanceUrl } from "./InstanceUrl.ts";
import type { TargetStamp } from "./Target.ts";

export const NUKE_ORIGIN_ENV = "DOKPLOY_NUKE_ORIGIN";

/**
 * An account-wide scan was refused: `DOKPLOY_NUKE_ORIGIN` does not name the
 * target. `origin` is the origin the credentials reach, so the operator sees
 * which instance a nuke would clear.
 */
export class NukeOriginMismatch extends Data.TaggedError("Dokploy.NukeOriginMismatch")<{
  readonly reason: "unset" | "different";
  readonly origin: string;
}> {
  override get message() {
    if (this.reason === "unset") {
      return `${NUKE_ORIGIN_ENV} is not set. The credentials reach ${this.origin}. Set ${NUKE_ORIGIN_ENV} to that origin to list its resources for deletion.`;
    }
    return `${NUKE_ORIGIN_ENV} names another origin than the credentials reach, which is ${this.origin}. If that is the instance to clear, set ${NUKE_ORIGIN_ENV} to it. Otherwise change the credentials: Alchemy takes them from DOKPLOY_URL and DOKPLOY_API_KEY when both are set, and from the selected profile otherwise.`;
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
  if (named.trim() === "") {
    return yield* new NukeOriginMismatch({ reason: "unset", origin: stamp.origin });
  }
  const parsed = parseInstanceUrl(named);
  if (!parsed.ok || parsed.origin !== stamp.origin) {
    return yield* new NukeOriginMismatch({ reason: "different", origin: stamp.origin });
  }
});
