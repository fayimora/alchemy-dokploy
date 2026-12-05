import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Layer } from "effect";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { Server, ServerProvider } from "../src/Server.ts";
import { SshKey, SshKeyProvider } from "../src/SshKey.ts";
import { fakeServer } from "./fakeServer.ts";
import { TestTargetRefused } from "./guard.ts";
import { scratchTest } from "./live/scratch.ts";

// The harness of the Server live files, with a fake panel that answers
// and a remote check that refuses: neither a hook nor the scratch stack's
// teardown may send anything, and another run's fixtures stay.

const fake = fakeServer();
fake.addKey("other-run-key");
fake.addServer("other-run-server", { sshKeyId: "other-run-key" });

const layer = Layer.effect(Providers, Provider.collection([SshKey, Server])).pipe(
  Layer.provide(Layer.mergeAll(SshKeyProvider(), ServerProvider())),
  Layer.provideMerge(Target.layer),
  Layer.provideMerge(fake.layer),
);

const { test } = scratchTest({ providers: layer as never });

/** A remote check that refuses, as the remote guard does for a changed server. */
const refusingRemote = Effect.fail(new TestTargetRefused({ message: "The remote changed." }));

describe("The scratch harness of the Server live files", () => {
  test.provider("runs a test whose remote check refuses", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(refusingRemote);
      expect(error._tag).toBe("TestTargetRefused");
    }),
  );

  it("sent nothing before, during or after that test", () => {
    expect(fake.sent).toEqual([]);
    expect([...fake.keys.keys()]).toEqual(["other-run-key"]);
    expect([...fake.servers.keys()]).toEqual(["other-run-server"]);
  });
});
