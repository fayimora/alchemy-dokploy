import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import type { ProviderService } from "alchemy/Provider";
import { renamedFrom } from "alchemy/Rename";
import * as State from "alchemy/State";
import { ConfigProvider, Effect, Redacted } from "effect";
import * as EnvironmentApi from "../../src/api/environment.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as TagApi from "../../src/api/tag.ts";
import { Project, Providers, Tag, type ProjectAttributes } from "../../src/index.ts";
import { envKeys, serializeEnv, type EnvMap } from "../../src/internal/Env.ts";
import { encodeMarker, verifiedMarker, type Marker } from "../../src/internal/ProjectMarker.ts";
import {
  failure,
  failureTag,
  forgetAttributes,
  liveTest,
  rewriteAttributes,
  stateKey,
  TEST_PREFIX,
  type StackName,
} from "./helpers.ts";

const { test } = liveTest();

const findProject = (projectId: string) =>
  ProjectApi.one(projectId).pipe(
    Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.undefined),
  );

const tagExists = (tagId: string) =>
  TagApi.one(tagId).pipe(
    Effect.as(true),
    Effect.catchTag("Dokploy.TagNotFound", () => Effect.succeed(false)),
  );

/** Whether the live env string is exactly what the provider writes for `env`, compared in memory. */
const sameEnv = (live: Redacted.Redacted<string>, env: EnvMap) =>
  Effect.map(serializeEnv(env), (expected) => Redacted.value(live) === Redacted.value(expected));

const ownerOf = (stack: StackName, logicalId: string) => ({
  stack: stack.name,
  stage: stack.stage,
  logicalId,
});

/** The Project provider, as the engine holds it. */
const projectProvider = Effect.map(
  Providers,
  (collection) => collection.get<Project>("Dokploy.Project") as ProviderService<Project>,
);

/** The Project provider's `list`, run with `DOKPLOY_NUKE_ORIGIN` set to `origin` or unset. */
const listProjects = (origin: string | undefined) =>
  Effect.gen(function* () {
    const collection = yield* Providers;
    const provider = collection.get<Project>("Dokploy.Project") as ProviderService<Project>;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "DOKPLOY_NUKE_ORIGIN") env[key] = value;
    }
    if (origin !== undefined) env.DOKPLOY_NUKE_ORIGIN = origin;
    return yield* provider
      .list()
      .pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })));
  });

