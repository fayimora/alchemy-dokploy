import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import type { ProviderService } from "alchemy/Provider";
import { Effect } from "effect";
import * as ProjectApi from "../../src/api/project.ts";
import * as TagApi from "../../src/api/tag.ts";
import { Project, ProjectTag, Providers, Tag } from "../../src/index.ts";
import { failure, failureTag, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const tagIdsOf = (projectId: string) =>
  Effect.map(ProjectApi.one(projectId), (project) =>
    project.projectTags.map((link) => link.tagId).toSorted(),
  );

test.provider("attaches, keeps, replaces and removes a tag link", (stack) =>
  Effect.gen(function* () {
    const projectName = `${TEST_PREFIX}project-tagged`;
    // A tag someone attached by hand, which the links must never touch.
    const other = yield* TagApi.create({ name: `${TEST_PREFIX}tag-other` });

    const program = (which: "First" | "Second", link: boolean) =>
      Effect.gen(function* () {
        const project = yield* Project("App", { name: projectName });
        const first = yield* Tag("First", { name: `${TEST_PREFIX}tag-first` });
        const second = yield* Tag("Second", { name: `${TEST_PREFIX}tag-second` });
        const tagId = which === "First" ? first.tagId : second.tagId;
        if (link) yield* ProjectTag("Link", { projectId: project.projectId, tagId });
        return { project, first, second };
      });

    const created = yield* stack.deploy(program("First", true));
    const { project, first, second } = created;
    yield* TagApi.assignToProject({ projectId: project.projectId, tagId: other.tagId });
    const marker = project.markerTagId!;
    expect(yield* tagIdsOf(project.projectId)).toEqual(
      [marker, first.tagId, other.tagId].toSorted(),
    );

    expect((yield* stack.plan(program("First", true))).resources.Link?.action).toBe("noop");

    expect((yield* stack.plan(program("Second", true))).resources.Link?.action).toBe("replace");
    yield* stack.deploy(program("Second", true));
    expect(yield* tagIdsOf(project.projectId)).toEqual(
      [marker, second.tagId, other.tagId].toSorted(),
    );

    yield* stack.deploy(program("Second", false));
    expect(yield* tagIdsOf(project.projectId)).toEqual([marker, other.tagId].toSorted());

    yield* stack.destroy();
    yield* TagApi.remove(other.tagId);
  }),
);

test.provider("never takes over an existing link to replace its own", (stack) =>
  Effect.gen(function* () {
    const projectName = `${TEST_PREFIX}project-relinked`;
    const program = (which: "First" | "Second" | undefined) =>
      Effect.gen(function* () {
        const project = yield* Project("App", { name: projectName });
        const first = yield* Tag("First", { name: `${TEST_PREFIX}tag-relink-first` });
        const second = yield* Tag("Second", { name: `${TEST_PREFIX}tag-relink-second` });
        if (which !== undefined) {
          const tagId = which === "First" ? first.tagId : second.tagId;
          yield* ProjectTag("Link", { projectId: project.projectId, tagId }).pipe(adopt(true));
        }
        return { project, first, second };
      });
    const { project, first, second } = yield* stack.deploy(program("First"));
    // Someone attached the second tag by hand.
    yield* TagApi.assignToProject({ projectId: project.projectId, tagId: second.tagId });
    const marker = project.markerTagId!;
    const attached = [marker, first.tagId, second.tagId].toSorted();

    // The replacement would take over the second link, even with adopt(true).
    expect((yield* stack.plan(program("Second"))).resources.Link?.action).toBe("replace");
    const refused = yield* failure(stack.deploy(program("Second")));
    expect(refused).toMatchObject({
      _tag: "Dokploy.ProjectTagLinkExists",
      projectId: project.projectId,
      tagId: second.tagId,
    });
    expect(yield* tagIdsOf(project.projectId)).toEqual(attached);

    // The way out the error names: remove the link, deploy, declare it again.
    yield* stack.deploy(program(undefined));
    expect(yield* tagIdsOf(project.projectId)).toEqual([marker, second.tagId].toSorted());
    yield* stack.deploy(program("Second"));
    expect(yield* tagIdsOf(project.projectId)).toEqual([marker, second.tagId].toSorted());
    expect((yield* stack.plan(program("Second"))).resources.Link?.action).toBe("noop");

    yield* stack.destroy();
  }),
);

test.provider("refuses to roll back onto a link an unfinished replacement will detach", (stack) =>
  Effect.gen(function* () {
    const projectName = `${TEST_PREFIX}project-rolled-back`;
    const first = yield* TagApi.create({ name: `${TEST_PREFIX}tag-rollback-first` });
    const second = yield* TagApi.create({ name: `${TEST_PREFIX}tag-rollback-second` });
    const program = (tagId: string | undefined) =>
      Effect.gen(function* () {
        const project = yield* Project("App", { name: projectName });
        if (tagId !== undefined) {
          yield* ProjectTag("Link", { projectId: project.projectId, tagId }).pipe(adopt(true));
        }
        return project;
      });
    const project = yield* stack.deploy(program(first.tagId));
    const marker = project.markerTagId!;
    const attached = [marker, first.tagId].toSorted();

    // The replacement's tag is gone, so it fails and leaves the first link
    // attached, with the replacement still pending in state.
    yield* TagApi.remove(second.tagId);
    expect(yield* failureTag(stack.deploy(program(second.tagId)))).toBe("Dokploy.TagNotFound");
    expect(yield* tagIdsOf(project.projectId)).toEqual(attached);

    // Rolling back to the first link would adopt it, and the cleanup of the
    // pending replacement would then detach it.
    const refused = yield* failure(stack.deploy(program(first.tagId)));
    expect(refused).toMatchObject({
      _tag: "Dokploy.ProjectTagCleanupPending",
      links: [`${project.projectId}/${first.tagId}`],
    });
    expect(yield* tagIdsOf(project.projectId)).toEqual(attached);

    // The way out the error names: remove the link, deploy, declare it again.
    yield* stack.deploy(program(undefined));
    expect(yield* tagIdsOf(project.projectId)).toEqual([marker]);
    yield* stack.deploy(program(first.tagId));
    expect(yield* tagIdsOf(project.projectId)).toEqual(attached);
    expect((yield* stack.plan(program(first.tagId))).resources.Link?.action).toBe("noop");

    yield* stack.destroy();
    yield* TagApi.remove(first.tagId);
  }),
);

test.provider("refuses to roll back onto a link detached by hand meanwhile", (stack) =>
  Effect.gen(function* () {
    const first = yield* TagApi.create({ name: `${TEST_PREFIX}tag-detached-first` });
    const second = yield* TagApi.create({ name: `${TEST_PREFIX}tag-detached-second` });
    const program = (tagId: string | undefined) =>
      Effect.gen(function* () {
        const project = yield* Project("App", { name: `${TEST_PREFIX}project-detached` });
        if (tagId !== undefined) yield* ProjectTag("Link", { projectId: project.projectId, tagId });
        return project;
      });
    const project = yield* stack.deploy(program(first.tagId));
    const marker = project.markerTagId!;
    yield* TagApi.remove(second.tagId);
    expect(yield* failureTag(stack.deploy(program(second.tagId)))).toBe("Dokploy.TagNotFound");

    // With the first link gone, rolling back would make it again, and the
    // cleanup of the pending replacement would then detach it.
    yield* TagApi.removeFromProject({ projectId: project.projectId, tagId: first.tagId });
    expect(yield* failureTag(stack.deploy(program(first.tagId)))).toBe(
      "Dokploy.ProjectTagCleanupPending",
    );
    expect(yield* tagIdsOf(project.projectId)).toEqual([marker]);

    yield* stack.deploy(program(undefined));
    yield* stack.deploy(program(first.tagId));
    expect(yield* tagIdsOf(project.projectId)).toEqual([marker, first.tagId].toSorted());

    yield* stack.destroy();
    yield* TagApi.remove(first.tagId);
  }),
);

test.provider("refuses a replacement that resolves to the link it replaces", (stack) =>
  Effect.gen(function* () {
    const tag = yield* TagApi.create({ name: `${TEST_PREFIX}tag-same-pair` });
    const program = (deferred: boolean) =>
      Effect.gen(function* () {
        const project = yield* Project("App", { name: `${TEST_PREFIX}project-same-pair` });
        // A tag made in this deploy keeps the pair unknown until it exists.
        const tagId = deferred
          ? Output.map(
              (yield* Tag("Probe", { name: `${TEST_PREFIX}tag-same-pair-probe` })).tagId,
              () => tag.tagId,
            )
          : tag.tagId;
        yield* ProjectTag("Link", { projectId: project.projectId, tagId });
        return project;
      });
    const project = yield* stack.deploy(program(false));
    const marker = project.markerTagId!;
    yield* TagApi.removeFromProject({ projectId: project.projectId, tagId: tag.tagId });

    // The cleanup after the replacement would detach the link it just made.
    expect((yield* stack.plan(program(true))).resources.Link?.action).toBe("replace");
    expect(yield* failure(stack.deploy(program(true)))).toMatchObject({
      _tag: "Dokploy.ProjectTagCleanupPending",
      links: [`${project.projectId}/${tag.tagId}`],
    });
    expect(yield* tagIdsOf(project.projectId)).toEqual([marker]);

    yield* stack.destroy();
    yield* TagApi.remove(tag.tagId);
  }),
);

test.provider("refuses an existing link it did not make unless adopted", (stack) =>
  Effect.gen(function* () {
    const { project } = yield* ProjectApi.create({ name: `${TEST_PREFIX}project-linked` });
    const tag = yield* TagApi.create({ name: `${TEST_PREFIX}tag-linked` });
    yield* TagApi.assignToProject({ projectId: project.projectId, tagId: tag.tagId });

    const program = ProjectTag("Existing", { projectId: project.projectId, tagId: tag.tagId });
    expect(yield* failureTag(stack.deploy(program))).toBe("OwnedBySomeoneElse");

    const adopted = yield* stack.deploy(program.pipe(adopt(true)));
    expect(adopted).toMatchObject({
      projectId: project.projectId,
      tagId: tag.tagId,
      adopted: true,
    });
    // Destroying an adopted link leaves the tag attached.
    yield* stack.destroy();
    expect(yield* tagIdsOf(project.projectId)).toEqual([tag.tagId]);

    // Removing a link that is already gone, or whose project is gone, succeeds.
    yield* TagApi.removeFromProject({ projectId: project.projectId, tagId: tag.tagId });
    expect((yield* stack.deploy(program)).adopted).toBe(false);
    yield* ProjectApi.remove(project.projectId);
    yield* stack.destroy();
    yield* TagApi.remove(tag.tagId);
  }),
);

test.provider("refuses to attach a project's ownership marker", (stack) =>
  Effect.gen(function* () {
    const owner = yield* stack.deploy(Project("Owner", { name: `${TEST_PREFIX}project-owner` }));
    const { project: other } = yield* ProjectApi.create({ name: `${TEST_PREFIX}project-other` });

    const pointing = Effect.gen(function* () {
      yield* Project("Owner", { name: `${TEST_PREFIX}project-owner` });
      yield* ProjectTag("Marker", { projectId: other.projectId, tagId: owner.markerTagId! });
    });
    expect(yield* failureTag(stack.deploy(pointing))).toBe("Dokploy.MarkerTagRefused");
    expect(yield* tagIdsOf(other.projectId)).toEqual([]);
    expect(yield* tagIdsOf(owner.projectId)).toEqual([owner.markerTagId]);

    yield* stack.destroy();
    yield* ProjectApi.remove(other.projectId);
  }),
);

test.provider("never detaches a marker it refused to adopt", (stack) =>
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}project-marked`;
    const owner = yield* stack.deploy(Project("Owner", { name }));
    const marker = owner.markerTagId!;

    const program = Effect.gen(function* () {
      yield* Project("Owner", { name });
      yield* ProjectTag("Marker", { projectId: owner.projectId, tagId: marker }).pipe(adopt(true));
    });
    expect(yield* failureTag(stack.deploy(program))).toBe("Dokploy.MarkerTagRefused");
    yield* stack.deploy(Project("Owner", { name }));
    expect(yield* tagIdsOf(owner.projectId)).toEqual([marker]);

    yield* stack.destroy();
  }),
);

test.provider("fails a new link that someone else made first", (stack) =>
  Effect.gen(function* () {
    const { project } = yield* ProjectApi.create({ name: `${TEST_PREFIX}project-raced` });
    const tag = yield* TagApi.create({ name: `${TEST_PREFIX}tag-raced` });
    yield* TagApi.assignToProject({ projectId: project.projectId, tagId: tag.tagId });

    // What a reconcile of a fresh link sees when another stack attached the
    // pair after this one's plan found it missing.
    const collection = yield* Providers;
    const provider = collection.get<ProjectTag>(
      "Dokploy.ProjectTag",
    ) as ProviderService<ProjectTag>;
    const pair = { projectId: project.projectId, tagId: tag.tagId };
    const raced = provider.reconcile({
      id: "Raced",
      fqn: "Raced",
      instanceId: "",
      news: pair,
      olds: undefined,
      output: undefined,
      session: { note: () => Effect.void } as never,
      bindings: [],
    });
    expect(yield* failureTag(raced)).toBe("Dokploy.ProjectTagLinkExists");
    expect(yield* tagIdsOf(project.projectId)).toEqual([tag.tagId]);

    yield* ProjectApi.remove(project.projectId);
    yield* TagApi.remove(tag.tagId);
  }),
);

test.provider("replaces a tag removed outside the stack and links the new one", (stack) =>
  Effect.gen(function* () {
    const program = (color: string) =>
      Effect.gen(function* () {
        const project = yield* Project("App", { name: `${TEST_PREFIX}project-retagged` });
        const tag = yield* Tag("Team", { name: `${TEST_PREFIX}tag-retagged`, color });
        yield* ProjectTag("Link", { projectId: project.projectId, tagId: tag.tagId });
        return { project, tag };
      });
    const first = yield* stack.deploy(program("#111111"));
    yield* TagApi.remove(first.tag.tagId);

    // The tag id is stable, so the new tag is a replacement, and the link
    // that uses the old id replans with it.
    const plan = yield* stack.plan(program("#222222"));
    expect(plan.resources.Team?.action).toBe("replace");
    const second = yield* stack.deploy(program("#222222"));
    expect(second.tag.tagId).not.toBe(first.tag.tagId);
    expect(yield* tagIdsOf(first.project.projectId)).toEqual(
      [first.project.markerTagId!, second.tag.tagId].toSorted(),
    );

    yield* stack.destroy();
  }),
);
