import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as State from "alchemy/State";
import { Effect } from "effect";
import * as ProjectApi from "../../src/api/project.ts";
import * as TagApi from "../../src/api/tag.ts";
import { Project, ProjectTag, Tag } from "../../src/index.ts";
import {
  failure,
  failureTag,
  forgetAttributes,
  liveTest,
  serializeState,
  stateKey,
  TEST_PREFIX,
} from "./helpers.ts";

const { test } = liveTest();

const absent = (tagId: string) =>
  TagApi.one(tagId).pipe(
    Effect.as(false),
    Effect.catchTag("Dokploy.TagNotFound", () => Effect.succeed(true)),
  );

test.provider("creates, plans a no-op, updates in place and deletes", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-lifecycle`;
    const renamed = `${TEST_PREFIX}tag-lifecycle-renamed`;

    const created = yield* stack.deploy(Tag("Team", { name, color: "#336699" }));
    expect(created.name).toBe(name);
    expect(created.color).toBe("#336699");
    expect(created.adopted).toBe(false);
    expect(created.target.instanceId).toEqual(expect.any(String));
    expect((yield* TagApi.one(created.tagId)).name).toBe(name);

    const plan = yield* stack.plan(Tag("Team", { name, color: "#336699" }));
    expect(plan.resources.Team?.action).toBe("noop");

    const recolored = yield* stack.deploy(Tag("Team", { name, color: "#663399" }));
    expect(recolored.tagId).toBe(created.tagId);
    expect((yield* TagApi.one(created.tagId)).color).toBe("#663399");

    const moved = yield* stack.deploy(Tag("Team", { name: renamed, color: "#663399" }));
    expect(moved.tagId).toBe(created.tagId);
    expect(moved.name).toBe(renamed);
    expect((yield* TagApi.one(created.tagId)).name).toBe(renamed);

    yield* stack.destroy();
    expect(yield* absent(created.tagId)).toBe(true);
  }),
);

test.provider("refuses a tag it does not own and adopts it only when asked", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-foreign`;
    const foreign = yield* TagApi.create({ name, color: "#111111" });

    const program = Tag("Foreign", { name, color: "#222222" });
    expect(yield* failureTag(stack.deploy(program))).toBe("OwnedBySomeoneElse");
    expect((yield* TagApi.one(foreign.tagId)).color).toBe("#111111");

    const adopted = yield* stack.deploy(program.pipe(adopt(true)));
    expect(adopted.tagId).toBe(foreign.tagId);
    expect(adopted.adopted).toBe(true);
    expect((yield* TagApi.one(foreign.tagId)).color).toBe("#222222");

    yield* stack.destroy();
    expect((yield* TagApi.one(foreign.tagId)).name).toBe(name);
    yield* TagApi.remove(foreign.tagId);
  }),
);

test.provider("looks a tag up by id and by name without managing it", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-lookup`;
    const foreign = yield* TagApi.create({ name, color: "#445566" });

    const found = yield* stack.deploy(
      Effect.succeed({
        byId: Tag.lookup({ tagId: foreign.tagId }).name,
        byName: Tag.lookup({ name }).tagId,
      }),
    );
    expect(found.byId).toBe(name);
    expect(found.byName).toBe(foreign.tagId);

    yield* stack.destroy();
    expect((yield* TagApi.one(foreign.tagId)).name).toBe(name);
    yield* TagApi.remove(foreign.tagId);
  }),
);

test.provider("refuses a lookup that finds a tag the stack manages", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-looked-up`;
    const projectName = `${TEST_PREFIX}project-looked-up`;
    const created = yield* stack.deploy(
      Effect.gen(function* () {
        const project = yield* Project("App", { name: projectName });
        const tag = yield* Tag("Team", { name });
        return { project, tag };
      }),
    );
    yield* serializeState(stack);

    // The declaration of the tag is gone, and a lookup of it feeds a new
    // link, so the deploy would attach the tag and then delete it.
    const looked = Effect.gen(function* () {
      const project = yield* Project("App", { name: projectName });
      yield* ProjectTag("Link", {
        projectId: project.projectId,
        tagId: Tag.lookup({ name }).tagId,
      });
    });
    expect(yield* failure(stack.deploy(looked))).toMatchObject({
      _tag: "LookupOfManagedResourceError",
      fqn: "Team",
    });
    expect((yield* TagApi.one(created.tag.tagId)).name).toBe(name);
    const project = yield* ProjectApi.one(created.project.projectId);
    expect(project.projectTags.map((link) => link.tagId)).toEqual([created.project.markerTagId]);

    yield* stack.destroy();
    expect(yield* absent(created.tag.tagId)).toBe(true);
  }),
);

