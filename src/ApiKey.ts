import { randomBytes } from "node:crypto";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Data, Effect, Redacted, Result } from "effect";
import { RequestFailed } from "./api/errors.ts";
import * as OrganizationApi from "./api/organization.ts";
import * as UserApi from "./api/user.ts";
import { currentScope } from "./internal/OrgScope.ts";
import { requireRelease } from "./internal/Release.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.ApiKey";

/** A limit of `max` requests per `timeWindowMs`. Each tRPC call spends two. */
export interface ApiKeyRateLimit {
  readonly timeWindowMs: number;
  readonly max: number;
}

/**
 * The projects, environments and services a restricted key reaches, each by
 * its own id: a project's id does not include what is in it. A list left out
 * is empty.
 */
export interface ApiKeyResources {
  readonly accessedProjects?: ReadonlyArray<string>;
  readonly accessedEnvironments?: ReadonlyArray<string>;
  readonly accessedServices?: ReadonlyArray<string>;
}

/** What a key with `custom` access may do besides using what it reaches. One left out is off. */
export type ApiKeyCapabilities = { readonly [K in UserApi.ApiKeyCapability]?: boolean };

/**
 * What a key may do, never more than its user may. `resources` left out is
 * everything the user reaches. `readOnly` reads without secrets, `custom`
 * acts as a member with the capabilities given, and `role` acts with a
 * custom role, which needs a Dokploy enterprise license.
 */
export type ApiKeyAccess =
  | { readonly type: "readOnly"; readonly resources?: ApiKeyResources }
  | {
      readonly type: "custom";
      readonly capabilities: ApiKeyCapabilities;
      readonly resources?: ApiKeyResources;
    }
  | { readonly type: "role"; readonly role: string; readonly resources?: ApiKeyResources };

export interface ApiKeyProps {
  /**
   * The organization the key acts in. Defaults to the one the provider's
   * own API key acts in. The provider's user must be a member there; an
   * `Organization` output qualifies.
   */
  organizationId?: string;
  /** The start of the key, 1 to 32 letters, digits, `-` or `_`. */
  prefix?: string;
  /** Seconds until the key expires, from one day to 365 days. Defaults to never. */
  expiresInSeconds?: number;
  /**
   * Defaults to no limit. Dokploy's own default, which this provider never
   * uses, allows 10 uses a day, which is 5 calls.
   */
  rateLimit?: ApiKeyRateLimit;
  /**
   * Defaults to full access. Needs Dokploy v0.32.0; the provider refuses it
   * on an earlier release, which would mint a full-access key. The provider
   * itself needs a full-access key, so do not run it with one limited here.
   */
  access?: ApiKeyAccess;
}

export interface ApiKeyAttributes {
  apiKeyId: string;
  /** The key's name in Dokploy: a random token, which identifies it for its whole life. */
  name: string;
  /** The organization the key acts in. */
  organizationId: string;
  /** The user the key belongs to: the provider's own user when it was made. */
  userId: string;
  prefix: string | null;
  /** The first characters of the key, which Dokploy shows. */
  start: string | null;
  expiresAt: string | null;
  expiresInSeconds?: number;
  rateLimit?: ApiKeyRateLimit;
  /**
   * What the key may do, as declared, every capability and list given.
   * Absent for full access. When the live key holds another access than
   * declared, a refresh or drift detection reads that one here.
   */
  access?: ApiKeyAccess;
  /** The key. Dokploy answers it once, at create; no read returns it. */
  key: Redacted.Redacted<string>;
  /** The Dokploy instance and the organization of the provider's own API key. */
  target: TargetStamp;
}

/**
 * What state holds from right before the create is sent until its answer
 * arrives: the name it sends, the user it is sent as and the access it
 * declares.
 */
interface ApiKeyAttempt {
  readonly name: string;
  readonly userId: string;
  readonly organizationId: string;
  readonly target: TargetStamp;
  readonly access?: ApiKeyAccess;
  /**
   * With `access`: the create inserts no key any more. Dokploy refused it
   * before the insert or answered it, or its key was found and deleted.
   */
  readonly settled?: true;
  readonly apiKeyId?: undefined;
}

type Recorded = ApiKeyAttributes | ApiKeyAttempt;

export type ApiKey = Resource<"Dokploy.ApiKey", ApiKeyProps, ApiKeyAttributes, never, Providers>;