test.provider("creates, plans a no-op, updates in place and deletes", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-lifecycle`;
    const env = { PLAIN: "it's # here", SECRET: Redacted.make("first-secret") };
    const defaultEnv = { LOG_LEVEL: "info", REF: "${{project.PLAIN}}" };
    const program = (props: {
      description: string;
      env: EnvMap;
      defaultEnvironment: { description: string; env: EnvMap };
    }) => Project("App", { name, ...props });
    const first = {
      description: "first",
      env,
      defaultEnvironment: { description: "default first", env: defaultEnv },
    };

    const created = yield* stack.deploy(program(first));
    expect(created.name).toBe(name);
    expect(created.adopted).toBe(false);
    expect(created.envRevision).toEqual(expect.any(String));
    expect(JSON.stringify(created)).not.toContain("first-secret");

    const live = (yield* findProject(created.projectId))!;
    expect(live.description).toBe("first");
    expect(yield* sameEnv(live.env, env)).toBe(true);
    const defaults = live.environments.filter((environment) => environment.isDefault);
    expect(defaults.map((environment) => environment.environmentId)).toEqual([
      created.defaultEnvironmentId,
    ]);
    const environment = yield* EnvironmentApi.one(created.defaultEnvironmentId);
    expect(environment.description).toBe("default first");
    expect(yield* sameEnv(environment.env, defaultEnv)).toBe(true);
    const marker = verifiedMarker(live, ownerOf(stack, "App"));
    expect(marker?.tagId).toBe(created.markerTagId);
    expect(marker?.origin).toBe("created");
    expect(live.projectTags).toHaveLength(1);

    const plan = yield* stack.plan(program(first));
    expect(plan.resources.App?.action).toBe("noop");

    // A changed secret looks the same as the old one to a plain props
    // comparison; the env revision still picks it up.
    const secondEnv = { ...env, SECRET: Redacted.make("second-secret") };
    const secondDefault = { LOG_LEVEL: "debug" };
    const second = {
      description: "second",
      env: secondEnv,
      defaultEnvironment: { description: "default second", env: secondDefault },
    };
    expect((yield* stack.plan(program(second))).resources.App?.action).toBe("update");
    const updated = yield* stack.deploy(program(second));
    expect(updated.projectId).toBe(created.projectId);
    expect(updated.defaultEnvironmentId).toBe(created.defaultEnvironmentId);
    expect(updated.envRevision).not.toBe(created.envRevision);
    expect(updated.markerTagId).toBe(created.markerTagId);
    const after = (yield* findProject(created.projectId))!;
    expect(after.description).toBe("second");
    expect(yield* sameEnv(after.env, secondEnv)).toBe(true);
    const environmentAfter = yield* EnvironmentApi.one(created.defaultEnvironmentId);
    expect(environmentAfter.description).toBe("default second");
    expect(envKeys(environmentAfter.env)).toEqual(["LOG_LEVEL"]);

    expect((yield* stack.plan(program(second))).resources.App?.action).toBe("noop");

    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
    expect(yield* tagExists(created.markerTagId!)).toBe(false);
  }),
);

test.provider("takes its project back by id after the state is lost", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-lost-state`;
    const created = yield* stack.deploy(Project("Lost", { name }));

    const state = yield* yield* State.State;
    yield* state.delete(stateKey(stack, "Lost"));

    // Without state, a marker alone claims nothing: it reads the same on any
    // instance the credentials reach. A new project is created instead.
    const fresh = yield* stack.deploy(Project("Lost", { name }));
    expect(fresh.projectId).not.toBe(created.projectId);
    yield* stack.destroy();
    expect(yield* findProject(fresh.projectId)).toBe(undefined);
    expect((yield* findProject(created.projectId))!.projectTags).toHaveLength(1);

    // Naming the project by id takes it back as this resource's own: its
    // marker names this stack, stage and logical id, so no adoption is needed.
    const recovered = yield* stack.deploy(Project("Lost", { name, projectId: created.projectId }));
    expect(recovered.projectId).toBe(created.projectId);
    expect(recovered.markerTagId).toBe(created.markerTagId);
    expect(recovered.adopted).toBe(false);

    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
    expect(yield* tagExists(created.markerTagId!)).toBe(false);
  }),
);

// The generated name starts with the stack name, which the harness takes from
// the test name, so this title keeps it inside the cleanup prefix.
test.provider("alchemy-test generated project survives a crash before its marker", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(Project("Crashed", {}));
    expect(created.name.startsWith(TEST_PREFIX)).toBe(true);

    // The closest the harness gets to a crash between `project.create` and
    // the marker: take the marker away, and put the state row back to what a
    // crash before the state write leaves, still creating with no attributes.
    yield* TagApi.remove(created.markerTagId!);
    expect((yield* findProject(created.projectId))!.projectTags).toHaveLength(0);
    yield* forgetAttributes(stack, "Crashed");

    const recovered = yield* stack.deploy(Project("Crashed", {}));
    expect(recovered.projectId).toBe(created.projectId);
    expect(recovered.adopted).toBe(false);
    expect(recovered.markerTagId).not.toBe(created.markerTagId);
    const live = (yield* findProject(created.projectId))!;
    expect(verifiedMarker(live, ownerOf(stack, "Crashed"))?.tagId).toBe(recovered.markerTagId);
    const named = (yield* ProjectApi.all()).filter((project) => project.name === created.name);
    expect(named).toHaveLength(1);

    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
  }),
);

