/**
 * Probe Dokploy's organizations, members, invitations and API keys. Writes
 * fixtures under `probes/fixtures/org-a/<part>/` and the organization part of
 * `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:org-a`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. Everything it creates is named `alchemy-test-org-a-*`:
 * organizations, users (`alchemy-test-org-a-*@example.com` with `canary-`
 * passwords), API keys, invitations and notification channels.
 *
 * Each part runs on its own: pass part names (`organization`, `members`,
 * `invitations`, `api-keys`) to run only those. A part saves its findings in
 * `notes.json` beside its fixtures, and every run rebuilds this script's part
 * of `RESULTS.md` from the notes of all parts.
 *
 * The suite's own user, membership and API keys and the recorded organization
 * are read first, and every write that names one of them is refused before it
 * is sent. The one exception is the organization a new API key is bound to, in
 * `user.createApiKey`. Probe users sign in with their own made-up password to
 * get a session cookie; the suite user's session is never used. Session
 * cookies, API keys and invitation ids (an invitation's id is its token) are
 * replaced with placeholders in every fixture.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assertTestTarget } from "../test/guard.ts";
import {
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  ORG_A_HEADING,
  PROBES_DIR,
  RESULTS_PATH,
  asArray,
  collectSecrets,
  field,
  joinResults,
  makeCanary,
  makeClient,
  readResults,
  registerSecret,
  safeText,
  scanForSecrets,
  stringField,
  writeFixture,
  writeSafe,
} from "./lib.ts";

type Verdict = "confirmed" | "refuted" | "partly";

interface Row {
  readonly id: string;
  readonly claim: string;
  readonly verdict: Verdict;
  readonly evidence: string;
}

interface Item {
  readonly topic: string;
  readonly evidence: string;
}

interface Notes {
  readonly part: Part;
  readonly date: string;
  readonly version: string;
  readonly rows: ReadonlyArray<Row>;
  readonly sections: ReadonlyArray<{ readonly name: string; readonly items: ReadonlyArray<Item> }>;
  /** Every tRPC operation the part called, for the comparison with the SDK. */
  readonly operations: ReadonlyArray<string>;
  /** Every Better Auth path under `/api/auth` the part called. */
  readonly authPaths: ReadonlyArray<string>;
  /** Where the SDK's request types and the live answers disagree. */
  readonly sdk: ReadonlyArray<string>;
  readonly cleanup: string;
}

const PARTS = ["organization", "members", "invitations", "api-keys"] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-org-a-";
/** Rows any probe script makes; the clean-up check counts all of them. */
const ANY_PREFIX = "alchemy-test-";
const DIR = join(FIXTURES_DIR, "org-a");
const MISSING_ID = `${PREFIX}missing-id`;
const NO_SUCH_ROLE = `${PREFIX}no-such-role`;
const DAY_SECONDS = 86_400;

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
const client = makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? "");
const SUITE_ORG = record.organizationId;

// ---------------------------------------------------------------------------
// Who sends a call, and what it may not touch.

/** The sender of a call: the suite key, another API key, or a probe user's session cookie. */
interface As {
  readonly label: string;
  readonly apiKey?: string;
  readonly cookie?: string;
}

const SUITE: As = { label: "the suite key" };

interface Protected {
  readonly userId: string;
  readonly memberId: string;
  readonly keyIds: ReadonlyArray<string>;
}

let suite: Protected | undefined;

/** Writes the suite key never sends: each changes the suite user's own membership or account. */
const SUITE_REFUSED = new Set([
  "organization.setDefault",
  "user.update",
  "user.revokeSession",
  "user.toggleTemplateBookmark",
  "user.requestAccountDeletionCode",
  "user.deleteAccount",
]);

const readSuite = async (): Promise<Protected> => {
  const me = await client.call("GET", "user.get");
  if (me.status !== 200 || field(me.body, "organizationId") !== SUITE_ORG) {
    throw new Error("user.get did not answer for the recorded organization.");
  }
  return {
    userId: stringField(me.body, "userId"),
    memberId: stringField(me.body, "id"),
    keyIds: asArray(field(me.body, "user", "apiKeys")).map((key) => stringField(key, "id")),
  };
};

/** Refuse a write that names the suite's user, organization, membership or API keys. */
const guardWrite = (operation: string, input: Record<string, unknown>, as: As): void => {
  if (suite === undefined) throw new Error("the suite's ids were not read before a write.");
  if (as === SUITE && SUITE_REFUSED.has(operation)) {
    throw new Error(
      `refusing ${operation} with the suite key: it writes the suite user's own membership or account.`,
    );
  }
  // A new key bound to the suite's organization is the one write allowed to name it.
  const { metadata: _metadata, ...rest } = input;
  const text = JSON.stringify(operation === "user.createApiKey" ? rest : input);
  for (const id of [suite.userId, suite.memberId, SUITE_ORG, ...suite.keyIds]) {
    if (text.includes(id)) {
      throw new Error(
        `refusing ${operation}: its input names the suite's own user, organization, membership or API key.`,
      );
    }
  }
};

// ---------------------------------------------------------------------------
// Calls, fixtures and notes.

/** Every tRPC operation this part called. */
const called = new Set<string>();
/** Every Better Auth path this part called. */
const authPaths = new Set<string>();

/** Values replaced in every fixture, with what replaces them. */
const placeholders = new Map<string, string>();

/** Replace `value` with `placeholder` in fixtures; unless `loose`, refuse any file that still holds it. */
const hide = (value: string, placeholder: string, loose = false): void => {
  if (value === "") return;
  placeholders.set(value, placeholder);
  if (!loose) registerSecret(value);
};

const redact = (value: unknown): unknown => {
  if (typeof value === "string") {
    let text = value;
    const longestFirst = [...placeholders].toSorted(
      (left, right) => right[0].length - left[0].length,
    );
    for (const [secret, placeholder] of longestFirst) text = text.replaceAll(secret, placeholder);
    return text;
  }
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
  }
  return value;
};

/** A request sent with `fetch` itself: for session cookies, Better Auth and calls with no credential. */
const raw = async (
  method: Method,
  path: string,
  operation: string,
  input: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ exchange: Exchange; cookies: ReadonlyArray<string> }> => {
  const query =
    method === "GET"
      ? new URLSearchParams(
          Object.entries(input).map(([name, value]) => [name, String(value)]),
        ).toString()
      : "";
  // Better Auth refuses a cookie request without an Origin; the instance's own origin is trusted.
  const response = await fetch(`${record.origin}${path}${query === "" ? "" : `?${query}`}`, {
    method,
    headers: {
      accept: "application/json",
      origin: record.origin,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: method === "POST" ? JSON.stringify(input) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  let body: unknown;
  if (text !== "") {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = undefined;
    }
  }
  collectSecrets(body);
  return {
    exchange: {
      operation,
      method,
      path,
      request: input,
      status: response.status,
      contentType: response.headers.get("content-type"),
      bodyBytes: bytes.byteLength,
      emptyBody: bytes.byteLength === 0,
      body,
    },
    cookies: response.headers.getSetCookie(),
  };
};

const credentials = (as: As): Record<string, string> =>
  as.cookie !== undefined
    ? { cookie: as.cookie }
    : as.apiKey !== undefined
      ? { "x-api-key": as.apiKey }
      : {};

const call = async (
  method: Method,
  operation: string,
  input: Record<string, unknown> = {},
  as: As = SUITE,
): Promise<Exchange> => {
  if (method === "POST") guardWrite(operation, input, as);
  called.add(operation);
  if (as.cookie !== undefined) {
    return (await raw(method, `/api/${operation}`, operation, input, credentials(as))).exchange;
  }
  return client.call(
    method,
    operation,
    input,
    as.apiKey === undefined ? {} : { apiKey: as.apiKey },
  );
};

/** A GET under `/api` with no credential at all. */
const anonymousCall = async (
  operation: string,
  input: Record<string, unknown>,
): Promise<Exchange> => {
  called.add(operation);
  return (await raw("GET", `/api/${operation}`, operation, input, {})).exchange;
};

/**
 * A query on Dokploy's own tRPC endpoint, the one its pages use, with no
 * credential. Input and answer are wrapped by superjson in `json`.
 */
const trpcAnonymous = async (
  operation: string,
  input: Record<string, unknown>,
): Promise<Exchange> => {
  called.add(operation);
  const query = new URLSearchParams({ input: JSON.stringify({ json: input }) }).toString();
  const { exchange } = await raw(
    "GET",
    `/api/trpc/${operation}?${query}`,
    `trpc.${operation}`,
    {},
    {},
  );
  // The query holds the input; record it as the request so it is redacted like any other.
  return { ...exchange, path: `/api/trpc/${operation}`, request: input };
};

/** A Better Auth endpoint under `/api/auth`, such as `/organization/remove-member`. */
const authCall = async (
  method: Method,
  path: string,
  input: Record<string, unknown>,
  as: As,
): Promise<Exchange> => {
  const operation = `auth${path.replaceAll("/", ".")}`;
  if (method === "POST") guardWrite(operation, input, as);
  authPaths.add(path);
  return (await raw(method, `/api/auth${path}`, operation, input, credentials(as))).exchange;
};

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${printable(message.split("\n")[0] ?? "")}` : ""}.`,
    );
  }
  return exchange;
};

let currentPart: Part = "organization";
const fixture = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  writeFixture(
    {
      ...exchange,
      request: redact(exchange.request) as Record<string, unknown>,
      body: redact(exchange.body),
    },
    keep,
    variant,
    join(DIR, currentPart),
  );
  return `${currentPart}/${exchange.operation}${variant === undefined ? "" : `.${variant}`}.json`;
};
/** The same exchange with another body, for lists filtered to what this run made. */
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
/** A list answer reduced to the rows whose `get` value starts with `prefix`. */
const ours = (
  exchange: Exchange,
  get: (item: unknown) => unknown,
  prefix: string = PREFIX,
): Exchange =>
  withBody(
    exchange,
    asArray(exchange.body).filter((item) => String(get(item)).startsWith(prefix)),
  );

let rows: Array<Row> = [];
let sections = new Map<string, Array<Item>>();
let sdkNotes: Array<string> = [];
const note = (section: string, topic: string, evidence: string): void => {
  const items = sections.get(section) ?? [];
  items.push({ topic, evidence });
  sections.set(section, items);
};

const fx = (name: string): string => `\`${name}\``;
const code = (value: unknown): string =>
  value === undefined
    ? "(absent)"
    : `\`${typeof value === "string" && value !== "" ? value : JSON.stringify(value)}\``;
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const suffix = (): string => randomBytes(4).toString("hex");
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);
const printable = (text: string): string => {
  try {
    return safeText(String(redact(text)), "the console");
  } catch {
    return "(withheld: the text holds a secret)";
  }
};
const firstLine = (value: unknown): string =>
  typeof value === "string" ? (value.split("\n")[0] ?? "").slice(0, 240) : String(value);
/** What a call answered, in a few words; secrets in a message are replaced. */
const answer = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (exchange.status !== 200 && typeof message === "string") {
    return `${exchange.status} ${code(printable(firstLine(message)))}`;
  }
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (exchange.body === undefined) return `${exchange.status} with a body that is not JSON`;
  if (typeof exchange.body === "object" && exchange.body !== null) {
    return `${exchange.status} with ${Array.isArray(exchange.body) ? `an array of ${exchange.body.length}` : "an object"}`;
  }
  if (typeof exchange.body === "string") return `${exchange.status} with a string`;
  return `${exchange.status} with ${code(exchange.body)}`;
};
/** Whether a body holds a value anywhere; an empty body holds nothing. */
const holds = (body: unknown, value: string | undefined): boolean =>
  body !== undefined && value !== undefined && JSON.stringify(body).includes(value);
const keysOf = (value: unknown): string =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.keys(value)
        .map((key) => `\`${key}\``)
        .join(", ")
    : "none";
const list = (items: ReadonlyArray<string>): string =>
  items.length === 0 ? "none" : items.join(", ");
const failedFields = (exchange: Exchange): string => {
  const errors = field(exchange.body, "data", "zodError", "fieldErrors");
  return typeof errors === "object" && errors !== null ? keysOf(errors) : "none";
};
const yesNo = (value: boolean): string => (value ? "yes" : "no");
const findBy = (items: unknown, name: string, value: unknown): unknown =>
  asArray(items).find((item) => field(item, name) === value);
const refused = (exchange: Exchange): boolean => exchange.status >= 400;

/** Time a call. */
const timed = async (
  work: () => Promise<Exchange>,
): Promise<{ exchange: Exchange; ms: number }> => {
  const started = Date.now();
  const exchange = await work();
  return { exchange, ms: Date.now() - started };
};

const VALIDATION_KEEP = [...ERROR_KEEP, "$.data.zodError.fieldErrors"] as const;
const ERROR_PATHS: ReadonlyArray<string> = ERROR_KEEP;
/** The same paths for every element of a list, without the error paths. */
const each = (keep: ReadonlyArray<string>): ReadonlyArray<string> =>
  keep.filter((path) => !ERROR_PATHS.includes(path)).map((path) => path.replace(/^\$/, "$[]"));

