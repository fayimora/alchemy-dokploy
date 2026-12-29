import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as Provider from "alchemy/Provider";
import { Layer } from "effect";
import type { Engine } from "../src/api/database.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fakeDatabase, type Intercept } from "./fakeDatabase.ts";
import { makeTimed, recordedAt } from "./providerHarness.ts";
import { appliedThenLost, lostBefore, onceOn } from "./recordingDokploy.ts";

export { appliedThenLost, lostBefore };

// One database engine's provider driven by the Alchemy engine, against the
// fake Dokploy of `fakeDatabase.ts`. Each deploy waits one poll of the
// waiter, about a second.

/** The 500 Dokploy answers when the connection ends before the procedure does. */
export const connectionEnded: Intercept = () => ({
  status: 500,
  body: { message: "connection ended", code: "INTERNAL_SERVER_ERROR" },
});

export const { timed } = makeTimed();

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
    recordedAt<{ readonly status: string; readonly attr: Record<string, unknown> }>(stack, "Db");

  const once = onceOn(fake.intercepts);

  const serviceOf = (row: { readonly appName: string }) => fake.services.get(row.appName)!.inspect;

  const ownerOf = (stack: ScratchStack) => ({
    stack: stack.name,
    stage: stack.stage,
    logicalId: "Db",
  });

  return { fake, test, recorded, once, serviceOf, ownerOf };
};
