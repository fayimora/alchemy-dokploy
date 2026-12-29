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

it.effect("records an intent only in the row it checked, never in a later generation's", () =>
  Effect.gen(function* () {
    // Another process replaces the row as soon as it has been read once.
    let current = row("one");
    const written: Array<any> = [];
    const state = {
      get: () =>
        Effect.sync(() => {
          const answer = current;
          current = row("two");
          return answer;
        }),
      set: ({ value }: { readonly value: unknown }) => Effect.sync(() => void written.push(value)),
    };
    const record = recordCreateIntent("Site", "Dokploy.Domain", "one", { token: "t" }).pipe(
      Effect.provideService(State, Effect.succeed(state) as never),
      Effect.provideService(Stack, { name: "stack" } as never),
      Effect.provideService(Stage, "test"),
    );
    expect(yield* record).toBe(true);
    expect(written).toEqual([{ ...row("one"), createIntent: { token: "t" } }]);
    // The row is generation two's now, so nothing is written for one.
    expect(yield* record).toBe(false);
    expect(written).toHaveLength(1);
  }),
);