const ORG_KEEP = [
  "$.id",
  "$.name",
  "$.slug",
  "$.logo",
  "$.createdAt",
  "$.metadata",
  "$.defaultRole",
  "$.ownerId",
  ...ERROR_KEEP,
];
const ORG_LIST_KEEP = [
  "$[].id",
  "$[].name",
  "$[].ownerId",
  "$[].defaultRole",
  "$[].members[].id",
  "$[].members[].userId",
  "$[].members[].role",
  "$[].members[].isDefault",
];
const MEMBER_KEEP = [
  "$.id",
  "$.organizationId",
  "$.userId",
  "$.role",
  "$.isDefault",
  "$.canCreateProjects",
  "$.canDeleteProjects",
  "$.canAccessToAPI",
  "$.accessedProjects",
  "$.accessedServers",
  "$.accessedGitProviders",
  "$.user.id",
  "$.user.email",
  "$.user.emailVerified",
  "$.user.isRegistered",
  ...ERROR_KEEP,
];
/** `user.get`; the suite user's email is never kept. */
const USER_GET_KEEP = [
  "$.id",
  "$.organizationId",
  "$.userId",
  "$.role",
  "$.isDefault",
  "$.canAccessToAPI",
  "$.user.apiKeys[].name",
  "$.user.apiKeys[].prefix",
  "$.user.apiKeys[].enabled",
  "$.user.apiKeys[].expiresAt",
  ...ERROR_KEEP,
];
/** An API key row; the key itself and its first characters (`start`) are never kept. */
const KEY_KEEP = [
  "$.id",
  "$.name",
  "$.prefix",
  "$.enabled",
  "$.expiresAt",
  "$.createdAt",
  "$.referenceId",
  "$.userId",
  "$.rateLimitEnabled",
  "$.rateLimitTimeWindow",
  "$.rateLimitMax",
  "$.requestCount",
  "$.remaining",
  "$.refillAmount",
  "$.refillInterval",
  "$.lastRequest",
  "$.metadata",
  "$.permissions",
  ...ERROR_KEEP,
];
const INVITATION_KEEP = [
  "$.id",
  "$.organizationId",
  "$.email",
  "$.role",
  "$.status",
  "$.expiresAt",
  "$.createdAt",
  "$.inviterId",
  "$.teamId",
  ...ERROR_KEEP,
];

// ---------------------------------------------------------------------------
// Probe users, sessions, keys and the rows the parts make.

interface ProbeUser {
  readonly userId: string;
  readonly email: string;
  readonly password: string;
  readonly created: Exchange;
}

/** Users this run made in the suite's organization; removing one also removes its keys. */
const trackedUsers = new Set<string>();
/** Organizations this run made with a key of the suite user. */
const trackedOrgs = new Set<string>();
/** Keys this run made for the suite user. */
const trackedSuiteKeys = new Set<string>();
/** Invitations this run made in the suite's organization. */
const trackedInvitations = new Set<string>();
/** Notification channels this run made in the suite's organization. */
const trackedNotifications = new Set<string>();

const newEmail = (label: string): string => `${PREFIX}${label}-${suffix()}@example.com`;
/** A made-up password that meets Dokploy's rule: lower and upper case, a digit and a symbol. */
const newPassword = (): string => `${makeCanary()}A1`;

/** Track a user a create answered, even one the probe expected to be refused. */
const trackCreated = (exchange: Exchange): void => {
  const userId = field(exchange.body, "userId");
  if (exchange.status === 200 && typeof userId === "string") trackedUsers.add(userId);
};

const createUser = async (role: string, label: string): Promise<ProbeUser> => {
  const email = newEmail(label);
  const password = newPassword();
  const created = await call("POST", "user.createUserWithCredentials", { email, password, role });
  trackCreated(created);
  return { userId: stringField(ok(created).body, "userId"), email, password, created };
};

const removeUser = async (userId: string): Promise<Exchange> => {
  const removed = await call("POST", "user.remove", { userId });
  if (removed.status === 200) trackedUsers.delete(userId);
  return removed;
};

/** The member row of a user in the organization `as` is bound to. */
const memberRow = async (userId: string, as: As = SUITE): Promise<unknown> =>
  findBy(ok(await call("GET", "user.all", {}, as)).body, "userId", userId);

/**
 * Sign a probe user in through Better Auth and keep its session cookie. The
 * sign-in endpoint allows a few attempts per ten seconds, so a 429 waits.
 */
const signIn = async (user: ProbeUser): Promise<{ exchange: Exchange; as?: As }> => {
  for (let attempt = 0; ; attempt++) {
    authPaths.add("/sign-in/email");
    const { exchange, cookies } = await raw(
      "POST",
      "/api/auth/sign-in/email",
      "auth.sign-in.email",
      { email: user.email, password: user.password },
      {},
    );
    if (exchange.status === 429 && attempt < 3) {
      await sleep(11_000);
      continue;
    }
    const token = field(exchange.body, "token");
    if (typeof token === "string") hide(token, "<session token>");
    const pairs = cookies.map((cookie) => cookie.split(";")[0] ?? "").filter((pair) => pair !== "");
    for (const pair of pairs) hide(pair.slice(pair.indexOf("=") + 1), "<session cookie>");
    if (exchange.status !== 200 || pairs.length === 0) return { exchange };
    return { exchange, as: { label: user.email, cookie: pairs.join("; ") } };
  }
};

interface Minted {
  readonly exchange: Exchange;
  readonly id?: string;
  readonly key?: string;
  readonly as?: As;
}

/** `user.createApiKey` for the sender's own user, bound to `organizationId`. */
const mintKey = async (
  as: As,
  organizationId: string,
  name: string,
  // Better Auth's default limit stops a key after 5 calls a day (Q8), so probe keys turn it off.
  extra: Record<string, unknown> = { rateLimitEnabled: false },
): Promise<Minted> => {
  const exchange = await call(
    "POST",
    "user.createApiKey",
    { name, metadata: { organizationId }, ...extra },
    as,
  );
  const key = field(exchange.body, "key");
  const id = field(exchange.body, "id");
  if (typeof key === "string") hide(key, "<api key>");
  const start = field(exchange.body, "start");
  // The key's first characters: not a secret on its own, kept out all the same.
  if (typeof start === "string") hide(start, "<key start>", true);
  if (exchange.status !== 200 || typeof key !== "string" || typeof id !== "string") {
    return { exchange };
  }
  if (suiteKeyMinted(as)) trackedSuiteKeys.add(id);
  return { exchange, id, key, as: { label: name, apiKey: key } };
};

/** Keys minted with the suite key or with another key of the suite user belong to the suite user. */
const suiteSenders = new Set<As>([SUITE]);
const suiteKeyMinted = (as: As): boolean => suiteSenders.has(as);
const asSuiteUser = (minted: Minted): Minted => {
  if (minted.as !== undefined) suiteSenders.add(minted.as);
  return minted;
};

