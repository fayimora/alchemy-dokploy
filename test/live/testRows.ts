import type { AiRow } from "../../src/api/ai.ts";
import type { DnsProviderRow } from "../../src/api/dnsProvider.ts";
import type { GitProviderRow } from "../../src/api/gitProvider.ts";
import type { NotificationDetail } from "../../src/api/notification.ts";
import type { OrganizationOfUser } from "../../src/api/organization.ts";
import type { RegistryRow } from "../../src/api/registry.ts";
import type { SshKeyRow } from "../../src/api/sshKey.ts";
import type { AgentTarget, TelemetryRow } from "../../src/api/telemetryProvider.ts";
import type { ApiKeyRow, Scope } from "../../src/api/user.ts";
import type { VaultProviderRow } from "../../src/api/vaultProvider.ts";
import { covers, type ServedRow } from "../../src/internal/CertificateChain.ts";
import type { ServedHost } from "../../src/internal/CertificateCoverage.ts";
import { liveSettings } from "../../src/internal/NotificationChannels.ts";
import { decodeMarker } from "../../src/internal/ProjectMarker.ts";
import {
  gitConnectionUsers,
  registryUsers,
  sshKeyUsers,
  type Inventory,
} from "../../src/internal/References.ts";
import { OWNER_KEY } from "../../src/TelemetryProvider.ts";
import { typedIdOf } from "./gitConnectionLeftovers.ts";

// Which rows outside projects the shared leftover sweep removes. A row is a
// test's only when a field it shows starts with `TEST_PREFIX`. The AI, DNS,
// vault and telemetry providers, organizations and API keys of the suite's
// user count too when they hold a create token of their resource, and AI
// and telemetry providers when their marker names a test stack's stage and
// the row's own id. Any other row stays, and so does a row something still
// uses.

/** Every name a test creates starts with this, and cleanup removes only these. */
export const TEST_PREFIX = "alchemy-test-";

export const isTestName = (name: string) => name.startsWith(TEST_PREFIX);

/** The name or value a create gives a row of the AI, telemetry or organization resource. */
const CREATE_TOKEN = "alchemy-create-attempt/v1/";

/** The name a create gives a row of the DNS or vault provider resource. */
const ATTEMPT_TOKEN = "alchemy-attempt-";

/** The name the API key resource gives every key it makes. */
const KEY_NAME = "alchemy-k-";

/** Whether `value` is a `created` marker of a stack on `stage` that names the row `id`. */
const isTestMarker = (value: unknown, id: string, stage: string) => {
  const marker = typeof value === "string" ? decodeMarker(value) : undefined;
  return marker?.origin === "created" && marker.stage === stage && marker.projectId === id;
};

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

/**
 * An AI provider named with a test's prefix, a create token, or the marker
 * of a test stack on `stage`. Nothing uses one.
 */
export const isTestAi = (row: AiRow, stage: string) =>
  isTestName(row.name) ||
  row.name.startsWith(CREATE_TOKEN) ||
  isTestMarker(row.name, row.aiId, stage);

/**
 * A DNS provider named with a test's prefix or a create token. Its marker
 * is a digest of its owner that names no stage, so a row only that names
 * stays. Nothing uses one.
 */
export const isTestDns = (row: DnsProviderRow) =>
  isTestName(row.name) || row.name.startsWith(ATTEMPT_TOKEN);

/**
 * A vault provider named with a test's prefix or a create token. It has no
 * marker. Whether env still refers to it is the reference scan's to say.
 */
export const isTestVault = (row: VaultProviderRow) =>
  isTestName(row.name) || row.name.startsWith(ATTEMPT_TOKEN);

/**
 * A telemetry provider named with a test's prefix, or whose owner key holds
 * a create token or the marker of a test stack on `stage`, that no agent
 * target is bound to.
 */
export const isTestTelemetry = (
  row: TelemetryRow,
  targets: ReadonlyArray<AgentTarget>,
  stage: string,
) => {
  const owner = row.extraConfig?.[OWNER_KEY];
  const attributed =
    isTestName(row.name) ||
    (typeof owner === "string" && owner.startsWith(CREATE_TOKEN)) ||
    isTestMarker(owner, row.telemetryProviderId, stage);
  return (
    attributed &&
    !targets.some((target) => target.telemetryProviderIds.includes(row.telemetryProviderId))
  );
};

/**
 * An organization the suite's user owns, named with a test's prefix or a
 * create token, other than the one the suite's key acts in.
 */
export const isTestOrganization = (row: OrganizationOfUser, suite: Scope) =>
  row.ownerId === suite.userId &&
  row.id !== suite.organizationId &&
  (isTestName(row.name) || row.name.startsWith(CREATE_TOKEN));

/**
 * The ids of the suite user's keys made no later than `recordedAt`, when
 * the bootstrap wrote the target record right after minting the suite's
 * key. No read says which key a request was sent with, so these ids are
 * the ones the sweep keeps whatever their names.
 */
export const suiteKeyIds = (keys: ReadonlyArray<ApiKeyRow>, recordedAt: string) =>
  new Set(
    keys.filter((key) => Date.parse(key.createdAt) <= Date.parse(recordedAt)).map((key) => key.id),
  );

/**
 * A key of the suite's user named with a test's prefix or as the API key
 * resource names its keys, whose id is not one of `suiteKeys`. None is
 * when `suiteKeys` is empty, since then the suite's key is not known.
 */
export const isTestApiKey = (key: ApiKeyRow, suiteKeys: ReadonlySet<string>) =>
  suiteKeys.size > 0 &&
  (isTestName(key.name) || key.name.startsWith(KEY_NAME)) &&
  !suiteKeys.has(key.id);
