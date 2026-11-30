import { describe, expect, it } from "@effect/vitest";
import { Unowned } from "alchemy/AdoptPolicy";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import type { ResourceLike } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { ConfigProvider, Effect, Layer } from "effect";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { Environment, EnvironmentProvider } from "../src/Environment.ts";
import type { EnvironmentAttributes } from "../src/Environment.ts";
import { encodeMarker } from "../src/internal/ProjectMarker.ts";
import { Target, type TargetStamp } from "../src/internal/Target.ts";
import { Project, ProjectProvider, type ProjectAttributes } from "../src/Project.ts";
import { ProjectTag, ProjectTagProvider } from "../src/ProjectTag.ts";
import { Providers } from "../src/Providers.ts";
import { Tag, TagProvider, type TagAttributes } from "../src/Tag.ts";
import { fakeDokploy, fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";

const stamp: TargetStamp = {
  origin: "https://dokploy.test",
  organizationId: "org-1",
  instanceId: "instance-1",
};

/** A fake Dokploy that resolves to {@link stamp}, plus `routes`. */
const instance = (routes: Record<string, Reply | (() => Reply)>) =>
  fakeDokploy({
    "user.get": { status: 200, body: { organizationId: "org-1", role: "owner" } },
    "settings.isCloud": fixtureReply("settings.isCloud"),
    "settings.getWebServerSettings": { status: 200, body: { id: "instance-1" } },
    "settings.getDokployVersion": { status: 200, body: "v0.31.4" },
    ...routes,
  });

/** The Dokploy providers, wired as `providers()` wires them, against a fake instance. */
const providersLayer = () =>
  Layer.effect(Providers, Provider.collection([Tag, Project, ProjectTag, Environment])).pipe(
    Layer.provide(
      Layer.mergeAll(TagProvider(), ProjectProvider(), ProjectTagProvider(), EnvironmentProvider()),
    ),
    Layer.provideMerge(Target.layer),
  );

/** Run as the engine runs one deploy plan: with a fresh store for the resource's artifacts. */
const inPlan = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Artifacts, makeScopedArtifacts(createArtifactStore(), "Res"));

/** State rows of the test stack and stage, by fqn. */
type Rows = Record<string, unknown>;

/** The declarations in the test stack, by fqn. */
type Declarations = Record<string, Partial<ResourceLike>>;

const provide =
  (fake: ReturnType<typeof instance>, rows: Rows = {}, resources: Declarations = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(providersLayer().pipe(Layer.provideMerge(fake.layer))),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ "test-stack": { test: rows } } as never),
      ),
      // The hooks read only the stack's name and declarations.
      Effect.provideService(Stack, { name: "test-stack", resources } as never),
      Effect.provideService(Stage, "test"),
    );

const providerOf = <R extends ResourceLike>(type: string) =>
  Effect.map(Providers, (collection) => collection.get<R>(type) as ProviderService<R>);

const diffArgs = <Attributes>(output: Attributes, props: object) => ({
  id: "Res",
  fqn: "Res",
  instanceId: "instance",
  olds: props as never,
  news: props as never,
  output: output as never,
  oldBindings: [],
  newBindings: [],
});

const tagOutput: TagAttributes = {
  tagId: "t1",
  name: "team",
  color: null,
  target: stamp,
  adopted: false,
  claimed: true,
};

const projectOutput: ProjectAttributes = {
  projectId: "p1",
  name: "app",
  description: null,
  defaultEnvironmentId: "e0",
  defaultEnvironmentDescription: null,
  markerTagId: "m1",
  target: stamp,
  adopted: false,
  claimed: true,
};

const environmentOutput: EnvironmentAttributes = {
  environmentId: "e1",
  projectId: "p1",
  name: "staging",
  description: null,
  target: stamp,
  adopted: false,
  claimed: true,
};

/** A project row as `project.all` lists it. */
const listedProject = (projectId: string) => ({
  projectId,
  name: "app",
  description: null,
  organizationId: "org-1",
  env: "",
  projectTags: [],
  environments: [],
});

const notFound = (procedure: string, message: string) => refusal(procedure, 404, message);