const required = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing.`);
  return value;
};

const EVENTS = {
  appDeploy: false,
  appBuildError: false,
  databaseBackup: false,
  volumeBackup: false,
  dokployRestart: false,
  dokployBackup: false,
  dockerCleanup: false,
  serverThreshold: false,
};
/** An ntfy channel on a reserved name: nothing is ever sent to it. */
const ntfyChannel = (): Record<string, unknown> => ({
  serverUrl: "https://ntfy.alchemy-test-org-a.invalid",
  topic: "alchemy-test",
  accessToken: makeCanary(),
  priority: 3,
});

const createNotification = async (
  operation: "notification.createEmail" | "notification.createNtfy",
  channel: Record<string, unknown>,
  as: As = SUITE,
): Promise<{ exchange: Exchange; id?: string }> => {
  const name = `${PREFIX}${operation === "notification.createEmail" ? "email" : "ntfy"}-${suffix()}`;
  const exchange = ok(await call("POST", operation, { name, ...EVENTS, ...channel }, as));
  const id = field(
    findBy(ok(await call("GET", "notification.all", {}, as)).body, "name", name),
    "notificationId",
  );
  if (typeof id !== "string") return { exchange };
  if (as === SUITE) trackedNotifications.add(id);
  return { exchange, id };
};

const createProject = async (as: As, label: string): Promise<string> => {
  const project = ok(
    await call(
      "POST",
      "project.create",
      { name: `${PREFIX}${label}`, description: "org-a probes" },
      as,
    ),
  );
  return stringField(project.body, "project", "projectId");
};

const invite = async (email: string, role: string, as: As = SUITE): Promise<Exchange> => {
  const exchange = await call("POST", "organization.inviteMember", { email, role }, as);
  const id = field(exchange.body, "id");
  if (typeof id === "string") {
    hide(id, "<invitation id>");
    if (as === SUITE && exchange.status === 200) trackedInvitations.add(id);
  }
  return exchange;
};

// ---------------------------------------------------------------------------
// Clean-up.

const email = (item: unknown): unknown => field(item, "user", "email") ?? field(item, "email");
const named = (item: unknown): unknown => field(item, "name");

/**
 * Remove what this script made, with the suite key: users first (their keys
 * and the organizations they own go with them), then invitations,
 * notifications, organizations and the suite user's extra keys.
 */
const sweep = async (): Promise<Record<string, number>> => {
  const removed = { users: 0, invitations: 0, notifications: 0, organizations: 0, keys: 0 };
  const members = await call("GET", "user.all");
  for (const item of asArray(members.body)) {
    const userId = field(item, "userId");
    if (String(email(item)).startsWith(PREFIX) && typeof userId === "string") {
      if ((await removeUser(userId)).status === 200) removed.users++;
    }
  }
  const invitations = await call("GET", "organization.allInvitations");
  for (const item of asArray(invitations.body)) {
    const invitationId = field(item, "id");
    if (String(email(item)).startsWith(PREFIX) && typeof invitationId === "string") {
      hide(invitationId, "<invitation id>");
      const result = await call("POST", "organization.removeInvitation", { invitationId });
      if (result.status === 200) {
        trackedInvitations.delete(invitationId);
        removed.invitations++;
      }
    }
  }
  const notifications = await call("GET", "notification.all");
  for (const item of asArray(notifications.body)) {
    const notificationId = field(item, "notificationId");
    if (String(named(item)).startsWith(PREFIX) && typeof notificationId === "string") {
      if ((await call("POST", "notification.remove", { notificationId })).status === 200) {
        trackedNotifications.delete(notificationId);
        removed.notifications++;
      }
    }
  }
  const organizations = await call("GET", "organization.all");
  for (const item of asArray(organizations.body)) {
    const organizationId = field(item, "id");
    if (String(named(item)).startsWith(PREFIX) && typeof organizationId === "string") {
      if ((await call("POST", "organization.delete", { organizationId })).status === 200) {
        trackedOrgs.delete(organizationId);
        removed.organizations++;
      }
    }
  }
  const me = await call("GET", "user.get");
  for (const item of asArray(field(me.body, "user", "apiKeys"))) {
    const apiKeyId = field(item, "id");
    if (String(named(item)).startsWith(PREFIX) && typeof apiKeyId === "string") {
      if ((await call("POST", "user.deleteApiKey", { apiKeyId })).status === 200) {
        trackedSuiteKeys.delete(apiKeyId);
        removed.keys++;
      }
    }
  }
  return removed;
};

/**
 * Count `alchemy-test-` rows left in every list this script touches, write
 * them as `*.after-cleanup.json`, and check that the suite key, its
 * organization's marker and its key list are as they were.
 */
const leftovers = async (): Promise<{ counts: Record<string, number>; suiteIntact: boolean }> => {
  const counts: Record<string, number> = {};
  const lists: ReadonlyArray<readonly [string, (item: unknown) => unknown, ReadonlyArray<string>]> =
    [
      ["project.all", named, ["$[].projectId", "$[].name"]],
      ["tag.all", named, ["$[].tagId", "$[].name"]],
      ["organization.all", named, ["$[].id", "$[].name"]],
      ["user.all", email, ["$[].userId", "$[].user.email"]],
      ["organization.allInvitations", email, ["$[].email", "$[].status"]],
      ["notification.all", named, ["$[].notificationId", "$[].name"]],
    ];
  for (const [operation, get, keep] of lists) {
    const exchange = await call("GET", operation);
    const left = ours(exchange, get, ANY_PREFIX);
    fixture(left, keep, "after-cleanup");
    counts[operation] = asArray(left.body).length;
  }
  const me = await call("GET", "user.get");
  const keys = asArray(field(me.body, "user", "apiKeys"));
  fixture(
    withBody(me, {
      user: { apiKeys: keys.filter((item) => String(named(item)).startsWith(ANY_PREFIX)) },
    }),
    ["$.user.apiKeys[].name"],
    "after-cleanup",
  );
  counts["user.get apiKeys"] = keys.filter((item) =>
    String(named(item)).startsWith(ANY_PREFIX),
  ).length;
  const organization = await call("GET", "organization.one", { organizationId: SUITE_ORG });
  const keyIds = keys.map((item) => String(field(item, "id"))).toSorted();
  const suiteIntact =
    me.status === 200 &&
    field(me.body, "organizationId") === SUITE_ORG &&
    field(me.body, "id") === suite?.memberId &&
    field(me.body, "role") === "owner" &&
    field(organization.body, "name") === record.marker &&
    JSON.stringify(keyIds) === JSON.stringify([...(suite?.keyIds ?? [])].toSorted());
  return { counts, suiteIntact };
};

// ---------------------------------------------------------------------------
// Q1, Q2: organizations.

const projectIds = (body: unknown): ReadonlyArray<string> =>
  asArray(body)
    .map((item) => String(field(item, "projectId")))
    .toSorted();
const sameList = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const organizationPart = async (): Promise<void> => {
  const projectsBefore = projectIds(ok(await call("GET", "project.all")).body);

  // Q1: create, and what the creating key sees.
  const empty = await call("POST", "organization.create", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const nameB = `${PREFIX}b-${suffix()}`;
  const logo = "https://example.com/alchemy-test-logo.png";
  const created = await timed(() => call("POST", "organization.create", { name: nameB, logo }));
  const bId = stringField(ok(created.exchange).body, "id");
  trackedOrgs.add(bId);
  const createdFixture = fixture(created.exchange, ORG_KEEP);
  const all = ok(await call("GET", "organization.all"));
  const allFixture = fixture(ours(all, named), ORG_LIST_KEEP);
  const bMembers = asArray(field(findBy(all.body, "id", bId), "members"));
  const one = await call("GET", "organization.one", { organizationId: bId });
  const oneFixture = fixture(one, ORG_KEEP);
  const active = ok(await call("GET", "organization.active"));
  const activeFixture = fixture(active, ["$.id"], "suite-key");
  const me = ok(await call("GET", "user.get"));
  const projectsAfterCreate = projectIds(ok(await call("GET", "project.all")).body);

  // Q1: acting in the new organization takes a key bound to it.
  const keyB = asSuiteUser(await mintKey(SUITE, bId, `${PREFIX}b`));
  const keyBFixture = fixture(keyB.exchange, KEY_KEEP, "other-organization");
  const asB = required(keyB.as, "a key bound to the new organization");
  const keyBMe = await call("GET", "user.get", {}, asB);
  const keyBMeFixture = fixture(keyBMe, USER_GET_KEEP, "key-of-new-organization");
  const keyBActive = await call("GET", "organization.active", {}, asB);
  const keyBProjects = await call("GET", "project.all", {}, asB);
  const projectB = await createProject(asB, `b-project-${suffix()}`);
  const notificationB = await createNotification("notification.createNtfy", ntfyChannel(), asB);
  const invitationB = await invite(newEmail("b-invitee"), "member", asB);
  const invitationBId = field(invitationB.body, "id");
  const suiteProjectB = await call("GET", "project.one", { projectId: projectB });
  const suiteProjectBFixture = fixture(
    suiteProjectB,
    ["$.projectId", "$.name", ...ERROR_KEEP],
    "other-organization",
  );
  const suiteProjects = projectIds(ok(await call("GET", "project.all")).body);
  const suiteInvitations = ok(await call("GET", "organization.allInvitations"));
  const tokenBefore =
    typeof invitationBId === "string"
      ? await call("GET", "user.getUserByToken", { token: invitationBId })
      : undefined;
  const suiteNotificationB =
    notificationB.id === undefined
      ? undefined
      : await call("GET", "notification.one", { notificationId: notificationB.id });
  const suiteNotificationBFixture =
    suiteNotificationB === undefined
      ? "none"
      : fixture(
          suiteNotificationB,
          ["$.notificationId", "$.name", "$.organizationId", ...ERROR_KEEP],
          "other-organization",
        );

  rows.push({
    id: "Q1",
    claim:
      "`organization.create` needs only `name`, answers the new row and makes the caller its owner. A key bound to another organization can create one and see it in `organization.all` and `organization.one`, while its own active organization and `project.all` stay the same; acting inside the new organization takes a key bound to it.",
    verdict:
      empty.status === 400 &&
      field(created.exchange.body, "ownerId") === suite?.userId &&
      bMembers.length === 1 &&
      field(bMembers[0], "role") === "owner" &&
      one.status === 200 &&
      field(active.body, "id") === SUITE_ORG &&
      field(me.body, "organizationId") === SUITE_ORG &&
      sameList(projectsBefore, projectsAfterCreate) &&
      field(keyBMe.body, "organizationId") === bId &&
      !suiteProjects.includes(projectB)
        ? "confirmed"
        : "partly",
    evidence: `With no fields: ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}). With \`name\` and \`logo\`: ${answer(created.exchange)} after ${seconds(created.ms)}, keys ${keysOf(created.exchange.body)}; \`ownerId\` is the suite user: ${yesNo(field(created.exchange.body, "ownerId") === suite?.userId)}; \`slug\` ${typeof field(created.exchange.body, "slug") === "string" ? "a generated string" : code(field(created.exchange.body, "slug"))} (${fx(createdFixture)}). \`organization.all\` with the suite key lists it with ${bMembers.length} member row(s), the suite user's, role ${code(field(bMembers[0], "role"))} and \`isDefault\` ${code(field(bMembers[0], "isDefault"))} (${fx(allFixture)}); \`organization.one\` ${answer(one)} (${fx(oneFixture)}). The suite key's \`organization.active\` is still the recorded organization: ${yesNo(field(active.body, "id") === SUITE_ORG)} (${fx(activeFixture)}); \`user.get\` still answers for it: ${yesNo(field(me.body, "organizationId") === SUITE_ORG)}; \`project.all\` unchanged: ${yesNo(sameList(projectsBefore, projectsAfterCreate))}. A key the suite key minted with \`metadata.organizationId\` set to the new organization (${answer(keyB.exchange)}, ${fx(keyBFixture)}): \`user.get\` ${answer(keyBMe)} for that organization: ${yesNo(field(keyBMe.body, "organizationId") === bId)}, role ${code(field(keyBMe.body, "role"))} (${fx(keyBMeFixture)}); \`organization.active\` is the new one: ${yesNo(field(keyBActive.body, "id") === bId)}; \`project.all\` ${answer(keyBProjects)}. That key created a project, an ntfy channel and an invitation there (${answer(invitationB)}). With the suite key, \`project.one\` of that project answered ${answer(suiteProjectB)} (${fx(suiteProjectBFixture)}), \`project.all\` does not list it: ${yesNo(!suiteProjects.includes(projectB))}, \`organization.allInvitations\` lists the invitation: ${yesNo(holds(suiteInvitations.body, typeof invitationBId === "string" ? invitationBId : undefined))}, and \`notification.one\` of the channel answered ${suiteNotificationB === undefined ? "nothing (no id)" : answer(suiteNotificationB)} (${fx(suiteNotificationBFixture)}).`,
  });

  // Q2: update.
  const noName = await call("POST", "organization.update", { organizationId: bId });
  const noNameFixture = fixture(noName, VALIDATION_KEEP, "name-missing");
  const renamed = `${nameB}-renamed`;
  const readB = async (): Promise<unknown> =>
    ok(await call("GET", "organization.one", { organizationId: bId })).body;
  const nameOnly = await call("POST", "organization.update", {
    organizationId: bId,
    name: renamed,
  });
  const nameOnlyFixture = fixture(nameOnly, ORG_KEEP, "name-only");
  const afterNameOnly = await readB();
  const logoCleared = await call("POST", "organization.update", {
    organizationId: bId,
    name: renamed,
    logo: "",
  });
  const afterLogoCleared = await readB();
  const roleAdmin = await call("POST", "organization.update", {
    organizationId: bId,
    name: renamed,
    defaultRole: "admin",
  });
  const roleAdminFixture = fixture(roleAdmin, ORG_KEEP, "default-role-admin");
  const roleKept = await call("POST", "organization.update", {
    organizationId: bId,
    name: renamed,
  });
  const afterRoleKept = await readB();
  const roleOwner = await call("POST", "organization.update", {
    organizationId: bId,
    name: renamed,
    defaultRole: "owner",
  });
  const roleOwnerFixture = fixture(roleOwner, ERROR_KEEP, "default-role-owner");
  const roleUnknown = await call("POST", "organization.update", {
    organizationId: bId,
    name: renamed,
    defaultRole: NO_SUCH_ROLE,
  });
  const roleUnknownFixture = fixture(roleUnknown, ERROR_KEEP, "default-role-unknown");
  const roleNull = await call("POST", "organization.update", {
    organizationId: bId,
    name: renamed,
    defaultRole: null,
  });
  const afterRoleNull = await readB();
  const byOwnKey = await call(
    "POST",
    "organization.update",
    { organizationId: bId, name: nameB },
    asB,
  );
  const byOwnKeyFixture = fixture(byOwnKey, ORG_KEEP, "own-organization");
  const updateMissing = await call("POST", "organization.update", {
    organizationId: MISSING_ID,
    name: nameB,
  });
  const updateMissingFixture = fixture(updateMissing, ERROR_KEEP, "not-found");

  // Q2: delete the organization a key is bound to, with that key.
  const nameC = `${PREFIX}c-${suffix()}`;
  const cId = stringField(
    ok(await call("POST", "organization.create", { name: nameC })).body,
    "id",
  );
  trackedOrgs.add(cId);
  const keyC = asSuiteUser(await mintKey(SUITE, cId, `${PREFIX}c`));
  const asC = required(keyC.as, "a key bound to the second probe organization");
  const deleteOwn = await call("POST", "organization.delete", { organizationId: cId }, asC);
  const deleteOwnFixture = fixture(deleteOwn, ["$", ...ERROR_KEEP], "own-organization");
  if (deleteOwn.status === 200) trackedOrgs.delete(cId);
  const keyCAfter = await call("GET", "user.get", {}, asC);
  const keyCAfterFixture = fixture(keyCAfter, ERROR_KEEP, "key-of-deleted-organization");

  // Q2: delete the first one, holding a project, a channel and an invitation, with the suite key.
  const deleteMissing = await call("POST", "organization.delete", { organizationId: MISSING_ID });
  const deleteMissingFixture = fixture(deleteMissing, ERROR_KEEP, "not-found");
  const deleted = await timed(() => call("POST", "organization.delete", { organizationId: bId }));
  const deletedFixture = fixture(deleted.exchange, ["$", ...ERROR_KEEP]);
  if (deleted.exchange.status === 200) trackedOrgs.delete(bId);
  const oneAfter = await call("GET", "organization.one", { organizationId: bId });
  const oneAfterFixture = fixture(oneAfter, ORG_KEEP, "after-delete");
  const projectAfter = await call("GET", "project.one", { projectId: projectB });
  const projectAfterFixture = fixture(projectAfter, ERROR_KEEP, "after-organization-delete");
  const keyBAfter = await call("GET", "user.get", {}, asB);
  const tokenAfter =
    typeof invitationBId === "string"
      ? await call("GET", "user.getUserByToken", { token: invitationBId })
      : undefined;
  const tokenAfterFixture =
    tokenAfter === undefined
      ? "none"
      : fixture(tokenAfter, ERROR_KEEP, "after-organization-delete");
  const notificationAfter =
    notificationB.id === undefined
      ? undefined
      : await call("GET", "notification.one", { notificationId: notificationB.id });
  const notificationAfterFixture =
    notificationAfter === undefined
      ? "none"
      : fixture(notificationAfter, ERROR_KEEP, "after-organization-delete");
  const allAfter = ok(await call("GET", "organization.all"));
  const projectsAfterDelete = projectIds(ok(await call("GET", "project.all")).body);
  const suiteOrganization = ok(
    await call("GET", "organization.one", { organizationId: SUITE_ORG }),
  );
  const keysAfter = asArray(field(ok(await call("GET", "user.get")).body, "user", "apiKeys"));
  const orphanKeys = [keyB.id, keyC.id].filter((id) =>
    keysAfter.some((item) => field(item, "id") === id),
  ).length;
  const keyRemovals: Array<string> = [];
  let keyRemovalFixture = "none";
  for (const id of [keyB.id, keyC.id]) {
    if (id === undefined) continue;
    const removed = await call("POST", "user.deleteApiKey", { apiKeyId: id });
    if (removed.status === 200) trackedSuiteKeys.delete(id);
    if (keyRemovalFixture === "none") {
      keyRemovalFixture = fixture(removed, ["$", ...ERROR_KEEP], "key-of-deleted-organization");
    }
    keyRemovals.push(answer(removed));
  }

  const organizationGone = !asArray(allAfter.body).some(
    (item) => field(item, "id") === bId || field(item, "id") === cId,
  );
  rows.push({
    id: "Q2",
    claim:
      "`organization.update` requires `name` and leaves an omitted `logo` or `defaultRole` alone. `organization.delete` does not refuse the organization of the key that sends it, removes the organization's projects, invitations, notification channels and memberships with it, and leaves the other organizations and their projects alone; keys bound to a deleted organization stop working but stay on their user until deleted.",
    verdict:
      noName.status === 400 &&
      field(afterNameOnly, "logo") === logo &&
      field(afterRoleKept, "defaultRole") === "admin" &&
      deleteOwn.status === 200 &&
      deleted.exchange.status === 200 &&
      organizationGone &&
      projectAfter.status !== 200 &&
      tokenAfter !== undefined &&
      tokenAfter.status === 404 &&
      sameList(projectsBefore, projectsAfterDelete) &&
      field(suiteOrganization.body, "name") === record.marker
        ? "confirmed"
        : "partly",
    evidence: `Update. Without \`name\`: ${answer(noName)}, failing ${failedFields(noName)} (${fx(noNameFixture)}). With \`name\` only: ${answer(nameOnly)}, keys ${keysOf(nameOnly.body)} (${fx(nameOnlyFixture)}); the logo set at create read back unchanged: ${yesNo(field(afterNameOnly, "logo") === logo)}. \`logo: ""\` (${answer(logoCleared)}) read back ${code(field(afterLogoCleared, "logo"))}. \`defaultRole: "admin"\`: ${answer(roleAdmin)} (${fx(roleAdminFixture)}); a later update without \`defaultRole\` (${answer(roleKept)}) read back ${code(field(afterRoleKept, "defaultRole"))}; \`"owner"\`: ${answer(roleOwner)} (${fx(roleOwnerFixture)}); a role that does not exist: ${answer(roleUnknown)} (${fx(roleUnknownFixture)}); \`null\` (${answer(roleNull)}) read back ${code(field(afterRoleNull, "defaultRole"))}. The key bound to that organization renaming it: ${answer(byOwnKey)} (${fx(byOwnKeyFixture)}). An id that names nothing: ${answer(updateMissing)} (${fx(updateMissingFixture)}). Delete. A key bound to a second probe organization deleting that organization: ${answer(deleteOwn)} (${fx(deleteOwnFixture)}); the key then answered ${answer(keyCAfter)} (${fx(keyCAfterFixture)}). An id that names nothing: ${answer(deleteMissing)} (${fx(deleteMissingFixture)}). The first probe organization, holding a project, an ntfy channel and a pending invitation, deleted with the suite key: ${answer(deleted.exchange)} after ${seconds(deleted.ms)} (${fx(deletedFixture)}). Afterwards \`organization.one\` answered ${answer(oneAfter)} (${fx(oneAfterFixture)}); \`project.one\` of its project ${answer(projectAfter)} (${fx(projectAfterFixture)}); its invitation token through \`user.getUserByToken\` ${tokenBefore === undefined ? "was not read before" : answer(tokenBefore)} before and ${tokenAfter === undefined ? "was not read" : answer(tokenAfter)} after (${fx(tokenAfterFixture)}); \`notification.one\` of its channel ${notificationAfter === undefined ? "was not read" : answer(notificationAfter)} (${fx(notificationAfterFixture)}); the key bound to it ${answer(keyBAfter)}. \`organization.all\` lists neither probe organization: ${yesNo(organizationGone)}. The suite organization's projects are unchanged: ${yesNo(sameList(projectsBefore, projectsAfterDelete))}, and its name still holds the marker: ${yesNo(field(suiteOrganization.body, "name") === record.marker)}. Keys bound to the deleted organizations still on the suite user: ${orphanKeys} of 2; \`user.deleteApiKey\` then answered ${list(keyRemovals)} (${fx(keyRemovalFixture)}).`,
  });
  note(
    "Organizations",
    "What protects the organization a key belongs to",
    "From source: `organization.delete` checks that the caller is a member and the owner (by `ownerId` or role) and that the caller owns at least two organizations; nothing compares the target with the key's own organization. Any owner key can therefore delete its own organization once its user owns a second one. The delete is a plain row delete; projects, members, invitations, notification channels, servers, SSH keys and the other organization-scoped rows go by foreign-key cascade, so Dokploy's own clean-up for them (containers, Traefik files, schedules) does not run. API keys reference the user, not the organization, so they stay.",
  );
  sdkNotes.push(
    `\`organization.create\`, \`update\` and \`delete\` request types match Dokploy's (\`name\` required, \`logo\` and \`defaultRole\` optional); \`organization.delete\` answers ${answer(deleted.exchange)}, a database result rather than the row (Q2)`,
  );
};

