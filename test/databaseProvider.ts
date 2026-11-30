import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import { Effect, Layer } from "effect";
import type { Engine } from "../src/api/database.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fakeDatabase, lost, type Intercept } from "./fakeDatabase.ts";

// One database engine's provider driven by the Alchemy engine, against the
// fake Dokploy of `fakeDatabase.ts`. Each deploy waits one poll of the
// waiter, about a second.

/** Dokploy applied the request, and its answer was lost. */
export const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The request was lost before Dokploy saw it. */
export const lostBefore: Intercept = () => lost;

export const databaseTest = <ROut, RIn>(
  engine: Engine,
  resource: Parameters<typeof Provider.collection>[0][number],
  provider: Layer.Layer<ROut, never, RIn>,
) => {
  const fake = fakeDatabase(engine);
  const { test } = Test.make({
    providers: Layer.effect(Providers, Provider.collection([resource])).pipe(
      Layer.provide(provider),
      Layer.provideMerge(Target.layer),
      Layer.provideMerge(fake.layer),
    ) as never,
  });

  /** The state row of `Db`. */
  const recorded = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const state = yield* yield* State.State;
      return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Db" })) as unknown as
        | { readonly status: string; readonly attr: Record<string, unknown> }
        | undefined;
    });

  /** Answer the next request to `procedure` that `when` accepts with `answer`. */
  const once = (
    procedure: string,
    answer: Intercept,
    when: (body: any) => boolean = () => true,
  ) => {
    fake.intercepts[procedure] = (body, url, real) => {
      if (!when(body)) return real();
      delete fake.intercepts[procedure];
      return answer(body, url, real);
    };
  };

  const serviceOf = (row: { readonly appName: string }) => fake.services.get(row.appName)!.inspect;

  const ownerOf = (stack: ScratchStack) => ({
    stack: stack.name,
    stage: stack.stage,
    logicalId: "Db",
  });

  return { fake, test, recorded, once, serviceOf, ownerOf };
};