test.provider("never claims an unmarked project by a name the user chose", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-chosen-name`;
    const created = yield* stack.deploy(Project("Chosen", { name }));
    yield* TagApi.remove(created.markerTagId!);
    yield* forgetAttributes(stack, "Chosen");

    // Project names are not unique and prove nothing, so the unmarked project
    // is left alone and a new one is created.
    const fresh = yield* stack.deploy(Project("Chosen", { name }));
    expect(fresh.projectId).not.toBe(created.projectId);
    expect((yield* ProjectApi.all()).filter((project) => project.name === name)).toHaveLength(2);
    expect((yield* findProject(created.projectId))!.projectTags).toHaveLength(0);

    yield* stack.destroy();
    expect(yield* findProject(fresh.projectId)).toBe(undefined);
    yield* ProjectApi.remove(created.projectId);
  }),
);

test.provider("does not list or claim a duplicate of its project", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-duplicated`;
    const source = yield* stack.deploy(Project("Source", { name }));
    const copy = yield* ProjectApi.duplicate({
      sourceEnvironmentId: source.defaultEnvironmentId,
      name: `${TEST_PREFIX}project-duplicated-copy`,
    });
    expect(copy.projectId).not.toBe(source.projectId);
    expect((yield* findProject(copy.projectId))!.projectTags).toHaveLength(0);
    // Dokploy does not copy tags. Attach the source's marker to the copy as a
    // copy that did would carry it: the marker names the source's id.
    yield* TagApi.assignToProject({ projectId: copy.projectId, tagId: source.markerTagId! });

    const listed = yield* listProjects(source.target.origin);
    expect(listed.map((project) => project.projectId)).toEqual([source.projectId]);

    const state = yield* yield* State.State;
    yield* state.delete(stateKey(stack, "Source"));
    const recovered = yield* stack.deploy(Project("Source", { name, projectId: source.projectId }));
    expect(recovered.projectId).toBe(source.projectId);

    yield* stack.destroy();
    expect(yield* findProject(source.projectId)).toBe(undefined);
    expect((yield* findProject(copy.projectId))!.projectId).toBe(copy.projectId);
    yield* ProjectApi.remove(copy.projectId);
  }),
);

/** Attach a made-up marker to a project, as another stack's create or adoption would. */
const attachMarker = (projectId: string, marker: Omit<Marker, "projectId">) =>
  Effect.gen(function* () {
    const tag = yield* TagApi.create({ name: encodeMarker({ ...marker, projectId }) });
    yield* TagApi.assignToProject({ projectId, tagId: tag.tagId });
    return tag.tagId;
  });

test.provider("lists only with DOKPLOY_NUKE_ORIGIN set to the target", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(
      Project("Listed", { name: `${TEST_PREFIX}project-listed` }),
    );
    // `alchemy unsafe nuke` lists with a placeholder stage, so a project
    // another stack or stage created is listed too.
    const elsewhere = (yield* ProjectApi.create({ name: `${TEST_PREFIX}project-elsewhere` }))
      .project;
    const elsewhereMarker = yield* attachMarker(elsewhere.projectId, {
      origin: "created",
      stack: `${TEST_PREFIX}other-stack`,
      stage: "other-stage",
      logicalId: "Elsewhere",
    });
    // An adopted project existed before any stack, so it is never listed.
    const adopted = (yield* ProjectApi.create({ name: `${TEST_PREFIX}project-adopted-elsewhere` }))
      .project;
    yield* attachMarker(adopted.projectId, {
      origin: "adopted",
      stack: `${TEST_PREFIX}other-stack`,
      stage: "other-stage",
      logicalId: "Adopted",
    });

    const unset = yield* failure(listProjects(undefined));
    expect(unset).toMatchObject({ _tag: "Dokploy.NukeOriginMismatch", reason: "unset" });
    const other = yield* failure(listProjects("https://dokploy.example.com"));
    expect(other).toMatchObject({ _tag: "Dokploy.NukeOriginMismatch", reason: "different" });

    const listed = yield* listProjects(created.target.origin);
    expect(listed.map((project) => project.projectId).toSorted()).toEqual(
      [created.projectId, elsewhere.projectId].toSorted(),
    );
    expect(listed.find((project) => project.projectId === created.projectId)).toMatchObject({
      defaultEnvironmentId: created.defaultEnvironmentId,
      markerTagId: created.markerTagId,
      adopted: false,
    });
    expect(listed.find((project) => project.projectId === elsewhere.projectId)).toMatchObject({
      markerTagId: elsewhereMarker,
      adopted: false,
    });

    yield* stack.destroy();
    yield* ProjectApi.remove(elsewhere.projectId);
    yield* ProjectApi.remove(adopted.projectId);
  }),
);

