import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { type DestinationOps, settleDestinations } from "./live/remote/destinations.ts";
import { finishFixture } from "./live/remote/fixtures.ts";

// The end of a remote live fixture, with a fake destroy, ledger cleanup,
// inventory and destination delete: what runs, in what order, and which
// failures reach the test.

describe("the end of a remote fixture", () => {
  const steps = () => {
    const ran: Array<string> = [];
    const step =
      (name: string) =>
      <E = never>(failure?: E) =>
        Effect.suspend(() => {
          ran.push(name);
          return failure === undefined ? Effect.succeed(name) : Effect.fail(failure);
        });
    return { ran, body: step("body"), destroy: step("destroy"), clean: step("clean") };
  };

  it.effect("cleans up the ledger once the destroy succeeded", () =>
    Effect.gen(function* () {
      const { ran, body, destroy, clean } = steps();
      expect(yield* finishFixture(body(), destroy(), clean())).toBe("body");
      expect(ran).toEqual(["body", "destroy", "clean"]);
    }),
  );

  it.effect("keeps the ledger when the destroy failed, and fails with the destroy", () =>
    Effect.gen(function* () {
      const { ran, body, destroy, clean } = steps();
      const error = yield* Effect.flip(finishFixture(body(), destroy("refused"), clean()));
      expect(error).toBe("refused");
      expect(ran).toEqual(["body", "destroy"]);
    }),
  );

  it.effect("destroys after a failed body, and keeps both failures when the destroy fails", () =>
    Effect.gen(function* () {
      const { ran, body, destroy, clean } = steps();
      const exit = yield* Effect.exit(finishFixture(body("body"), destroy("refused"), clean()));
      expect(Exit.isFailure(exit) ? Cause.prettyErrors(exit.cause).map(String) : []).toEqual([
        expect.stringContaining("body"),
        expect.stringContaining("refused"),
      ]);
      expect(ran).toEqual(["body", "destroy"]);
    }),
  );

  it.effect("reports a failed cleanup to the caller", () =>
    Effect.gen(function* () {
      const { ran, body, destroy, clean } = steps();
      const error = yield* Effect.flip(finishFixture(body(), destroy(), clean("unclean")));
      expect(error).toBe("unclean");
      expect(ran).toEqual(["body", "destroy", "clean"]);
    }),
  );
});

describe("the removal of a remote test's destinations", () => {
  const instance = (
    users: ReadonlyArray<{ readonly id: string; readonly destinationId: string }>,
    refused: ReadonlySet<string> = new Set(),
  ) => {
    const removed: Array<string> = [];
    const ops: DestinationOps<string, never> = {
      inventory: Effect.succeed(users),
      remove: (destinationId) =>
        refused.has(destinationId)
          ? Effect.fail(`delete of ${destinationId} failed`)
          : Effect.sync(() => removed.push(destinationId)),
    };
    return { removed, ops };
  };

  it.effect("removes each destination nothing writes to, and answers the fixture's value", () =>
    Effect.gen(function* () {
      const { removed, ops } = instance([]);
      expect(yield* settleDestinations(Exit.succeed(1), ["d1", "d2"], ops)).toBe(1);
      expect(removed).toEqual(["d1", "d2"]);
    }),
  );

  it.effect("keeps a destination a backup still writes to, and says so", () =>
    Effect.gen(function* () {
      const { removed, ops } = instance([{ id: "bk1", destinationId: "d1" }]);
      const error = yield* Effect.flip(settleDestinations(Exit.succeed(1), ["d1", "d2"], ops));
      expect(error).toMatchObject({
        _tag: "Test.DestinationInUse",
        destinationId: "d1",
        ids: ["bk1"],
      });
      expect(removed).toEqual(["d2"]);
    }),
  );

  it.effect("reports a failed delete after a fixture that passed", () =>
    Effect.gen(function* () {
      const { removed, ops } = instance([], new Set(["d1"]));
      const error = yield* Effect.flip(settleDestinations(Exit.succeed(1), ["d1", "d2"], ops));
      expect(error).toBe("delete of d1 failed");
      expect(removed).toEqual(["d2"]);
    }),
  );

  it.effect("removes the destinations after a failed fixture, and keeps both failures", () =>
    Effect.gen(function* () {
      const { removed, ops } = instance([{ id: "bk1", destinationId: "d1" }]);
      const exit = yield* Effect.exit(settleDestinations(Exit.fail("fixture"), ["d1", "d2"], ops));
      const errors = Exit.isFailure(exit) ? Cause.prettyErrors(exit.cause).map(String) : [];
      expect(errors).toHaveLength(2);
      expect(errors[0]).toContain("fixture");
      expect(errors[1]).toContain("DestinationInUse");
      expect(removed).toEqual(["d2"]);
    }),
  );
});