/**
 * An API key of the provider's own Dokploy user, which acts in one
 * organization that user belongs to. Its `key` attribute is the secret,
 * `Redacted`, for another stack or service to use.
 *
 * With `access`, the key is limited, and the provider keeps its secret only
 * once a read shows that Dokploy limited it. Dokploy has no update for a
 * key, so every prop change replaces it: the new key is made first, then
 * the old one is deleted. Destroy refuses to delete the key the provider
 * itself acts with. Existing keys cannot be adopted.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const ci = yield* Dokploy.ApiKey("CiKey", { expiresInSeconds: 90 * 24 * 60 * 60 });
 * // ci.key is Redacted: hand it to the CI system's secret store.
 * ```
 */
export const ApiKey = Resource<ApiKey>(TYPE);

/** A prop is invalid. Nothing was sent. */
export class ApiKeyInvalidProps extends Data.TaggedError("Dokploy.ApiKeyInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy ApiKey ${this.reason} Nothing was written.`;
  }
}

/**
 * The declaration asks for something this provider does not do: adopt an
 * existing key, manage keys on Dokploy Cloud, or replace a key that
 * `RemovalPolicy.retain()` keeps with one of another `access`. Nothing was
 * written.
 */
export class ApiKeyUnsupported extends Data.TaggedError("Dokploy.ApiKeyUnsupported")<{
  readonly reason: "adoption" | "cloud" | "retained";
  /** For `retained`: the key that would stay. */
  readonly apiKeyId?: string;
}> {
  override get message() {
    switch (this.reason) {
      case "adoption":
        return "Adopting an existing Dokploy API key is not supported: its secret cannot be read. Nothing was written. Remove apiKeyId to make a new key.";
      case "cloud":
        return "This provider manages API keys on self-hosted Dokploy only, not Dokploy Cloud, so nothing was written.";
      case "retained":
        return `Dokploy API key ${this.apiKeyId} is kept by RemovalPolicy.retain(), so no key of another access replacing it was made: the old key would go on working with its own access, and state would forget it. Deploy without retain() so the old key is deleted, then add retain() back.`;
    }
  }
}

/** The provider's user is not a member of the organization the key would act in. */
export class ApiKeyOrganizationNotJoined extends Data.TaggedError(
  "Dokploy.ApiKeyOrganizationNotJoined",
)<{
  readonly organizationId: string;
}> {
  override get message() {
    return `The user of the provider's API key is not a member of organization ${this.organizationId}, so no key can act there. Nothing was written.`;
  }
}

/**
 * The provider now acts as another Dokploy user than the one the key was
 * made for. Dokploy shows each user only its own keys, so this key can be
 * neither read nor deleted, and nothing was changed.
 */
export class ApiKeyIssuerChanged extends Data.TaggedError("Dokploy.ApiKeyIssuerChanged")<{
  readonly fqn: string;
  readonly userId: string;
}> {
  override get message() {
    return `The Dokploy API key of ${this.fqn} belongs to user ${this.userId}, and the provider's API key now acts as another user, who cannot see or delete it. Nothing was changed. Use an API key of user ${this.userId}.`;
  }
}

/**
 * The create's answer was lost, so the key's secret is unknown. Nothing
 * claims or deletes a key by a name anyone may have read since: check by
 * hand.
 */
export class ApiKeyCreateLost extends Data.TaggedError("Dokploy.ApiKeyCreateLost")<{
  readonly fqn: string;
  /** The name the create sent. */
  readonly keyName: string;
  /** Keys of the user that hold the name now, or undefined when they were not listed. */
  readonly apiKeyIds?: ReadonlyArray<string>;
  /**
   * The key was declared with `access` and the create may still insert it,
   * with full access, so no deploy makes another until state forgets it.
   */
  readonly unsettled?: true;
}> {
  override get message() {
    const found =
      this.apiKeyIds === undefined
        ? "Which keys hold that name was not checked."
        : this.apiKeyIds.length === 0
          ? "No key holds that name now."
          : `Keys holding it: ${this.apiKeyIds.join(", ")}.`;
    const next =
      this.unsettled === true
        ? "Dokploy may still make the key, and with full access, so no deploy makes another. Once no key holds that name, remove the declaration and deploy, which forgets the attempt, then declare the key again. That deploy refuses while a key holds the name, except under RemovalPolicy.retain(), which forgets the attempt unchecked. Under RemovalPolicy.protect(), run `alchemy state rm <stack>/<stage>/<resource>` instead: it forgets just this resource and changes state only."
        : "Deploy and destroy both refuse while a key holds that name.";
    return `The answer to the create of the Dokploy API key of ${this.fqn}, named ${this.keyName}, was lost or discarded, so its secret is unknown and nothing claims the key. ${found} In the dashboard (Settings, Profile, API keys), check that each key named ${this.keyName} is the one that create made before you delete it, and leave any you are not sure of. ${next}`;
  }
}

