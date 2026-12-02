import { createHash, randomUUID } from "node:crypto";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import type { ResourceState } from "alchemy/State";
import { Data, Effect, Redacted, Result } from "effect";
import * as AiApi from "./api/ai.ts";
import * as UserApi from "./api/user.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { AbsenceNotConfirmed, confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  failGone,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.AiProvider";

export interface AiProviderProps {
  /**
   * The provider's API base URL, such as `https://api.openai.com/v1`:
   * `http` or `https`, with no user info, query or fragment. When the
   * organization's list of allowed AI providers is not empty, it must hold
   * this URL.
   */
  apiUrl: string;
  /**
   * The provider's API key. Sent with every write and never read back, so
   * one changed in the dashboard is not seen. It sits in state as given,
   * `Redacted`, unless the state store encrypts it. Default: empty, for a
   * provider that needs none.
   */
  apiKey?: Redacted.Redacted<string>;
  /** The model Dokploy's AI features ask for. */
  model: string;
  /** Whether Dokploy offers the provider to its AI features. Default `true`. */
  enabled?: boolean;
  /**
   * Allow a change of `apiUrl` to another scheme, host or port that keeps
   * the same `apiKey`. Without it such a change is refused, so a key is
   * never sent to another server by a URL change alone. Default `false`.
   */
  reuseCredentialAtNewUrl?: boolean;
}

export interface AiProviderAttributes {
  aiId: string;
  /** The URL the row holds; one a write would refuse, saved in the dashboard, is hidden. */
  apiUrl: string;
  model: string;
  enabled: boolean;
  /** The Dokploy instance and organization the provider lives in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the row's `name` holds. Destroy and every
   * write go ahead only while it still does.
   */
  markerValue?: string;
  /** The create's random token, kept so a late duplicate holding it can be removed. */
  attempt?: string;
  /**
   * Where the key may sit: the origin each write sent it to since the last
   * write Dokploy confirmed, with the key's SHA-256 digest. A declared URL
   * is compared with these, never with the props, which the engine records
   * before they are applied.
   */
  keySentTo?: ReadonlyArray<KeySent>;
}

/** An origin a write sent a key to, and the key's SHA-256 digest. */
export interface KeySent {
  readonly origin: string;
  readonly keyDigest: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * found: the random token the create puts in `name`, which is the only
 * thing a retry claims a row by, and where the create sent the key. A
 * replacement records where the generations it replaces sent the key
 * before it has a token.
 */
interface AiProviderAttempt {
  readonly attempt?: string;
  readonly target: TargetStamp;
  readonly keySentTo: ReadonlyArray<KeySent>;
  readonly aiId?: string;
  readonly markerValue?: undefined;
}

type Recorded = AiProviderAttributes | AiProviderAttempt;

export type AiProvider = Resource<
  "Dokploy.AiProvider",
  AiProviderProps,
  AiProviderAttributes,
  never,
  Providers
>;

/**
 * An AI provider of the organization: the API URL, key and model Dokploy's
 * AI features use. Nothing here calls the model: Dokploy contacts it only
 * when someone uses an AI feature.
 *
 * Ownership is the row's `name`, which holds the marker, so the dashboard
 * shows the marker as its name. Existing providers cannot be adopted.
 * Needs an owner's or an admin's API key.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * yield* Dokploy.AiProvider("Assistant", {
 *   apiUrl: "https://api.openai.com/v1",
 *   apiKey: Redacted.make(process.env.OPENAI_API_KEY!),
 *   model: "gpt-4o-mini",
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: an `apiUrl` with user info, a query or
 * a fragment, or an `apiKey` that is not `Redacted`, makes it die with
 * `AiProviderInvalidProps` before the plan can print it.
 */
export const AiProvider = guardDeclaration(Resource<AiProvider>(TYPE), (props) =>
  checkKnown(props),
);

/** A prop is invalid. Nothing was written, and the value is not repeated here. */
export class AiProviderInvalidProps extends Data.TaggedError("Dokploy.AiProviderInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy AI provider ${this.reason} Nothing was written.`;
  }
}

