import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Schema } from "effect";
import { parse } from "yaml";
import { missingApplication } from "./application.ts";
import { query, queryNarrowed } from "./operation.ts";
import { RedirectRow } from "./redirect.ts";
import { SecurityRow } from "./security.ts";

/**
 * The redirect and BasicAuth rows of an application, as `application.one`
 * lists them; nothing else of the application is kept, and each password
 * is decoded straight into `Redacted`. Fixtures:
 * `extras/application.one.with-redirect.json`,
 * `extras/application.one.with-security.json`.
 */
export const ApplicationMiddlewares = Schema.Struct({
  redirects: Schema.Array(RedirectRow),
  security: Schema.Array(SecurityRow),
});
export type ApplicationMiddlewares = typeof ApplicationMiddlewares.Type;

/** The redirect and BasicAuth rows of an application, or `ApplicationNotFound`. */
export const middlewaresOf = (applicationId: string) =>
  Dokploy.application
    .getApplication({ applicationId })
    .pipe(query("application.one", ApplicationMiddlewares, missingApplication(applicationId)));

// A Traefik file read below is the text of a YAML file, or what Dokploy
// answers for none: `null`, which the SDK reads as `{}`. On Dokploy Cloud
// the middlewares read answers `true` (`R/settings.ts:599-605`). Each read
// is narrowed inside its span, so no span ends with the file: the
// middlewares file holds a bcrypt hash of every BasicAuth user.

/** What a Traefik file shows, or `unreadable` for an answer that is not one. */
export type Narrowed<A> = A | "unreadable";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The `http` section of a Traefik file, `{}` for no file, or `undefined` for an answer that is not one. */
const httpSection = (answer: unknown): Record<string, unknown> | undefined => {
  if (typeof answer !== "string") {
    const empty = record(answer);
    return empty !== undefined && Object.keys(empty).length === 0 ? {} : undefined;
  }
  let file: unknown;
  try {
    file = parse(answer);
  } catch {
    return undefined;
  }
  if (file === null) return {};
  const mapping = record(file);
  return mapping === undefined ? undefined : (record(mapping.http) ?? {});
};

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * The user names of the `basicAuth` middleware `name` in `answer`, one
 * per user line, as Dokploy splits them: the text before the first `:`.
 * None when the middleware is missing or not a `basicAuth` one.
 */
export const authUsersIn = (answer: unknown, name: string): Narrowed<ReadonlyArray<string>> => {
  const http = httpSection(answer);
  if (http === undefined) return "unreadable";
  const middleware = record(record(http.middlewares)?.[name]);
  const users = strings(record(middleware?.basicAuth)?.users);
  return users.map((user) => user.split(":")[0]!);
};

/** What the guard reads of one router in a route file. */
export interface RouterMiddlewares {
  /** Its middlewares, `[]` for none or a malformed list. */
  readonly middlewares: ReadonlyArray<string>;
  /**
   * Whether it is exactly the HTTP router Dokploy writes for a domain with
   * `https: true`: entry point `web` alone, no `tls`, and
   * `redirect-to-https` as its only middleware (`createRouterConfig` in
   * `P/utils/traefik/domain.ts`). A request there never reaches the
   * application. A router on `websecure`, with TLS, or with any other
   * middleware or field shape is not one, since the redirect does nothing
   * on HTTPS.
   */
  readonly httpRedirect: boolean;
}

const only = (value: unknown, item: string) =>
  Array.isArray(value) && value.length === 1 && value[0] === item;

/** The middlewares of each router in a route file, `[]` for none. */
export const routerMiddlewaresIn = (
  answer: unknown,
): Narrowed<ReadonlyArray<RouterMiddlewares>> => {
  const http = httpSection(answer);
  if (http === undefined) return "unreadable";
  return Object.values(record(http.routers) ?? {}).map((value) => {
    const router = record(value);
    return {
      middlewares: strings(router?.middlewares),
      httpRedirect:
        router !== undefined &&
        !("tls" in router) &&
        only(router.entryPoints, "web") &&
        only(router.middlewares, "redirect-to-https"),
    };
  });
};

/**
 * The users of the `basicAuth` middleware `auth-<appName>` in the
 * middlewares file of the Dokploy host's Traefik, by name, without their
 * hashes. Needs an admin API key; Dokploy reads only the host's file here
 * (`readConfig("middlewares")`), never a remote server's.
 */
export const authUsersOf = (appName: string) =>
  Dokploy.settings
    .readSettingsMiddlewareTraefikConfig({})
    .pipe(
      queryNarrowed("settings.readMiddlewareTraefikConfig", Schema.Unknown, (answer) =>
        Effect.succeed(authUsersIn(answer, `auth-${appName}`)),
      ),
    );

/**
 * The middlewares of each router in the application's route file, `[]`
 * for no file. On a remote server Dokploy answers `null` for a failed
 * read too, so only the Dokploy host's file is read through this.
 */
export const routerMiddlewaresOf = (applicationId: string) =>
  Dokploy.application
    .readApplicationTraefikConfig({ applicationId })
    .pipe(
      queryNarrowed(
        "application.readTraefikConfig",
        Schema.Unknown,
        (answer) => Effect.succeed(routerMiddlewaresIn(answer)),
        missingApplication(applicationId),
      ),
    );
