import { Data, Effect } from "effect";

// Cutting the panel's SSH to the remote test server for a test, and putting
// it back whatever happens.

/** Taking the panel's SSH rule off the remote test server failed. It is put back all the same. */
export class SshBlockFailed extends Data.TaggedError("SshBlockFailed")<{
  readonly status: number | undefined;
}> {
  override get message() {
    return `Taking the panel's SSH rule off the remote test server failed (exit status ${this.status ?? "unknown"}). The rule was put back.`;
  }
}

/** Putting the panel's SSH rule back on the remote test server failed. */
export class SshRestoreFailed extends Data.TaggedError("SshRestoreFailed")<{
  readonly status: number | undefined;
}> {
  override get message() {
    return `Putting the panel's SSH rule back on the remote test server failed (exit status ${this.status ?? "unknown"}), so the panel may still be cut off from it. Run infra/remote-block.sh restore and check the server's firewall.`;
  }
}

const statusOf = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "status" in error &&
  typeof error.status === "number"
    ? error.status
    : undefined;

/**
 * Run `use` while the panel cannot reach the remote test server over SSH.
 * `step` runs the firewall script with `block` or `restore` and throws when
 * it exits nonzero. The restore is in place before `block` is called, since
 * a block can change the firewall and then fail its own check. A failed
 * restore fails with {@link SshRestoreFailed}, next to whatever `use` did.
 */
export const whileSshBlocked = <A, E, R>(
  step: (action: "block" | "restore") => void,
  use: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.void,
    () =>
      Effect.andThen(
        Effect.try({
          try: () => step("block"),
          catch: (error) => new SshBlockFailed({ status: statusOf(error) }),
        }),
        use,
      ),
    () =>
      Effect.try({
        try: () => step("restore"),
        catch: (error) => new SshRestoreFailed({ status: statusOf(error) }),
      }),
  );
