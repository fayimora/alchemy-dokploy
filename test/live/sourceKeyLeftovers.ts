import type { SshKeyRow } from "../../src/api/sshKey.ts";
import { sshKeyUsers, type Inventory } from "../../src/internal/References.ts";

/**
 * The SSH keys the live sources test removes once its stack's destroy is
 * done: each one `recorded` holds, by id, while its description still
 * holds the marker recorded and nothing in `inventory` uses it, as a
 * destroy would check. Removing a key nulls it on every service that
 * clones with it.
 */
export const leftoverKeys = (
  keys: ReadonlyArray<SshKeyRow>,
  recorded: ReadonlyMap<string, string>,
  inventory: Inventory,
): ReadonlyArray<SshKeyRow> =>
  keys.filter(
    (key) =>
      recorded.get(key.sshKeyId) === key.description &&
      sshKeyUsers(inventory, key.sshKeyId).length === 0,
  );
