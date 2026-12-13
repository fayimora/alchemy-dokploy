import { createHash } from "node:crypto";
import { Effect } from "effect";
import * as MiddlewareApi from "../api/applicationMiddleware.ts";
import type { RequestFailed } from "../api/errors.ts";
import type { TargetStamp } from "./Target.ts";

// Dokploy v0.31.4 changes a BasicAuth user by removing its line from the
// application's `auth-<appName>` middleware, writing the middlewares file
// and, once no line is left, the application's route file without the
// middleware, and only then saving the row and adding the new line
// (`updateSecurityById` in `P/services/security.ts`,
// `removeSecurityMiddleware` in `P/utils/traefik/security.ts`). A failure
// in between rolls the row back and leaves the files as they are. While
// another user is in the middleware it stays on the routers, so before a
// change that would remove the last line, the provider adds a guard user:
// a name made for the generation, with a random password no one keeps.

/** What the Traefik files of the Dokploy host show of an application's BasicAuth. */
export interface Protection {
  /** The user names in `auth-<appName>`, one per user line. */
  readonly users: ReadonlyArray<string>;
  /** Whether every router in the application's route file has `auth-<appName>`. */
  readonly routed: boolean;
}

/**
 * Why the files could not be read: Dokploy refused the API key, which
 * needs the admin role for the middlewares file, or answered something
 * that is not a YAML file, as Dokploy Cloud does.
 */
export type Unverifiable = "refused" | "unreadable";

/**
 * The name of the guard user of the generation `instanceId` of the
 * BasicAuth resource at `fqn` on `target`: the same on every run of the
 * generation, so a run finds the guard an earlier one left, and unique to
 * it. No `:`, so Traefik and Dokploy keep it whole.
 */
export const guardUsername = (target: TargetStamp, fqn: string, instanceId: string) =>
  `alchemy-guard-${createHash("sha256")
    .update(JSON.stringify([target.origin, target.organizationId, fqn, instanceId]))
    .digest("hex")
    .slice(0, 32)}`;

const refused = (error: { readonly _tag: string }): error is RequestFailed =>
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
      routed: routers.every((middlewares) => middlewares.includes(name)),
    } satisfies Protection;
  }).pipe(Effect.catchIf(refused, () => Effect.succeed("refused" as const)));

/** How many user lines named `username` the middleware holds. */
export const linesOf = (protection: Protection, username: string) =>
  protection.users.filter((user) => user === username).length;

/** Whether a user named `username` is in the middleware, and the middleware on every router. */
export const guarded = (protection: Protection, username: string) =>
  protection.routed && linesOf(protection, username) > 0;
