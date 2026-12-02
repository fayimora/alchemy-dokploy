import { randomBytes } from "node:crypto";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect, Redacted, Result } from "effect";
import { RequestFailed } from "./api/errors.ts";
import * as OrganizationApi from "./api/organization.ts";
import * as UserApi from "./api/user.ts";
import { currentScope } from "./internal/OrgScope.ts";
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
  /** The key. Dokploy answers it once, at create; no read returns it. */
  key: Redacted.Redacted<string>;
  /** The Dokploy instance and the organization of the provider's own API key. */
  target: TargetStamp;
}

/**
 * What state holds from right before the create is sent until its answer
 * arrives: the name it sends and the user it is sent as.
 */
interface ApiKeyAttempt {
  readonly name: string;
  readonly userId: string;
  readonly organizationId: string;
  readonly target: TargetStamp;
  readonly apiKeyId?: undefined;
}

type Recorded = ApiKeyAttributes | ApiKeyAttempt;

export type ApiKey = Resource<"Dokploy.ApiKey", ApiKeyProps, ApiKeyAttributes, never, Providers>;

/**
 * An API key of the provider's own Dokploy user, which acts in one
 * organization that user belongs to. Its `key` attribute is the secret,
 * `Redacted`, for another stack or service to use.
 *
 * Dokploy has no update for a key, so every prop change replaces it: the
 * new key is made first, then the old one is deleted. Destroy refuses to
 * delete the key the provider itself acts with. Existing keys cannot be
 * adopted.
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
 * existing key, or manage keys on Dokploy Cloud. Nothing was written.
 */
export class ApiKeyUnsupported extends Data.TaggedError("Dokploy.ApiKeyUnsupported")<{
  readonly reason: "adoption" | "cloud";
}> {
  override get message() {
    return this.reason === "adoption"
      ? "Adopting an existing Dokploy API key is not supported: its secret cannot be read. Nothing was written. Remove apiKeyId to make a new key."
      : "This provider manages API keys on self-hosted Dokploy only, not Dokploy Cloud, so nothing was written.";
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
 * claims or deletes a key by its name: check by hand.
 */
export class ApiKeyCreateLost extends Data.TaggedError("Dokploy.ApiKeyCreateLost")<{
  readonly fqn: string;
  /** The name the create sent. */
  readonly keyName: string;
  /** Keys of the user that hold the name now, or undefined when they were not listed. */
  readonly apiKeyIds?: ReadonlyArray<string>;
}> {
  override get message() {
    const found =
      this.apiKeyIds === undefined
        ? "Which keys hold that name was not checked."
        : `Keys holding it: ${this.apiKeyIds.join(", ")}.`;
    return `The answer to the create of the Dokploy API key of ${this.fqn}, named ${this.keyName}, was lost, so its secret is unknown and nothing claims the key. ${found} In the dashboard (Settings, Profile, API keys), check that each key named ${this.keyName} is the one that create made before you delete it, and leave any you are not sure of. Deploy and destroy both refuse while a key holds that name.`;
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

/** Check the props before any request. The first refusal names a field, never a value. */
export const checkProps = Effect.fn(function* (props: ApiKeyProps) {
  if (isRecord(props) && "apiKeyId" in props) {
    return yield* new ApiKeyUnsupported({ reason: "adoption" });
  }
  const { organizationId, prefix, expiresInSeconds, rateLimit } = props ?? {};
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

/** Whether the key exists, read once per deploy plan, as `diff` may run more than once. */
const keyExists = (recorded: ApiKeyAttributes) =>
  Effect.map(findKey(recorded.apiKeyId), (key) => key !== undefined).pipe(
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

/** Fail with `ApiKeyCreateLost` while a key holds the name of an attempt whose answer was lost. */
const refuseLostAttempt = Effect.fn(function* (fqn: string, attempt: ApiKeyAttempt) {
  const apiKeyIds = yield* keysNamed(attempt.name);
  if (apiKeyIds.length > 0) {
    return yield* new ApiKeyCreateLost({ fqn, keyName: attempt.name, apiKeyIds });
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
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // Before any replacement is planned: another user could not delete this key.
      const scope = yield* checkIssuer(fqn, recorded);
      if (recorded.apiKeyId === undefined) return undefined;
      const replace = { action: "replace" } as const;
      // Dokploy cannot change a key: a prop not known yet may differ.
      if (desired === undefined) return replace;
      const organizationId = desired.organizationId ?? scope.organizationId;
      if (changedFields(desired, organizationId, recorded).length > 0) return replace;
      return (yield* keyExists(recorded)) ? undefined : replace;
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
        return { ...recorded, expiresAt: live.expiresAt };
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
      const scope =
        recorded === undefined ? yield* currentScope : yield* checkIssuer(fqn, recorded);
      const organizationId = desired.organizationId ?? scope.organizationId;

      if (recorded?.apiKeyId !== undefined) {
        // The engine keeps a key in place only when it resumes one whose
        // destroy did not finish, or when it is forced to update: every
        // change of props is planned as a replacement.
        const { apiKeyId } = recorded;
        const live = yield* findKey(apiKeyId);
        if (live === undefined) return yield* new ApiKeyGone({ apiKeyId });
        if (live.name !== recorded.name) return yield* new ApiKeyIdentityChanged({ apiKeyId });
        const fields = changedFields(desired, organizationId, recorded);
        if (fields.length > 0) return yield* new ApiKeyPropsChanged({ apiKeyId, fields });
        return { ...recorded, expiresAt: live.expiresAt };
      }

      const joined = yield* OrganizationApi.all();
      if (!joined.some((organization) => organization.id === organizationId)) {
        return yield* new ApiKeyOrganizationNotJoined({ organizationId });
      }
      if (recorded !== undefined) yield* refuseLostAttempt(fqn, recorded);
      yield* target.assertWritable;
      const attempt: ApiKeyAttempt = {
        name: newName(),
        userId: scope.userId,
        organizationId,
        target: stamp,
      };
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      if (!(yield* checkpoint(attempt))) return yield* new ApiKeyRepairNeedsDeploy({ fqn });
      const sent = yield* Effect.result(
        UserApi.createApiKey({
          name: attempt.name,
          boundTo: organizationId,
          ...(desired.prefix === undefined ? {} : { prefix: desired.prefix }),
          ...(desired.expiresInSeconds === undefined
            ? {}
            : { expiresInSeconds: desired.expiresInSeconds }),
          ...(desired.rateLimit === undefined ? {} : { rateLimit: desired.rateLimit }),
        }),
      );
      if (Result.isFailure(sent)) {
        if (refusedBeforeCreate(sent.failure)) return yield* sent.failure;
        return yield* new ApiKeyCreateLost({ fqn, keyName: attempt.name });
      }
      const created = sent.success;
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
      if (recorded.apiKeyId === undefined) return yield* refuseLostAttempt(fqn, recorded);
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