/**
 * The props ask for something this provider does not do: adopt an
 * existing AI provider, run on Dokploy Cloud, or write with an API key that
 * is not an owner's or an admin's. Nothing was written.
 */
export class AiProviderUnsupported extends Data.TaggedError("Dokploy.AiProviderUnsupported")<{
  readonly reason: "adoption" | "cloud" | "role";
}> {
  override get message() {
    switch (this.reason) {
      case "adoption":
        return "Adopting an existing Dokploy AI provider is not supported, so nothing was written. Remove aiId to create a new one.";
      case "cloud":
        return "Dokploy Cloud is not supported for AI providers, so nothing was written.";
      case "role":
        return "A Dokploy AI provider needs an owner's or an admin's API key. Nothing was written.";
    }
  }
}

/**
 * The declared `apiUrl` reaches another scheme, host or port than the one
 * the key was last sent to, with the same `apiKey`. Nothing was written.
 */
export class AiProviderCredentialAtNewUrl extends Data.TaggedError(
  "Dokploy.AiProviderCredentialAtNewUrl",
)<{
  readonly fqn: string;
  readonly from: string;
  readonly to: string;
}> {
  override get message() {
    return `The apiUrl of the Dokploy AI provider of ${this.fqn} moves from ${this.from} to ${this.to} with the same apiKey, which would send the key to the new server. Nothing was written. Declare the key for the new server in the same change, or set reuseCredentialAtNewUrl: true.`;
  }
}

