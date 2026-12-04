/**
 * Remove Dokploy's registrations of the remote test server before the VM is
 * deleted. `infra/remote-down.sh` runs it as
 *
 *   node infra/remote-unregister.ts <address> <Dokploy public key file>
 *
 * It checks the panel with the test guard, then finds every server row in the
 * test organization at that address. While any of them still holds an
 * application, Compose project or database row, it lists those rows, removes
 * nothing and exits 1. Otherwise it removes the server rows, and then each SSH
 * key row they used that holds the remote's Dokploy key.
 */
import { readFileSync } from "node:fs";
import * as Data from "effect/Data";
import { type Client, makeClient } from "../probes/lib.ts";
import { assertTestTarget, TestTargetRefused } from "../test/guard.ts";

/** Raised when the registrations cannot be removed. The message holds no secret. */
export class UnregisterRefused extends Data.TaggedError("UnregisterRefused")<{
  readonly message: string;
}> {}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** The type and data of an OpenSSH public key, without its comment. */
const keyData = (line: unknown): string =>
  typeof line === "string" ? line.trim().split(/\s+/).slice(0, 2).join(" ") : "";

export const unregister = async (
  call: Client["call"],
  address: string,
  publicKey: string | undefined,
  say: (line: string) => void,
): Promise<void> => {
  // Bodies are never printed: an SSH key row holds its private key.
  const read = async (
    method: "GET" | "POST",
    operation: string,
    input: Record<string, unknown>,
  ) => {
    const answer = await call(method, operation, input);
    if (answer.status !== 200) {
      throw new UnregisterRefused({ message: `${operation} answered ${answer.status}.` });
    }
    return answer.body;
  };

  const servers = list(await read("GET", "server.all", {}))
    .filter((row) => field(row, "ipAddress") === address)
    .map((row) => ({ serverId: String(field(row, "serverId")), sshKeyId: field(row, "sshKeyId") }));
  if (servers.length === 0) {
    say(`No Dokploy server is registered at ${address}.`);
    return;
  }

  const held: Array<string> = [];
  for (const { serverId } of servers) {
    for (const row of list(await read("GET", "server.getServices", { serverId }))) {
      held.push(
        `Dokploy server ${serverId} still holds ${String(field(row, "type"))} ` +
          `${String(field(row, "name"))} (${String(field(row, "id"))}).`,
      );
    }
  }
  if (held.length > 0) {
    for (const line of held) say(line);
    throw new UnregisterRefused({
      message: `Dokploy still holds workload rows on ${address}. Remove them, then run this again.`,
    });
  }

  for (const { serverId } of servers) {
    await read("POST", "server.remove", { serverId });
    say(`Removed the Dokploy server ${serverId}.`);
  }
  const ours = keyData(publicKey);
  const keyIds = new Set(
    servers.flatMap(({ sshKeyId }) => (typeof sshKeyId === "string" ? [sshKeyId] : [])),
  );
  for (const sshKeyId of keyIds) {
    const key = await read("GET", "sshKey.one", { sshKeyId });
    if (ours !== "" && keyData(field(key, "publicKey")) === ours) {
      await read("POST", "sshKey.remove", { sshKeyId });
      say(`Removed the SSH key ${sshKeyId}.`);
    } else {
      say(`Kept the SSH key ${sshKeyId}: it is not the remote server's Dokploy key.`);
    }
  }
};

const main = async ([address, publicKeyPath]: ReadonlyArray<string | undefined>) => {
  if (address === undefined || publicKeyPath === undefined) {
    throw new UnregisterRefused({
      message: "usage: node infra/remote-unregister.ts <address> <Dokploy public key file>",
    });
  }
  const apiKey = process.env.DOKPLOY_API_KEY;
  const target = await assertTestTarget({ url: process.env.DOKPLOY_URL, apiKey });
  let publicKey: string | undefined;
  try {
    publicKey = readFileSync(publicKeyPath, "utf8");
  } catch {
    publicKey = undefined;
  }
  await unregister(makeClient(target.origin, apiKey ?? "").call, address, publicKey, console.log);
};

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    const known = error instanceof UnregisterRefused || error instanceof TestTargetRefused;
    console.error(
      `remote-unregister: ${known ? error.message : "Dokploy could not be read or written."}`,
    );
    process.exitCode = 1;
  });
}
