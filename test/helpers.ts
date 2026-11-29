import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { DestroyError } from "alchemy/Apply";
import { Cause, Effect, Exit, Redacted } from "effect";
import * as ProjectApi from "../src/api/project.ts";
import * as TagApi from "../src/api/tag.ts";
import { decodeMarker } from "../src/internal/Ownership.ts";
import { assertTestTarget, TestTargetRefused } from "./guard.ts";

/** Every name a test creates starts with this, and cleanup removes only these. */
export const TEST_PREFIX = "alchemy-test-";

/**
 * Check the credentials the provider resolved, through its own
 * `Credentials` service, against the recorded test instance.
 */
export const guardResolvedCredentials = Effect.gen(function* () {
  const config = yield* yield* Credentials;
  yield* Effect.tryPromise({
    try: () => assertTestTarget({ url: config.url, apiKey: Redacted.value(config.apiKey) }),
    catch: (cause) =>
      cause instanceof TestTargetRefused
        ? cause
        : new TestTargetRefused({ message: "The target check could not run." }),
  });
});

const isTestName = (name: string) => name.startsWith(TEST_PREFIX);

const removeTag = (tagId: string) =>
  TagApi.remove(tagId).pipe(Effect.catchTag("Dokploy.NotFoundOrNotPermitted", () => Effect.void));

/**
 * Remove every tag and project whose name starts with {@link TEST_PREFIX},
 * after checking the target, and the ownership markers of those projects. A
 * marker whose project no longer exists marks nothing, so it goes too. Run
 * it before and after a file's tests.
 */
export const removeLeftovers = Effect.gen(function* () {
  yield* guardResolvedCredentials;
  const projects = (yield* ProjectApi.all()).filter((project) => isTestName(project.name));
  yield* Effect.forEach(projects, (project) =>
    ProjectApi.remove(project.projectId).pipe(
      Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
    ),
  );
  const remaining = new Set((yield* ProjectApi.all()).map((project) => project.projectId));
  const tags = (yield* TagApi.all()).filter((tag) => {
    if (isTestName(tag.name)) return true;
    const marker = decodeMarker(tag.name);
    return marker !== undefined && !remaining.has(marker.projectId);
  });
  yield* Effect.forEach(tags, (tag) => removeTag(tag.tagId));
  return { tags: tags.length, projects: projects.length };
});

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : String(error);

/**
 * What an effect failed or died with, or `undefined` on success. A destroy
 * wraps each failed delete in `DestroyError`, so that unwraps to the
 * delete's own error.
 */
export const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit): unknown => {
    if (Exit.isSuccess(exit)) return undefined;
    const error: unknown = Cause.squash(exit.cause);
    return error instanceof DestroyError && error.failures.length === 1
      ? Cause.squash(error.failures[0]!.cause)
      : error;
  });

/** The `_tag` of what an effect failed with (see {@link failure}), or `success`. */
export const failureTag = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(failure(effect), (error) => (error === undefined ? "success" : tagOf(error)));