/** More than one AI provider holds this resource's create token, so none is claimed. */
export class AiProviderOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.AiProviderOwnershipAmbiguous",
)<{
  readonly aiIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy AI providers hold this resource's create token: ${this.aiIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/** The row's name no longer holds this resource's marker. Nothing was changed. */
export class AiProviderOwnershipChanged extends Data.TaggedError(
  "Dokploy.AiProviderOwnershipChanged",
)<{
  readonly aiId: string;
}> {
  override get message() {
    return `Dokploy AI provider ${this.aiId} is not shown to be this resource's: its name no longer holds this resource's marker. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * Dokploy was sent the create, but no AI provider holds its token. The
 * next deploy looks for the token again and creates only if none holds it.
 */
export class AiProviderCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.AiProviderCreateUnconfirmed",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy was sent the create of the AI provider of ${this.fqn}, but no AI provider holds its token. Deploy again: it looks for the token first and creates only if none holds it.`;
  }
}

/** Dokploy accepted the write, but a read right after it does not hold every declared field. */
export class AiProviderWriteNotApplied extends Data.TaggedError(
  "Dokploy.AiProviderWriteNotApplied",
)<{
  readonly aiId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of AI provider ${this.aiId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/** Dokploy answered the delete, but still lists the AI provider. */
export class AiProviderDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.AiProviderDeleteUnconfirmed",
)<{
  readonly aiId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of AI provider ${this.aiId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The AI provider would be created where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost could
 * not be found again. Nothing was written.
 */
export class AiProviderRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.AiProviderRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy AI provider of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/**
 * A write would send the key, or send it to an origin, that state does not
 * record, where state cannot record it first, as in drift repair. Nothing
 * was written.
 */
export class AiProviderKeyUnrecorded extends Data.TaggedError("Dokploy.AiProviderKeyUnrecorded")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The write of the Dokploy AI provider of ${this.fqn} would send a key, or send it to a server, that state does not record, where state cannot record it first, as in drift repair. Nothing was written. Run a deploy, which records it before the write.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class AiProviderTypeChanged extends Data.TaggedError("Dokploy.AiProviderTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("AI provider", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class AiProviderRenameUnsupported extends Data.TaggedError(
  "Dokploy.AiProviderRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("AI provider", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in: what a full write sends. */
export interface DesiredAi {
  readonly apiUrl: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
  readonly enabled: boolean;
  readonly reuseCredentialAtNewUrl: boolean;
}

/** What Dokploy shows in place of a stored key, which keeps the stored one on a write. */
const MASK = "********";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (field: string, reason: string) => new AiProviderInvalidProps({ field, reason });

/**
 * Why `value` is not an `http` or `https` URL without user info, query
 * or fragment, or `undefined`. The URL shows in plans, state and the
 * dashboard, so one that carries a credential would put it there.
 */
const urlProblem = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.trim() === "") return "must be a non-empty string.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be an absolute http or https URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "must be an absolute http or https URL.";
  }
  if (url.username !== "" || url.password !== "" || value.includes("@")) {
    return "must not carry user info: plans, state and the dashboard show the URL. Pass the key as apiKey.";
  }
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(value)) {
    return "must not carry a query or fragment: plans, state and the dashboard show the URL. Pass the key as apiKey.";
  }
  return undefined;
};

/** What attributes show in place of a live URL a write would refuse. */
export const HIDDEN_URL = "(hidden: not an http or https URL without user info, query or fragment)";

/** `value`, or {@link HIDDEN_URL} when a write would refuse it. */
export const shownUrl = (value: string) => (urlProblem(value) === undefined ? value : HIDDEN_URL);

const checkUrl = (value: unknown) => {
  const problem = urlProblem(value);
  return problem === undefined
    ? Effect.succeed(value as string)
    : Effect.fail(invalid("apiUrl", problem));
};

const checkKey = (value: unknown) => {
  if (!Redacted.isRedacted(value) || typeof Redacted.value(value) !== "string") {
    return Effect.fail(
      invalid("apiKey", "must be a Redacted string, so it never shows in logs or plans."),
    );
  }
  return Redacted.value(value) === MASK
    ? Effect.fail(
        invalid("apiKey", "must be the key itself, not Dokploy's mask, which keeps a stored key."),
      )
    : Effect.succeed(value as Redacted.Redacted<string>);
};

/**
 * The URL and the key, each once it is known, so that one that would show
 * a credential fails before the plan prints it.
 */
const checkKnown = Effect.fn(function* (props: unknown) {
  if (!isRecord(props)) return;
  if (props.apiUrl !== undefined && isResolved(props.apiUrl)) yield* checkUrl(props.apiUrl);
  if (props.apiKey !== undefined && isResolved(props.apiKey)) yield* checkKey(props.apiKey);
});

const checkFlag = (field: string, value: unknown, fallback: boolean) =>
  value === undefined || typeof value === "boolean"
    ? Effect.succeed(value ?? fallback)
    : Effect.fail(invalid(field, "must be a boolean."));

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: AiProviderProps) {
  if (isRecord(props) && props.aiId !== undefined) {
    return yield* new AiProviderUnsupported({ reason: "adoption" });
  }
  const apiUrl = yield* checkUrl(props.apiUrl);
  const apiKey = props.apiKey === undefined ? Redacted.make("") : yield* checkKey(props.apiKey);
  if (typeof props.model !== "string" || props.model.trim() === "") {
    return yield* invalid("model", "must be a non-empty string.");
  }
  return {
    apiUrl,
    apiKey,
    model: props.model,
    enabled: yield* checkFlag("enabled", props.enabled, true),
    reuseCredentialAtNewUrl: yield* checkFlag(
      "reuseCredentialAtNewUrl",
      props.reuseCredentialAtNewUrl,
      false,
    ),
  } satisfies DesiredAi;
});

/** The name a create sends: a random token only this attempt knows. */
const attemptName = (token: string) => `alchemy-create-attempt/v1/${token}`;

/** Dokploy's comparison of AI URLs: trimmed, trailing slashes dropped. */
const normalizeUrl = (url: string) => url.trim().replace(/\/+$/, "");

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

const findAi = (aiId: string) =>
  AiApi.one(aiId).pipe(Effect.catchTag("Dokploy.AiProviderNotFound", () => Effect.undefined));