/**
 * Dokploy made a key with a declared `access`, and lost its answer or did
 * not show that the key is limited so: Dokploy mints the key first and
 * limits it after. The run that made the key deleted it, or could not. Its
 * secret is kept nowhere.
 */
export class ApiKeyAccessNotApplied extends Data.TaggedError("Dokploy.ApiKeyAccessNotApplied")<{
  readonly fqn: string;
  readonly apiKeyIds: ReadonlyArray<string>;
  /** Whether a read showed the keys gone. */
  readonly deleted: boolean;
}> {
  override get message() {
    const ids = this.apiKeyIds.join(", ");
    const outcome = this.deleted
      ? "The key was deleted. Deploy again."
      : `The key could not be deleted, so it may still work with more access than declared: delete ${ids} in the dashboard (Settings, Profile, API keys) now. Deploy and destroy both refuse while it exists.`;
    return `Dokploy made the API key ${ids} for ${this.fqn}, but its answer was lost or it did not show the declared access on the key. Its secret was not kept. ${outcome}`;
  }
}

/** The key with the recorded id no longer holds the recorded name. Nothing was changed. */
export class ApiKeyIdentityChanged extends Data.TaggedError("Dokploy.ApiKeyIdentityChanged")<{
  readonly apiKeyId: string;
}> {
  override get message() {
    return `Dokploy API key ${this.apiKeyId} no longer holds the name this resource gave it, so it is not shown to be this resource's. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * The key is the one the provider acts with, or state holds no secret to
 * compare with it. Dokploy lets a key delete itself, so nothing was deleted.
 */
export class ApiKeyIsCredential extends Data.TaggedError("Dokploy.ApiKeyIsCredential")<{
  readonly apiKeyId: string;
}> {
  override get message() {
    return `Dokploy API key ${this.apiKeyId} is the key this provider acts with, or state holds no secret to compare with it, so it was not deleted: the run would lose its own access. Destroy it with another API key of the same user.`;
  }
}

/**
 * The declared props differ from the key's, and this deploy would keep the
 * key in place, as when it resumes it after a destroy that did not finish.
 * A key cannot change, so nothing was changed.
 */
export class ApiKeyPropsChanged extends Data.TaggedError("Dokploy.ApiKeyPropsChanged")<{
  readonly apiKeyId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy API key ${this.apiKeyId} was made with another ${this.fields.join(", ")} than declared, and this deploy would keep it rather than replace it, as when it resumes the key after a destroy that did not finish. Nothing was changed. Deploy it with the props it was made with, then change them in a later deploy.`;
  }
}

/** The key the state records no longer exists, and this deploy would keep it. */
export class ApiKeyGone extends Data.TaggedError("Dokploy.ApiKeyGone")<{
  readonly apiKeyId: string;
}> {
  override get message() {
    return `Dokploy API key ${this.apiKeyId}, which the state records, no longer exists, and this deploy would keep it rather than replace it, as when it resumes the key after a destroy that did not finish. Nothing was made in its place, and another deploy resumes it again. Finish the destroy, or deploy once without its declaration, then declare it again.`;
  }
}

