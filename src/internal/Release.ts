import { Data, Effect } from "effect";
import { Target } from "./Target.ts";

/** What a declaration or an action asks for that Dokploy has only from {@link SINCE} on. */
export type ReleaseFeature = "Notification projectIds" | "ApiKey access";

const SINCE = "v0.32.0";

/**
 * The connected Dokploy release does not have what was asked for. An
 * earlier release drops the fields it does not know and answers success, so
 * the provider refuses first. Nothing was sent.
 */
export class DokployReleaseRequired extends Data.TaggedError("Dokploy.DokployReleaseRequired")<{
  readonly feature: ReleaseFeature;
  /** The release the instance runs. */
  readonly version: string;
}> {
  /** The first release that has it. */
  readonly required = SINCE;
  override get message() {
    return `${this.feature} needs Dokploy ${SINCE} or later, and this instance runs ${this.version}, which would ignore it. Nothing was sent. Upgrade Dokploy, or remove it from the declaration.`;
  }
}

/** Whether `version` is a published release from v0.32.0 on; a pre-release or another tag is not. */
export const isSince032 = (version: string) => {
  const match = /^v(\d+)\.(\d+)\.\d+$/.exec(version);
  return match !== null && (Number(match[1]) > 0 || Number(match[2]) >= 32);
};

/**
 * Fail with {@link DokployReleaseRequired} unless the instance runs v0.32.0
 * or later. For a request that must not be sent before any row can show
 * which fields the release has.
 */
export const requireRelease = Effect.fn(function* (feature: ReleaseFeature) {
  const version = yield* (yield* Target).version;
  if (!isSince032(version)) return yield* new DokployReleaseRequired({ feature, version });
});
