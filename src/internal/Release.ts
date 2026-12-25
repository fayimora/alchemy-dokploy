import { Data, Effect } from "effect";
import { Target } from "./Target.ts";

/** The first release that has each thing a declaration or an action may ask for. */
const SINCE = {
  "Notification projectIds": "v0.32.0",
  "ApiKey access": "v0.32.0",
  deployPreview: "v0.32.0",
  // An earlier release mounts the data volume where these images do not
  // keep their data (`utils/databases/mount-path.ts`, v0.31.13).
  "Creating pgvector, PostGIS or TimescaleDB on Postgres 18 or later": "v0.31.13",
} as const;

/** What a declaration or an action asks for that Dokploy has only from some release on. */
export type ReleaseFeature = keyof typeof SINCE;

/**
 * The connected Dokploy release does not have what was asked for. An
 * earlier release answers success and drops the fields it does not know,
 * or creates a database it cannot run, so the provider refuses first.
 * Nothing was sent.
 */
export class DokployReleaseRequired extends Data.TaggedError("Dokploy.DokployReleaseRequired")<{
  readonly feature: ReleaseFeature;
  /** The release the instance runs. */
  readonly version: string;
}> {
  /** The first release that has it. */
  readonly required = SINCE[this.feature];
  override get message() {
    return `${this.feature} needs Dokploy ${this.required} or later, and this instance runs ${this.version}. Nothing was sent. Upgrade Dokploy, or do without it.`;
  }
}

const releaseParts = (version: string) =>
  /^v(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);

/** Whether `version` is a published release from `since` on; a pre-release or another tag is not. */
export const isSince = (version: string, since: string) => {
  const running = releaseParts(version);
  const first = releaseParts(since);
  if (running === undefined || first === undefined) return false;
  const differs = running.findIndex((part, index) => part !== first[index]);
  return differs === -1 || running[differs]! > first[differs]!;
};

/** Whether `version` is a published release from v0.32.0 on. */
export const isSince032 = (version: string) => isSince(version, "v0.32.0");

/**
 * Fail with {@link DokployReleaseRequired} unless the instance runs the
 * first release that has `feature`, or a later one. For a request that
 * must not be sent before any row can show what the release has.
 */
export const requireRelease = Effect.fn(function* (feature: ReleaseFeature) {
  const version = yield* (yield* Target).version;
  if (!isSince(version, SINCE[feature])) {
    return yield* new DokployReleaseRequired({ feature, version });
  }
});
