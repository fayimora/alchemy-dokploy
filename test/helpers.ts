import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { Effect, Redacted } from "effect";
import * as ProjectApi from "../src/api/project.ts";
import * as TagApi from "../src/api/tag.ts";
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

/**
 * Remove every tag and project whose name starts with {@link TEST_PREFIX},
 * after checking the target. Run it before and after a file's tests.
 */
export const removeLeftovers = Effect.gen(function* () {
  yield* guardResolvedCredentials;
  const tags = (yield* TagApi.all()).filter((tag) => isTestName(tag.name));
  yield* Effect.forEach(tags, (tag) =>
    TagApi.remove(tag.tagId).pipe(Effect.catchTag("Dokploy.TagNotFound", () => Effect.void)),
  );
  const projects = (yield* ProjectApi.all()).filter((project) => isTestName(project.name));
  yield* Effect.forEach(projects, (project) =>
    ProjectApi.remove(project.projectId).pipe(
      Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
    ),
  );
  return { tags: tags.length, projects: projects.length };
});