/** Dokploy answered the delete, but the key is still there. */
export class ApiKeyDeleteUnconfirmed extends Data.TaggedError("Dokploy.ApiKeyDeleteUnconfirmed")<{
  readonly apiKeyId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of API key ${this.apiKeyId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The key would be made where state cannot record the attempt first, as
 * in drift repair, so its secret could be lost. Nothing was written.
 */
export class ApiKeyRepairNeedsDeploy extends Data.TaggedError("Dokploy.ApiKeyRepairNeedsDeploy")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy API key of ${this.fqn} would be made again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ApiKeyTypeChanged extends Data.TaggedError("Dokploy.ApiKeyTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("ApiKey", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class ApiKeyRenameUnsupported extends Data.TaggedError("Dokploy.ApiKeyRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("ApiKey", this.fqn, this.formerFqns);
  }
}

/** The props, checked. `organizationId` is undefined for the provider's own organization. */
export interface DesiredApiKey {
  readonly organizationId: string | undefined;
  readonly prefix: string | undefined;
  readonly expiresInSeconds: number | undefined;
  readonly rateLimit: ApiKeyRateLimit | undefined;
  readonly access: UserApi.StoredAccess | undefined;
}

const DAY = 24 * 60 * 60;
// Better Auth's bounds for a key's lifetime, in whole days.
const MIN_EXPIRY = DAY;
const MAX_EXPIRY = 365 * DAY;
const PREFIX = /^[A-Za-z0-9_-]{1,32}$/;
// Dokploy stores a rate limit's window and maximum in PostgreSQL integer columns.
const MAX_INTEGER = 2_147_483_647;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const invalid = (field: string, reason: string) => new ApiKeyInvalidProps({ field, reason });

const RESOURCE_LISTS = ["accessedProjects", "accessedEnvironments", "accessedServices"] as const;

const isIds = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((id) => typeof id === "string" && id.trim() !== "");

/** The first key of `value` that `known` does not hold. */
const unknownKey = (value: Record<string, unknown>, known: ReadonlyArray<string>) =>
  Object.keys(value).find((key) => value[key] !== undefined && !known.includes(key));

const ACCESS_KEYS = {
  readOnly: ["type", "resources"],
  custom: ["type", "capabilities", "resources"],
  role: ["type", "role", "resources"],
} as const;

/**
 * The declared access with every field filled in as Dokploy stores it, each
 * list sorted and without repeats, so two of them compare as JSON.
 */
const checkAccess = Effect.fn(function* (value: unknown) {
  if (
    !isRecord(value) ||
    typeof value.type !== "string" ||
    !Object.hasOwn(ACCESS_KEYS, value.type)
  ) {
    return yield* invalid("access", 'must be an object with type "readOnly", "custom" or "role".');
  }
  const type = value.type as keyof typeof ACCESS_KEYS;
  const extra = unknownKey(value, ACCESS_KEYS[type]);
  if (extra !== undefined) {
    return yield* invalid(`access.${extra}`, `is not a field of ${type} access.`);
  }
  let resources: UserApi.StoredAccess["resources"] = null;
  if (value.resources !== undefined) {
    const given = value.resources;
    if (!isRecord(given)) return yield* invalid("access.resources", "must be an object.");
    const other = unknownKey(given, RESOURCE_LISTS);
    if (other !== undefined) {
      return yield* invalid(`access.resources.${other}`, "is not a list of resources.");
    }
    const lists: Partial<Record<(typeof RESOURCE_LISTS)[number], ReadonlyArray<string>>> = {};
    for (const key of RESOURCE_LISTS) {
      const ids = given[key] ?? [];
      if (!isIds(ids)) return yield* invalid(`access.resources.${key}`, "must be a list of ids.");
      lists[key] = [...new Set(ids)].sort();
    }
    resources = lists as NonNullable<typeof resources>;
  }
  if (type === "readOnly") return { type, resources } satisfies UserApi.StoredAccess;
  if (type === "role") {
    const { role } = value;
    if (typeof role !== "string" || role.trim() === "") {
      return yield* invalid("access.role", "must be the name of a custom role.");
    }
    return { type, role, resources } satisfies UserApi.StoredAccess;
  }
  const given = value.capabilities;
  if (!isRecord(given)) return yield* invalid("access.capabilities", "must be an object.");
  const other = unknownKey(given, UserApi.API_KEY_CAPABILITIES);
  if (other !== undefined) {
    return yield* invalid(`access.capabilities.${other}`, "is not a capability.");
  }
  for (const key of UserApi.API_KEY_CAPABILITIES) {
    if (given[key] !== undefined && typeof given[key] !== "boolean") {
      return yield* invalid(`access.capabilities.${key}`, "must be a boolean.");
    }
  }
  const capabilities = Object.fromEntries(
    UserApi.API_KEY_CAPABILITIES.map((key) => [key, given[key] === true]),
  ) as Record<UserApi.ApiKeyCapability, boolean>;
  return { type, capabilities, resources } satisfies UserApi.StoredAccess;
});

/** The access as attributes and attempts hold it: no `resources` for everything the user reaches. */
const accessAttribute = (access: UserApi.StoredAccess | undefined) => {
  if (access === undefined) return {};
  const { resources, ...rest } = access;
  return { access: (resources === null ? rest : access) as ApiKeyAccess };
};

/** An access without its resources, as text that compares. */
const grantOf = (access: ApiKeyAccess | UserApi.StoredAccess) =>
  JSON.stringify([
    access.type,
    access.type === "role" ? access.role : null,
    access.type === "custom"
      ? UserApi.API_KEY_CAPABILITIES.map((key) => access.capabilities[key] === true)
      : null,
  ]);

const resourcesOf = (access: ApiKeyAccess | UserApi.StoredAccess) =>
  access.resources == null
    ? null
    : RESOURCE_LISTS.map((key) => [...new Set(access.resources![key] ?? [])].sort());

/** Whether two accesses are the same, or both full. */
const sameAccess = (
  a: ApiKeyAccess | UserApi.StoredAccess | undefined,
  b: ApiKeyAccess | UserApi.StoredAccess | undefined,
) =>
  a === undefined || b === undefined
    ? a === b
    : grantOf(a) === grantOf(b) &&
      JSON.stringify(resourcesOf(a)) === JSON.stringify(resourcesOf(b));

/**
 * Whether a key with this access can add to each of {@link RESOURCE_LISTS}.
 * Dokploy adds what a restricted key creates (`grantToCurrentApiKey` in
 * `P/services/api-key-access.ts`): a project with its first environment, and
 * the services of a project it duplicates, need only `canCreateProjects`
 * (`create` and `duplicate` in `R/project.ts`). What a role may create is
 * not read, so its lists may grow.
 */
const growingLists = (access: ApiKeyAccess): ReadonlyArray<boolean> => {
  if (access.type !== "custom") return RESOURCE_LISTS.map(() => access.type === "role");
  const { canCreateProjects, canCreateEnvironments, canCreateServices } = access.capabilities;
  return [
    canCreateProjects === true,
    canCreateProjects === true || canCreateEnvironments === true,
    canCreateProjects === true || canCreateServices === true,
  ];
};

/**
 * Whether a key made with `declared` still holds it: its lists are as
 * declared, or longer where {@link growingLists} says the key adds to them.
 */
const holdsAccess = (live: UserApi.StoredAccess | undefined, declared: ApiKeyAccess) => {
  if (live === undefined || grantOf(live) !== grantOf(declared)) return false;
  const [has, wants] = [resourcesOf(live), resourcesOf(declared)];
  if (has === null || wants === null) return has === wants;
  const grows = growingLists(declared);
  return wants.every(
    (ids, index) =>
      ids.every((id) => has[index]!.includes(id)) &&
      (grows[index] === true || has[index]!.length === ids.length),
  );
};

/** Check the props before any request. The first refusal names a field, never a value. */
export const checkProps = Effect.fn(function* (props: ApiKeyProps) {
  if (isRecord(props) && "apiKeyId" in props) {
    return yield* new ApiKeyUnsupported({ reason: "adoption" });
  }
  const { organizationId, prefix, expiresInSeconds, rateLimit, access } = props ?? {};
  if (
    organizationId !== undefined &&
    (typeof organizationId !== "string" || organizationId === "")
  ) {
    return yield* invalid("organizationId", "must be a non-empty string.");
  }
  if (prefix !== undefined && (typeof prefix !== "string" || !PREFIX.test(prefix))) {
    return yield* invalid("prefix", "must be 1 to 32 letters, digits, - or _.");
  }
  if (
    expiresInSeconds !== undefined &&
    (!isPositiveInteger(expiresInSeconds) ||
      expiresInSeconds < MIN_EXPIRY ||
      expiresInSeconds > MAX_EXPIRY)
  ) {
    return yield* invalid(
      "expiresInSeconds",
      `must be a whole number of seconds from ${MIN_EXPIRY} (one day) to ${MAX_EXPIRY} (365 days), the range Dokploy allows.`,
    );
  }
  if (
    rateLimit !== undefined &&
    (!isRecord(rateLimit) ||
      !isPositiveInteger(rateLimit.timeWindowMs) ||
      !isPositiveInteger(rateLimit.max) ||
      rateLimit.timeWindowMs > MAX_INTEGER ||
      rateLimit.max > MAX_INTEGER)
  ) {
    return yield* invalid(
      "rateLimit",
      `must hold a whole timeWindowMs and max, each from 1 to ${MAX_INTEGER}, the largest Dokploy stores.`,
    );
  }
  return {
    organizationId,
    prefix,
    expiresInSeconds,
    rateLimit:
      rateLimit === undefined
        ? undefined
        : { timeWindowMs: rateLimit.timeWindowMs, max: rateLimit.max },
    access: access === undefined ? undefined : yield* checkAccess(access),
  } satisfies DesiredApiKey;
});

/**
 * The name a create sends, which the key keeps for its life: a random token
 * no other key holds, at most the 32 characters Dokploy allows.
 */
const newName = () => `alchemy-k-${randomBytes(11).toString("hex")}`;

/** The props of `recorded` that differ from the checked props, the organization resolved. */
const changedFields = (
  desired: DesiredApiKey,
  organizationId: string,
  recorded: ApiKeyAttributes,
) => {
  const fields: Array<string> = [];
  if (organizationId !== recorded.organizationId) fields.push("organizationId");
  if ((desired.prefix ?? null) !== recorded.prefix) fields.push("prefix");
  if (desired.expiresInSeconds !== recorded.expiresInSeconds) fields.push("expiresInSeconds");
  const [a, b] = [desired.rateLimit, recorded.rateLimit];
  if (a?.timeWindowMs !== b?.timeWindowMs || a?.max !== b?.max) fields.push("rateLimit");
  if (!sameAccess(desired.access, recorded.access)) fields.push("access");
  return fields;
};

/**
 * The member row the provider acts as, after failing unless it is the
 * user the key was made for: each user sees only its own keys, so another
 * user's would read as absent.
 */
const checkIssuer = Effect.fn(function* (fqn: string, recorded: Recorded) {
  const scope = yield* currentScope;
  if (scope.userId !== recorded.userId) {
    return yield* new ApiKeyIssuerChanged({ fqn, userId: recorded.userId });
  }
  return scope;
});

const findKey = (apiKeyId: string) =>
  Effect.map(UserApi.apiKeys(), (keys) => keys.find((key) => key.id === apiKeyId));

/** The ids of the user's keys named `name`. */
const keysNamed = (name: string) =>
  Effect.map(UserApi.apiKeys(), (keys) =>
    keys.filter((key) => key.name === name).map((key) => key.id),
  );

/**
 * Whether the key exists and holds the access it was made with, read once
 * per deploy plan, as `diff` may run more than once.
 */
const keyStands = (recorded: ApiKeyAttributes) =>
  Effect.map(
    findKey(recorded.apiKeyId),
    (key) =>
      key !== undefined &&
      (recorded.access === undefined || holdsAccess(UserApi.storedAccess(key), recorded.access)),
  ).pipe(
    cached(
      JSON.stringify([
        "exists",
        "api-key",
        recorded.target.origin,
        recorded.target.organizationId,
        recorded.target.instanceId,
        recorded.apiKeyId,
      ]),
    ),
  );

/** Delete `apiKeyIds`: whether a read then showed them gone. */
const deleteKeys = (apiKeyIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* Effect.forEach(apiKeyIds, (id) =>
      UserApi.deleteApiKey(id).pipe(Effect.catchTag("Dokploy.ApiKeyNotFound", () => Effect.void)),
    );
    return (yield* UserApi.apiKeys()).every((key) => !apiKeyIds.includes(key.id));
  }).pipe(Effect.orElseSucceed(() => false));