/** The rows of the organization whose name is the token of `recorded`. */
const attemptRows = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return [];
  const name = attemptName(recorded.attempt);
  return (yield* AiApi.getAll()).filter((row) => row.name === name);
});

/** The AI provider an interrupted create made: the one row whose name is the token. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  const found = yield* attemptRows(recorded);
  if (found.length > 1) {
    return yield* new AiProviderOwnershipAmbiguous({ aiIds: found.map((row) => row.aiId) });
  }
  return found[0];
});

/**
 * Whether the row's name is this resource's witness: the marker state
 * recorded, or, before the marker was recorded, the create's token or the
 * marker a write whose answer was lost left.
 */
const witnessed = (name: string, recorded: Recorded, expected: string) =>
  recorded.markerValue !== undefined
    ? recorded.markerValue === expected && name === expected
    : name === expected ||
      (recorded.attempt !== undefined && name === attemptName(recorded.attempt));

/** The fields of the full write the row does not hold; the key is never read. */
const unapplied = (live: AiApi.AiRow, name: string, desired: DesiredAi) => [
  ...(live.name === name ? [] : ["name"]),
  ...(live.apiUrl === desired.apiUrl ? [] : ["apiUrl"]),
  ...(live.model === desired.model ? [] : ["model"]),
  ...(live.isEnabled === desired.enabled ? [] : ["enabled"]),
];

const gone = (aiId: string) =>
  new ObjectGone({ object: "ai-provider", id: aiId, replaceable: true });

/** Whether the AI provider exists, with a reported absence confirmed by `ai.getAll`. */
const aiExists = (recorded: AiProviderAttributes) =>
  confirmedExists(
    "ai-provider",
    recorded.target,
    recorded.aiId,
    Effect.map(findAi(recorded.aiId), (live) => live !== undefined),
    Effect.map(AiApi.getAll(), (rows) => rows.some((row) => row.aiId === recorded.aiId)),
  );

/** The live row, or `undefined` once `ai.one` and `ai.getAll` both say it is gone. */
const readRow = Effect.fn(function* (aiId: string) {
  const live = yield* findAi(aiId);
  if (live !== undefined) return live;
  if ((yield* AiApi.getAll()).some((row) => row.aiId === aiId)) {
    return yield* new AbsenceNotConfirmed({ object: "ai-provider", id: aiId });
  }
  return undefined;
});

/** Delete the rows and confirm `ai.getAll` no longer lists any of them. */
const removeRows = Effect.fn(function* (aiIds: ReadonlyArray<string>) {
  if (aiIds.length === 0) return;
  yield* (yield* Target).assertDeletable;
  for (const aiId of aiIds) {
    yield* AiApi.remove(aiId).pipe(
      Effect.catchTag("Dokploy.AiProviderNotFound", () => Effect.void),
    );
  }
  const left = yield* AiApi.getAll();
  const still = aiIds.find((aiId) => left.some((row) => row.aiId === aiId));
  if (still !== undefined) return yield* new AiProviderDeleteUnconfirmed({ aiId: still });
});

/**
 * The rows other than `own` that a create of this resource whose answer
 * was lost made after a retry claimed its own: disabled, and still named
 * with its token.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string) {
  return (yield* attemptRows(recorded))
    .filter((row) => row.aiId !== own && !row.isEnabled)
    .map((row) => row.aiId);
});

/**
 * Fail unless the target is self-hosted, the API key is an owner's or an
 * admin's, and the organization's list of allowed AI providers is empty or
 * holds the URL, as Dokploy compares them.
 */
const admit = Effect.fn(function* (stamp: TargetStamp, desired: DesiredAi) {
  if (stamp.instanceId === undefined) {
    return yield* new AiProviderUnsupported({ reason: "cloud" });
  }
  const { role } = yield* UserApi.get();
  if (role !== "owner" && role !== "admin") {
    return yield* new AiProviderUnsupported({ reason: "role" });
  }
  const allowed = yield* AiApi.getCustomProviders();
  const url = normalizeUrl(desired.apiUrl);
  if (allowed.length > 0 && !allowed.some((entry) => normalizeUrl(entry.apiUrl) === url)) {
    return yield* new AiApi.AiProviderUrlNotAllowed({ apiUrl: desired.apiUrl });
  }
});

