import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import { Effect } from "effect";
import * as ProjectApi from "../src/api/project.ts";
import * as TagApi from "../src/api/tag.ts";
import { apiClients, Project, ProjectTag, providers, Tag } from "../src/index.ts";
import { failureTag, removeLeftovers, TEST_PREFIX } from "./helpers.ts";

const { test, beforeAll, afterAll } = Test.make({ providers: providers() });

beforeAll(removeLeftovers.pipe(Effect.provide(apiClients())));
afterAll(removeLeftovers.pipe(Effect.provide(apiClients())));

const tagIdsOf = (projectId: string) =>
  Effect.map(ProjectApi.one(projectId), (project) =>
    project.projectTags.map((link) => link.tagId).toSorted(),
  );

test.provider("attaches, keeps, replaces and removes a tag link", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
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

test.provider("refuses an existing link it did not make unless adopted", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const { project } = yield* ProjectApi.create({ name: `${TEST_PREFIX}project-linked` });
    const tag = yield* TagApi.create({ name: `${TEST_PREFIX}tag-linked` });
    yield* TagApi.assignToProject({ projectId: project.projectId, tagId: tag.tagId });

    const program = ProjectTag("Existing", { projectId: project.projectId, tagId: tag.tagId });
    expect(yield* failureTag(stack.deploy(program))).toBe("OwnedBySomeoneElse");

    const adopted = yield* stack.deploy(program.pipe(adopt(true)));
    expect(adopted).toMatchObject({ projectId: project.projectId, tagId: tag.tagId });
    yield* stack.destroy();
    expect(yield* tagIdsOf(project.projectId)).toEqual([]);

    // Removing a link that is already gone, or whose project is gone, succeeds.
    yield* stack.deploy(program);
    yield* ProjectApi.remove(project.projectId);
    yield* stack.destroy();
    yield* TagApi.remove(tag.tagId);
  }),
);

test.provider("refuses to attach a project's ownership marker", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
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