describe("diff on a stored object reported gone", () => {
  it.effect.each([
    [
      "a body that is not JSON",
      { status: 404, body: "Project not found", contentType: "application/json" },
    ],
    ["another code", { status: 404, body: { message: "Project not found", code: "BAD_GATEWAY" } }],
  ] as const)("fails, and plans no replacement, on a JSON-labelled 404 with %s", ([, reply]) =>
    Effect.gen(function* () {
      // The project is healthy: the listing still shows it.
      const fake = instance({
        "project.one": reply,
        "project.all": { status: 200, body: [listedProject("p1")] },
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<Project>("Dokploy.Project"), (provider) =>
          provider.diff!(diffArgs(projectOutput, {})),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
    }),
  );

  it.effect.each([
    [
      "Dokploy.Tag",
      tagOutput,
      {
        "tag.one": notFound("tag.one", "Tag not found"),
        "tag.all": { status: 200, body: [tagOutput] },
      },
      "tag",
    ],
    [
      "Dokploy.Project",
      projectOutput,
      {
        "project.one": notFound("project.one", "Project not found"),
        "project.all": { status: 200, body: [listedProject("p1")] },
      },
      "project",
    ],
    [
      "Dokploy.Environment",
      environmentOutput,
      {
        "environment.one": notFound("environment.one", "Environment not found"),
        "environment.byProjectId": {
          status: 200,
          body: [{ environmentId: "e1", name: "staging", isDefault: false }],
        },
      },
      "environment",
    ],
  ] as const)(
    "%s fails when a listing still shows what the read reported gone",
    ([type, output, routes, object]) =>
      Effect.gen(function* () {
        const fake = instance(routes);
        const props = type === "Dokploy.Environment" ? { projectId: "p1" } : {};
        const error = yield* Effect.flip(
          Effect.flatMap(providerOf(type), (provider) =>
            provider.diff!(diffArgs(output, props)),
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.AbsenceNotConfirmed", object });
      }),
  );

  it.effect("replaces a tag that the listing confirms is gone", () =>
    Effect.gen(function* () {
      const fake = instance({
        "tag.one": notFound("tag.one", "Tag not found"),
        "tag.all": { status: 200, body: [] },
      });
      const diff = yield* Effect.flatMap(providerOf<Tag>("Dokploy.Tag"), (provider) =>
        provider.diff!(diffArgs(tagOutput, {})),
      ).pipe(provide(fake));
      expect(diff).toMatchObject({ action: "replace" });
    }),
  );
});

/** A state row of `resourceType` that records an attempt with no attributes yet. */
const attemptRow = (resourceType: string) => ({
  status: "creating",
  fqn: "Res",
  logicalId: "Res",
  instanceId: "instance",
  namespace: undefined,
  resourceType,
  props: {},
  attr: undefined,
  providerVersion: 0,
  bindings: [],
  downstream: [],
});

/** The state row of an action at the same fqn. */
const actionRow = {
  kind: "action",
  actionType: "Sync",
  namespace: undefined,
  fqn: "Res",
  logicalId: "Res",
  status: "ran",
  downstream: [],
  inputHash: "hash",
  input: {},
  output: undefined,
};

describe("read of an explicit id that names nothing", () => {
  const cases = [
    [
      "Dokploy.Project",
      { projectId: "missing" },
      { "project.one": notFound("project.one", "Project not found") },
      "Dokploy.ProjectNotFound",
    ],
    [
      "Dokploy.Environment",
      { projectId: "p1", environmentId: "missing" },
      { "environment.one": notFound("environment.one", "Environment not found") },
      "Dokploy.EnvironmentNotFound",
    ],
  ] as const;
  const read = (type: string, olds: object) =>
    Effect.flatMap(providerOf(type), (provider) =>
      provider.read!({
        id: "Res",
        fqn: "Res",
        instanceId: "instance",
        olds: olds as never,
        output: undefined,
      }),
    );

  it.effect.each(cases)(
    "%s fails when the only row at the fqn is an action's",
    ([type, olds, routes, error]) =>
      Effect.gen(function* () {
        const failed = yield* Effect.flip(
          read(type, olds).pipe(provide(instance(routes), { Res: actionRow })),
        );
        expect(failed).toMatchObject({ _tag: error });
      }),
  );

  it.effect.each(cases)("%s finds nothing for an attempt state records", ([type, olds, routes]) =>
    Effect.gen(function* () {
      const found = yield* read(type, olds).pipe(
        provide(instance(routes), { Res: attemptRow(type) }),
      );
      expect(found).toBe(undefined);
    }),
  );
});

describe("Project delete", () => {
  it.effect("fails, and removes nothing, on a 404 whose data names another status", () =>
    Effect.gen(function* () {
      // Dokploy's codes and wording for a missing project, but its data says 403.
      const fake = instance({
        "project.one": {
          status: 404,
          body: {
            message: "Project not found",
            code: "NOT_FOUND",
            data: { code: "NOT_FOUND", httpStatus: 403, path: "project.one" },
          },
        },
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<Project>("Dokploy.Project"), (provider) =>
          provider.delete({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: {},
            output: projectOutput,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
      expect(fake.calls["project.remove"]).toBe(undefined);
      expect(fake.calls["tag.one"]).toBe(undefined);
      expect(fake.calls["tag.remove"]).toBe(undefined);
    }),
  );
});

describe("existence within one deploy plan", () => {
  it.effect("gives every diff in a deploy plan the first answer, and reads again in the next", () =>
    Effect.gen(function* () {
      let present = true;
      const fake = instance({
        "tag.one": () =>
          present ? { status: 200, body: tagOutput } : notFound("tag.one", "Tag not found"),
        "tag.all": () => ({ status: 200, body: present ? [tagOutput] : [] }),
      });
      const diff = Effect.flatMap(providerOf<Tag>("Dokploy.Tag"), (provider) =>
        provider.diff!(diffArgs(tagOutput, {})),
      );

      // The providers are built once, as a test harness or a program that
      // keeps the provider context builds them, and serve both deploy plans.
      yield* Effect.gen(function* () {
        // One deploy plan asks twice: once to expose the tag's attributes to the
        // link that uses them, once to pick the tag's own action. The tag
        // goes in between; both answers must still agree.
        const [exposed, own] = yield* inPlan(
          Effect.gen(function* () {
            const first = yield* diff;
            present = false;
            return [first, yield* diff] as const;
          }),
        );
        expect(exposed).toBe(undefined);
        expect(own).toBe(undefined);
        expect(fake.calls["tag.one"]).toBe(1);

        // The next deploy plan starts with fresh artifacts and sees the tag gone.
        const later = yield* inPlan(diff);
        expect(later).toMatchObject({ action: "replace" });
        expect(fake.calls["tag.one"]).toBe(2);
      }).pipe(provide(fake));
    }),
  );
});

describe("ProjectTag reconcile", () => {
  it.effect("reports a failed insert as a collision only when a read finds the link", () =>
    Effect.gen(function* () {
      // The pair was missing before the insert and is still missing after
      // it, as when the tag is removed in between.
      const fake = instance({
        "tag.one": { status: 200, body: { tagId: "t1", name: "team", color: null } },
        "project.one": { status: 200, body: listedProject("p1") },
        "tag.assignToProject": fixtureReply("tag.assignToProject.duplicate"),
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<ProjectTag>("Dokploy.ProjectTag"), (provider) =>
          provider.reconcile({
            id: "Link",
            fqn: "Link",
            instanceId: "instance",
            news: { projectId: "p1", tagId: "t1" },
            olds: undefined,
            output: undefined,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ProjectTagAssignFailed",
        projectId: "p1",
        tagId: "t1",
      });
      expect(fake.calls["project.one"]).toBe(2);
    }),
  );
});

/** The service lists of an environment with no services. */
const noWorkloads = Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []]));

/** A live project `p1` with its default environment and tag `t1` attached. */
const liveProject = {
  ...listedProject("p1"),
  environments: [{ environmentId: "e0", name: "production", isDefault: true, ...noWorkloads }],
  projectTags: [{ tagId: "t1", tag: { name: "team" } }],
};

/** Routes under which every resource's object, or link, exists. */
const everythingExists: Record<string, Reply> = {
  "tag.all": { status: 200, body: [{ tagId: "t1", name: "team", color: null }] },
  "project.one": { status: 200, body: liveProject },
  "environment.one": {
    status: 200,
    body: {
      environmentId: "e1",
      name: "staging",
      description: null,
      projectId: "p1",
      isDefault: false,
      env: "",
      project: { organizationId: "org-1" },
      ...noWorkloads,
    },
  },
};

describe("replacement of an adopted or id-named resource", () => {
  const gone = {
    "tag.one": notFound("tag.one", "Tag not found"),
    "tag.all": { status: 200, body: [] },
    "project.one": notFound("project.one", "Project not found"),
    "project.all": { status: 200, body: [] },
    "environment.one": notFound("environment.one", "Environment not found"),
    "environment.byProjectId": { status: 200, body: [] },
  };
  const adopted = { adopted: true };

  it.effect.each([
    ["an adopted tag that is gone", "Dokploy.Tag", { ...tagOutput, ...adopted }, {}, gone],
    [
      "an adopted project that is gone",
      "Dokploy.Project",
      { ...projectOutput, ...adopted },
      {},
      gone,
    ],
    [
      "a project named by id that is gone",
      "Dokploy.Project",
      projectOutput,
      { projectId: "p1" },
      gone,
    ],
    [
      "an adopted environment that is gone",
      "Dokploy.Environment",
      { ...environmentOutput, ...adopted },
      { projectId: "p1" },
      gone,
    ],
    [
      "an adopted environment moved to another project",
      "Dokploy.Environment",
      { ...environmentOutput, ...adopted },
      { projectId: "p2" },
      {},
    ],
    [
      "an environment named by id moved to another project",
      "Dokploy.Environment",
      environmentOutput,
      { projectId: "p2", environmentId: "e1" },
      {},
    ],
    [
      "an adopted link given another pair",
      "Dokploy.ProjectTag",
      { projectId: "p1", tagId: "t1", target: stamp, ...adopted, claimed: true },
      { projectId: "p1", tagId: "t2" },
      {},
    ],
  ] as const)("refuses %s", ([, type, output, news, routes]) =>
    Effect.gen(function* () {
      const fake = instance(routes);
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(type), (provider) =>
          provider.diff!({ ...diffArgs(output, output), news: news as never }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: `${type}ReplacementRefused` });
      expect(fake.calls["tag.create"]).toBe(undefined);
    }),
  );
});

describe("read during a replacement", () => {
  const cases = [
    ["Dokploy.Tag", { name: "team" }],
    ["Dokploy.Project", { projectId: "p1" }],
    ["Dokploy.Environment", { projectId: "p1", environmentId: "e1" }],
    ["Dokploy.ProjectTag", { projectId: "p1", tagId: "t1" }],
  ] as const;
  const read = (type: string, olds: object, previous?: object) =>
    Effect.flatMap(providerOf(type), (provider) =>
      provider.read!({
        id: "Res",
        fqn: "Res",
        instanceId: "instance",
        olds: olds as never,
        output: undefined,
        previous: previous as never,
      }),
    );
  const replacing = (type: string) => ({ ...attemptRow(type), status: "replacing", old: {} });

  it.effect.each(cases)("%s offers an existing object for adoption otherwise", ([type, olds]) =>
    Effect.gen(function* () {
      const found = yield* read(type, olds).pipe(provide(instance(everythingExists)));
      expect(Unowned.is(found)).toBe(true);
    }),
  );

  it.effect.each(cases)(
    "%s offers nothing when the engine passes the replaced generation",
    ([type, olds]) =>
      Effect.gen(function* () {
        const found = yield* read(type, olds, { target: stamp }).pipe(
          provide(instance(everythingExists)),
        );
        expect(found).toBe(undefined);
      }),
  );

  it.effect("Dokploy.ProjectTag refuses the pair the cleanup after it detaches", () =>
    Effect.gen(function* () {
      const pair = { projectId: "p1", tagId: "t1" };
      const replaced = { ...pair, target: stamp, adopted: false, claimed: true };
      const fake = instance(everythingExists);
      const error = yield* Effect.flip(
        read("Dokploy.ProjectTag", pair, replaced).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ProjectTagCleanupPending", links: ["p1/t1"] });
      expect(fake.calls["project.one"]).toBe(undefined);
    }),
  );

  it.effect.each(cases)(
    "%s offers nothing while the state row records a replacement",
    ([type, olds]) =>
      Effect.gen(function* () {
        const found = yield* read(type, olds).pipe(
          provide(instance(everythingExists), { Res: replacing(type) }),
        );
        expect(found).toBe(undefined);
      }),
  );
});

describe("renamedFrom", () => {
  const renamed = { Res: { FormerFqns: ["Old"] } };
  const outputs = {
    "Dokploy.Tag": [tagOutput, { name: "team" }],
    "Dokploy.Project": [projectOutput, {}],
    "Dokploy.Environment": [environmentOutput, { projectId: "p1" }],
    "Dokploy.ProjectTag": [
      { projectId: "p1", tagId: "t1", target: stamp, adopted: false, claimed: true },
      { projectId: "p1", tagId: "t1" },
    ],
  } as const;
  const hooks = (type: keyof typeof outputs) => {
    const [output, props] = outputs[type];
    return [
      ["diff", (provider: ProviderService<any>) => provider.diff!(diffArgs(output, props))],
      [
        "read",
        (provider: ProviderService<any>) =>
          provider.read!({ ...diffArgs(undefined, props), output: undefined }),
      ],
      [
        "reconcile",
        (provider: ProviderService<any>) =>
          provider.reconcile({
            ...diffArgs(output, props),
            bindings: [],
            session: undefined as never,
          }),
      ],
    ] as const;
  };
  const cases = Object.keys(outputs).flatMap((type) =>
    hooks(type as keyof typeof outputs).map(([hook, call]) => [type, hook, call] as const),
  );

  it.effect.each(cases)("%s %s refuses a declaration that claims a former fqn", ([type, , call]) =>
    Effect.gen(function* () {
      const fake = instance(everythingExists);
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(type), call).pipe(provide(fake, {}, renamed)),
      );
      expect(error).toMatchObject({
        _tag: `${type}RenameUnsupported`,
        fqn: "Res",
        formerFqns: ["Old"],
      });
      expect(Object.keys(fake.calls)).toEqual([]);
    }),
  );

  it.effect("ignores a declaration that claims only its own fqn", () =>
    Effect.gen(function* () {
      const found = yield* Effect.flatMap(providerOf("Dokploy.Tag"), (provider) =>
        provider.read!({ ...diffArgs(undefined, { name: "team" }), output: undefined }),
      ).pipe(provide(instance(everythingExists), {}, { Res: { FormerFqns: ["Res"] } }));
      expect(Unowned.is(found)).toBe(true);
    }),
  );
});

describe("a state row of another resource type", () => {
  const outputs = {
    "Dokploy.Tag": [tagOutput, { name: "team" }],
    "Dokploy.Project": [projectOutput, { projectId: "p1" }],
    "Dokploy.Environment": [environmentOutput, { projectId: "p1", environmentId: "e1" }],
    "Dokploy.ProjectTag": [
      { projectId: "p1", tagId: "t1", target: stamp, adopted: false, claimed: true },
      { projectId: "p1", tagId: "t1" },
    ],
  } as const;
  const hooks = {
    diff: (provider: ProviderService<any>, output: object, props: object) =>
      provider.diff!(diffArgs(output, props)),
    read: (provider: ProviderService<any>, output: object, props: object) =>
      provider.read!({ ...diffArgs(output, props), output: output as never }),
    reconcile: (provider: ProviderService<any>, output: object, props: object) =>
      provider.reconcile({ ...diffArgs(output, props), bindings: [], session: undefined as never }),
    delete: (provider: ProviderService<any>, output: object, props: object) =>
      provider.delete({ ...diffArgs(output, props), bindings: [], session: undefined as never }),
  } as const;
  const types = Object.keys(outputs) as Array<keyof typeof outputs>;
  const cases = types.flatMap((type) =>
    Object.keys(hooks).map((hook) => [type, hook as keyof typeof hooks] as const),
  );

  it.effect.each(cases)("%s %s refuses it before any request", ([type, hook]) =>
    Effect.gen(function* () {
      const [output, props] = outputs[type];
      const recordedType = types.find((other) => other !== type)!;
      const fake = instance(everythingExists);
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(type), (provider) => hooks[hook](provider, output, props)).pipe(
          provide(fake, { Res: attemptRow(recordedType) }),
        ),
      );
      expect(error).toMatchObject({ _tag: `${type}TypeChanged`, fqn: "Res", recordedType });
      expect(Object.keys(fake.calls)).toEqual([]);
    }),
  );
});

describe("destroy on an incomplete 404", () => {
  it.effect.each([
    ["no data", { message: "Project not found", code: "NOT_FOUND" }],
    [
      "no HTTP status",
      {
        message: "Project not found",
        code: "NOT_FOUND",
        data: { code: "NOT_FOUND", path: "project.one" },
      },
    ],
    [
      "no procedure",
      {
        message: "Project not found",
        code: "NOT_FOUND",
        data: { code: "NOT_FOUND", httpStatus: 404 },
      },
    ],
  ] as const)("fails and keeps the project and its marker on %s", ([, body]) =>
    Effect.gen(function* () {
      // Were the 404 read as absent, destroy would remove the marker, which
      // these routes allow.
      const marker = encodeMarker({
        origin: "created",
        stack: "test-stack",
        stage: "test",
        logicalId: "Res",
        projectId: "p1",
      });
      const fake = instance({
        "project.one": { status: 404, body },
        "tag.one": { status: 200, body: { tagId: "m1", name: marker, color: null } },
        "tag.remove": { status: 200, body: { success: true } },
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf("Dokploy.Project"), (provider) =>
          provider.delete({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: {} as never,
            output: projectOutput as never,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
      expect(fake.calls["project.remove"]).toBe(undefined);
      expect(fake.calls["tag.remove"]).toBe(undefined);
      expect(fake.calls["tag.removeFromProject"]).toBe(undefined);
    }),
  );
});
