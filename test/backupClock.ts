import { expect } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

/**
 * `effect` on a test clock that moves three seconds at a time, so the
 * reads of a run row and a manual run's deadline pass at once.
 */
export const advance = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (let step = 0; fiber.pollUnsafe() === undefined && step < 280; step++) {
      yield* TestClock.adjust("3 seconds");
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    }
    expect(fiber.pollUnsafe()).toBeDefined();
    return yield* Effect.flatten(Fiber.join(fiber));
  }).pipe(Effect.provide(TestClock.layer()));