test.provider("refuses to adopt a project another resource already owns", (stack) =>
  Effect.gen(function* () {
    const owned = yield* stack.deploy(Project("Owner", { name: `${TEST_PREFIX}project-owned` }));

    const second = yield* failure(
      stack.deploy(
        Effect.gen(function* () {
          yield* Project("Owner", { name: `${TEST_PREFIX}project-owned` });
          return yield* Project("Second", { projectId: owned.projectId }).pipe(adopt(true));
        }),
      ),
    );
    expect(second).toMatchObject({
      _tag: "Dokploy.ProjectOwnedElsewhere",
      projectId: owned.projectId,
      owners: [`${stack.name}/${stack.stage}/Owner`],
    });
    expect((yield* findProject(owned.projectId))!.projectTags).toHaveLength(1);

    // A marker from another stack and stage counts the same.
    const foreign = (yield* ProjectApi.create({ name: `${TEST_PREFIX}project-foreign` })).project;
    yield* attachMarker(foreign.projectId, {
      origin: "created",
      stack: `${TEST_PREFIX}other-stack`,
      stage: "other-stage",
      logicalId: "Foreign",
    });
    const taken = yield* failure(
      stack.deploy(Project("Taken", { projectId: foreign.projectId }).pipe(adopt(true))),
    );
    expect(taken).toMatchObject({
      _tag: "Dokploy.ProjectOwnedElsewhere",
      owners: [`${TEST_PREFIX}other-stack/other-stage/Foreign`],
    });
    expect((yield* findProject(foreign.projectId))!.projectTags).toHaveLength(1);

    yield* stack.destroy();
    expect(yield* findProject(owned.projectId)).toBe(undefined);
    yield* ProjectApi.remove(foreign.projectId);
  }),
);

