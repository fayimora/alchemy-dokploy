import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as EnvironmentApi from "../src/api/environment.ts";
import { safeDetail } from "../src/api/operation.ts";
import * as ProjectApi from "../src/api/project.ts";
import * as SettingsApi from "../src/api/settings.ts";
import * as TagApi from "../src/api/tag.ts";
import { fakeDokploy, fixtureReply, type Reply } from "./fakeDokploy.ts";

/** Run `effect` against a fake Dokploy that answers `procedure` with `reply`. */
const against = <A, E>(procedure: string, reply: Reply, effect: Effect.Effect<A, E, any>) =>
  effect.pipe(Effect.provide(fakeDokploy({ [procedure]: reply }).layer)) as Effect.Effect<A, E>;

const fail = <A, E>(procedure: string, reply: Reply, effect: Effect.Effect<A, E, any>) =>
  Effect.flip(against(procedure, reply, effect));

describe("decoding", () => {
  it.effect("keeps only the fields the provider reads", () =>
    Effect.gen(function* () {
      const tag = yield* against(
        "tag.one",
        {
          status: 200,
          body: {
            ...(fixtureReply("tag.one").body as object),
            createdAt: "x",
            organizationId: "y",
          },
        },
        TagApi.one("xp1i9IpDtgkqjc-2W8Ew-"),
      );
      expect(tag).toEqual({ tagId: "xp1i9IpDtgkqjc-2W8Ew-", name: "probe-tag", color: "#336699" });
    }),
  );

  it.effect("names the operation and the failing field, never the value", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "tag.one",
        { status: 200, body: { tagId: 4242, name: "very-secret-value", color: null } },
        TagApi.one("some-id"),
      );
      expect(error._tag).toBe("Dokploy.UnexpectedResponse");
      if (error._tag !== "Dokploy.UnexpectedResponse") return;
      expect(error.operation).toBe("tag.one");
      expect(error.path).toBe("$.tagId");
      const shown = `${error.message} ${JSON.stringify(error)} ${String(error)}`;
      expect(shown).not.toContain("4242");
      expect(shown).not.toContain("very-secret-value");
    }),
  );

  it.effect("names a path inside an array", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "tag.all",
        {
          status: 200,
          body: [
            { tagId: "a", name: "a", color: null },
            { tagId: "b", color: null },
          ],
        },
        TagApi.all(),
      );
      expect(error).toMatchObject({ operation: "tag.all", path: "$[1].name" });
    }),
  );

  it.effect("decodes only the id of the web server settings", () =>
    Effect.gen(function* () {
      const settings = yield* against(
        "settings.getWebServerSettings",
        {
          status: 200,
          body: { id: "instance-1", metricsConfig: { server: { token: "metrics-token" } } },
        },
        SettingsApi.getWebServerSettings(),
      );
      expect(settings).toEqual({ id: "instance-1" });
    }),
  );
});

