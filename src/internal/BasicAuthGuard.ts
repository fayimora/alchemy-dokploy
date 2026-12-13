import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import * as MiddlewareApi from "../api/applicationMiddleware.ts";
import type { RequestFailed } from "../api/errors.ts";

// Dokploy v0.31.4 changes a BasicAuth user by removing its line from the
// application's `auth-<appName>` middleware, writing the middlewares file
// and, once no line is left, the application's route file without the
// middleware, and only then saving the row and adding the new line
// (`updateSecurityById` in `P/services/security.ts`,
// `removeSecurityMiddleware` in `P/utils/traefik/security.ts`). A failure
// in between rolls the row back and leaves the files as they are. While
// another user is in the middleware it stays on the routers, so before a
// change that would remove the last line, the provider adds a guard user:
// a random name made for the change, with a random password no one keeps.

/** What the Traefik files of the Dokploy host show of an application's BasicAuth. */
export interface Protection {
  /** The user names in `auth-<appName>`, one per user line. */
  readonly users: ReadonlyArray<string>;
  /**
   * Whether every router in the application's route file has
   * `auth-<appName>`, or is exactly the HTTP router Dokploy writes for a
   * domain with `https: true` after the entry, which only redirects to
   * HTTPS. True for a file with no router.
   */
  readonly routed: boolean;
}

/**
 * Why the files could not be read: Dokploy refused the API key, which
 * needs the admin role for the middlewares file, or answered something
 * that is not a YAML file, as Dokploy Cloud does.
 */
export type Unverifiable = "refused" | "unreadable";

/**
 * What the acknowledgement name of an unanswered BasicAuth change starts
 * with: a user an operator adds, which the provider never changes.
 */
export const ACK_PREFIX = "alchemy-ack-";

/** What usernames made by the provider start with; declarations cannot use them. */
export const RESERVED_PREFIXES = ["alchemy-guard-", "alchemy-attempt-", ACK_PREFIX] as const;

/**
 * A new guard user name, made for one change and recorded before it is
 * sent. No `:`, so Traefik and Dokploy keep it whole.
 */
export const newGuardUsername = () => `alchemy-guard-${randomBytes(16).toString("hex")}`;

/** Whether Dokploy itself denied the API key, before the procedure ran. */
export const refused = (error: { readonly _tag: string }): error is RequestFailed =>
  error._tag === "Dokploy.RequestFailed" &&
  ["Unauthorized", "Forbidden"].includes((error as RequestFailed).reason);

/**
 * {@link Protection} of an application on the Dokploy host, or why it
 * could not be read. Reads only user names and middleware names, never a
 * hash.
 */
export const readProtection = (application: {
  readonly applicationId: string;
  readonly appName: string;
}) =>
  Effect.gen(function* () {
    const users = yield* MiddlewareApi.authUsersOf(application.appName);
    const routers = yield* MiddlewareApi.routerMiddlewaresOf(application.applicationId);
    if (users === "unreadable" || routers === "unreadable") return "unreadable" as const;
    const name = `auth-${application.appName}`;
    return {
      users,
      routed: routers.every((router) => router.httpRedirect || router.middlewares.includes(name)),
    } satisfies Protection;
  }).pipe(Effect.catchIf(refused, () => Effect.succeed("refused" as const)));

/** How many user lines named `username` the middleware holds. */
export const linesOf = (protection: Protection, username: string) =>
  protection.users.filter((user) => user === username).length;

/** Whether a user named `username` is in the middleware, and the middleware on every router. */
export const guarded = (protection: Protection, username: string) =>
  protection.routed && linesOf(protection, username) > 0;
