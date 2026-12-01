import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Schema } from "effect";
import { query } from "./operation.ts";

/** The caller's membership: its organization and role (`user.get.json`). */
export const Membership = Schema.Struct({
  organizationId: Schema.String,
  /** `owner`, `admin` or `member`. */
  role: Schema.String,
});
export type Membership = typeof Membership.Type;

/** The membership the API key belongs to. Wire procedure `user.get`. */
export const get = () => Dokploy.user.getCurrentUser({}).pipe(query("user.get", Membership));

/**
 * A web-server backup of the calling user, without the destination it
 * nests, which carries the keys.
 */
export const WebServerBackup = Schema.Struct({
  backupId: Schema.String,
  appName: Schema.String,
  prefix: Schema.String,
  keepLatestCount: Schema.NullOr(Schema.Number),
  destinationId: Schema.String,
});
export type WebServerBackup = typeof WebServerBackup.Type;

/**
 * The calling user's web-server backups (wire `user.getBackups`), for an
 * owner or an admin only. Dokploy answers the user row with its backups,
 * their destinations and its API keys; only the backup rows are decoded.
 * Another user's web-server backups are not listed by any route.
 */
export const webServerBackups = () =>
  Dokploy.user.getUserBackups({}).pipe(
    query("user.getBackups", Schema.Struct({ backups: Schema.Array(WebServerBackup) })),
    Effect.map((user) => user.backups),
  );