describe("error mapping", () => {
  it.effect("turns a tag name clash into TagNameTaken without the SQL", () =>
    Effect.gen(function* () {
      const reply = fixtureReply("tag.create.duplicate");
      const error = yield* fail("tag.create", reply, TagApi.create({ name: "probe-tag" }));
      expect(error._tag).toBe("Dokploy.TagNameTaken");
      const shown = `${error.message} ${JSON.stringify(error)}`;
      expect(shown).not.toContain("insert");
      expect(shown).not.toContain("params");
      expect(shown).not.toContain("Q0rhyolKxNbedLPQkai8I");
    }),
  );

  it.effect("turns a duplicate tag assignment into TagAlreadyAssigned", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "tag.assignToProject",
        fixtureReply("tag.assignToProject.duplicate"),
        TagApi.assignToProject({ projectId: "p", tagId: "t" }),
      );
      expect(error._tag).toBe("Dokploy.TagAlreadyAssigned");
    }),
  );

  it.effect.each([
    ["project.one", "project.one.not-found", () => ProjectApi.one("probe-missing-id")],
    ["project.remove", "project.remove.not-found", () => ProjectApi.remove("probe-missing-id")],
  ] as const)("reads a 404 from %s as ProjectNotFound", ([procedure, fixture, call]) =>
    Effect.gen(function* () {
      const error = yield* fail(procedure, fixtureReply(fixture), call());
      expect(error).toMatchObject({
        _tag: "Dokploy.ProjectNotFound",
        projectId: "probe-missing-id",
      });
    }),
  );

  it.effect("reads a 404 from environment.one as EnvironmentNotFound", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "environment.one",
        fixtureReply("environment.one.not-found"),
        EnvironmentApi.one("probe-missing-id"),
      );
      expect(error._tag).toBe("Dokploy.EnvironmentNotFound");
    }),
  );

  it.effect("reads a 404 with Dokploy's message from tag.one as TagNotFound", () =>
    Effect.gen(function* () {
      const reply = {
        status: 404,
        body: {
          message: "Tag not found",
          code: "NOT_FOUND",
          data: { code: "NOT_FOUND", httpStatus: 404, path: "tag.one" },
        },
      };
      const error = yield* fail("tag.one", reply, TagApi.one("missing"));
      expect(error).toMatchObject({ _tag: "Dokploy.TagNotFound", tagId: "missing" });
    }),
  );

  it.effect("does not read a 404 from something other than Dokploy as absent", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "project.one",
        { status: 404, body: "<html>Not Found</html>" },
        ProjectApi.one("p"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "NotFound" });
    }),
  );

  it.effect("does not read a missing environment on update as absent", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "environment.update",
        fixtureReply("environment.update.not-found"),
        EnvironmentApi.update({ environmentId: "probe-missing-id", description: "probe" }),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "environment.update",
        reason: "BadRequest",
      });
    }),
  );

  it.effect("never reads 401 or 403 as absent", () =>
    Effect.gen(function* () {
      const unauthorized = yield* fail(
        "project.all",
        fixtureReply("project.all.invalid-key"),
        ProjectApi.all(),
      );
      expect(unauthorized).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Unauthorized" });
      const forbidden = yield* fail(
        "tag.one",
        { status: 403, body: { message: "Tag not found", code: "FORBIDDEN" } },
        TagApi.one("t"),
      );
      expect(forbidden).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Forbidden" });
    }),
  );

  it.effect("maps the default environment guards", () =>
    Effect.gen(function* () {
      const removal = yield* fail(
        "environment.remove",
        fixtureReply("environment.remove.default"),
        EnvironmentApi.remove("e"),
      );
      expect(removal).toMatchObject({
        _tag: "Dokploy.DefaultEnvironmentProtected",
        change: "remove",
      });
      const rename = yield* fail(
        "environment.update",
        fixtureReply("environment.update.rename-default"),
        EnvironmentApi.update({ environmentId: "e", name: "staging" }),
      );
      expect(rename).toMatchObject({
        _tag: "Dokploy.DefaultEnvironmentProtected",
        change: "rename",
      });
      const reserved = yield* fail(
        "environment.create",
        fixtureReply("environment.create.production"),
        EnvironmentApi.create({ projectId: "p", name: "production" }),
      );
      expect(reserved._tag).toBe("Dokploy.EnvironmentNameReserved");
    }),
  );
});

describe("safeDetail", () => {
  it("keeps a plain sentence", () => {
    expect(safeDetail("You cannot delete the default environment")).toBe(
      "You cannot delete the default environment",
    );
  });

  it("cuts the SQL and the row values off", () => {
    const message = fixtureReply("tag.create.duplicate").body as { message: string };
    expect(safeDetail(message.message)).toBe("Error creating tag");
  });

  it("drops a message that could quote input", () => {
    expect(safeDetail("You cannot create a environment with the name 'production'")).toBe(
      undefined,
    );
    expect(safeDetail('[{"code":"invalid_type","path":["name"]}]')).toBe(undefined);
    expect(safeDetail("")).toBe(undefined);
  });
});