/** Where a write of `desired` sends the key. */
const keySent = (desired: DesiredAi): KeySent => ({
  origin: new URL(desired.apiUrl).origin,
  keyDigest: createHash("sha256").update(Redacted.value(desired.apiKey)).digest("hex"),
});

/** `sent` with where a write of `desired` sends the key, recorded before it is sent. */
const sending = (sent: ReadonlyArray<KeySent> | undefined, desired: DesiredAi) => {
  const next = keySent(desired);
  return [
    ...(sent ?? []).filter(
      (entry) => entry.origin !== next.origin || entry.keyDigest !== next.keyDigest,
    ),
    next,
  ];
};

/** Whether `sent` records a write of `desired`: its origin with its key. */
const alreadySent = (sent: ReadonlyArray<KeySent> | undefined, desired: DesiredAi) => {
  const next = keySent(desired);
  return (sent ?? []).some(
    (entry) => entry.origin === next.origin && entry.keyDigest === next.keyDigest,
  );
};

/**
 * Where the generations a replacement of the resource at `fqn` replaces
 * sent the key, while that replacement, generation `instanceId`, runs.
 * The engine passes the replacement no olds, so only the state row holds
 * them.
 */
const replacedKeySentTo = Effect.fn(function* (fqn: string, instanceId: string) {
  const row = yield* stateRow(fqn, TYPE);
  if (row?.status !== "replacing" || row.instanceId !== instanceId) return undefined;
  const sent: Array<KeySent> = [];
  let old: ResourceState | undefined = row.old;
  while (old !== undefined) {
    sent.push(...((old.attr as Recorded | undefined)?.keySentTo ?? []));
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  return sent;
});

/**
 * Fail before any write when the declared key may sit at another origin
 * than the declared URL's: Dokploy would send the stored key to the new
 * server.
 */
const refuseKeyAtNewUrl = (
  fqn: string,
  sent: ReadonlyArray<KeySent> | undefined,
  desired: DesiredAi,
) => {
  if (Redacted.value(desired.apiKey) === "" || desired.reuseCredentialAtNewUrl) {
    return Effect.void;
  }
  const next = keySent(desired);
  const elsewhere = sent?.find(
    (entry) => entry.keyDigest === next.keyDigest && entry.origin !== next.origin,
  );
  return elsewhere === undefined
    ? Effect.void
    : Effect.fail(
        new AiProviderCredentialAtNewUrl({ fqn, from: elsewhere.origin, to: next.origin }),
      );
};

/**
 * Bring the AI provider to the props: read it, check the witness, then
 * write the marker as the name, the URL, the key, the model and the
 * switch, and read it back. The key is never read, so the write is sent
 * every time.
 */
const converge = Effect.fn(function* (input: {
  readonly current: Recorded & { readonly aiId: string };
  readonly desired: DesiredAi;
  readonly owner: Owner;
}) {
  const { current, desired } = input;
  const { aiId } = current;
  const target = yield* Target;
  const expected = workloadMarker(input.owner, "created", aiId);
  const readLive = Effect.flatMap(findAi(aiId), (live) =>
    live === undefined ? Effect.fail(gone(aiId)) : Effect.succeed(live),
  );
  const live = yield* readLive;
  if (!witnessed(live.name, current, expected)) {
    return yield* new AiProviderOwnershipChanged({ aiId });
  }
  yield* target.assertWritable;
  // Dokploy runs the update as an upsert of every column, so the key is
  // always sent, never the mask.
  yield* AiApi.update(aiId, {
    name: expected,
    apiUrl: desired.apiUrl,
    apiKey: desired.apiKey,
    model: desired.model,
    isEnabled: desired.enabled,
  });
  const fields = unapplied(yield* readLive, expected, desired);
  if (fields.length > 0) return yield* new AiProviderWriteNotApplied({ aiId, fields });
  return {
    aiId,
    apiUrl: desired.apiUrl,
    model: desired.model,
    enabled: desired.enabled,
    target: current.target,
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
    keySentTo: [keySent(desired)],
  } satisfies AiProviderAttributes;
});

/**
 * The recorded attributes with the URL, model and switch as the row holds
 * them, once its name is still this resource's: what drift detection
 * compares with state.
 */
const observe = Effect.fn(function* (fqn: string, recorded: AiProviderAttributes) {
  const { aiId } = recorded;
  const live = yield* findAi(aiId);
  if (live === undefined) return yield* gone(aiId);
  const expected = workloadMarker(yield* currentOwner(fqn), "created", aiId);
  if (!witnessed(live.name, recorded, expected)) {
    return yield* new AiProviderOwnershipChanged({ aiId });
  }
  return {
    ...recorded,
    apiUrl: shownUrl(live.apiUrl),
    model: live.model,
    enabled: live.isEnabled,
  } satisfies AiProviderAttributes;
});

const renamed = (fqn: string) =>
  refuseRename(fqn, (formerFqns) => new AiProviderRenameUnsupported({ fqn, formerFqns }));

export const AiProviderProvider = () =>
  Provider.succeed(AiProvider, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["aiId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* renamed(fqn);
      yield* refuseTypeChange(fqn, TYPE, AiProviderTypeChanged);
      // Checked before the plan prints them. Props not resolved yet are
      // checked as far as they are known, and in full at apply.
      yield* checkKnown(news);
      const desired = isResolved(news) ? yield* checkProps(news as AiProviderProps) : undefined;
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (recorded.aiId === undefined) return undefined;
      if (!(yield* aiExists(recorded as AiProviderAttributes))) {
        return { action: "replace" } as const;
      }
      // A reconcile that claimed the row stopped before its full write.
      if (recorded.markerValue === undefined) return { action: "update" } as const;
      if (desired === undefined) return undefined;
      // Undefined leaves the engine to compare the props, the Redacted key
      // included, so a changed key is written without being read.
      const live = yield* findAi(recorded.aiId);
      const changed =
        live === undefined ||
        unapplied(live, recorded.markerValue, desired).length > 0 ||
        (yield* strays(recorded, recorded.aiId)).length > 0;
      return changed ? ({ action: "update" } as const) : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* renamed(fqn);
      yield* refuseTypeChange(fqn, TYPE, AiProviderTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.aiId === undefined || recorded.markerValue === undefined) return output;
        if (!(yield* aiExists(recorded as AiProviderAttributes))) return undefined;
        return yield* observe(fqn, recorded as AiProviderAttributes);
      }
      if ((olds as { readonly aiId?: unknown } | undefined)?.aiId !== undefined) {
        return yield* new AiProviderUnsupported({ reason: "adoption" });
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here: a credential in a
      // field the plan prints never reaches it. With a row, it recovers a
      // create that was recorded, and the props are the ones it was sent with.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as AiProviderProps);
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no AI provider is claimed by its name.
      return undefined;
    }),

    /**
     * Every AI provider an Alchemy stack created on the target, from any
     * stack and stage: those whose name is a `created` marker naming the
     * row's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the origin of
     * the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      return (yield* AiApi.getAll()).flatMap((row) => {
        const marker = decodeMarker(row.name);
        if (marker?.origin !== "created" || marker.projectId !== row.aiId) return [];
        return [
          {
            aiId: row.aiId,
            apiUrl: shownUrl(row.apiUrl),
            model: row.model,
            enabled: row.isEnabled,
            target: stamp,
            markerValue: row.name,
          } satisfies AiProviderAttributes,
        ];
      });
    }),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output: stored }) {
      yield* renamed(fqn);
      yield* refuseTypeChange(fqn, TYPE, AiProviderTypeChanged);
      const target = yield* Target;
      const output = stored as Recorded | undefined;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* checkProps(news);
      yield* admit(stamp, desired);
      const owner = yield* currentOwner(fqn);
      // Compared with where writes sent the key, never with the props the
      // engine wrote into the row, which a resumed destroy may hold unapplied.
      // A replacement that recorded nothing yet compares with the
      // generations it replaces.
      const sent = output?.keySentTo ?? (yield* replacedKeySentTo(fqn, instanceId));
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      // Recorded before anything can refuse, so a destroy that drains the
      // generations it replaces leaves a row that still holds their record.
      if (output === undefined && sent !== undefined) {
        yield* checkpoint({ target: stamp, keySentTo: sent });
      }
      yield* refuseKeyAtNewUrl(fqn, sent, desired);
      const keySentTo = sending(sent, desired);
      let current = output?.aiId === undefined ? undefined : { ...output, aiId: output.aiId };
      if (current === undefined && output !== undefined) {
        const found = yield* findAttempt(output);
        if (found !== undefined) {
          // Recorded before the marker replaces the token the row is found by.
          current = { ...output, aiId: found.aiId };
          yield* checkpoint(current);
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = output?.attempt ?? randomUUID();
        const attempt: AiProviderAttempt = { attempt: token, target: stamp, keySentTo };
        yield* target.assertWritable;
        if (!(yield* checkpoint(attempt))) return yield* new AiProviderRepairNeedsDeploy({ fqn });
        // Disabled until the full write, so a create that lands while its
        // answer is lost is offered to nothing.
        const sent = yield* Effect.result(
          AiApi.create({
            name: attemptName(token),
            apiUrl: desired.apiUrl,
            apiKey: desired.apiKey,
            model: desired.model,
            isEnabled: false,
          }),
        );
        const refused = Result.isFailure(sent) ? sent.failure : undefined;
        // Dokploy answers no id: the row is found by its token. Its handler
        // has finished once an answer arrives, so then the lookup is final.
        const made = yield* findAttempt(attempt);
        if (made === undefined) {
          // A 400 or 403 is an answer: Dokploy refused, and inserted nothing.
          if (
            refused?._tag === "Dokploy.AiProviderUrlNotAllowed" ||
            (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest")
          ) {
            return yield* refused;
          }
          return yield* new AiProviderCreateUnconfirmed({ fqn });
        }
        current = { ...attempt, aiId: made.aiId };
        yield* checkpoint(current);
      } else {
        // Recorded before the write that sends the key. Where state cannot
        // record it, as in drift repair, the key goes only where it was sent.
        current = { ...current, keySentTo };
        if (!(yield* checkpoint(current)) && !alreadySent(sent, desired)) {
          return yield* new AiProviderKeyUnrecorded({ fqn });
        }
      }
      yield* removeRows(yield* strays(current, current.aiId));
      return yield* converge({ current, desired, owner }).pipe(
        Effect.catchTag("Dokploy.ObjectGone", (error) => failGone(fqn, TYPE, instanceId, error)),
      );
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, AiProviderTypeChanged);
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      const aiId = recorded.aiId ?? (yield* findAttempt(recorded))?.aiId;
      if (aiId === undefined) return;
      const live = yield* readRow(aiId);
      if (live !== undefined) {
        if (force === true) {
          // Nuke passes what `list` saw: a created marker naming this id.
          const listed =
            recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
          if (
            listed?.origin !== "created" ||
            listed.projectId !== aiId ||
            live.name !== recorded.markerValue
          ) {
            return yield* new AiProviderOwnershipChanged({ aiId });
          }
        } else {
          const expected = workloadMarker(yield* currentOwner(fqn), "created", aiId);
          if (!witnessed(live.name, recorded, expected)) {
            return yield* new AiProviderOwnershipChanged({ aiId });
          }
        }
      }
      const others = yield* strays(recorded, aiId);
      yield* removeRows(live === undefined ? others : [...others, aiId]);
    }),
  });