test.provider("adopts a project by id only when asked and keeps it on destroy", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-adopted`;
    const { project, environment } = yield* ProjectApi.create({
      name,
      description: "made by hand",
      env: Redacted.make("KEEP=one\nEXTRA=two"),
    });
    yield* EnvironmentApi.update({
      environmentId: environment.environmentId,
      env: Redacted.make("DEFAULT_ONLY=x"),
    });
    const projectId = project.projectId;

    const bare = Project("Adopted", { projectId });
    expect(yield* failureTag(stack.deploy(bare))).toBe("OwnedBySomeoneElse");

    const dropping = yield* failure(
      stack.deploy(Project("Adopted", { projectId, env: { KEEP: "one" } }).pipe(adopt(true))),
    );
    expect(dropping).toMatchObject({
      _tag: "Dokploy.ProjectAdoptionWouldDropEnvKeys",
      scope: "project",
      keys: ["EXTRA"],
    });
    expect(String((dropping as Error).message)).not.toContain("two");
    const droppingDefault = yield* failure(
      stack.deploy(
        Project("Adopted", {
          projectId,
          defaultEnvironment: { env: { OTHER: "y" } },
        }).pipe(adopt(true)),
      ),
    );
    expect(droppingDefault).toMatchObject({
      _tag: "Dokploy.ProjectAdoptionWouldDropEnvKeys",
      scope: "defaultEnvironment",
      keys: ["DEFAULT_ONLY"],
    });
    expect((yield* findProject(projectId))!.projectTags).toHaveLength(0);

    // A refused adoption leaves nothing a destroy could act on, even with
    // deleteAdopted set.
    const deleting = Project("Adopted", { projectId, env: { KEEP: "one" }, deleteAdopted: true });
    expect(yield* failureTag(stack.deploy(deleting.pipe(adopt(true))))).toBe(
      "Dokploy.ProjectAdoptionWouldDropEnvKeys",
    );
    yield* stack.destroy();
    const untouched = (yield* findProject(projectId))!;
    expect(untouched.description).toBe("made by hand");
    expect(Redacted.value(untouched.env) === "KEEP=one\nEXTRA=two").toBe(true);

    const props = {
      projectId,
      description: "managed now",
      env: { KEEP: "uno", EXTRA: "dos" },
    };
    const adopted = yield* stack.deploy(Project("Adopted", props).pipe(adopt(true)));
    expect(adopted.projectId).toBe(projectId);
    expect(adopted.adopted).toBe(true);
    const claimed = (yield* findProject(projectId))!;
    expect(claimed.description).toBe("made by hand");
    expect(Redacted.value(claimed.env) === "KEEP=one\nEXTRA=two").toBe(true);
    expect(claimed.projectTags).toHaveLength(1);
    const marker = verifiedMarker(claimed, ownerOf(stack, "Adopted"));
    expect(marker).toMatchObject({ origin: "adopted", tagId: adopted.markerTagId });

    // A retry of the first adoption, after a run that attached the marker
    // and lost its answer, still only claims the project.
    yield* rewriteAttributes(stack, "Adopted", (attr) => ({ ...attr, claimed: false }));
    const retried = yield* stack.deploy(Project("Adopted", props).pipe(adopt(true)));
    expect(retried).toMatchObject({ markerTagId: adopted.markerTagId, claimed: true });
    const afterRetry = (yield* findProject(projectId))!;
    expect(afterRetry.description).toBe("made by hand");
    expect(Redacted.value(afterRetry.env) === "KEEP=one\nEXTRA=two").toBe(true);
    expect(afterRetry.projectTags).toHaveLength(1);

    // Attributes with no `claimed` flag at all count as a candidate too.
    yield* rewriteAttributes(stack, "Adopted", ({ claimed: _, ...attr }) => attr);
    const unflagged = yield* stack.deploy(Project("Adopted", props).pipe(adopt(true)));
    expect(unflagged).toMatchObject({ markerTagId: adopted.markerTagId, claimed: true });
    const afterUnflagged = (yield* findProject(projectId))!;
    expect(afterUnflagged.description).toBe("made by hand");
    expect(Redacted.value(afterUnflagged.env) === "KEEP=one\nEXTRA=two").toBe(true);

    // The next deploy applies the props.
    expect((yield* stack.plan(Project("Adopted", props))).resources.Adopted?.action).toBe("update");
    yield* stack.deploy(Project("Adopted", props));
    const converged = (yield* findProject(projectId))!;
    expect(converged.description).toBe("managed now");
    expect(yield* sameEnv(converged.env, props.env)).toBe(true);

    yield* stack.destroy();
    const kept = (yield* findProject(projectId))!;
    expect(kept.projectTags).toHaveLength(0);
    expect(yield* tagExists(adopted.markerTagId!)).toBe(false);

    // A candidate whose claim never completed is never deleted, even with
    // deleteAdopted set: here the state of a run that stopped before its
    // first reconcile.
    const deleteProps = { ...props, deleteAdopted: true };
    yield* stack.deploy(Project("Adopted", deleteProps).pipe(adopt(true)));
    const markerTagId = (yield* findProject(projectId))!.projectTags[0]!.tagId;
    yield* TagApi.remove(markerTagId);
    yield* rewriteAttributes(stack, "Adopted", (attr) => ({
      ...attr,
      claimed: false,
      markerTagId: undefined,
    }));
    yield* stack.destroy();
    expect((yield* findProject(projectId))!.description).toBe("managed now");

    yield* stack.deploy(Project("Adopted", deleteProps).pipe(adopt(true)));
    yield* stack.destroy();
    expect(yield* findProject(projectId)).toBe(undefined);
  }),
);

test.provider("destroys cleanly after an adoption refused once its props resolved", (stack) =>
  Effect.gen(function* () {
    const { project } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}project-deferred`,
      description: "made by hand",
      env: Redacted.make("KEEP=one\nEXTRA=two"),
    });
    const projectId = project.projectId;

    // The description is not known until the tag exists, so the plan cannot
    // read the project; the adoption is checked during the deploy instead.
    const program = Effect.gen(function* () {
      const tag = yield* Tag("Upstream", { name: `${TEST_PREFIX}tag-deferred` });
      return yield* Project("Deferred", {
        projectId,
        description: tag.name,
        env: { KEEP: "one" },
        deleteAdopted: true,
      }).pipe(adopt(true));
    });
    expect(yield* failureTag(stack.deploy(program))).toBe(
      "Dokploy.ProjectAdoptionWouldDropEnvKeys",
    );

    expect(yield* failureTag(stack.destroy())).toBe("success");
    const untouched = (yield* findProject(projectId))!;
    expect(untouched.description).toBe("made by hand");
    expect(Redacted.value(untouched.env) === "KEEP=one\nEXTRA=two").toBe(true);
    expect(untouched.projectTags).toHaveLength(0);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("does not claim a refused candidate once the declaration drops its id", (stack) =>
  Effect.gen(function* () {
    const { project } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}project-withdrawn`,
      description: "made by hand",
      env: Redacted.make("KEEP=one\nEXTRA=two"),
    });
    const projectId = project.projectId;
    const refused = Project("Withdrawn", { projectId, env: { KEEP: "one" } }).pipe(adopt(true));
    expect(yield* failureTag(stack.deploy(refused))).toBe(
      "Dokploy.ProjectAdoptionWouldDropEnvKeys",
    );

    // The same logical id, now an ordinary new project: no id, no adoption,
    // and no env that would drop keys.
    const ordinary = Project("Withdrawn", { description: "mine now" });
    const withdrawn = yield* failure(stack.deploy(ordinary));
    expect(withdrawn).toMatchObject({ _tag: "Dokploy.ProjectAdoptionWithdrawn", projectId });
    const untouched = (yield* findProject(projectId))!;
    expect(untouched.description).toBe("made by hand");
    expect(Redacted.value(untouched.env) === "KEEP=one\nEXTRA=two").toBe(true);
    expect(untouched.projectTags).toHaveLength(0);

    // Removing the resource leaves the candidate alone.
    yield* stack.destroy();
    expect((yield* findProject(projectId))!.description).toBe("made by hand");
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("fails before applying anything when the project id does not exist", (stack) =>
  Effect.gen(function* () {
    const missing = `${TEST_PREFIX}no-such-project`;
    const tagName = `${TEST_PREFIX}tag-beside-missing`;
    const program = Effect.gen(function* () {
      yield* Tag("Beside", { name: tagName });
      return yield* Project("Missing", { projectId: missing });
    });
    expect(yield* failure(stack.plan(program))).toMatchObject({
      _tag: "Dokploy.ProjectNotFound",
      projectId: missing,
    });
    expect(yield* failureTag(stack.deploy(program))).toBe("Dokploy.ProjectNotFound");
    expect((yield* TagApi.all()).filter((tag) => tag.name === tagName)).toEqual([]);

    // With a prop known only once the tag exists, the id is checked during
    // the deploy instead, and the attempt it leaves in state is destroyed
    // as one that found nothing.
    const deferred = Effect.gen(function* () {
      const tag = yield* Tag("Beside", { name: tagName });
      return yield* Project("Missing", { projectId: missing, description: tag.name });
    });
    expect(yield* failureTag(stack.deploy(deferred))).toBe("Dokploy.ProjectNotFound");
    expect(yield* failureTag(stack.destroy())).toBe("success");
    expect((yield* TagApi.all()).filter((tag) => tag.name === tagName)).toEqual([]);
  }),
);

test.provider("refuses to delete a project that holds another environment", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(
      Project("Guarded", { name: `${TEST_PREFIX}project-guarded` }),
    );
    const extra = yield* EnvironmentApi.create({
      projectId: created.projectId,
      name: `${TEST_PREFIX}extra`,
    });

    const refused = yield* failure(stack.destroy());
    expect(refused).toMatchObject({ _tag: "Dokploy.ProjectNotEmpty", environments: 2 });
    expect((yield* findProject(created.projectId))!.projectId).toBe(created.projectId);

    yield* EnvironmentApi.remove(extra.environmentId);
    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
    expect(yield* tagExists(created.markerTagId!)).toBe(false);
  }),
);

test.provider("deletes a project only while its markers name this resource alone", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-transferred`;
    const created = yield* stack.deploy(Project("Moved", { name }));
    const foreign = yield* attachMarker(created.projectId, {
      origin: "adopted",
      stack: `${TEST_PREFIX}other-stack`,
      stage: "other-stage",
      logicalId: "Taker",
    });

    // Another owner's marker is refused, not joined by a second one.
    expect(yield* failureTag(stack.deploy(Project("Moved", { name, description: "x" })))).toBe(
      "Dokploy.ProjectOwnedElsewhere",
    );
    expect((yield* findProject(created.projectId))!.projectTags).toHaveLength(2);
    expect(yield* failureTag(stack.destroy())).toBe("Dokploy.ProjectOwnershipChanged");
    expect((yield* findProject(created.projectId))!.projectId).toBe(created.projectId);

    // Nuke deletes what `list` returned, so the listed marker must still be
    // there when it does.
    yield* TagApi.remove(foreign);
    const listed = (yield* listProjects(created.target.origin)).find(
      (project) => project.projectId === created.projectId,
    )!;
    yield* TagApi.remove(created.markerTagId!);
    const provider = yield* projectProvider;
    const nuke = provider.delete({
      id: "Moved",
      fqn: "Moved",
      instanceId: "",
      olds: listed as never,
      output: listed,
      session: { note: () => Effect.void } as never,
      bindings: [],
      force: true,
    });
    expect(yield* failureTag(nuke)).toBe("Dokploy.ProjectOwnershipChanged");
    expect((yield* findProject(created.projectId))!.projectId).toBe(created.projectId);

    yield* ProjectApi.remove(created.projectId);
    yield* stack.destroy();
  }),
);

