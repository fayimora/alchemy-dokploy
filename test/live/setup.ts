import { SUPPORTED_DOKPLOY_VERSION } from "../../src/internal/Target.ts";
import { assertTestTarget } from "../guard.ts";

/**
 * Runs once before any live test file. The provider reads `DOKPLOY_URL` and
 * `DOKPLOY_API_KEY` from the environment when both are set, which the guard
 * requires, so this checks the same values the provider will use. Each live
 * file checks the credentials the provider resolved again before it changes
 * anything (`test/live/helpers.ts`).
 */
export default async function setup(): Promise<void> {
  await assertTestTarget({
    url: process.env.DOKPLOY_URL,
    apiKey: process.env.DOKPLOY_API_KEY,
    expectedVersion: SUPPORTED_DOKPLOY_VERSION,
  });
}
