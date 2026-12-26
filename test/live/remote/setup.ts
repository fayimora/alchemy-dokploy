import { SUPPORTED_DOKPLOY_VERSION } from "../../../src/internal/Target.ts";
import { assertRemoteWitness, readRemoteRecord, TestTargetRefused } from "../../guard.ts";

/**
 * Runs once before any remote test file. It refuses the run unless the panel
 * passes the live guard, the remote test server is the recorded one and its
 * volume listing names the volume witness, and prints the server's age,
 * since it is billed until it is deleted.
 */
export default async function setup(): Promise<void> {
  const remote = await assertRemoteWitness({
    url: process.env.DOKPLOY_URL,
    apiKey: process.env.DOKPLOY_API_KEY,
    expectedVersion: SUPPORTED_DOKPLOY_VERSION,
  });
  const hours = Math.floor((Date.now() - Date.parse(remote.createdAt)) / 3_600_000);
  console.log(
    `The remote test server ${remote.address} was created ${hours} hours ago. ` +
      "It is billed until infra/remote-down.sh deletes it.",
  );
}

// `pnpm test:live:remote` runs this file with Node before Vitest, so that a
// missing or incomplete record fails the run with its own message, even where
// Vitest would stop first for want of a remote test file.
if (import.meta.main) {
  try {
    readRemoteRecord();
  } catch (error) {
    if (!(error instanceof TestTargetRefused)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