test.provider("refuses a tag declared at the logical id of a link", (stack) =>
  Effect.gen(function* () {
    const shared = yield* TagApi.create({
      name: `${TEST_PREFIX}tag-kind-shared`,
      color: "#111111",
    });
    const other = `${TEST_PREFIX}tag-kind-private`;
    const projectName = `${TEST_PREFIX}project-kind`;
    const project = yield* stack.deploy(
      Effect.gen(function* () {
        const project = yield* Project("App", { name: projectName });
        yield* ProjectTag("Team", { projectId: project.projectId, tagId: shared.tagId });
        return project;
      }),
    );

    // The link's state row would read as ownership of the shared tag.
    const changed = Effect.gen(function* () {
      yield* Project("App", { name: projectName });
      yield* Tag("Team", { name: other });
    });
    expect(yield* failure(stack.deploy(changed))).toMatchObject({
      _tag: "Dokploy.TagTypeChanged",
      fqn: "Team",
      recordedType: "Dokploy.ProjectTag",
    });
    expect(yield* TagApi.one(shared.tagId)).toMatchObject({ name: shared.name, color: "#111111" });
    expect((yield* TagApi.all()).filter((tag) => tag.name === other)).toEqual([]);

    // Destroy removes the project and the link it made, not the shared tag.
    yield* stack.destroy();
    const projects = yield* ProjectApi.all();
    expect(projects.filter((listed) => listed.projectId === project.projectId)).toEqual([]);
    expect((yield* TagApi.one(shared.tagId)).name).toBe(shared.name);
    yield* TagApi.remove(shared.tagId);
  }),
);

test.provider("refuses to change a tag whose state names another target", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-target`;
    const created = yield* stack.deploy(Tag("Bound", { name, color: "#336699" }));

    // Rewrite the stored stamp as if the tag had been deployed to another
    // organization, then ask for a change.
    const state = yield* yield* State.State;
    const key = stateKey(stack, "Bound");
    const row = yield* state.get(key);
    if (row === undefined || !("attr" in row) || row.attr === undefined) {
      return yield* Effect.die("no state row");
    }
    const forged = { ...row.attr, target: { ...created.target, organizationId: "another-org" } };
    yield* state.set({ ...key, value: { ...row, attr: forged } });

    expect(yield* failureTag(stack.deploy(Tag("Bound", { name, color: "#663399" })))).toBe(
      "Dokploy.TargetMismatch",
    );
    expect(yield* failureTag(stack.destroy())).toBe("Dokploy.TargetMismatch");
    expect((yield* TagApi.one(created.tagId)).color).toBe("#336699");

    yield* state.set({ ...key, value: row });
    yield* stack.destroy();
    expect(yield* absent(created.tagId)).toBe(true);
  }),
);

// The generated name starts with the stack name, which the harness takes from
// the test name, so this title keeps it inside the cleanup prefix.
test.provider("replaces a tag removed outside the stack", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-removed`;
    const created = yield* stack.deploy(Tag("Removed", { name, color: "#111111" }));
    yield* TagApi.remove(created.tagId);

    // The tag id is stable, so an update never makes a new tag.
    const program = Tag("Removed", { name, color: "#222222" });
    expect((yield* stack.plan(program)).resources.Removed?.action).toBe("replace");
    const replaced = yield* stack.deploy(program);
    expect(replaced.tagId).not.toBe(created.tagId);
    expect((yield* TagApi.one(replaced.tagId)).color).toBe("#222222");

    yield* stack.destroy();
    expect((yield* TagApi.all()).filter((tag) => tag.name === name)).toEqual([]);
  }),
);

