import { randomUUID } from "node:crypto";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as MiddlewareApi from "../../src/api/applicationMiddleware.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as RedirectApi from "../../src/api/redirect.ts";
import * as SecurityApi from "../../src/api/security.ts";
import { BasicAuth, Redirect } from "../../src/index.ts";
import { failure, failureTag, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

// Redirect and BasicAuth from the package entry, with the providers
// `providers()` registers. Traefik's answers to redirects and BasicAuth are
// recorded by the application extras probe (`probes/RESULTS.md`, claim
// 16); these tests check the rows the provider manages and, for BasicAuth,
// the users of the middleware in the Dokploy host's middlewares file. They
// need an admin API key and an application on the Dokploy host.
const { test } = liveTest();

/** Make a project with one application, run `body` on it, and delete both whatever happens. */
const withApplication = <A, E, R>(
  suffix: string,
  body: (application: ApplicationApi.ApplicationRow) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}middleware-${suffix}`,
    });
    let applicationId: string | undefined;
    return yield* Effect.gen(function* () {
      const name = `${TEST_PREFIX}middleware-${suffix}`;
      const application = yield* ApplicationApi.create({
        name,
        appName: name,
        environmentId: environment.environmentId,
      });
      applicationId = application.applicationId;
      return yield* body(application);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (applicationId !== undefined) {
            yield* ApplicationApi.remove(applicationId).pipe(
              Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
            );
          }
          yield* ProjectApi.remove(project.projectId);
        }).pipe(Effect.orDie),
      ),
    );
  });

test.provider("creates, repairs, refuses duplicates and deletes a redirect", (stack) =>
  withApplication("redirect", ({ applicationId }) =>
    Effect.gen(function* () {
      const host = `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;
      const props = {
        applicationId,
        regex: `^http://${host.replaceAll(".", "\\.")}/old/(.*)`,
        replacement: `http://${host}/new/$1`,
      };
      const created = yield* stack.deploy(Redirect("WWW", props));
      expect(created).toMatchObject({ ...props, permanent: false });
      expect((yield* MiddlewareApi.middlewaresOf(applicationId)).redirects).toHaveLength(1);

      // A change made in the dashboard is written back.
      yield* RedirectApi.update({ redirectId: created.redirectId, ...props, permanent: true });
      const repaired = yield* stack.deploy(Redirect("WWW", props));
      expect(repaired.redirectId).toBe(created.redirectId);
      expect(yield* RedirectApi.one(created.redirectId)).toMatchObject({ permanent: false });

      // A second declaration of the regex is refused before any write.
      const twice = Effect.gen(function* () {
        yield* Redirect("WWW", props);
        yield* Redirect("Again", props);
      });
      expect(yield* failure(stack.deploy(twice))).toMatchObject({
        _tag: "Dokploy.RedirectConflict",
        redirectId: created.redirectId,
      });
      expect((yield* MiddlewareApi.middlewaresOf(applicationId)).redirects).toHaveLength(1);

      yield* stack.destroy();
      expect(yield* failureTag(RedirectApi.one(created.redirectId))).toBe(
        "Dokploy.RedirectNotFound",
      );
    }),
  ),
);

test.provider("creates, rotates and deletes a BasicAuth entry without exposing it", (stack) =>
  withApplication("basic-auth", ({ applicationId, appName }) =>
    Effect.gen(function* () {
      // The user names in Traefik's middleware: the guard of a change is gone after it.
      const users = MiddlewareApi.authUsersOf(appName);
      const first = `${TEST_PREFIX}${randomUUID()}`;
      const second = `${TEST_PREFIX}${randomUUID()}`;
      const props = {
        applicationId,
        username: `${TEST_PREFIX}user`,
        password: Redacted.make(first),
      };
      const created = yield* stack.deploy(BasicAuth("Stage", props));
      expect(created).toMatchObject({ applicationId, username: props.username });
      expect(JSON.stringify(created)).not.toContain(first);
      expect(Redacted.value((yield* SecurityApi.one(created.securityId)).password)).toBe(first);
      expect(yield* users).toEqual([props.username]);

      const rotated = yield* stack.deploy(
        BasicAuth("Stage", { ...props, password: Redacted.make(second) }),
      );
      expect(rotated.securityId).toBe(created.securityId);
      expect(Redacted.value((yield* SecurityApi.one(created.securityId)).password)).toBe(second);
      expect(yield* users).toEqual([props.username]);

      // A second entry with the username is refused before any write.
      const twice = Effect.gen(function* () {
        yield* BasicAuth("Stage", { ...props, password: Redacted.make(second) });
        yield* BasicAuth("Again", props);
      });
      const refused = yield* failure(stack.deploy(twice));
      expect(refused).toMatchObject({ _tag: "Dokploy.BasicAuthUsernameTaken" });
      expect(String((refused as Error).message)).not.toContain(first);
      expect((yield* MiddlewareApi.middlewaresOf(applicationId)).security).toHaveLength(1);

      yield* stack.destroy();
      expect(yield* failureTag(SecurityApi.one(created.securityId))).toBe(
        "Dokploy.SecurityNotFound",
      );
      expect(yield* users).toEqual([]);
    }),
  ),
);
