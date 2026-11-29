import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import { DestroyError } from "alchemy/Apply";
import * as State from "alchemy/State";
import { Cause, Effect, Exit } from "effect";
import * as TagApi from "../src/api/tag.ts";
import { apiClients, providers, Tag } from "../src/index.ts";
import { removeLeftovers, TEST_PREFIX } from "./helpers.ts";

const { test, beforeAll, afterAll } = Test.make({ providers: providers() });

beforeAll(removeLeftovers.pipe(Effect.provide(apiClients())));
afterAll(removeLeftovers.pipe(Effect.provide(apiClients())));

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : String(error);

/**
 * The `_tag` of whatever an effect failed or died with. A destroy wraps each
 * failed delete in `DestroyError`, so that unwraps to the delete's own error.
 */
const failureTag = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) return "success";
      const error: unknown = Cause.squash(exit.cause);
      if (error instanceof DestroyError && error.failures.length === 1) {
        return tagOf(Cause.squash(error.failures[0]!.cause));
      }
      return tagOf(error);
    }),
  );

const absent = (tagId: string) =>
  TagApi.one(tagId).pipe(
    Effect.as(false),
    Effect.catchTag("Dokploy.TagNotFound", () => Effect.succeed(true)),
  );

test.provider("creates, plans a no-op, updates in place and deletes", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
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
    yield* stack.destroy();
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

test.provider("deletes an adopted tag when deleteAdopted is set", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const name = `${TEST_PREFIX}tag-adopted-deleted`;
    const foreign = yield* TagApi.create({ name });

    const adopted = yield* stack.deploy(
      Tag("Foreign", { name, deleteAdopted: true }).pipe(adopt(true)),
    );
    expect(adopted.tagId).toBe(foreign.tagId);
    expect(adopted.adopted).toBe(true);

    yield* stack.destroy();
    expect(yield* absent(foreign.tagId)).toBe(true);
  }),
);

test.provider("looks a tag up by id and by name without managing it", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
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

test.provider("refuses to change a tag whose state names another target", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const name = `${TEST_PREFIX}tag-target`;
    const created = yield* stack.deploy(Tag("Bound", { name, color: "#336699" }));

    // Rewrite the stored stamp as if the tag had been deployed to another
    // organization, then ask for a change.
    const state = yield* yield* State.State;
    const key = { stack: stack.name, stage: stack.stage, fqn: "Bound" };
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
    yield* stack.destroy();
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

test.provider("alchemy-test generated name survives an interrupted create", (stack) =>
  Effect.gen(function* () {
    yield* stack.destroy();
    const created = yield* stack.deploy(Tag("Generated", { color: "#336699" }));
    expect(created.name.startsWith(TEST_PREFIX)).toBe(true);

    // Put the row back to what a crash between the create call and the state
    // write leaves: still creating, with no attributes.
    const state = yield* yield* State.State;
    const key = { stack: stack.name, stage: stack.stage, fqn: "Generated" };
    const row = yield* state.get(key);
    if (row === undefined || !("attr" in row)) return yield* Effect.die("no state row");
    yield* state.set({
      ...key,
      value: { ...row, status: "creating", attr: undefined } as typeof row,
    });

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
    yield* stack.destroy();
    const name = `${TEST_PREFIX}tag-interrupted`;
    const created = yield* stack.deploy(Tag("Interrupted", { name }));

    const state = yield* yield* State.State;
    const key = { stack: stack.name, stage: stack.stage, fqn: "Interrupted" };
    const row = yield* state.get(key);
    if (row === undefined || !("attr" in row)) return yield* Effect.die("no state row");
    yield* state.set({
      ...key,
      value: { ...row, status: "creating", attr: undefined } as typeof row,
    });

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