test.provider("sees a tag removed after an earlier preview in the same test", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-stale`;
    const program = Tag("Stale", { name, color: "#111111" });
    const created = yield* stack.deploy(program);

    // The preview sees the tag, then it goes outside the stack. Every scratch
    // deploy and preview here shares one provider context, so the next
    // deploy must not reuse what the preview saw.
    expect((yield* stack.plan(program)).resources.Stale?.action).toBe("noop");
    yield* TagApi.remove(created.tagId);

    const redeployed = yield* stack.deploy(program);
    expect(redeployed.tagId).not.toBe(created.tagId);
    expect((yield* TagApi.one(redeployed.tagId)).name).toBe(name);

    yield* stack.destroy();
    expect(yield* absent(redeployed.tagId)).toBe(true);
  }),
);

test.provider("alchemy-test generated name survives an interrupted create", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(Tag("Generated", { color: "#336699" }));
    expect(created.name.startsWith(TEST_PREFIX)).toBe(true);

    // Put the row back to what a crash between the create call and the state
    // write leaves: still creating, with no attributes.
    yield* forgetAttributes(stack, "Generated");

    const recovered = yield* stack.deploy(Tag("Generated", { color: "#336699" }));
    expect(recovered.tagId).toBe(created.tagId);
    expect(recovered.adopted).toBe(false);
    const named = (yield* TagApi.all()).filter((tag) => tag.name === created.name);
    expect(named).toHaveLength(1);

    yield* stack.destroy();
    expect(yield* absent(created.tagId)).toBe(true);
  }),
);

test.provider("does not create a second tag after an interrupted create", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}tag-interrupted`;
    const created = yield* stack.deploy(Tag("Interrupted", { name }));

    yield* forgetAttributes(stack, "Interrupted");

    // A name the user chose is no proof of ownership, so the engine refuses
    // instead of claiming it, and nothing new is created.
    expect(yield* failureTag(stack.deploy(Tag("Interrupted", { name })))).toBe(
      "OwnedBySomeoneElse",
    );
    expect((yield* TagApi.all()).filter((tag) => tag.name === name)).toHaveLength(1);

    const resumed = yield* stack.deploy(Tag("Interrupted", { name }).pipe(adopt(true)));
    expect(resumed.tagId).toBe(created.tagId);
    yield* stack.destroy();
    yield* TagApi.remove(created.tagId).pipe(
      Effect.catchTag("Dokploy.NotFoundOrNotPermitted", () => Effect.void),
    );
  }),
);

test.provider("leaves an adopted tag alone once the declaration names another", (stack) =>
  Effect.gen(function* () {
    const shared = `${TEST_PREFIX}tag-shared`;
    const other = `${TEST_PREFIX}tag-private`;
    const foreign = yield* TagApi.create({ name: shared, color: "#111111" });
    yield* stack.deploy(Tag("Team", { name: shared }).pipe(adopt(true)));

    // Put the row back to the checkpoint the engine writes right before the
    // adoption's reconcile, as a deploy interrupted there leaves it.
    const state = yield* yield* State.State;
    const key = stateKey(stack, "Team");
    const row = yield* state.get(key);
    if (row === undefined || !("attr" in row) || row.attr === undefined) {
      return yield* Effect.die("no state row");
    }
    const candidate = { ...row.attr, claimed: false };
    yield* state.set({
      ...key,
      value: { ...row, status: "updating", attr: candidate, adopting: true, old: row } as never,
    });

    const withdrawn = yield* failure(stack.deploy(Tag("Team", { name: other, color: "#222222" })));
    expect(withdrawn).toMatchObject({
      _tag: "Dokploy.TagAdoptionWithdrawn",
      tagId: foreign.tagId,
      tagName: shared,
    });
    expect(yield* TagApi.one(foreign.tagId)).toMatchObject({ name: shared, color: "#111111" });
    expect((yield* TagApi.all()).filter((tag) => tag.name === other)).toEqual([]);

    // Removing the resource leaves the candidate alone.
    yield* stack.destroy();
    expect((yield* TagApi.one(foreign.tagId)).name).toBe(shared);
    yield* TagApi.remove(foreign.tagId);
  }),
);

test.provider("leaves an adopted tag alone once it is renamed in Dokploy", (stack) =>
  Effect.gen(function* () {
    const shared = `${TEST_PREFIX}tag-moving`;
    const moved = `${TEST_PREFIX}tag-moved`;
    const foreign = yield* TagApi.create({ name: shared, color: "#111111" });
    yield* stack.deploy(Tag("Team", { name: shared }).pipe(adopt(true)));

    // The checkpoint right before the adoption's reconcile, as above, and
    // someone renames the tag in the dashboard meanwhile.
    const state = yield* yield* State.State;
    const key = stateKey(stack, "Team");
    const row = yield* state.get(key);
    if (row === undefined || !("attr" in row) || row.attr === undefined) {
      return yield* Effect.die("no state row");
    }
    const candidate = { ...row.attr, claimed: false };
    yield* state.set({
      ...key,
      value: { ...row, status: "updating", attr: candidate, adopting: true, old: row } as never,
    });
    yield* TagApi.update({ tagId: foreign.tagId, name: moved });

    const changed = yield* failure(stack.deploy(Tag("Team", { name: shared, color: "#222222" })));
    expect(changed).toMatchObject({
      _tag: "Dokploy.TagChangedDuringAdoption",
      tagId: foreign.tagId,
      tagName: shared,
      liveName: moved,
    });
    expect(yield* TagApi.one(foreign.tagId)).toMatchObject({ name: moved, color: "#111111" });

    yield* stack.destroy();
    expect((yield* TagApi.one(foreign.tagId)).name).toBe(moved);
    yield* TagApi.remove(foreign.tagId);
  }),
);