/** Nuke's delete of a project `list` returned: no state, and `force` set. */
const nukeDelete = (listed: ProjectAttributes) =>
  Effect.flatMap(projectProvider, (provider) =>
    provider.delete({
      id: "Listed",
      fqn: "Listed",
      instanceId: "",
      olds: listed as never,
      output: listed,
      session: { note: () => Effect.void } as never,
      bindings: [],
      force: true,
    }),
  );

test.provider("keeps a project whose marker now says it was adopted", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(
      Project("Origin", { name: `${TEST_PREFIX}project-origin` }),
    );
    const owner = { ...ownerOf(stack, "Origin"), projectId: created.projectId };
    const markerTagId = created.markerTagId!;

    // The same tag, the same owner, but the marker no longer says created.
    yield* TagApi.update({
      tagId: markerTagId,
      name: encodeMarker({ ...owner, origin: "adopted" }),
    });
    expect(yield* failureTag(stack.destroy())).toBe("Dokploy.ProjectOwnershipChanged");
    expect((yield* findProject(created.projectId))!.projectId).toBe(created.projectId);

    yield* TagApi.update({
      tagId: markerTagId,
      name: encodeMarker({ ...owner, origin: "created" }),
    });
    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
  }),
);

test.provider("keeps a project whose marker is another tag for the same owner", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(
      Project("Swapped", { name: `${TEST_PREFIX}project-swapped` }),
    );

    // A tag with the same name, so for the same owner, in place of the one
    // state recorded.
    yield* TagApi.remove(created.markerTagId!);
    const swapped = yield* attachMarker(created.projectId, {
      ...ownerOf(stack, "Swapped"),
      origin: "created",
    });
    expect(swapped).not.toBe(created.markerTagId);
    expect(yield* failureTag(stack.destroy())).toBe("Dokploy.ProjectOwnershipChanged");
    expect((yield* findProject(created.projectId))!.projectId).toBe(created.projectId);

    yield* ProjectApi.remove(created.projectId);
    yield* TagApi.remove(swapped);
    yield* stack.destroy();
  }),
);

