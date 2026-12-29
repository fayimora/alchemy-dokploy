import { expect, it } from "@effect/vitest";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import { Effect } from "effect";
import { recordCreateIntent } from "../src/internal/StateRow.ts";

const row = (instanceId: string) => ({
  resourceType: "Dokploy.Domain",
  instanceId,
  status: "creating",
});

/** A store of one row that another generation takes over once it was read `reads` times. */
const store = (reads: number) => {
  const held = { row: row("one") as object, reads: 0 };
  const state = {
    get: () =>
      Effect.sync(() => {
        if (held.reads === reads) held.row = row("two");
        held.reads += 1;
        return held.row;
      }),
    set: ({ value }: { readonly value: object }) =>
      Effect.sync(() => {
        held.row = value;
      }),
  };
  const record = recordCreateIntent("Site", "Dokploy.Domain", "one", { token: "t" }).pipe(
    Effect.provideService(State, Effect.succeed(state) as never),
    Effect.provideService(Stack, { name: "stack" } as never),
    Effect.provideService(Stage, "test"),
  );
  return { held, record };
};

it.effect("records an intent in the row of its generation, read once", () =>
  Effect.gen(function* () {
    // Were the row read again, that read would find another generation's.
    const { held, record } = store(1);
    expect(yield* record).toBe(true);
    expect(held).toEqual({ row: { ...row("one"), createIntent: { token: "t" } }, reads: 1 });
  }),
);

it.effect("leaves the row of another generation as it is", () =>
  Effect.gen(function* () {
    const { held, record } = store(0);
    expect(yield* record).toBe(false);
    expect(held.row).toEqual(row("two"));
  }),
);
