import * as Test from "@alchemy.run/test/Vitest";
import { providers } from "../../src/Providers.ts";

/**
 * The test API for a live file whose tests clean up only what they
 * recorded themselves. Unlike `liveTest`, it sweeps no leftovers before or
 * after the file, so no hook deletes anything, whatever a target check in
 * a test finds. Each `test.provider` gets a scratch stack with fresh
 * in-memory state, which the harness destroys when the test ends: that
 * reaches only what the test deployed.
 */
export const scratchTest = (
  options: { readonly providers?: Test.MakeOptions["providers"] } = {},
) => {
  const { test } = Test.make({ providers: options.providers ?? providers() });
  return { test };
};