test.provider("nuke keeps a project whose listed marker was renamed in place", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(
      Project("Renamed", { name: `${TEST_PREFIX}project-renamed` }),
    );
    const listed = (yield* listProjects(created.target.origin)).find(
      (project) => project.projectId === created.projectId,
    )!;
    expect(listed).toMatchObject({
      markerTagId: created.markerTagId,
      markerName: encodeMarker({
        ...ownerOf(stack, "Renamed"),
        origin: "created",
        projectId: created.projectId,
      }),
    });

    // The tag id stays; its name now gives the project to another owner.
    yield* TagApi.update({
      tagId: created.markerTagId!,
      name: encodeMarker({
        origin: "created",
        stack: `${TEST_PREFIX}other-stack`,
        stage: "other-stage",
        logicalId: "Taker",
        projectId: created.projectId,
      }),
    });
    expect(yield* failureTag(nukeDelete(listed))).toBe("Dokploy.ProjectOwnershipChanged");
    expect((yield* findProject(created.projectId))!.projectId).toBe(created.projectId);

    yield* ProjectApi.remove(created.projectId);
    yield* TagApi.remove(created.markerTagId!);
    yield* stack.destroy();
  }),
);

test.provider("refuses to rename its logical id and changes nothing", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-relabelled`;
    const created = yield* stack.deploy(Project("Before", { name, description: "first" }));
    const before = (yield* findProject(created.projectId))!;

    const renamed = Project("After", { name, description: "second" }).pipe(renamedFrom("Before"));
    const refused = yield* failure(stack.deploy(renamed));
    expect(refused).toMatchObject({
      _tag: "Dokploy.ProjectRenameUnsupported",
      projectId: created.projectId,
      from: `${stack.name}/${stack.stage}/Before`,
      to: `${stack.name}/${stack.stage}/After`,
    });
    const after = (yield* findProject(created.projectId))!;
    expect(after.description).toBe("first");
    expect(after.projectTags).toEqual(before.projectTags);
    expect((yield* TagApi.one(created.markerTagId!)).name).toBe(created.markerName);

    // The state stayed under the old logical id.
    const state = yield* yield* State.State;
    expect(yield* state.get(stateKey(stack, "After"))).toBe(undefined);
    expect(
      (yield* stack.plan(Project("Before", { name, description: "first" }))).resources.Before
        ?.action,
    ).toBe("noop");

    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
    expect(yield* tagExists(created.markerTagId!)).toBe(false);
  }),
);

test.provider("refuses an update once its marker names another logical id", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-reassigned`;
    const created = yield* stack.deploy(Project("Mine", { name, description: "first" }));
    const markerTagId = created.markerTagId!;

    // The same tag, origin, stack and stage; only the logical id changed, by hand.
    const theirs = encodeMarker({
      ...ownerOf(stack, "Theirs"),
      origin: "created",
      projectId: created.projectId,
    });
    yield* TagApi.update({ tagId: markerTagId, name: theirs });

    const refused = yield* failure(stack.deploy(Project("Mine", { name, description: "second" })));
    expect(refused).toMatchObject({
      _tag: "Dokploy.ProjectOwnedElsewhere",
      owners: [`${stack.name}/${stack.stage}/Theirs`],
    });
    const live = (yield* findProject(created.projectId))!;
    expect(live.description).toBe("first");
    expect(live.projectTags.map((link) => link.tagId)).toEqual([markerTagId]);
    expect((yield* TagApi.one(markerTagId)).name).toBe(theirs);
    expect(yield* failureTag(stack.destroy())).toBe("Dokploy.ProjectOwnershipChanged");
    expect((yield* findProject(created.projectId))!.projectId).toBe(created.projectId);

    yield* TagApi.update({ tagId: markerTagId, name: created.markerName! });
    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
  }),
);

