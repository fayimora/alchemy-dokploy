import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as EnvironmentApi from "../src/api/environment.ts";
import * as TagApi from "../src/api/tag.ts";
import { fakeDokploy, fixtureReply, type Reply } from "./fakeDokploy.ts";

const fail = <A, E>(procedure: string, reply: Reply, effect: Effect.Effect<A, E, any>) =>
  Effect.flip(
    effect.pipe(Effect.provide(fakeDokploy({ [procedure]: reply }).layer)) as Effect.Effect<A, E>,
  );

// Messages from `apps/dokploy/server/api/routers/tag.ts` in Dokploy v0.31.4.
const notFound = (message: string): Reply => ({
  status: 404,
  body: { message, code: "NOT_FOUND" },
});

describe("tag links", () => {
  const calls: ReadonlyArray<readonly [string, () => Effect.Effect<unknown, unknown, any>]> = [
    ["tag.assignToProject", () => TagApi.assignToProject({ projectId: "p", tagId: "t" })],
    ["tag.removeFromProject", () => TagApi.removeFromProject({ projectId: "p", tagId: "t" })],
  ];
  it.effect.each(calls)("reads the 404s of %s as not found or not permitted", ([procedure, call]) =>
    Effect.gen(function* () {
      const project = yield* fail(
        procedure,
        notFound("Project not found or you don't have permission to modify it"),
        call(),
      );
      expect(project).toMatchObject({
        _tag: "Dokploy.NotFoundOrNotPermitted",
        operation: procedure,
        object: "project",
        id: "p",
      });
      const tag = yield* fail(
        procedure,
        notFound("Tag not found or you don't have permission to use it"),
        call(),
      );
      expect(tag).toMatchObject({
        _tag: "Dokploy.NotFoundOrNotPermitted",
        operation: procedure,
        object: "tag",
        id: "t",
      });
    }),
  );
});

describe("environment env", () => {
  it.effect("decodes an environment's env only into Redacted", () =>
    Effect.gen(function* () {
      const reply = fixtureReply("environment.one.after-update");
      const environment = yield* EnvironmentApi.one("eGEgR5UGcLvaJcVsWCHsv").pipe(
        Effect.provide(fakeDokploy({ "environment.one": reply }).layer),
      );
      expect(Redacted.isRedacted(environment.env)).toBe(true);
      expect(JSON.stringify(environment)).not.toContain("PROBE_ENV_VAR");
      expect(Redacted.value(environment.env)).toContain("PROBE_ENV_VAR=hello");
    }),
  );
});
