import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { whileSshBlocked } from "./live/remote/sshBlock.ts";

// The step of a remote live test that cuts the panel's SSH to the remote
// test server, with a stub in place of the firewall script.

/** A firewall whose script records each call and fails as `fails` says. */
const firewall = (fails: { readonly block?: boolean; readonly restore?: boolean } = {}) => {
  const state = { blocked: false, calls: [] as Array<string> };
  const step = (action: "block" | "restore") => {
    state.calls.push(action);
    // The script changes the firewall before it checks the result.
    state.blocked = action === "block";
    if (fails[action] === true) throw Object.assign(new Error("exit 1"), { status: 1 });
  };
  return { state, step };
};

describe("cutting the panel's SSH to the remote test server", () => {
  it.effect("blocks, runs the test, and restores", () =>
    Effect.gen(function* () {
      const { state, step } = firewall();
      const seen = yield* whileSshBlocked(
        step,
        Effect.sync(() => state.blocked),
      );
      expect(seen).toBe(true);
      expect(state).toEqual({ blocked: false, calls: ["block", "restore"] });
    }),
  );

  it.effect("restores after a block that changed the firewall and then failed", () =>
    Effect.gen(function* () {
      const { state, step } = firewall({ block: true });
      const error = yield* Effect.flip(whileSshBlocked(step, Effect.void));
      expect(error).toMatchObject({ _tag: "SshBlockFailed", status: 1 });
      expect(state).toEqual({ blocked: false, calls: ["block", "restore"] });
    }),
  );

  it.effect("restores after the test fails, and reports a failed restore on its own", () =>
    Effect.gen(function* () {
      const failed = firewall();
      const exit = yield* Effect.exit(whileSshBlocked(failed.step, Effect.fail("assertion")));
      expect(exit).toEqual(Exit.fail("assertion"));
      expect(failed.state.calls).toEqual(["block", "restore"]);

      const stuck = firewall({ restore: true });
      const error = yield* Effect.flip(whileSshBlocked(stuck.step, Effect.void));
      expect(error).toMatchObject({ _tag: "SshRestoreFailed", status: 1 });
      expect(error.message).toContain("infra/remote-block.sh restore");
    }),
  );
});
