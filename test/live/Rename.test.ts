import { expect } from "@effect/vitest";
import { renamedFrom } from "alchemy/Rename";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import * as ProjectApi from "../../src/api/project.ts";
import * as TagApi from "../../src/api/tag.ts";
import { Environment, Project, ProjectTag, Tag } from "../../src/index.ts";
import {
  failure,
  failureTag,
  forgetAttributes,
  liveTest,
  stateKey,
  TEST_PREFIX,
  type StackName,
} from "./helpers.ts";

const { test } = liveTest();

const kinds = ["Tag", "Project", "Environment", "ProjectTag"] as const;
type Kind = (typeof kinds)[number];

/**
 * A tag, a project, an environment in it and a link between the two, each
 * under the logical id `<kind>Before`, or with `renamed` declared as
 * `<kind>After` with `renamedFrom` the old id.
 */
const program = (renamed?: Kind) =>
  Effect.gen(function* () {
    const declare = <A>(kind: Kind, make: (id: string) => Effect.Effect<A, any, any>) =>
      kind === renamed
        ? make(`${kind}After`).pipe(renamedFrom(`${kind}Before`))
        : make(`${kind}Before`);
    const tag = yield* declare("Tag", (id) => Tag(id, { name: `${TEST_PREFIX}tag-renamed-from` }));
    const project = yield* declare("Project", (id) =>
      Project(id, { name: `${TEST_PREFIX}project-renamed-from`, description: "first" }),
    );
    yield* declare("Environment", (id) =>
      Environment(id, {
        projectId: project.projectId,
        name: `${TEST_PREFIX}env-renamed-from`,
        env: { KEEP: "one" },
      }),
    );
    yield* declare("ProjectTag", (id) =>
      ProjectTag(id, { projectId: project.projectId, tagId: tag.tagId }),
    );
    return project;
  });

/** Every state row of the stack, by fqn. */
const stateRows = (stack: StackName) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const fqns = yield* state.list({ stack: stack.name, stage: stack.stage });
    const rows = yield* Effect.forEach(fqns.toSorted(), (fqn) =>
      state.get({ stack: stack.name, stage: stack.stage, fqn }),
    );
    return JSON.stringify(Object.fromEntries(fqns.toSorted().map((fqn, i) => [fqn, rows[i]])));
  });

/** What Dokploy holds of the project, with every env, and every tag. */
const dokploy = (projectId: string) =>
  Effect.gen(function* () {
    const project = yield* ProjectApi.one(projectId);
    return {
      project: { ...project, env: Redacted.value(project.env) },
      tags: (yield* TagApi.all()).toSorted((a, b) => a.tagId.localeCompare(b.tagId)),
    };
  });

const refuses = (stack: StackName & { plan: any; deploy: any }, projectId: string, kind: Kind) =>
  Effect.gen(function* () {
    const rows = yield* stateRows(stack);
    const live = JSON.stringify(yield* dokploy(projectId));
    const expected = {
      _tag: `Dokploy.${kind}RenameUnsupported`,
      fqn: `${kind}After`,
      formerFqns: [`${kind}Before`],
    };
    expect(yield* failure(stack.plan(program(kind)))).toMatchObject(expected);
    expect(yield* failure(stack.deploy(program(kind)))).toMatchObject(expected);
    expect(yield* stateRows(stack)).toBe(rows);
    expect(JSON.stringify(yield* dokploy(projectId))).toBe(live);
  });

test.provider("refuses to rename any resource and changes nothing", (stack) =>
  Effect.gen(function* () {
    const project = yield* stack.deploy(program());
    for (const kind of kinds) yield* refuses(stack, project.projectId, kind);
    expect(
      Object.values((yield* stack.plan(program())).resources).map((node) => node.action),
    ).toEqual(["noop", "noop", "noop", "noop"]);
    yield* stack.destroy();
    expect(yield* failureTag(ProjectApi.one(project.projectId))).toBe("Dokploy.ProjectNotFound");
  }),
);

test.provider("refuses to rename a resource whose create was interrupted", (stack) =>
  Effect.gen(function* () {
    const project = yield* stack.deploy(program());
    const state = yield* yield* State.State;
    for (const kind of kinds) {
      const key = stateKey(stack, `${kind}Before`);
      const row = (yield* state.get(key))!;
      yield* forgetAttributes(stack, `${kind}Before`);
      yield* refuses(stack, project.projectId, kind);
      yield* state.set({ ...key, value: row });
    }
    yield* stack.destroy();
    expect(yield* failureTag(ProjectApi.one(project.projectId))).toBe("Dokploy.ProjectNotFound");
  }),
);