// ---------------------------------------------------------------------------
// Q3 to Q6: members, roles, permissions, removal and the active organization.

/** Every permission field `user.assignPermissions` requires, off. */
const allPermissionsOff = (id: string): Record<string, unknown> => ({
  id,
  accessedProjects: [],
  accessedEnvironments: [],
  accessedServices: [],
  accessedGitProviders: [],
  accessedServers: [],
  canCreateProjects: false,
  canCreateServices: false,
  canDeleteProjects: false,
  canDeleteServices: false,
  canAccessToDocker: false,
  canAccessToTraefikFiles: false,
  canAccessToAPI: false,
  canAccessToSSHKeys: false,
  canAccessToGitProviders: false,
  canDeleteEnvironments: false,
  canCreateEnvironments: false,
});

const membersPart = async (): Promise<void> => {
  // Q4: a direct create.
  const empty = await call("POST", "user.createUserWithCredentials", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const weak = await call("POST", "user.createUserWithCredentials", {
    email: newEmail("weak"),
    password: makeCanary(),
    role: "member",
  });
  trackCreated(weak);
  const weakFixture = fixture(weak, ["$.userId", "$.role", ...VALIDATION_KEEP], "weak-password");
  const weakId = field(weak.body, "userId");
  if (typeof weakId === "string") await removeUser(weakId);
  const asOwner = await call("POST", "user.createUserWithCredentials", {
    email: newEmail("owner"),
    password: newPassword(),
    role: "owner",
  });
  trackCreated(asOwner);
  const asOwnerFixture = fixture(asOwner, ERROR_KEEP, "owner-role");
  const p1 = await createUser("admin", "p1");
  const p1Fixture = fixture(p1.created, ["$.userId", "$.email", "$.role", ...ERROR_KEEP]);
  const p2 = await createUser("member", "p2");
  const p3 = await createUser("member", "p3");
  const duplicate = await call("POST", "user.createUserWithCredentials", {
    email: p2.email,
    password: newPassword(),
    role: "member",
  });
  trackCreated(duplicate);
  const duplicateFixture = fixture(duplicate, ERROR_KEEP, "existing-email");
  const unknownRole = await call("POST", "user.createUserWithCredentials", {
    email: newEmail("custom"),
    password: newPassword(),
    role: NO_SUCH_ROLE,
  });
  trackCreated(unknownRole);
  const unknownRoleFixture = fixture(
    unknownRole,
    ["$.userId", "$.role", ...ERROR_KEEP],
    "unknown-role",
  );
  const members = ok(await call("GET", "user.all"));
  const membersFixture = fixture(ours(members, email), each(MEMBER_KEEP));
  const memberIdOf = (userId: string): string =>
    stringField(findBy(members.body, "userId", userId), "id");
  const p1Member = memberIdOf(p1.userId);
  const p2Member = memberIdOf(p2.userId);
  const unknownRoleId = field(unknownRole.body, "userId");
  const unknownRoleRow =
    typeof unknownRoleId === "string" ? findBy(members.body, "userId", unknownRoleId) : undefined;
  if (typeof unknownRoleId === "string") await removeUser(unknownRoleId);
  const oneP2 = await call("GET", "user.one", { userId: p2.userId });
  const oneP2Fixture = fixture(oneP2, MEMBER_KEEP);
  const oneByMemberId = await call("GET", "user.one", { userId: p2Member });
  const oneByMemberIdFixture = fixture(oneByMemberId, ERROR_KEEP, "member-id");

  // Q5: roles.
  const roleOf = async (userId: string): Promise<unknown> => field(await memberRow(userId), "role");
  const setRole = (memberId: string, role: string, as: As = SUITE): Promise<Exchange> =>
    call("POST", "organization.updateMemberRole", { memberId, role }, as);
  const toAdmin = await setRole(p2Member, "admin");
  const toAdminFixture = fixture(toAdmin, ["$", ...ERROR_KEEP], "admin");
  const afterAdmin = await roleOf(p2.userId);
  const toMember = await setRole(p2Member, "member");
  const afterMember = await roleOf(p2.userId);
  const toOwner = await setRole(p2Member, "owner");
  const toOwnerFixture = fixture(toOwner, ERROR_KEEP, "owner");
  const toUnknown = await setRole(p2Member, NO_SUCH_ROLE);
  const toUnknownFixture = fixture(toUnknown, ERROR_KEEP, "unknown-role");
  const missingMember = await setRole(MISSING_ID, "member");
  const missingMemberFixture = fixture(missingMember, ERROR_KEEP, "not-found");
  const byUserId = await setRole(p2.userId, "admin");
  const byUserIdFixture = fixture(byUserId, ERROR_KEEP, "user-id");
  const afterByUserId = await roleOf(p2.userId);

  // Q5: permission flags.
  const assign = (input: Record<string, unknown>): Promise<Exchange> =>
    call("POST", "user.assignPermissions", input);
  const partial = await assign({ id: p2.userId, canCreateProjects: true });
  const partialFixture = fixture(partial, ["$", ...VALIDATION_KEEP], "one-flag");
  const fieldErrors = field(partial.body, "data", "zodError", "fieldErrors");
  const partialFailing =
    typeof fieldErrors === "object" && fieldErrors !== null ? Object.keys(fieldErrors).length : 0;
  const oneFlag = await assign({ ...allPermissionsOff(p2.userId), canCreateProjects: true });
  const oneFlagFixture = fixture(oneFlag, ["$", ...VALIDATION_KEEP], "all-fields");
  const afterOneFlag = await memberRow(p2.userId);
  const lists = await assign({
    ...allPermissionsOff(p2.userId),
    canAccessToAPI: true,
    accessedProjects: [`${PREFIX}project`],
    accessedServers: [`${PREFIX}server`],
    accessedGitProviders: [`${PREFIX}git-provider`],
  });
  const afterLists = await memberRow(p2.userId);
  const afterListsFixture = fixture(
    withBody(members, afterLists),
    MEMBER_KEEP,
    "after-assign-permissions",
  );
  const byMemberId = await assign({ ...allPermissionsOff(p2Member), canDeleteProjects: true });
  const byMemberIdFixture = fixture(byMemberId, ["$", ...VALIDATION_KEEP], "member-id");
  const afterByMemberId = await memberRow(p2.userId);
  const assignMissing = await assign({ ...allPermissionsOff(MISSING_ID), canCreateProjects: true });
  const assignMissingFixture = fixture(assignMissing, ["$", ...VALIDATION_KEEP], "not-found");
  const allOff = await assign(allPermissionsOff(p2.userId));
  const afterAllOff = await memberRow(p2.userId);

  rows.push({
    id: "Q5",
    claim:
      "`organization.updateMemberRole` takes the member id and moves a member between `member` and `admin`; it refuses `owner`, a role that does not exist and the caller's own row. `user.assignPermissions` takes the user id and every permission field, replaces the member's permissions with what it is sent, and keeps the server and Git provider lists empty without a license. An id that names no user in the organization, a member id included, answers 200 and writes nothing.",
    verdict:
      afterAdmin === "admin" &&
      afterMember === "member" &&
      refused(toOwner) &&
      refused(toUnknown) &&
      partial.status === 400 &&
      oneFlag.status === 200 &&
      field(afterOneFlag, "canCreateProjects") === true &&
      field(afterLists, "canCreateProjects") === false &&
      field(afterLists, "canAccessToAPI") === true &&
      asArray(field(afterLists, "accessedServers")).length === 0 &&
      byMemberId.status === 200 &&
      field(afterByMemberId, "canDeleteProjects") === false &&
      assignMissing.status === 200
        ? "confirmed"
        : "partly",
    evidence: `Roles, on a probe member, with the suite key. To \`admin\`: ${answer(toAdmin)} (${fx(toAdminFixture)}), read back ${code(afterAdmin)}; back to \`member\`: ${answer(toMember)}, read back ${code(afterMember)}; to \`owner\`: ${answer(toOwner)} (${fx(toOwnerFixture)}); to a role that does not exist: ${answer(toUnknown)} (${fx(toUnknownFixture)}); an id that names nothing: ${answer(missingMember)} (${fx(missingMemberFixture)}); the user id in place of the member id: ${answer(byUserId)} (${fx(byUserIdFixture)}), role then ${code(afterByUserId)}. The caller's own row is in Q6. Permissions. \`{id, canCreateProjects: true}\` alone: ${answer(partial)}, ${partialFailing} fields missing (${fx(partialFixture)}). Every field, with only \`canCreateProjects\` on: ${answer(oneFlag)} (${fx(oneFlagFixture)}), read back \`canCreateProjects\` ${code(field(afterOneFlag, "canCreateProjects"))}. Every field again, with only \`canAccessToAPI\` on and lists naming a project, a server and a Git provider that do not exist (${answer(lists)}): \`canCreateProjects\` ${code(field(afterLists, "canCreateProjects"))}, \`canAccessToAPI\` ${code(field(afterLists, "canAccessToAPI"))}, \`accessedProjects\` ${code(field(afterLists, "accessedProjects"))}, \`accessedServers\` ${code(field(afterLists, "accessedServers"))}, \`accessedGitProviders\` ${code(field(afterLists, "accessedGitProviders"))} (${fx(afterListsFixture)}). The member id in place of the user id: ${answer(byMemberId)} (${fx(byMemberIdFixture)}), \`canDeleteProjects\` then ${code(field(afterByMemberId, "canDeleteProjects"))}. A user id that names nothing: ${answer(assignMissing)} (${fx(assignMissingFixture)}). Every field off: ${answer(allOff)}, \`accessedProjects\` then ${code(field(afterAllOff, "accessedProjects"))}.`,
  });
  sdkNotes.push(
    `\`user.assignPermissions\` requires \`id\` and all 16 permission fields, as Dokploy does: \`{id, canCreateProjects: true}\` alone answered ${answer(partial)} (Q5)`,
    `\`user.createUserWithCredentials\` answers ${keysOf(p1.created.body)}, and the SDK has no response type for it (Q4)`,
  );

  // Q3 and Q6: an admin probe user, signed in with its own password.
  const p1Session = await signIn(p1);
  const signInFixture = fixture(
    p1Session.exchange,
    ["$.redirect", "$.user.email", "$.user.role", "$.user.emailVerified", ...ERROR_KEEP],
    "probe-user",
  );
  const asP1Cookie = required(p1Session.as, "the first probe user's session");
  const p1Key = await mintKey(asP1Cookie, SUITE_ORG, `${PREFIX}p1`);
  const p1KeyFixture = fixture(p1Key.exchange, KEY_KEEP, "session-cookie");
  const asP1 = required(p1Key.as, "the first probe user's key");
  const ownRole = await setRole(p1Member, "member", asP1);
  const ownRoleFixture = fixture(ownRole, ERROR_KEEP, "own-role");
  const nameD = `${PREFIX}d-${suffix()}`;
  const dCreated = await call("POST", "organization.create", { name: nameD }, asP1);
  const dCreatedFixture = fixture(dCreated, ORG_KEEP, "admin-member");
  const dId = stringField(ok(dCreated).body, "id");
  const p1KeyD = await mintKey(asP1, dId, `${PREFIX}p1-d`);
  const p1KeyDFixture = fixture(p1KeyD.exchange, KEY_KEEP, "minted-by-key");
  const asP1D = required(p1KeyD.as, "the first probe user's key for its organization");
  const projectD = await createProject(asP1D, `d-project-${suffix()}`);
  const lastOwned = await call("POST", "organization.delete", { organizationId: dId }, asP1D);
  const lastOwnedFixture = fixture(lastOwned, ERROR_KEEP, "last-owned-organization");

  // Q3: what moves the active organization.
  const activeId = async (as: As): Promise<unknown> =>
    field((await call("GET", "organization.active", {}, as)).body, "id");
  const keyActiveBefore = await activeId(asP1);
  const cookieActiveBefore = await activeId(asP1Cookie);
  const setDefault = await call("POST", "organization.setDefault", { organizationId: dId }, asP1);
  const setDefaultFixture = fixture(setDefault, ["$", ...ERROR_KEEP]);
  const keyActiveAfterDefault = await activeId(asP1);
  const keyProjectsAfterDefault = projectIds((await call("GET", "project.all", {}, asP1)).body);
  const cookieActiveAfterDefault = await activeId(asP1Cookie);
  const setActive = await authCall(
    "POST",
    "/organization/set-active",
    { organizationId: dId },
    asP1Cookie,
  );
  const setActiveFixture = fixture(setActive, ["$.id", "$.name", ...ERROR_KEEP]);
  const cookieActiveAfterSet = await activeId(asP1Cookie);
  const keyActiveAfterSet = await activeId(asP1);
  const keyMeAfterSet = await call("GET", "user.get", {}, asP1);
  const organizationName = (id: unknown): string =>
    id === SUITE_ORG ? "the suite organization" : id === dId ? "the new organization" : code(id);

  rows.push({
    id: "Q3",
    claim:
      "An API key acts in the organization in its own `metadata.organizationId`: every router that takes no organization id reads that one, and neither `organization.setDefault` nor Better Auth's `set-active` moves a key, while a session cookie follows them. A key can mint a key for any other organization its user belongs to.",
    verdict:
      keyActiveBefore === SUITE_ORG &&
      keyActiveAfterDefault === SUITE_ORG &&
      keyActiveAfterSet === SUITE_ORG &&
      !keyProjectsAfterDefault.includes(projectD) &&
      cookieActiveAfterSet === dId &&
      p1KeyD.exchange.status === 200
        ? "confirmed"
        : "partly",
    evidence: `A probe admin of the suite organization, signed in with its password (${answer(p1Session.exchange)}, ${fx(signInFixture)}), minted a key bound to the suite organization with its session cookie (${answer(p1Key.exchange)}, ${fx(p1KeyFixture)}), created an organization with that key (${answer(dCreated)}, owner is the probe user: ${yesNo(field(dCreated.body, "ownerId") === p1.userId)}, ${fx(dCreatedFixture)}) and, with the same key, minted a key bound to the new organization (${answer(p1KeyD.exchange)}, ${fx(p1KeyDFixture)}). Active organization as \`organization.active\` reports it, for the first key and for the session cookie: at first ${organizationName(keyActiveBefore)} and ${organizationName(cookieActiveBefore)}. After \`organization.setDefault\` to the new organization (${answer(setDefault)}, ${fx(setDefaultFixture)}): the key ${organizationName(keyActiveAfterDefault)}, and its \`project.all\` ${keyProjectsAfterDefault.includes(projectD) ? "lists" : "does not list"} the new organization's project; the cookie ${organizationName(cookieActiveAfterDefault)}. After Better Auth's \`/organization/set-active\` with the cookie (${answer(setActive)}, ${fx(setActiveFixture)}): the cookie ${organizationName(cookieActiveAfterSet)}, the key ${organizationName(keyActiveAfterSet)}, and the key's \`user.get\` answers for ${organizationName(field(keyMeAfterSet.body, "organizationId"))}.`,
  });
  note(
    "Active organization",
    "Where each router reads the organization",
    "From source: for an API key Dokploy's request context sets `activeOrganizationId` from the key's `metadata.organizationId` and refuses the key (401) when its user is not a member there. For a session cookie it uses the session's active organization, or, when none is set, the user's default membership (`isDefault`, then the newest). Every procedure reads `ctx.session.activeOrganizationId` except `organization.one`, `update`, `delete` and `setDefault`, which take `organizationId`, `organization.all`, which lists every organization the user is a member of, and `user.createApiKey`, which takes `metadata.organizationId`. No tRPC procedure changes a key's metadata, and Better Auth's `/api-key/update` is disabled.",
  );

  // Q4: an invitation accepted with the invitee's own session.
  const invitation = await invite(p2.email, "admin", asP1D);
  const invitationFixture = fixture(invitation, INVITATION_KEEP, "existing-user");
  const invitationId = stringField(ok(invitation).body, "id");
  const p2Session = await signIn(p2);
  const asP2Cookie = required(p2Session.as, "the second probe user's session");
  const p2Invitations = await call("GET", "user.getInvitations", {}, asP2Cookie);
  const p2InvitationsFixture = fixture(p2Invitations, [
    ...each(INVITATION_KEEP),
    "$[].organization.name",
  ]);
  const accepted = await authCall(
    "POST",
    "/organization/accept-invitation",
    { invitationId },
    asP2Cookie,
  );
  const acceptedFixture = fixture(accepted, [
    "$.invitation.id",
    "$.invitation.status",
    "$.invitation.role",
    "$.member.id",
    "$.member.organizationId",
    "$.member.userId",
    "$.member.role",
    ...ERROR_KEEP,
  ]);
  const dMembers = ok(await call("GET", "user.all", {}, asP1D));
  const dMembersFixture = fixture(ours(dMembers, email), each(MEMBER_KEEP), "invited-organization");
  const p1MemberD = stringField(findBy(dMembers.body, "userId", p1.userId), "id");
  const p2MemberD = stringField(findBy(dMembers.body, "userId", p2.userId), "id");
  const invitationAfter = findBy(
    (await call("GET", "organization.allInvitations", {}, asP1D)).body,
    "id",
    invitationId,
  );

  rows.push({
    id: "Q4",
    claim:
      "On self-hosted a member is added in two ways: `user.createUserWithCredentials` creates a new account and its membership at once and answers `userId` (not the member id), refusing an existing email and the `owner` role. It checks neither the password's strength nor that the role exists. An existing account joins through an invitation it accepts with its own session through Better Auth. Either way the member row is found in `user.all` by `userId`.",
    verdict:
      empty.status === 400 &&
      weak.status === 200 &&
      unknownRole.status === 200 &&
      refused(asOwner) &&
      refused(duplicate) &&
      typeof field(p1.created.body, "userId") === "string" &&
      field(p1.created.body, "id") === undefined &&
      accepted.status === 200 &&
      field(findBy(dMembers.body, "userId", p2.userId), "role") === "admin"
        ? "confirmed"
        : "partly",
    evidence: `Direct create with the suite key. No fields: ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}); a password with no upper case letter: ${answer(weak)} (${fx(weakFixture)}), a user that was removed at once; role \`owner\`: ${answer(asOwner)} (${fx(asOwnerFixture)}); role \`admin\`: ${answer(p1.created)}, keys ${keysOf(p1.created.body)}, role ${code(field(p1.created.body, "role"))} (${fx(p1Fixture)}); an email that already has an account: ${answer(duplicate)} (${fx(duplicateFixture)}); a role that does not exist: ${answer(unknownRole)} (${fx(unknownRoleFixture)})${unknownRoleRow === undefined ? "" : `, and the member row holds role ${code(field(unknownRoleRow, "role"))}; that user was removed at once too`}. \`user.all\` lists the new rows with \`id\` (the member id), \`userId\`, \`role\`, \`isDefault\` ${code(field(findBy(members.body, "userId", p2.userId), "isDefault"))}, every flag off, and the user with \`emailVerified\` ${code(field(findBy(members.body, "userId", p2.userId), "user", "emailVerified"))} (${fx(membersFixture)}). \`user.one\` by user id: ${answer(oneP2)} (${fx(oneP2Fixture)}); by member id: ${answer(oneByMemberId)} (${fx(oneByMemberIdFixture)}). Invitation. A key bound to the probe admin's organization invited the second probe user, who already had an account, as \`admin\` (${answer(invitation)}, ${fx(invitationFixture)}). Signed in, the invitee saw it in \`user.getInvitations\` (${answer(p2Invitations)}, ${fx(p2InvitationsFixture)}) and accepted it with Better Auth's \`/organization/accept-invitation\`: ${answer(accepted)}, keys ${keysOf(accepted.body)} (${fx(acceptedFixture)}). \`user.all\` in that organization then lists the invitee with role ${code(field(findBy(dMembers.body, "userId", p2.userId), "role"))} (${fx(dMembersFixture)}), and the invitation's status is ${code(field(invitationAfter, "status"))}.`,
  });

  // Q6: refusals by an admin of the probe organization.
  const p2KeyD = await mintKey(asP2Cookie, dId, `${PREFIX}p2-d`);
  const asP2D = required(p2KeyD.as, "the second probe user's key");
  const removeOwner = await call("POST", "user.remove", { userId: p1.userId }, asP2D);
  const removeOwnerFixture = fixture(removeOwner, ERROR_KEEP, "owner");
  const removeSelf = await call("POST", "user.remove", { userId: p2.userId }, asP2D);
  const removeSelfFixture = fixture(removeSelf, ERROR_KEEP, "own-admin");
  const ownerTarget = await setRole(p1MemberD, "admin", asP2D);
  const ownerTargetFixture = fixture(ownerTarget, ERROR_KEEP, "owner-target");
  const otherOrganization = await setRole(p2MemberD, "member");
  const otherOrganizationFixture = fixture(otherOrganization, ERROR_KEEP, "other-organization");
  const notMember = await call("POST", "user.remove", { userId: p3.userId }, asP1D);
  const notMemberFixture = fixture(notMember, ERROR_KEEP, "not-a-member");

  // Q6: removing the membership only.
  const removeOwnerMember = await authCall(
    "POST",
    "/organization/remove-member",
    { memberIdOrEmail: p1MemberD, organizationId: dId },
    asP2Cookie,
  );
  const removeOwnerMemberFixture = fixture(removeOwnerMember, ERROR_KEEP, "owner");
  const removeMember = await authCall(
    "POST",
    "/organization/remove-member",
    { memberIdOrEmail: p2MemberD, organizationId: dId },
    asP1Cookie,
  );
  const removeMemberFixture = fixture(removeMember, [
    "$.member.id",
    "$.member.userId",
    "$.member.organizationId",
    "$.member.role",
    ...ERROR_KEEP,
  ]);
  const p2KeyDAfter = await call("GET", "user.get", {}, asP2D);
  const p2KeyDAfterFixture = fixture(p2KeyDAfter, ERROR_KEEP, "membership-removed");
  const dMembersAfter = (await call("GET", "user.all", {}, asP1D)).body;
  const p2StillInSuite = (await memberRow(p2.userId)) !== undefined;
  const p2Keys = await authCall("GET", "/api-key/list", {}, asP2Cookie);
  const p2KeyRowStays = holds(p2Keys.body, p2KeyD.id);

  // Q6: user.remove of a member who has a key.
  const p3Session = await signIn(p3);
  const asP3Cookie = required(p3Session.as, "the third probe user's session");
  const p3Denied = await call(
    "POST",
    "user.createApiKey",
    { name: `${PREFIX}p3`, metadata: { organizationId: SUITE_ORG } },
    asP3Cookie,
  );
  const p3DeniedFixture = fixture(p3Denied, ERROR_KEEP, "member-without-api-access");
  ok(await assign({ ...allPermissionsOff(p3.userId), canAccessToAPI: true }));
  const p3Key = await mintKey(asP3Cookie, SUITE_ORG, `${PREFIX}p3`);
  const asP3 = required(p3Key.as, "the third probe user's key");
  const p3KeyBefore = await call("GET", "user.get", {}, asP3);
  const removedP3 = await removeUser(p3.userId);
  const removedP3Fixture = fixture(removedP3, ["$", ...ERROR_KEEP]);
  const p3KeyAfter = await call("GET", "user.get", {}, asP3);
  const p3KeyAfterFixture = fixture(p3KeyAfter, ERROR_KEEP, "key-of-removed-user");
  const p3CookieAfter = await call("GET", "user.get", {}, asP3Cookie);
  const p3SignIn = await signIn(p3);
  const p3SignInFixture = fixture(p3SignIn.exchange, ERROR_KEEP, "removed-user");
  const p3Listed = (await memberRow(p3.userId)) !== undefined;

  // Q6: user.remove of the owner of an organization.
  const projectDBefore = await call("GET", "project.one", { projectId: projectD }, asP1D);
  const removedP1 = await removeUser(p1.userId);
  const p1KeyDAfter = await call("GET", "user.get", {}, asP1D);
  const p2Organizations = await call("GET", "user.checkUserOrganizations", { userId: p2.userId });
  const removedP2 = await removeUser(p2.userId);

  rows.push({
    id: "Q6",
    claim:
      "Better Auth's `/organization/remove-member` (session cookie only) deletes just the membership; the account stays, and its keys for that organization stay on the user but stop working. `user.remove` deletes the global account with its keys and the organizations it owns, and refuses the owner, an admin removing themselves and a user outside the caller's organization.",
    verdict:
      removeMember.status === 200 &&
      p2KeyDAfter.status === 401 &&
      p2StillInSuite &&
      p2KeyRowStays &&
      removedP3.status === 200 &&
      p3KeyBefore.status === 200 &&
      p3KeyAfter.status === 401 &&
      p3SignIn.exchange.status !== 200 &&
      !p3Listed &&
      refused(removeOwner) &&
      refused(removeSelf) &&
      refused(lastOwned) &&
      removedP1.status === 200 &&
      p1KeyDAfter.status === 401
        ? "confirmed"
        : "partly",
    evidence: `Refusals. The probe admin's own role change through its key: ${answer(ownRole)} (${fx(ownRoleFixture)}). Deleting the only organization the probe admin owns: ${answer(lastOwned)} (${fx(lastOwnedFixture)}). With a key of the invited admin of that organization: \`user.remove\` of the owner ${answer(removeOwner)} (${fx(removeOwnerFixture)}); of itself ${answer(removeSelf)} (${fx(removeSelfFixture)}); \`updateMemberRole\` on the owner ${answer(ownerTarget)} (${fx(ownerTargetFixture)}). The suite key changing that member's role in another organization: ${answer(otherOrganization)} (${fx(otherOrganizationFixture)}). \`user.remove\` of a user outside the caller's organization: ${answer(notMember)} (${fx(notMemberFixture)}). Membership removal with Better Auth: the invited admin removing the owner ${answer(removeOwnerMember)} (${fx(removeOwnerMemberFixture)}); the owner removing the invited admin ${answer(removeMember)}, keys ${keysOf(removeMember.body)} (${fx(removeMemberFixture)}). Afterwards that user's key for the organization answered ${answer(p2KeyDAfter)} (${fx(p2KeyDAfterFixture)}) while Better Auth's \`/api-key/list\` with its cookie (${answer(p2Keys)}) still lists it: ${yesNo(p2KeyRowStays)}; \`user.all\` there no longer lists the user: ${yesNo(findBy(dMembersAfter, "userId", p2.userId) === undefined)}; the account is still a member of the suite organization: ${yesNo(p2StillInSuite)}. Global removal. A member without \`canAccessToAPI\` minting a key: ${answer(p3Denied)} (${fx(p3DeniedFixture)}); with it, a key answered ${answer(p3KeyBefore)}. \`user.remove\` of that member with the suite key: ${answer(removedP3)} (${fx(removedP3Fixture)}); its key then answered ${answer(p3KeyAfter)} (${fx(p3KeyAfterFixture)}), its session cookie ${answer(p3CookieAfter)}, signing in again ${answer(p3SignIn.exchange)} (${fx(p3SignInFixture)}), and \`user.all\` lists it: ${yesNo(p3Listed)}. \`user.remove\` of the probe admin, which owned an organization with a project (\`project.one\` ${answer(projectDBefore)} before): ${answer(removedP1)}; its key for that organization then answered ${answer(p1KeyDAfter)}, and \`user.checkUserOrganizations\` for the user removed from that organization answered ${answer(p2Organizations)}. The last probe user: ${answer(removedP2)}.`,
  });
  note(
    "Members",
    "What user.remove deletes",
    "From source: on self-hosted `user.remove` deletes the `user` row. Accounts, sessions, API keys, memberships, invitations the user sent and the organizations it owns (`organization.ownerId`) go by foreign-key cascade, and each owned organization takes its projects and every other organization-scoped row with it, in every organization the user belonged to, not only the caller's. On Dokploy Cloud it answers `true` and deletes nothing. The checks are: caller is owner or admin, target is a member of the caller's organization and not its owner, an admin cannot remove themselves and only the owner removes an admin.",
  );
  note(
    "Members",
    "Membership removal",
    "From source: Dokploy has no tRPC procedure that removes a membership; its UI calls Better Auth's `/organization/remove-member`, which needs a session cookie and an `Origin` header the instance trusts. Better Auth checks the caller's role in that organization and refuses to remove the owner.",
  );
};

// ---------------------------------------------------------------------------
// Q7: invitations.

const invitationsPart = async (): Promise<void> => {
  const empty = await call("POST", "organization.inviteMember", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const badEmail = await invite(`${PREFIX}not-an-email`, "member");
  const badEmailFixture = fixture(badEmail, VALIDATION_KEEP, "invalid-email");
  const address = newEmail("invitee");
  const created = await timed(() => invite(address, "member"));
  const invitationId = stringField(ok(created.exchange).body, "id");
  const createdFixture = fixture(created.exchange, INVITATION_KEEP);
  const hours =
    (Date.parse(String(field(created.exchange.body, "expiresAt"))) -
      Date.parse(String(field(created.exchange.body, "createdAt")))) /
    3_600_000;
  const duplicate = await invite(address, "admin");
  const duplicateFixture = fixture(duplicate, ERROR_KEEP, "duplicate");
  const upperCase = await invite(address.toUpperCase(), "member");
  const upperCaseFixture = fixture(upperCase, ERROR_KEEP, "duplicate-upper-case");
  const owner = await invite(newEmail("owner"), "owner");
  const ownerFixture = fixture(owner, ERROR_KEEP, "owner-role");
  const unknownRole = await invite(newEmail("custom"), NO_SUCH_ROLE);
  const unknownRoleFixture = fixture(unknownRole, ERROR_KEEP, "unknown-role");
  const member = await createUser("member", "member");
  const existing = await invite(member.email, "member");
  const existingFixture = fixture(existing, ERROR_KEEP, "existing-member");
  const all = ok(await call("GET", "organization.allInvitations"));
  const allFixture = fixture(ours(all, email), each(INVITATION_KEEP));
  const TOKEN_KEEP = [
    "$.id",
    "$.email",
    "$.status",
    "$.role",
    "$.inviterId",
    "$.isExpired",
    "$.userAlreadyExists",
  ];
  const byToken = await call("GET", "user.getUserByToken", { token: invitationId });
  const byTokenFixture = fixture(byToken, [...TOKEN_KEEP, ...ERROR_KEEP]);
  const byTokenAnonymous = await anonymousCall("user.getUserByToken", { token: invitationId });
  const byTokenAnonymousFixture = fixture(byTokenAnonymous, ERROR_KEEP, "no-credentials");
  const byTokenTrpc = await trpcAnonymous("user.getUserByToken", { token: invitationId });
  const byTokenTrpcFixture = fixture(
    byTokenTrpc,
    [
      ...TOKEN_KEEP.map((path) => path.replace(/^\$/, "$.result.data.json")),
      "$.error.json.message",
      "$.error.json.data.code",
      "$.error.json.data.httpStatus",
    ],
    "no-credentials",
  );
  const trpcData = field(byTokenTrpc.body, "result", "data", "json");
  const byTokenMissing = await call("GET", "user.getUserByToken", { token: MISSING_ID });
  const byTokenMissingFixture = fixture(byTokenMissing, ERROR_KEEP, "not-found");

  // Delivery: user.sendInvitation through a channel.
  const ntfy = await createNotification("notification.createNtfy", ntfyChannel());
  const smtp = await createNotification("notification.createEmail", {
    // Nothing listens on port 1 inside the Dokploy container, so the send fails at once.
    smtpServer: "127.0.0.1",
    smtpPort: 1,
    username: "alchemy-test",
    password: makeCanary(),
    fromAddress: "alchemy-test@example.com",
    toAddresses: ["alchemy-test@example.com"],
  });
  const send = (input: Record<string, unknown>) =>
    timed(() => call("POST", "user.sendInvitation", input));
  const sendNtfy = await send({
    invitationId,
    notificationId: required(ntfy.id, "the ntfy channel"),
  });
  const sendNtfyFixture = fixture(sendNtfy.exchange, ["$", ...ERROR_KEEP], "ntfy-channel");
  const smtpId = required(smtp.id, "the email channel");
  const sendSmtp = await send({ invitationId, notificationId: smtpId });
  // A success answers the invite link: the panel's address and the token.
  if (typeof sendSmtp.exchange.body === "string" && sendSmtp.exchange.body.startsWith("http")) {
    hide(new URL(sendSmtp.exchange.body).origin, "<dokploy url>", true);
  }
  const sendSmtpFixture = fixture(sendSmtp.exchange, ["$", ...ERROR_KEEP], "unreachable-smtp");
  const sendNoChannel = await send({ invitationId, notificationId: MISSING_ID });
  const sendNoChannelFixture = fixture(
    sendNoChannel.exchange,
    ERROR_KEEP,
    "notification-not-found",
  );
  const sendNoInvitation = await send({ invitationId: MISSING_ID, notificationId: smtpId });
  const sendNoInvitationFixture = fixture(
    sendNoInvitation.exchange,
    ["$", ...ERROR_KEEP],
    "invitation-not-found",
  );

  // A direct create for the invited email cancels the pending invitation.
  const secondAddress = newEmail("invitee2");
  const second = ok(await invite(secondAddress, "member"));
  const secondId = stringField(second.body, "id");
  const createdUser = await call("POST", "user.createUserWithCredentials", {
    email: secondAddress,
    password: newPassword(),
    role: "member",
  });
  trackCreated(createdUser);
  const secondAfter = findBy(
    ok(await call("GET", "organization.allInvitations")).body,
    "id",
    secondId,
  );

  // Remove, and invite the same email again.
  const removed = await call("POST", "organization.removeInvitation", { invitationId });
  const removedFixture = fixture(removed, ["$", ...ERROR_KEEP]);
  if (removed.status === 200) trackedInvitations.delete(invitationId);
  const removedAgain = await call("POST", "organization.removeInvitation", { invitationId });
  const removedAgainFixture = fixture(removedAgain, ERROR_KEEP, "not-found");
  const byTokenAfter = await call("GET", "user.getUserByToken", { token: invitationId });
  const byTokenAfterFixture = fixture(byTokenAfter, ERROR_KEEP, "after-remove");
  const again = await invite(address, "member");
  const againFixture = fixture(again, INVITATION_KEEP, "after-remove");
  const sameId = field(again.body, "id") === invitationId;

  rows.push({
    id: "Q7",
    claim:
      "`organization.inviteMember` answers the invitation row and sends no mail on self-hosted; the row's `id` is the token of the invite link, listed by `organization.allInvitations` and readable through `user.getUserByToken`, a public procedure that the dashboard's own tRPC endpoint answers with no credential. It expires after 48 hours and a second pending invitation for the same email is refused. `user.sendInvitation` is the only delivery, through an email or Resend channel; `organization.removeInvitation` deletes the row.",
    verdict:
      created.exchange.status === 200 &&
      Math.round(hours) === 48 &&
      refused(duplicate) &&
      refused(upperCase) &&
      refused(owner) &&
      refused(existing) &&
      holds(all.body, invitationId) &&
      byToken.status === 200 &&
      byTokenTrpc.status === 200 &&
      field(trpcData, "email") === address &&
      refused(sendNtfy.exchange) &&
      removed.status === 200 &&
      byTokenAfter.status === 404
        ? "confirmed"
        : "partly",
    evidence: `Create, with the suite key. No fields: ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}); a malformed email: ${answer(badEmail)} (${fx(badEmailFixture)}). A new email as \`member\`: ${answer(created.exchange)} after ${seconds(created.ms)}, keys ${keysOf(created.exchange.body)}, status ${code(field(created.exchange.body, "status"))}, \`expiresAt\` ${hours.toFixed(1)} hours after \`createdAt\`, \`inviterId\` the suite user: ${yesNo(field(created.exchange.body, "inviterId") === suite?.userId)} (${fx(createdFixture)}). The same email again as \`admin\`: ${answer(duplicate)} (${fx(duplicateFixture)}); in upper case: ${answer(upperCase)} (${fx(upperCaseFixture)}); role \`owner\`: ${answer(owner)} (${fx(ownerFixture)}); a role that does not exist: ${answer(unknownRole)} (${fx(unknownRoleFixture)}); the email of a member: ${answer(existing)} (${fx(existingFixture)}). Reads. \`organization.allInvitations\` lists the id, which is the token: ${yesNo(holds(all.body, invitationId))} (${fx(allFixture)}). \`user.getUserByToken\` with that id and the suite key: ${answer(byToken)}, keys ${keysOf(byToken.body)} (${fx(byTokenFixture)}); with no credential on \`/api\`: ${answer(byTokenAnonymous)} (${fx(byTokenAnonymousFixture)}); with no credential on \`/api/trpc\`, the endpoint the invitation page calls: ${answer(byTokenTrpc)}, keys ${keysOf(trpcData)}, the invited email: ${yesNo(field(trpcData, "email") === address)} (${fx(byTokenTrpcFixture)}); an unknown token: ${answer(byTokenMissing)} (${fx(byTokenMissingFixture)}). Delivery. Through an ntfy channel: ${answer(sendNtfy.exchange)} (${fx(sendNtfyFixture)}); through an email channel whose SMTP server refuses connections: ${answer(sendSmtp.exchange)} after ${seconds(sendSmtp.ms)} (${fx(sendSmtpFixture)}); a channel id that names nothing: ${answer(sendNoChannel.exchange)} (${fx(sendNoChannelFixture)}); an invitation id that names nothing, through the email channel: ${answer(sendNoInvitation.exchange)} (${fx(sendNoInvitationFixture)}). \`user.createUserWithCredentials\` for an email with a pending invitation (${answer(createdUser)}) left that invitation with status ${code(field(secondAfter, "status"))}. Remove: ${answer(removed)} (${fx(removedFixture)}); again: ${answer(removedAgain)} (${fx(removedAgainFixture)}); \`user.getUserByToken\` then ${answer(byTokenAfter)} (${fx(byTokenAfterFixture)}). Inviting the same email again: ${answer(again)}, same id: ${yesNo(sameId)} (${fx(againFixture)}).`,
  });
  note(
    "Invitations",
    "Mail and links",
    "From source: `inviteMember` mails the invite only when `IS_CLOUD` is set; on self-hosted nothing is sent and the row is the only result. The invite link is `<panel>/invitation?token=<invitation id>`, built by `user.sendInvitation` (and answered by it on success) from the panel's host, or its IP and port when no host is set. `user.getUserByToken` is a public procedure; live, the `/api` route refused it without a key while `/api/trpc`, the route the invitation page uses, answered (Q7). The token is the row id, so anyone who can read `organization.allInvitations` (permission `member.create`) holds every pending invitation's token. Nothing expires a row: `expiresAt` is checked when the link is opened and accepted, and old rows stay listed with status `pending` until removed.",
  );
  sdkNotes.push(
    `\`organization.inviteMember\` answers the invitation row and \`user.sendInvitation\` the invite link as a string; neither response is typed (Q7)`,
  );
};

// ---------------------------------------------------------------------------
// Q8: API keys.

const apiKeysPart = async (): Promise<void> => {
  const probe = await createUser("member", "k");
  ok(
    await call("POST", "user.assignPermissions", {
      ...allPermissionsOff(probe.userId),
      canAccessToAPI: true,
    }),
  );
  const session = await signIn(probe);
  const asCookie = required(session.as, "the probe user's session");
  const mint = (
    name: string,
    extra: Record<string, unknown> = { rateLimitEnabled: false },
    as: As = asCookie,
  ) => mintKey(as, SUITE_ORG, `${PREFIX}${name}`, extra);

  // Create.
  const noMetadata = await call("POST", "user.createApiKey", { name: `${PREFIX}k` }, asCookie);
  const noMetadataFixture = fixture(noMetadata, VALIDATION_KEEP, "missing-metadata");
  const longName = await mint("x".repeat(32));
  const longNameFixture = fixture(longName.exchange, VALIDATION_KEEP, "long-name");
  const foreign = await mintKey(asCookie, MISSING_ID, `${PREFIX}k`);
  const foreignFixture = fixture(foreign.exchange, ERROR_KEEP, "not-a-member");
  const shortExpiry = await mint("k-short", { expiresIn: 60 });
  const shortExpiryFixture = fixture(shortExpiry.exchange, KEY_KEEP, "expires-in-60");
  const defaults = await mint("k-default", {});
  const defaultsFixture = fixture(defaults.exchange, KEY_KEEP, "defaults");
  const full = await mint("k-full", {
    prefix: "atest_",
    expiresIn: 2 * DAY_SECONDS,
    rateLimitEnabled: false,
  });
  const fullFixture = fixture(full.exchange, KEY_KEEP, "prefix-expiry");
  const asFull = required(full.as, "the probe user's key");
  const fullBody = full.exchange.body;
  const expiryDays =
    (Date.parse(String(field(fullBody, "expiresAt"))) -
      Date.parse(String(field(fullBody, "createdAt")))) /
    (DAY_SECONDS * 1000);

  // Limits.
  const statuses = async (as: As | undefined, count: number): Promise<Array<number>> => {
    const result: Array<number> = [];
    for (let index = 0; index < count && as !== undefined; index++) {
      result.push((await call("GET", "user.get", {}, as)).status);
    }
    return result;
  };
  const limited = await mint("k-limited", {
    rateLimitEnabled: true,
    rateLimitTimeWindow: 60_000,
    rateLimitMax: 2,
  });
  const limitedFixture = fixture(limited.exchange, KEY_KEEP, "rate-limited");
  const limitedStatuses = await statuses(limited.as, 3);
  const limitedLast =
    limited.as === undefined ? undefined : await call("GET", "user.get", {}, limited.as);
  const limitedLastFixture =
    limitedLast === undefined ? "none" : fixture(limitedLast, ERROR_KEEP, "rate-limited");
  const counted = await mint("k-remaining", { remaining: 1, rateLimitEnabled: false });
  const countedStatuses = await statuses(counted.as, 2);
  const defaultMax = field(defaults.exchange.body, "rateLimitMax");
  const defaultLimited =
    field(defaults.exchange.body, "rateLimitEnabled") === true &&
    typeof defaultMax === "number" &&
    defaultMax <= 20;
  const defaultStatuses =
    defaultLimited && typeof defaultMax === "number"
      ? await statuses(defaults.as, defaultMax + 1)
      : [];

  // Reads.
  const secret = full.key;
  const byKey = await call("GET", "user.get", {}, asFull);
  const byKeyFixture = fixture(byKey, USER_GET_KEEP, "probe-user-key");
  const listed = asArray(field(byKey.body, "user", "apiKeys"));
  const authList = await authCall("GET", "/api-key/list", {}, asCookie);
  const authListFixture = fixture(authList, [
    ...each(KEY_KEEP),
    ...each(KEY_KEEP).map((path) => path.replace(/^\$\[\]/, "$.apiKeys[]")),
    "$.total",
    ...ERROR_KEEP,
  ]);
  const rowsOf = (body: unknown): ReadonlyArray<unknown> =>
    Array.isArray(body) ? body : asArray(field(body, "apiKeys"));
  const authListRows = rowsOf(authList.body);
  const authGet = await authCall(
    "GET",
    "/api-key/get",
    { id: required(full.id, "the key id") },
    asCookie,
  );
  const authGetFixture = fixture(authGet, KEY_KEEP);
  const suiteAll = await call("GET", "user.all");
  const suiteOne = await call("GET", "user.one", { userId: probe.userId });
  const reads = [
    ["`user.get`", byKey],
    ["`/api-key/list`", authList],
    ["`/api-key/get`", authGet],
    ["`user.all`", suiteAll],
    ["`user.one`", suiteOne],
  ] as const;
  const secretIn = reads
    .filter(([, exchange]) => holds(exchange.body, secret))
    .map(([name]) => name);
  const keyField = reads
    .filter(([, exchange]) =>
      [exchange.body, ...rowsOf(exchange.body)].some(
        (item) => typeof field(item, "key") === "string",
      ),
    )
    .map(([name]) => name);
  // Better Auth with an API key and no cookie.
  const sessionByKey = await authCall("GET", "/get-session", {}, asFull);
  const sessionByKeyFixture = fixture(
    sessionByKey,
    ["$.user.email", "$.session.userId", ...ERROR_KEEP],
    "api-key",
  );
  const listByKey = await authCall("GET", "/api-key/list", {}, asFull);
  const listByKeyFixture = fixture(listByKey, ERROR_KEEP, "api-key");

  // No update.
  const update = await authCall(
    "POST",
    "/api-key/update",
    { keyId: full.id, name: `${PREFIX}k-renamed` },
    asCookie,
  );
  const updateFixture = fixture(update, ERROR_KEEP);

  // Delete.
  const otherUser = await call("POST", "user.deleteApiKey", { apiKeyId: full.id });
  const otherUserFixture = fixture(otherUser, ERROR_KEEP, "other-user");
  const child = await mint("k-child", undefined, asFull);
  const childFixture = fixture(child.exchange, KEY_KEEP, "minted-by-key");
  const asChild = required(child.as, "the key minted by a key");
  const deleteParent = await call("POST", "user.deleteApiKey", { apiKeyId: full.id }, asChild);
  const deleteParentFixture = fixture(deleteParent, ["$", ...ERROR_KEEP], "key-that-minted-it");
  const parentAfter = await call("GET", "user.get", {}, asFull);
  const deleteSelf = await call("POST", "user.deleteApiKey", { apiKeyId: child.id }, asChild);
  const deleteSelfFixture = fixture(deleteSelf, ["$", ...ERROR_KEEP], "itself");
  const childAfter = await call("GET", "user.get", {}, asChild);
  const childAfterFixture = fixture(childAfter, ERROR_KEEP, "deleted-key");
  const deleteMissing = await call("POST", "user.deleteApiKey", { apiKeyId: MISSING_ID }, asCookie);
  const deleteMissingFixture = fixture(deleteMissing, ERROR_KEEP, "not-found");
  const authDeleteId = shortExpiry.id ?? defaults.id;
  const authDelete =
    authDeleteId === undefined
      ? undefined
      : await authCall("POST", "/api-key/delete", { keyId: authDeleteId }, asCookie);
  const authDeleteFixture =
    authDelete === undefined ? "none" : fixture(authDelete, ["$", ...ERROR_KEEP]);

  // API access withdrawn after the key exists.
  const late = await mint("k-late");
  const asLate = required(late.as, "a key minted before the permission is withdrawn");
  ok(await call("POST", "user.assignPermissions", allPermissionsOff(probe.userId)));
  const lateRead = await call("GET", "project.all", {}, asLate);
  const lateMint = await mint("k-later", undefined, asLate);
  const lateMintFixture = fixture(lateMint.exchange, ERROR_KEEP, "api-access-withdrawn");
  const removed = await removeUser(probe.userId);
  const lateAfter = await call("GET", "user.get", {}, asLate);

  rows.push({
    id: "Q8",
    claim:
      "`user.createApiKey` creates a key for the caller's own user, bound to `metadata.organizationId` (a membership is required), and answers the key once; no read returns it again. Expiry and rate limits are set at creation only: there is no update. A key made with only `name` and `metadata` gets Better Auth's default rate limit, 10 uses a day, and each tRPC call spends two of them, so such a key stops after 5 calls; `rateLimitEnabled: false` lifts it. Turning `canAccessToAPI` off stops new keys, not existing ones. `user.deleteApiKey` deletes any key of the caller's own user, including the key sending it and the key that minted it, and nothing of another user's.",
    verdict:
      noMetadata.status === 400 &&
      refused(foreign.exchange) &&
      typeof secret === "string" &&
      secretIn.length === 0 &&
      refused(update) &&
      field(defaults.exchange.body, "rateLimitMax") === 10 &&
      defaultStatuses.filter((status) => status === 200).length === 5 &&
      countedStatuses[0] === 401 &&
      lateRead.status === 200 &&
      refused(lateMint.exchange) &&
      refused(otherUser) &&
      deleteParent.status === 200 &&
      parentAfter.status === 401 &&
      deleteSelf.status === 200 &&
      childAfter.status === 401
        ? "confirmed"
        : "partly",
    evidence: `Create, with a probe member's session cookie. Without \`metadata\`: ${answer(noMetadata)}, failing ${failedFields(noMetadata)} (${fx(noMetadataFixture)}); a name of ${PREFIX.length + 32} characters: ${answer(longName.exchange)} (${fx(longNameFixture)}); bound to an organization the user is not in: ${answer(foreign.exchange)} (${fx(foreignFixture)}); \`expiresIn: 60\`: ${answer(shortExpiry.exchange)} (${fx(shortExpiryFixture)}). With only \`name\` and \`metadata\`: ${answer(defaults.exchange)}, keys ${keysOf(defaults.exchange.body)}; \`rateLimitEnabled\` ${code(field(defaults.exchange.body, "rateLimitEnabled"))}, \`rateLimitTimeWindow\` ${code(field(defaults.exchange.body, "rateLimitTimeWindow"))}, \`rateLimitMax\` ${code(defaultMax)}, \`expiresAt\` ${code(field(defaults.exchange.body, "expiresAt"))}, \`metadata\` ${code(field(defaults.exchange.body, "metadata"))} (${fx(defaultsFixture)}). With \`prefix\`, a two-day \`expiresIn\` and \`rateLimitEnabled: false\`: ${answer(full.exchange)}, the key starts with the prefix: ${yesNo(typeof secret === "string" && secret.startsWith("atest_"))}, \`expiresAt\` ${expiryDays.toFixed(2)} days after \`createdAt\` (${fx(fullFixture)}). Limits. \`rateLimitMax: 2\` in a minute (${fx(limitedFixture)}): three calls answered ${list(limitedStatuses.map(String))}, a fourth ${limitedLast === undefined ? "was not sent" : answer(limitedLast)} (${fx(limitedLastFixture)}). \`remaining: 1\`: its first two calls answered ${list(countedStatuses.map(String))}. The key created with the defaults${defaultLimited ? `, called ${defaultStatuses.length} times: ${list(defaultStatuses.map(String))}` : " was not called past a limit"}. Reads. Reads that return the key itself: ${list([...secretIn])}; reads with a \`key\` field (Better Auth's stored hash): ${list([...keyField])}. \`user.get\` lists ${listed.length} key(s) with ${keysOf(listed[0])} (${fx(byKeyFixture)}); Better Auth's \`/api-key/list\` with the cookie: ${answer(authList)}, ${authListRows.length} row(s) with ${keysOf(authListRows[0])} (${fx(authListFixture)}); \`/api-key/get\`: ${answer(authGet)}, \`metadata.organizationId\` is the suite organization: ${yesNo(field(authGet.body, "metadata", "organizationId") === SUITE_ORG)} (${fx(authGetFixture)}). Better Auth with the API key and no cookie: \`/get-session\` ${answer(sessionByKey)} (${fx(sessionByKeyFixture)}), \`/api-key/list\` ${answer(listByKey)} (${fx(listByKeyFixture)}). Update: Better Auth's \`/api-key/update\` ${answer(update)} (${fx(updateFixture)}); tRPC has no update. Delete. The suite key deleting the probe user's key: ${answer(otherUser)} (${fx(otherUserFixture)}). A key minted by the probe key (${answer(child.exchange)}, ${fx(childFixture)}) deleting the key that minted it: ${answer(deleteParent)} (${fx(deleteParentFixture)}), which then answered ${answer(parentAfter)}; deleting itself: ${answer(deleteSelf)} (${fx(deleteSelfFixture)}), and its next call ${answer(childAfter)} (${fx(childAfterFixture)}). An id that names nothing: ${answer(deleteMissing)} (${fx(deleteMissingFixture)}). Better Auth's \`/api-key/delete\` with the cookie: ${authDelete === undefined ? "not sent" : answer(authDelete)} (${fx(authDeleteFixture)}). After \`canAccessToAPI\` was turned off, a key made before answered \`project.all\` ${answer(lateRead)} and minting another ${answer(lateMint.exchange)} (${fx(lateMintFixture)}). \`user.remove\` of the probe user (${answer(removed)}) then left that key answering ${answer(lateAfter)}.`,
  });
  note(
    "API keys",
    "How a key is bound and checked",
    "From source: Better Auth stores a hash of the key in `apikey.key`; `metadata` is written by Dokploy after Better Auth creates the row, which is why the create answer can show it empty. Each request verifies the key, reads `metadata.organizationId`, and refuses with 401 when the key has none or its user is no longer a member there. The rate limit counts per key in Better Auth's own table. `user.get` lists the user's keys with `id`, `name`, `prefix`, `enabled`, `expiresAt` and `createdAt` only, without the organization a key is bound to.",
  );
  sdkNotes.push(
    `\`user.createApiKey\` request matches Dokploy's; its answer (${keysOf(defaults.exchange.body)}) carries the key once and is not marked sensitive (Q8)`,
  );
};
// ---------------------------------------------------------------------------
// The SDK, notes and results.

const SDK_DIR = join(
  PROBES_DIR,
  "..",
  "node_modules",
  "@distilled.cloud",
  "dokploy",
  "src",
  "services",
);

/** Every operation path the published SDK defines, such as `user.createApiKey`. */
const sdkOperations = (): ReadonlySet<string> => {
  const operations = new Set<string>();
  for (const file of readdirSync(SDK_DIR)) {
    const text = readFileSync(join(SDK_DIR, file), "utf8");
    for (const match of text.matchAll(/uri: "\/([^"]+)"/g)) operations.add(match[1] ?? "");
  }
  return operations;
};

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_INTRO: Record<Part, string> = {
  organization: "Organizations",
  members: "Members, roles and the active organization",
  invitations: "Invitations",
  "api-keys": "API keys",
};

const sdkRow = (notes: ReadonlyArray<Notes>): Row => {
  const defined = sdkOperations();
  const used = [...new Set(notes.flatMap((item) => item.operations))].toSorted();
  const missing = used.filter((operation) => !defined.has(operation));
  const auth = [...new Set(notes.flatMap((item) => item.authPaths))].toSorted();
  return {
    id: "Q9",
    claim:
      "The published SDK has every tRPC operation these probes call, with request types that match Dokploy's; what it lacks are the Better Auth endpoints, which take a session cookie: signing in, accepting an invitation, removing a member, switching the active organization and listing or deleting keys. A user's first API key therefore needs that user's session.",
    verdict: missing.length === 0 ? "confirmed" : "partly",
    evidence: `\`@distilled.cloud/dokploy\` defines ${defined.size} operations. Of the ${used.length} tRPC operations the parts called (${list(used.map((item) => `\`${item}\``))}), it lacks ${list(missing.map((item) => `\`${item}\``))}. Better Auth paths under \`/api/auth\` the parts called, none of them in the SDK: ${list(auth.map((item) => `\`${item}\``))}. Every response is typed \`unknown\`. Request types against the live answers: ${list(notes.flatMap((item) => item.sdk)).replaceAll("), ", "); ")}. From source, \`user.createApiKey\` always creates the key for the caller's own user, so the only ways to a probe user's first key are its session cookie or the dashboard; later keys can be minted with an existing key (Q3, Q8).`,
  };
};

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  const order = (id: string) => Number(id.replace(/^Q/, ""));
  const allRows = [
    ...notes.flatMap((item) => item.rows),
    ...(notes.length > 0 ? [sdkRow(notes)] : []),
  ].toSorted((left, right) => order(left.id) - order(right.id));
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    ORG_A_HEADING,
    "",
    `Written by \`probes/org-a.ts\` (\`mise exec -- pnpm probes:org-a\`, or one part at a time with \`mise exec -- node probes/org-a.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}, self-hosted, no license. Parts run: ${runs || "none"}. Everything is named \`${PREFIX}*\`; probe users have \`@example.com\` addresses and made-up passwords. The suite key never sends a write that names its own user, membership, keys or organization (other than binding a new key to that organization), and never \`organization.setDefault\` or \`user.update\`; whatever could lock a user out ran on probe users and probe organizations. Probe users signed in with their own passwords to get session cookies for the Better Auth calls; the suite user's session was not used. API keys, key prefixes, session tokens and cookies, invitation ids (which are the invitation tokens) and the panel's address are replaced with placeholders such as \`<api key>\` and \`<invitation id>\`, and made-up passwords with \`canary-<redacted>\`. Fixtures are under \`probes/fixtures/org-a/<part>/\`. The Dokploy source read alongside is the \`canary\` branch labelled v0.31.4; verdicts rest on the live answers.`,
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...allRows.map(
      (row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`,
    ),
    ...Map.groupBy(
      notes.flatMap((item) => item.sections),
      (section) => section.name,
    )
      .entries()
      .flatMap(([name, grouped]) => [
        "",
        `### ${name}`,
        "",
        "| Topic | Evidence |",
        "|---|---|",
        ...grouped.flatMap((section) =>
          section.items.map((entry) => `| ${cell(entry.topic)} | ${cell(entry.evidence)} |`),
        ),
      ]),
    "",
    "### Clean-up",
    "",
    "| Part | After the run |",
    "|---|---|",
    ...notes.map(
      (item) => `| ${PART_INTRO[item.part]} (\`${item.part}\`) | ${cell(item.cleanup)} |`,
    ),
    "",
  ].join("\n");
};