test.provider("checks the project id before applying resolved props", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-pinned`;
    const created = yield* stack.deploy(Project("Pinned", { name, description: "first" }));
    const { project: other } = yield* ProjectApi.create({ name: `${TEST_PREFIX}project-pin-b` });

    // The description is not known until the tag exists, so the plan cannot
    // compare every prop; the id change is still refused before any write.
    const changed = Effect.gen(function* () {
      const tag = yield* Tag("Upstream", { name: `${TEST_PREFIX}tag-upstream` });
      return yield* Project("Pinned", {
        name,
        projectId: other.projectId,
        description: tag.name,
      });
    });
    expect(yield* failureTag(stack.deploy(changed))).toBe("Dokploy.ProjectIdChanged");
    expect((yield* findProject(created.projectId))!.description).toBe("first");
    expect((yield* findProject(other.projectId))!.description).not.toBe(
      `${TEST_PREFIX}tag-upstream`,
    );

    yield* stack.destroy();
    yield* ProjectApi.remove(other.projectId);
  }),
);

test.provider("replaces a project removed outside the stack", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-removed`;
    const created = yield* stack.deploy(Project("Removed", { name, description: "first" }));
    yield* ProjectApi.remove(created.projectId);

    // The project id is stable, so an update never makes a new project.
    const program = Project("Removed", { name, description: "second" });
    expect((yield* stack.plan(program)).resources.Removed?.action).toBe("replace");
    const replaced = yield* stack.deploy(program);
    expect(replaced.projectId).not.toBe(created.projectId);
    expect((yield* findProject(replaced.projectId))!.description).toBe("second");

    yield* stack.destroy();
    expect(yield* findProject(replaced.projectId)).toBe(undefined);
  }),
);

test.provider("refuses to change a project whose state names another target", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-target`;
    const created = yield* stack.deploy(Project("Bound", { name, description: "first" }));

    const state = yield* yield* State.State;
    const key = stateKey(stack, "Bound");
    const row = yield* state.get(key);
    if (row === undefined || !("attr" in row) || row.attr === undefined) {
      return yield* Effect.die("no state row");
    }
    const forged = { ...row.attr, target: { ...created.target, organizationId: "another-org" } };
    yield* state.set({ ...key, value: { ...row, attr: forged } });

    expect(yield* failureTag(stack.deploy(Project("Bound", { name, description: "second" })))).toBe(
      "Dokploy.TargetMismatch",
    );
    expect(yield* failureTag(stack.destroy())).toBe("Dokploy.TargetMismatch");
    expect((yield* findProject(created.projectId))!.description).toBe("first");

    yield* state.set({ ...key, value: row });
    yield* stack.destroy();
    expect(yield* findProject(created.projectId)).toBe(undefined);
  }),
);

test.provider("looks a project up by id without managing it", (stack) =>
  Effect.gen(function* () {
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}project-lookup`,
    });

    const found = yield* stack.deploy(
      Effect.succeed({
        name: Project.lookup({ projectId: project.projectId }).name,
        defaultEnvironmentId: Project.lookup({ projectId: project.projectId }).defaultEnvironmentId,
      }),
    );
    expect(found).toEqual({ name: project.name, defaultEnvironmentId: environment.environmentId });

    yield* stack.destroy();
    expect((yield* findProject(project.projectId))!.projectTags).toHaveLength(0);
    yield* ProjectApi.remove(project.projectId);
  }),
);
