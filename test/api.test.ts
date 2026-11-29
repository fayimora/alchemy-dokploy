import * as Dokploy from "@distilled.cloud/dokploy";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted, References } from "effect";
import * as EnvironmentApi from "../src/api/environment.ts";
import { RequestFailed } from "../src/api/errors.ts";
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
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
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

describe("error text", () => {
  const canary = "alchemy-test-canary-7f3a";

  it.effect("keeps none of Dokploy's text in RequestFailed", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "project.update",
        {
          status: 400,
          body: { message: `Error updating project: ${canary}`, code: "BAD_REQUEST" },
        },
        ProjectApi.update({ projectId: "p", name: "n" }),
      );
      expect(error).toEqual(
        new RequestFailed({ operation: "project.update", reason: "BadRequest" }),
      );
      expect(`${error.message} ${JSON.stringify(error)} ${String(error)}`).not.toContain(canary);
    }),
  );

  it.effect("describes a known refusal in the provider's own words", () =>
    Effect.gen(function* () {
      const error = yield* fail(
        "environment.update",
        fixtureReply("environment.update.not-found"),
        EnvironmentApi.update({ environmentId: "e", description: "d" }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(error.message).toContain("environment.update");
      expect((error as RequestFailed).description).toBeDefined();
    }),
  );

  it.effect.each([
    [
      "tag.update",
      (): Effect.Effect<unknown, unknown, any> => TagApi.update({ tagId: "t", name: "n" }),
    ],
    ["tag.remove", (): Effect.Effect<unknown, unknown, any> => TagApi.remove("t")],
  ] as const)("reads a 404 from %s as not found or not permitted", ([procedure, call]) =>
    Effect.gen(function* () {
      const error = yield* fail(
        procedure,
        {
          status: 404,
          body: {
            message: "Tag not found or you don't have permission to modify it",
            code: "NOT_FOUND",
          },
        },
        call(),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.NotFoundOrNotPermitted",
        operation: procedure,
        object: "tag",
        id: "t",
      });
    }),
  );

  it.effect.each([
    [
      "project.one",
      "Project not found",
      (): Effect.Effect<unknown, unknown, any> => ProjectApi.one("p"),
    ],
    ["tag.one", "Tag not found", (): Effect.Effect<unknown, unknown, any> => TagApi.one("t")],
  ] as const)("does not read a plain-text 404 from %s as absent", ([procedure, text, call]) =>
    Effect.gen(function* () {
      // The same words Dokploy uses, but as a plain-text page from a proxy.
      const error = yield* fail(procedure, { status: 404, body: text }, call());
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed" });
    }),
  );

  it.effect("sends a write that fails with a retryable status only once", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "tag.create": { status: 503, body: { message: "busy", code: "SERVICE_UNAVAILABLE" } },
      });
      const error = yield* Effect.flip(
        TagApi.create({ name: "n" }).pipe(Effect.provide(fake.layer)),
      );
      expect(error._tag).toBe("Dokploy.RequestFailed");
      expect(fake.calls["tag.create"]).toBe(1);
    }),
  );
});

/** The debug layer of the `@distilled.cloud/core` copy the SDK uses, which logs each call. */
const telemetryDebug = Effect.promise(async () => {
  const coreDir = new URL("../../core/", import.meta.resolve("@distilled.cloud/dokploy"));
  const module = (await import(new URL("lib/telemetry-debug.js", coreDir).href)) as {
    readonly TelemetryDebug: { readonly layer: Layer.Layer<never> };
  };
  return module.TelemetryDebug.layer;
});

const projectReply = (change: (body: any) => void = () => {}): Reply => {
  const body: any = {
    projectId: "p",
    name: "n",
    description: null,
    organizationId: "o",
    env: "",
    projectTags: [],
    environments: [
      {
        environmentId: "e",
        name: "production",
        isDefault: true,
        applications: [],
        compose: [],
        libsql: [],
        mariadb: [],
        mongo: [],
        mysql: [],
        postgres: [],
        redis: [],
      },
    ],
  };
  change(body);
  return { status: 200, body };
};

describe("logging", () => {
  it.effect("never logs a payload, even with the SDK's debug logging on", () =>
    Effect.gen(function* () {
      const canary = "alchemy-test-env-canary-91c2";
      const logged: Array<string> = [];
      const collector = Logger.make((options) => {
        logged.push(`${Logger.formatLogFmt.log(options)}\n${Logger.formatJson.log(options)}`);
      });
      const debug = Layer.mergeAll(
        fakeDokploy({
          "project.one": projectReply((body) => {
            body.env = `SECRET=${canary}`;
          }),
        }).layer,
        Logger.layer([collector]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );

      // The same call straight through the SDK logs the env, so the capture works.
      yield* Dokploy.project.getProject({ projectId: "p" }).pipe(Effect.provide(debug));
      expect(logged.some((line) => line.includes(canary))).toBe(true);

      logged.length = 0;
      const project = yield* ProjectApi.one("p").pipe(Effect.provide(debug));
      expect(Redacted.value(project.env)).toBe(`SECRET=${canary}`);
      expect(logged.some((line) => line.includes(canary))).toBe(false);
    }),
  );
});

describe("workload lists", () => {
  it.effect("decode to counts and drop every field of a workload", () =>
    Effect.gen(function* () {
      const canary = "alchemy-test-workload-canary-4d8e";
      const project = yield* against(
        "project.one",
        projectReply((body) => {
          body.environments[0].applications = [
            { applicationId: "a1", name: "app", env: `TOKEN=${canary}` },
            { applicationId: "a2", name: "worker" },
          ];
          body.environments[0].redis = [{ redisId: "r1", databasePassword: canary }];
        }),
        ProjectApi.one("p"),
      );
      expect(project.environments[0]).toMatchObject({ applications: 2, redis: 1, compose: 0 });
      expect(JSON.stringify(project)).not.toContain(canary);
    }),
  );
});