/**
 * Fail while `RemovalPolicy.retain()` would keep a key of another access
 * than declared beside its replacement, working and in no state: the key of
 * `recorded`, or one of an older generation a replacement has not removed.
 */
const refuseRetained = Effect.fn(function* (
  fqn: string,
  recorded: Recorded | undefined,
  declared: UserApi.StoredAccess | undefined,
) {
  if ((yield* Stack).resources[fqn]?.RemovalPolicy !== "retain") return;
  const row = yield* stateRow(fqn, TYPE);
  const generations: Array<Recorded | undefined> = [recorded];
  let old = row?.status === "replacing" || row?.status === "replaced" ? row.old : undefined;
  while (old !== undefined) {
    generations.push(old.attr as Recorded | undefined);
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  for (const generation of generations) {
    if (generation?.apiKeyId === undefined) continue;
    const live = yield* findKey(generation.apiKeyId);
    if (live === undefined) continue;
    const kept =
      sameAccess(declared, generation.access) &&
      (generation.access === undefined ||
        holdsAccess(UserApi.storedAccess(live), generation.access));
    if (!kept) {
      return yield* new ApiKeyUnsupported({ reason: "retained", apiKeyId: generation.apiKeyId });
    }
  }
});

/**
 * Fail with `ApiKeyCreateLost` while a key holds the name of an attempt that
 * made no recorded key. Before another create, fail too while a create of a
 * limited key is not settled: it may still insert one, with full access.
 */
const refuseLostAttempt = Effect.fn(function* (
  fqn: string,
  attempt: ApiKeyAttempt,
  next: "create" | "forget",
) {
  const apiKeyIds = yield* keysNamed(attempt.name);
  const open = attempt.access !== undefined && attempt.settled !== true;
  if (apiKeyIds.length > 0 || (open && next === "create")) {
    return yield* new ApiKeyCreateLost({
      fqn,
      keyName: attempt.name,
      apiKeyIds,
      ...(open ? { unsettled: true } : {}),
    });
  }
});

/**
 * Fail unless the key is not the one the provider acts with, compared in
 * memory: Dokploy lets a key delete itself. The credential is compared as
 * Dokploy receives it: `fetch` strips surrounding whitespace from a header.
 */
const refuseOwnCredential = Effect.fn(function* (recorded: ApiKeyAttributes) {
  const { apiKey } = yield* yield* Credentials;
  const key = Redacted.isRedacted(recorded.key) ? Redacted.value(recorded.key) : undefined;
  if (typeof key !== "string" || key === "" || key === Redacted.value(apiKey).trim()) {
    return yield* new ApiKeyIsCredential({ apiKeyId: recorded.apiKeyId });
  }
});

/**
 * Whether a failed create is an answer that proves no key was made: a
 * refusal before Better Auth inserts the row. Anything else, a 500 or a
 * lost answer included, may have made one.
 */
const refusedBeforeCreate = (error: unknown) =>
  error instanceof UserApi.NotAMember ||
  error instanceof UserApi.ApiKeyRoleRefused ||
  error instanceof UserApi.ApiKeyResourcesRefused ||
  (error instanceof RequestFailed &&
    (["BadRequest", "Unauthorized", "Forbidden"].includes(error.reason) ||
      (error.reason === "InternalServerError" && error.description !== undefined)));

const renamed = (fqn: string) =>
  refuseRename(fqn, (formerFqns) => new ApiKeyRenameUnsupported({ fqn, formerFqns }));

const typeChanged = (fqn: string) => refuseTypeChange(fqn, TYPE, ApiKeyTypeChanged);

export const ApiKeyProvider = () =>
  Provider.succeed(ApiKey, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["apiKeyId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const desired = isResolved(news) ? yield* checkProps(news as ApiKeyProps) : undefined;
      if (desired?.access !== undefined) yield* requireRelease("ApiKey access");
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // Before any replacement is planned: another user could not delete this key.
      const scope = yield* checkIssuer(fqn, recorded);
      // An access not known yet is compared in reconcile, before the create.
      const access = (news as { readonly access?: unknown }).access;
      if (isResolved(access)) {
        yield* refuseRetained(
          fqn,
          recorded,
          access === undefined ? undefined : (desired?.access ?? (yield* checkAccess(access))),
        );
      }
      if (recorded.apiKeyId === undefined) return undefined;
      const replace = { action: "replace" } as const;
      // Dokploy cannot change a key: a prop not known yet may differ.
      if (desired === undefined) return replace;
      const organizationId = desired.organizationId ?? scope.organizationId;
      if (changedFields(desired, organizationId, recorded).length > 0) return replace;
      return (yield* keyStands(recorded)) ? undefined : replace;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces,
      // and is made only by the user who can delete that generation.
      if (previous !== undefined) {
        yield* target.bind(previous.target);
        yield* checkIssuer(fqn, previous);
      }
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.apiKeyId === undefined) return output;
        yield* checkIssuer(fqn, recorded);
        const live = yield* findKey(recorded.apiKeyId);
        if (live === undefined) return undefined;
        if (live.name !== recorded.name) {
          return yield* new ApiKeyIdentityChanged({ apiKeyId: recorded.apiKeyId });
        }
        const { access, ...rest } = recorded;
        const seen = { ...rest, expiresAt: live.expiresAt };
        if (access === undefined) return seen;
        // Another access than declared shows as drift, what the key added does not.
        const held = UserApi.storedAccess(live);
        return holdsAccess(held, access)
          ? { ...seen, access }
          : { ...seen, ...accessAttribute(held) };
      }
      // With no state row, the engine admits a fresh declaration before it
      // records it, so its props are checked here. With a row, it recovers
      // an attempt it recorded, which reconcile handles.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as ApiKeyProps);
      }
      // A create is sent only once its attempt is in state, so nothing is
      // claimed by its name.
      return undefined;
    }),

    /** Keys carry no marker a scan could trust, so leak scans and nuke cannot find them. */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      if (stamp.instanceId === undefined) return yield* new ApiKeyUnsupported({ reason: "cloud" });
      // An earlier release would drop the access and mint a full-access key.
      if (desired.access !== undefined) yield* requireRelease("ApiKey access");
      const scope =
        recorded === undefined ? yield* currentScope : yield* checkIssuer(fqn, recorded);
      const organizationId = desired.organizationId ?? scope.organizationId;
      yield* refuseRetained(fqn, undefined, desired.access);

      if (recorded?.apiKeyId !== undefined) {
        // The engine keeps a key in place only when it resumes one whose
        // destroy did not finish, or when it is forced to update: every
        // change of props is planned as a replacement.
        const { apiKeyId } = recorded;
        const live = yield* findKey(apiKeyId);
        if (live === undefined) return yield* new ApiKeyGone({ apiKeyId });
        if (live.name !== recorded.name) return yield* new ApiKeyIdentityChanged({ apiKeyId });
        const fields = changedFields(desired, organizationId, recorded);
        if (
          recorded.access !== undefined &&
          !fields.includes("access") &&
          !holdsAccess(UserApi.storedAccess(live), recorded.access)
        ) {
          fields.push("access");
        }
        if (fields.length > 0) return yield* new ApiKeyPropsChanged({ apiKeyId, fields });
        return { ...recorded, expiresAt: live.expiresAt };
      }

      const joined = yield* OrganizationApi.all();
      if (!joined.some((organization) => organization.id === organizationId)) {
        return yield* new ApiKeyOrganizationNotJoined({ organizationId });
      }
      yield* target.assertWritable;
      if (recorded !== undefined) yield* refuseLostAttempt(fqn, recorded, "create");
      const attempt: ApiKeyAttempt = {
        name: newName(),
        userId: scope.userId,
        organizationId,
        target: stamp,
        ...accessAttribute(desired.access),
      };
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      if (!(yield* checkpoint(attempt))) return yield* new ApiKeyRepairNeedsDeploy({ fqn });
      const settle =
        attempt.access === undefined ? Effect.void : checkpoint({ ...attempt, settled: true });
      const sent = yield* Effect.result(
        UserApi.createApiKey({
          name: attempt.name,
          boundTo: organizationId,
          ...(desired.prefix === undefined ? {} : { prefix: desired.prefix }),
          ...(desired.expiresInSeconds === undefined
            ? {}
            : { expiresInSeconds: desired.expiresInSeconds }),
          ...(desired.rateLimit === undefined ? {} : { rateLimit: desired.rateLimit }),
          ...(desired.access === undefined ? {} : { access: desired.access }),
        }),
      );
      if (Result.isFailure(sent)) {
        if (refusedBeforeCreate(sent.failure)) {
          yield* settle;
          return yield* sent.failure;
        }
        const lost = { fqn, keyName: attempt.name };
        if (attempt.access === undefined) return yield* new ApiKeyCreateLost(lost);
        // Dokploy may have minted the key and not limited it. This one
        // create sent the name, so a single key of it is that create's. Of
        // two, one took the name from the dashboard, and nothing shows which.
        const apiKeyIds = yield* Effect.orElseSucceed(keysNamed(attempt.name), () => undefined);
        if (apiKeyIds?.length !== 1) {
          return yield* new ApiKeyCreateLost({ ...lost, apiKeyIds, unsettled: true });
        }
        const deleted = yield* deleteKeys(apiKeyIds);
        if (deleted) yield* settle;
        return yield* new ApiKeyAccessNotApplied({ fqn, apiKeyIds, deleted });
      }
      const created = sent.success;
      if (desired.access !== undefined) {
        // Until a read shows the key limited, its secret goes nowhere.
        const live = yield* Effect.orElseSucceed(findKey(created.id), () => undefined);
        const held = live === undefined ? undefined : UserApi.storedAccess(live);
        if (!sameAccess(held, desired.access)) {
          const apiKeyIds = [created.id];
          const deleted = yield* deleteKeys(apiKeyIds);
          yield* settle;
          return yield* new ApiKeyAccessNotApplied({ fqn, apiKeyIds, deleted });
        }
      }
      // The id and the secret are in state together, before anything else
      // can fail: no read returns the secret again.
      const attributes: ApiKeyAttributes = {
        apiKeyId: created.id,
        name: attempt.name,
        organizationId,
        userId: scope.userId,
        prefix: created.prefix,
        start: created.start,
        expiresAt: created.expiresAt,
        ...(desired.expiresInSeconds === undefined
          ? {}
          : { expiresInSeconds: desired.expiresInSeconds }),
        ...(desired.rateLimit === undefined ? {} : { rateLimit: desired.rateLimit }),
        ...accessAttribute(desired.access),
        key: created.key,
        target: stamp,
      };
      yield* checkpoint(attributes);
      return attributes;
    }),

    delete: Effect.fn(function* ({ fqn, output }) {
      yield* typeChanged(fqn);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      yield* checkIssuer(fqn, recorded);
      if (recorded.apiKeyId === undefined) {
        return yield* refuseLostAttempt(fqn, recorded, "forget");
      }
      const { apiKeyId } = recorded;
      const live = yield* findKey(apiKeyId);
      if (live === undefined) return;
      if (live.name !== recorded.name) return yield* new ApiKeyIdentityChanged({ apiKeyId });
      yield* refuseOwnCredential(recorded);
      yield* target.assertDeletable;
      yield* UserApi.deleteApiKey(apiKeyId).pipe(
        Effect.catchTag("Dokploy.ApiKeyNotFound", () => Effect.void),
      );
      if ((yield* findKey(apiKeyId)) !== undefined) {
        return yield* new ApiKeyDeleteUnconfirmed({ apiKeyId });
      }
    }),
  });
