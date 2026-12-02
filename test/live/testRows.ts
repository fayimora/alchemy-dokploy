import type { GitProviderRow } from "../../src/api/gitProvider.ts";
import type { NotificationDetail } from "../../src/api/notification.ts";
import type { RegistryRow } from "../../src/api/registry.ts";
import type { SshKeyRow } from "../../src/api/sshKey.ts";
import { covers, type ServedRow } from "../../src/internal/CertificateChain.ts";
import type { ServedHost } from "../../src/internal/CertificateCoverage.ts";
import { liveSettings } from "../../src/internal/NotificationChannels.ts";
import {
  gitConnectionUsers,
  registryUsers,
  sshKeyUsers,
  type Inventory,
} from "../../src/internal/References.ts";
import { typedIdOf } from "./gitConnectionLeftovers.ts";

// Which rows outside projects the shared leftover sweep removes. A row is a
// test's only when a field it shows starts with `TEST_PREFIX`: markers and
// create tokens name no prefix, so a row only they name stays. A row
// something still uses stays too.

/** Every name a test creates starts with this, and cleanup removes only these. */
export const TEST_PREFIX = "alchemy-test-";

export const isTestName = (name: string) => name.startsWith(TEST_PREFIX);

/** Whether `value` is a URL whose host starts with {@link TEST_PREFIX}. */
const isTestUrl = (value: unknown) => {
  if (typeof value !== "string") return false;
  try {
    return isTestName(new URL(value).hostname);
  } catch {
    return false;
  }
};

/** A registry with a test's name that no application pushes to, builds with or rolls back from. */
export const isTestRegistry = (row: RegistryRow, inventory: Inventory) =>
  isTestName(row.registryName) && registryUsers(inventory, row.registryId).length === 0;

/** A key with a test's name that no service clones with and no server connects with. */
export const isTestKey = (key: SshKeyRow, inventory: Inventory) =>
  isTestName(key.name) && sshKeyUsers(inventory, key.sshKeyId).length === 0;

/**
 * A certificate with a test's name, or whose leaf names only test hosts,
 * that covers no host Traefik routes.
 */
export const isTestCertificate = (row: ServedRow, hosts: ReadonlyArray<ServedHost>) => {
  const names = row.leaf?.names ?? [];
  const attributed = isTestName(row.name) || (names.length > 0 && names.every(isTestName));
  return attributed && !hosts.some(({ host }) => covers(names, host));
};

/** A notification with a test's name, or a server URL on a test host. Nothing uses one. */
export const isTestNotification = (live: NotificationDetail) =>
  isTestName(live.name) || Object.values(liveSettings(live) ?? {}).some(isTestUrl);

/**
 * A connection with a test's name, a Gitea or GitLab URL on a test host,
 * or a test's Bitbucket username, read from `bitbucket.one`, that no
 * service uses.
 */
export const isTestConnection = (
  row: GitProviderRow,
  inventory: Inventory,
  bitbucketUsername: string | null,
) => {
  const typedId = typedIdOf(row);
  if (
    typedId === undefined ||
    gitConnectionUsers(inventory, row.providerType, typedId).length > 0
  ) {
    return false;
  }
  return (
    isTestName(row.name) ||
    isTestUrl(row.gitea?.giteaUrl) ||
    isTestUrl(row.gitlab?.gitlabUrl) ||
    (bitbucketUsername !== null && isTestName(bitbucketUsername))
  );
};