const RUNNERS: Record<Part, () => Promise<void>> = {
  organization: organizationPart,
  members: membersPart,
  invitations: invitationsPart,
  "api-keys": apiKeysPart,
};

const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  sdkNotes = [];
  called.clear();
  authPaths.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  const sweptTotal = Object.values(swept).reduce((sum, count) => sum + count, 0);
  if (sweptTotal > 0) {
    console.log(`org-a probes: removed ${JSON.stringify(swept)} left by an earlier run.`);
  }
  let failure: unknown;
  try {
    await RUNNERS[part]();
  } catch (error) {
    failure = error;
  }
  const final = await sweep();
  const left = await leftovers();
  const counts = Object.entries(left.counts)
    .map(([operation, count]) => `\`${operation}\` ${count}`)
    .join(", ");
  const cleanup = `Rows named \`${ANY_PREFIX}*\` left: ${counts} (\`${part}/*.after-cleanup.json\`). The final sweep removed ${final.users} user(s), ${final.invitations} invitation(s), ${final.notifications} notification channel(s), ${final.organizations} organization(s) and ${final.keys} key(s) of the suite user. The suite key still answers \`user.get\` as the owner of the recorded organization, whose name still holds the marker, with the same keys as before the run: ${yesNo(left.suiteIntact)}.`;
  const dirty =
    Object.values(left.counts).reduce((sum, count) => sum + count, 0) > 0 || !left.suiteIntact;
  console.log(`org-a probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`org-a probes: ${part} failed: ${printable(errorText(failure))}`);
    if (failure instanceof Error && failure.stack !== undefined) {
      console.error(printable(failure.stack));
    }
    return false;
  }
  const notes: Notes = {
    part,
    date: new Date().toISOString().slice(0, 10),
    version: record.dokployVersion,
    rows,
    sections: [...sections].map(([name, items]) => ({ name, items })),
    operations: [...called].toSorted(),
    authPaths: [...authPaths].toSorted(),
    sdk: sdkNotes,
    cleanup,
  };
  writeSafe(notesPath(part), `${safeText(JSON.stringify(redact(notes), null, 2), "notes")}\n`);
  for (const row of rows) console.log(`org-a probes: ${row.id} ${row.verdict}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `org-a probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  suite = await readSuite();
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) clean = (await runPart(part)) && clean;
  const text = joinResults({ ...readResults(), orgA: resultText() });
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `org-a probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets found in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries found in ${scan.withCanary} file(s)`}.`,
  );
  return clean && scan.withSecret + scan.withCanary === 0 ? 0 : 1;
};

process.exitCode = await main();
