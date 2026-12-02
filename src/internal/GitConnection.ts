import { randomUUID } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import type { DokployOpContext } from "@distilled.cloud/dokploy";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Redacted, Result, Schema } from "effect";
import type { ApiError } from "../api/errors.ts";
import * as GitProviderApi from "../api/gitProvider.ts";
import { query } from "../api/operation.ts";
import type { Providers } from "../Providers.ts";
import { checkNukeOrigin } from "./NukeOrigin.ts";
import { decodeMarker, type Owner } from "./ProjectMarker.ts";
import { gitConnectionUsers, readInventory } from "./References.ts";
import { refuseRename, renameUnsupportedMessage } from "./Rename.ts";
import {
  checkpointAttributes,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./StateRow.ts";
import { Target, type TargetStamp } from "./Target.ts";
import { workloadMarker } from "./WorkloadMarker.ts";

// The lifecycle shared by the managed Git provider connections: Gitea,
// GitLab and Bitbucket. A connection is a shared `git_provider` row, whose
// `name` holds the create token and then the ownership marker, and a typed
// row with the provider's fields and secrets. Secrets are `Redacted` props,
// sent with every write and never read back.

/** The Git providers whose connections a stack can create. */
export type ManagedProvider = "gitea" | "gitlab" | "bitbucket";

const LABEL: Record<GitProviderApi.GitProviderType, string> = {
  gitea: "Gitea",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
  github: "GitHub",
};

/** A prop is invalid. Nothing was written, and the value is not repeated here. */
export class GitConnectionInvalidProps extends Data.TaggedError(
  "Dokploy.GitConnectionInvalidProps",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy ${LABEL[this.provider]} connection ${this.reason} Nothing was written.`;
  }
}

/**
 * The declaration asks for something this provider does not do:
 *
 * - `adoption`: take over an existing connection by id.
 * - `oauth`: a Gitea connection with OAuth fields, whose refreshed token
 *   Dokploy writes over the one the provider manages.
 * - `cloud`: the target is Dokploy Cloud.
 * - `role`: the API key is not an owner's or an admin's, so what uses a
 *   connection cannot be read before it is deleted.
 * - `create`: a GitHub connection, which only the GitHub App flow in the
 *   dashboard makes.
 *
 * Nothing was written.
 */
export class GitConnectionUnsupported extends Data.TaggedError("Dokploy.GitConnectionUnsupported")<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly reason: "adoption" | "oauth" | "cloud" | "role" | "create";
}> {
  override get message() {
    const label = LABEL[this.provider];
    switch (this.reason) {
      case "adoption":
        return `Adopting an existing Dokploy ${label} connection is not supported, so nothing was written. Remove the id to create a new one.`;
      case "oauth":
        return `A Dokploy ${label} connection with OAuth fields is not supported, so nothing was written: Dokploy would refresh the token and write it over the one this provider manages. Pass an access token only.`;
      case "cloud":
        return `Dokploy Cloud is not supported for ${label} connections, so nothing was written.`;
      case "role":
        return `A Dokploy ${label} connection needs an owner's or an admin's API key, so that what uses it can be read before it is deleted. Nothing was written.`;
      case "create":
        return `Dokploy ${label} connections are made only by the GitHub App flow in the dashboard, so nothing was written. Use Dokploy.GitHubConnection.lookup({ githubId }).`;
    }
  }
}

/** More than one connection holds this resource's create token, so none is claimed. */
export class GitConnectionOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.GitConnectionOwnershipAmbiguous",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly gitProviderIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy ${LABEL[this.provider]} connections hold this resource's create token: ${this.gitProviderIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The connection no longer holds the name or the identity state recorded,
 * so it is not shown to be this resource's. Nothing was changed.
 */
export class GitConnectionOwnershipChanged extends Data.TaggedError(
  "Dokploy.GitConnectionOwnershipChanged",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly gitProviderId: string;
  readonly reason: "name" | "identity";
}> {
  override get message() {
    const what =
      this.reason === "name"
        ? "its name no longer holds this resource's marker"
        : "it is another connection than the one recorded";
    return `Dokploy ${LABEL[this.provider]} connection ${this.gitProviderId} is not shown to be this resource's: ${what}. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * No connection holds the create's token: its answer was lost, or Dokploy
 * made nothing. Nothing is created again in this run; the next deploy
 * looks for the token before it creates another.
 */
export class GitConnectionCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.GitConnectionCreateUnconfirmed",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly fqn: string;
}> {
  override get message() {
    return `The create of the Dokploy ${LABEL[this.provider]} connection ${this.fqn} is not confirmed: no connection holds its token yet. Deploy again: it looks for the token before it creates another.`;
  }
}

/** Dokploy accepted the write, but a read right after it does not hold every declared field. */
export class GitConnectionWriteNotApplied extends Data.TaggedError(
  "Dokploy.GitConnectionWriteNotApplied",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly gitProviderId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of ${LABEL[this.provider]} connection ${this.gitProviderId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * Applications or Compose services use the connection as their source.
 * Dokploy would delete it anyway and leave them unable to deploy, so
 * nothing was deleted.
 */
export class GitConnectionInUse extends Data.TaggedError("Dokploy.GitConnectionInUse")<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly gitProviderId: string;
  readonly applicationIds: ReadonlyArray<string>;
  readonly composeIds: ReadonlyArray<string>;
}> {
  override get message() {
    const users = [
      ...this.applicationIds.map((id) => `application ${id}`),
      ...this.composeIds.map((id) => `Compose ${id}`),
    ];
    return `Dokploy ${LABEL[this.provider]} connection ${this.gitProviderId} is the source of ${users.join(", ")}, so it was not deleted. Point them at another source, or delete them, and run the destroy again.`;
  }
}

/**
 * The connection holds other values than the declared ones in fields that
 * change only by replacing it, and this deploy would write them in place:
 * it resumes the connection after a destroy that did not finish, which the
 * engine does instead of replacing it, or the fields were changed in the
 * dashboard. Nothing was changed.
 */
export class GitConnectionAuthorityChanged extends Data.TaggedError(
  "Dokploy.GitConnectionAuthorityChanged",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly gitProviderId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy ${LABEL[this.provider]} connection ${this.gitProviderId} holds another ${this.fields.join(", ")} than declared, which change only by replacing the connection, and this deploy would write them in place, as when it resumes the connection after a destroy that did not finish. Nothing was changed. Deploy it with the values it holds, then change them in a later deploy.`;
  }
}

/** Dokploy answered the delete, but the connection is still there. */
export class GitConnectionDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.GitConnectionDeleteUnconfirmed",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly gitProviderId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of ${LABEL[this.provider]} connection ${this.gitProviderId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The connection would be created where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost could
 * not be found again. Nothing was written.
 */
export class GitConnectionRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.GitConnectionRepairNeedsDeploy",
)<{
  readonly provider: GitProviderApi.GitProviderType;
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy ${LABEL[this.provider]} connection of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class GitConnectionTypeChanged extends Data.TaggedError("Dokploy.GitConnectionTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Git connection", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class GitConnectionRenameUnsupported extends Data.TaggedError(
  "Dokploy.GitConnectionRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Git connection", this.fqn, this.formerFqns);
  }
}

// Prop checks shared by the connections.

/** A check of a prop that fails with `reason`, never quoting the value. */
export type Invalid = (field: string, reason: string) => GitConnectionInvalidProps;

export const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * Whether `value` is an `http` or `https` URL with no user info, query or
 * fragment. Dokploy logs and clones with these URLs as given, so one that
 * carries a credential would put it in its logs.
 */
const urlProblem = (value: unknown): string | undefined => {
  if (!isText(value)) return "must be a non-empty string.";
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
    return "must not carry user info: Dokploy writes the URL to its logs.";
  }
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(value)) {
    return "must not carry a query or fragment: Dokploy writes the URL to its logs.";
  }
  return undefined;
};

/**
 * What attributes show in place of a live URL a write would refuse, such
 * as one with a credential saved in the dashboard.
 */
export const HIDDEN_URL = "(hidden: not an http or https URL without user info, query or fragment)";

/** Fail unless `value` is a URL {@link urlProblem} accepts. */
export const checkUrl = (invalid: Invalid, field: string, value: unknown) => {
  const problem = urlProblem(value);
  return problem === undefined
    ? Effect.succeed(value as string)
    : Effect.fail(invalid(field, problem));
};

/** Fail unless `value` is a `Redacted` non-empty string. */
export const checkSecret = (invalid: Invalid, field: string, value: unknown) =>
  Redacted.isRedacted(value) && isText(Redacted.value(value))
    ? Effect.succeed(value as Redacted.Redacted<string>)
    : Effect.fail(
        invalid(field, "must be a Redacted non-empty string, so it never shows in logs or plans."),
      );

/** The props of a connection that hold URLs, and the paths of those that hold secrets. */
export interface SensitiveProps {
  readonly urls: ReadonlyArray<string>;
  readonly secrets: ReadonlyArray<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The value at a dotted path of plain objects, or `undefined`. */
const valueAt = (props: unknown, path: string) =>
  path
    .split(".")
    .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), props);

/**
 * The constructor of a connection, which, while some props wait on another
 * resource, checks the URLs and secrets already known. The plan checks no
 * prop of a new connection until every prop is known, and would print and
 * record a URL with a credential, or a secret given as a plain string, so
 * the declaration dies with the field's refusal first.
 */
export const checkedAtDeclaration = <C extends object>(
  resource: C,
  provider: ManagedProvider,
  sensitive: SensitiveProps,
): C => {
  const invalid: Invalid = (field, reason) =>
    new GitConnectionInvalidProps({ provider, field, reason });
  const known = (props: unknown, path: string) => {
    const value = valueAt(props, path);
    return value !== undefined && isResolved(value);
  };
  const checkKnown = Effect.fn(function* (props: unknown) {
    for (const field of sensitive.urls) {
      if (known(props, field)) yield* checkUrl(invalid, field, valueAt(props, field));
    }
    for (const path of sensitive.secrets) {
      if (known(props, path)) yield* checkSecret(invalid, path, valueAt(props, path));
    }
  });
  return new Proxy(resource, {
    apply: (target, self, args: Array<unknown>) => {
      const [id, props] = args;
      const declared: Effect.Effect<unknown, never, Providers> = Reflect.apply(
        target as never,
        self,
        args,
      );
      if (typeof id !== "string" || isResolved(props)) return declared;
      return checkKnown(props).pipe(Effect.orDie, Effect.andThen(declared));
    },
  });
};

/** Fail unless `value` is absent or a non-empty string. */
export const checkOptionalText = (invalid: Invalid, field: string, value: unknown) =>
  value === undefined || isText(value)
    ? Effect.succeed(value === undefined ? null : (value as string))
    : Effect.fail(invalid(field, "must be a non-empty string when given."));

// The caller, for the role check and the `authId` GitLab and Bitbucket
// creates require. Dokploy stores the session's user either way.

const Caller = Schema.Struct({ userId: Schema.String, role: Schema.String });

const caller = () => Dokploy.user.getCurrentUser({}).pipe(query("user.get", Caller));

// The lifecycle.

/** The attributes every connection records. */
export interface ConnectionAttributes {
  /** The id of the shared row, which `gitProvider.remove` takes. */
  gitProviderId: string;
  /** The Dokploy instance and organization the connection lives in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the connection's name holds. Destroy and
   * every write go ahead only while it still does.
   */
  markerValue?: string;
  /**
   * The create's random token. It stays in state after the marker
   * replaces it in the name, to find and delete a duplicate that a create
   * whose answer was lost made late.
   */
  attempt?: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * found: the random token the create puts in the name, which is the only
 * thing a retry claims a connection by.
 */
interface ConnectionAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly gitProviderId?: undefined;
  readonly markerValue?: undefined;
}

/** A typed row as its `.one` reads it: the shared row nested. */
export interface TypedRow {
  readonly gitProviderId: string;
  readonly gitProvider: GitProviderApi.SharedRow;
}

/** The managed, non-secret fields of a connection, as attributes hold them. */
export type Fields = Record<string, string | null>;

/** A call of the API layer. */
type Api<A, E = never> = Effect.Effect<A, E | ApiError, DokployOpContext>;

/**
 * One kind of managed connection: how to check its props, create, read
 * and write it. `Desired` is the checked props, secrets included.
 */
export interface ConnectionKind<Props, Desired, Row extends TypedRow, F extends Fields> {
  readonly type: string;
  readonly provider: ManagedProvider;
  /** The attribute that holds the typed row's id, such as `giteaId`. */
  readonly idKey: string;
  readonly check: (
    props: Props,
    invalid: Invalid,
  ) => Effect.Effect<Desired, GitConnectionInvalidProps | GitConnectionUnsupported>;
  /** The props that hold URLs, which {@link checkUrl} checks. */
  readonly urls: ReadonlyArray<string>;
  /** The managed fields the props declare. */
  readonly fields: (desired: Desired) => F;
  /** The managed fields the row holds. */
  readonly read: (row: Row) => F;
  /** Attributes read from the row that no prop declares; a change is written on deploy. */
  readonly extra?: (row: Row) => Record<string, unknown>;
  /**
   * Whether a connection made with the props `olds` must be replaced to
   * hold `news`, which may hold values not known at plan: those count as
   * changed.
   */
  readonly replaces?: (olds: Props, news: unknown) => boolean;
  /**
   * The fields that change only by replacement in which the row differs
   * from the props. Every in-place write is refused while any does.
   */
  readonly authority?: (row: Row, desired: Desired) => ReadonlyArray<string>;
  readonly typedIdOf: (row: GitProviderApi.GitProviderRow) => string | undefined;
  /** Create the connection; the typed id when Dokploy answers it. */
  readonly create: (desired: Desired, name: string, authId: string) => Api<string | void>;
  readonly one: (typedId: string) => Api<Row, GitProviderApi.GitConnectionNotFound>;
  readonly write: (
    desired: Desired,
    name: string,
    ids: { readonly typedId: string; readonly gitProviderId: string },
  ) => Api<unknown, GitProviderApi.GitConnectionNotFound>;
  /** A check that the connection works with the credential just written. */
  readonly verify?: (typedId: string) => Api<void, GitProviderApi.GitConnectionFailed>;
}

/** What the engine passes the hooks, as far as they read it. */
interface HookInput {
  readonly fqn: string;
  readonly instanceId: string;
  readonly olds?: unknown;
  readonly news?: unknown;
  readonly output?: unknown;
  readonly previous?: unknown;
  readonly force?: boolean;
}

/** The name a create sends: a random token only this attempt knows. */
export const attemptName = (token: string) => `alchemy-create-attempt/v1/${token}`;

const sameFields = (a: Fields, b: Fields) =>
  Object.keys(b).filter((key) => (a[key] ?? null) !== (b[key] ?? null));

/**
 * The provider of one kind of managed connection. Create sends the token
 * as the name after it is checkpointed, finds the row by it in
 * `gitProvider.getAll`, then writes every field, the secret and the marker
 * as the name, and reads the row back. Every reconcile writes in full: a
 * secret cannot be read, so a write is never skipped as already applied.
 * Delete refuses while an application or Compose service uses the
 * connection, removes the shared row and confirms the typed row is gone.
 */
export const connectionProvider = <
  R extends ResourceLike,
  Props,
  Desired,
  Row extends TypedRow,
  F extends Fields,
>(
  cls: ResourceClass<R>,
  kind: ConnectionKind<Props, Desired, Row, F>,
) => {
  const { provider, type: TYPE } = kind;
  type Attributes = ConnectionAttributes & Record<string, unknown>;
  type Recorded = Attributes | ConnectionAttempt;
  const invalid: Invalid = (field, reason) =>
    new GitConnectionInvalidProps({ provider, field, reason });
  const renamed = (fqn: string) =>
    refuseRename(fqn, (formerFqns) => new GitConnectionRenameUnsupported({ fqn, formerFqns }));
  const typeChanged = (fqn: string) => refuseTypeChange(fqn, TYPE, GitConnectionTypeChanged);
  const typedIdOf = (recorded: Recorded) =>
    (recorded as Record<string, unknown>)[kind.idKey] as string | undefined;

  const owner = Effect.fn(function* (fqn: string) {
    const stack = yield* Stack;
    return { stack: stack.name, stage: yield* Stage, logicalId: fqn } satisfies Owner;
  });

  const find = (typedId: string): Api<Row | undefined> =>
    kind
      .one(typedId)
      .pipe(Effect.catchTag("Dokploy.GitConnectionNotFound", () => Effect.undefined));

  /** Whether the connection exists, read once per deploy plan, as `diff` may run more than once. */
  const exists = (target: TargetStamp, typedId: string) =>
    Effect.map(find(typedId), (row) => row !== undefined).pipe(
      cached(JSON.stringify(["exists", provider, target.origin, target.organizationId, typedId])),
    );

  /** The connection an interrupted create made: the one row whose name is the token. */
  const findAttempt = Effect.fn(function* (recorded: Recorded) {
    if (recorded.attempt === undefined) return undefined;
    const name = attemptName(recorded.attempt);
    const found = (yield* GitProviderApi.all()).filter(
      (row) => row.providerType === provider && row.name === name,
    );
    if (found.length > 1) {
      return yield* new GitConnectionOwnershipAmbiguous({
        provider,
        gitProviderIds: found.map((row) => row.gitProviderId),
      });
    }
    const row = found[0];
    const typedId = row === undefined ? undefined : kind.typedIdOf(row);
    return row === undefined || typedId === undefined
      ? undefined
      : { gitProviderId: row.gitProviderId, typedId };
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

  /** The managed fields the row holds, as attributes show them: each URL a write would refuse hidden. */
  const shown = (row: Row): Fields => {
    const fields: Fields = { ...kind.read(row) };
    for (const key of kind.urls) {
      const value = fields[key];
      if (isText(value) && urlProblem(value) !== undefined) fields[key] = HIDDEN_URL;
    }
    return fields;
  };

  const sameIdentity = (row: Row, gitProviderId: string) =>
    row.gitProviderId === gitProviderId &&
    row.gitProvider.gitProviderId === gitProviderId &&
    row.gitProvider.providerType === provider;

  const attributesOf = (
    ids: { readonly typedId: string; readonly gitProviderId: string },
    declared: Record<string, unknown>,
    row: Row | undefined,
    target: TargetStamp,
  ): Attributes => ({
    gitProviderId: ids.gitProviderId,
    [kind.idKey]: ids.typedId,
    ...declared,
    ...(row === undefined ? {} : kind.extra?.(row)),
    target,
  });

  /** The props checked, an id that would adopt a connection refused first. */
  const checkProps = (props: Props) => {
    const keys = Object.keys((props ?? {}) as object);
    return keys.includes("gitProviderId") || keys.includes(kind.idKey)
      ? Effect.fail(new GitConnectionUnsupported({ provider, reason: "adoption" }))
      : kind.check(props, invalid);
  };

  /**
   * The props checked when they are all known, and otherwise each URL
   * that is, so that one with a credential fails at plan, before the
   * engine records the props of an update or a replacement.
   */
  const checkKnown = Effect.fn(function* (news: unknown) {
    if (isResolved(news)) return yield* checkProps(news as Props);
    for (const field of kind.urls) {
      const value = (news as Record<string, unknown> | undefined)?.[field];
      if (value !== undefined && isResolved(value)) yield* checkUrl(invalid, field, value);
    }
    return undefined;
  });

  /** Refuse an owner or admin role or Dokploy Cloud before any write. */
  const admit = Effect.fn(function* (stamp: TargetStamp) {
    if (stamp.instanceId === undefined) {
      return yield* new GitConnectionUnsupported({ provider, reason: "cloud" });
    }
    const user = yield* caller();
    if (user.role !== "owner" && user.role !== "admin") {
      return yield* new GitConnectionUnsupported({ provider, reason: "role" });
    }
    return user;
  });

  /**
   * Bring the connection to the props: read it, check the witness and the
   * identity, write every field with the marker as the name, read it back,
   * and verify it works where the kind can.
   */
  const converge = Effect.fn(function* (input: {
    readonly current: Recorded & { readonly gitProviderId: string };
    readonly typedId: string;
    readonly desired: Desired;
    readonly fqn: string;
  }) {
    const { current, typedId, desired } = input;
    const { gitProviderId } = current;
    const target = yield* Target;
    const expected = workloadMarker(yield* owner(input.fqn), "created", gitProviderId);
    const readLive = Effect.flatMap(find(typedId), (row) =>
      row === undefined
        ? Effect.fail(new GitProviderApi.GitConnectionNotFound({ provider, id: typedId }))
        : Effect.succeed(row),
    );
    const live = yield* readLive;
    if (!sameIdentity(live, gitProviderId)) {
      return yield* new GitConnectionOwnershipChanged({
        provider,
        gitProviderId,
        reason: "identity",
      });
    }
    if (!witnessed(live.gitProvider.name, current, expected)) {
      return yield* new GitConnectionOwnershipChanged({ provider, gitProviderId, reason: "name" });
    }
    // The engine resumes a connection it was deleting with the props
    // declared now, even where every other run would replace it.
    const changed = kind.authority?.(live, desired) ?? [];
    if (changed.length > 0) {
      return yield* new GitConnectionAuthorityChanged({ provider, gitProviderId, fields: changed });
    }
    const declared = kind.fields(desired);
    yield* target.assertWritable;
    yield* kind.write(desired, expected, { typedId, gitProviderId });
    const written = yield* readLive;
    if (!sameIdentity(written, gitProviderId)) {
      return yield* new GitConnectionOwnershipChanged({
        provider,
        gitProviderId,
        reason: "identity",
      });
    }
    const fields = [
      ...(written.gitProvider.name === expected ? [] : ["name"]),
      ...sameFields(kind.read(written), declared),
    ];
    if (fields.length > 0) {
      return yield* new GitConnectionWriteNotApplied({ provider, gitProviderId, fields });
    }
    if (kind.verify !== undefined) yield* kind.verify(typedId);
    return {
      ...attributesOf({ typedId, gitProviderId }, declared, written, current.target),
      markerValue: expected,
      ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
    };
  });

  /**
   * The connections other than `own` that a create of this resource whose
   * answer was lost made after its retry claimed its own: of this type,
   * still named with its token, and whose typed row joins the shared row
   * listed.
   */
  const strays = Effect.fn(function* (recorded: Recorded, own: string) {
    if (recorded.attempt === undefined) return [];
    const name = attemptName(recorded.attempt);
    const found: Array<{ gitProviderId: string; typedId: string }> = [];
    for (const row of yield* GitProviderApi.all()) {
      const typedId = kind.typedIdOf(row);
      if (row.providerType !== provider || row.name !== name || row.gitProviderId === own) continue;
      if (typedId === undefined) continue;
      const live = yield* find(typedId);
      if (
        live !== undefined &&
        sameIdentity(live, row.gitProviderId) &&
        live.gitProvider.name === name
      ) {
        found.push({ gitProviderId: row.gitProviderId, typedId });
      }
    }
    return found;
  });

  /**
   * Delete a connection once nothing uses it, and read it gone. Dokploy
   * deletes a connection in use and leaves its services unable to deploy,
   * so they are read first. One a dashboard user adds after this read is
   * not seen.
   */
  const removeConnection = Effect.fn(function* (ids: {
    readonly gitProviderId: string;
    readonly typedId: string;
  }) {
    const { gitProviderId, typedId } = ids;
    const users = gitConnectionUsers(yield* readInventory(), provider, typedId);
    if (users.length > 0) {
      return yield* new GitConnectionInUse({
        provider,
        gitProviderId,
        applicationIds: users.filter((user) => user.kind === "application").map((user) => user.id),
        composeIds: users.filter((user) => user.kind === "compose").map((user) => user.id),
      });
    }
    yield* (yield* Target).assertDeletable;
    // A missing id is a 400, never read as absence: the typed read decides.
    yield* GitProviderApi.remove(gitProviderId).pipe(
      Effect.catchIf(
        (error) => error._tag === "Dokploy.RequestFailed" && error.reason === "BadRequest",
        () => Effect.void,
      ),
    );
    if ((yield* find(typedId)) !== undefined) {
      return yield* new GitConnectionDeleteUnconfirmed({ provider, gitProviderId });
    }
  });

  return Provider.succeed(cls, {
    stables: ["gitProviderId", kind.idKey] as Array<Extract<keyof R["Attributes"], string>>,

    diff: Effect.fn(function* ({ fqn, olds, news, output }: HookInput) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const desired = yield* checkKnown(news);
      if (output === undefined) return undefined;
      const recorded = output as unknown as Recorded;
      const stamp = yield* (yield* Target).bind(recorded.target);
      const typedId = typedIdOf(recorded);
      const { gitProviderId } = recorded;
      if (typedId === undefined || gitProviderId === undefined) return undefined;
      const replace = { action: "replace" } as const;
      if (kind.replaces?.(olds as Props, news) === true) return replace;
      if (!(yield* exists(stamp, typedId))) return replace;
      if (desired === undefined || recorded.markerValue === undefined) return undefined;
      const live = yield* find(typedId);
      const drifted =
        live === undefined ||
        live.gitProvider.name !== recorded.markerValue ||
        sameFields(kind.read(live), kind.fields(desired)).length > 0 ||
        Object.entries(kind.extra?.(live) ?? {}).some(
          ([key, value]) => (recorded as Record<string, unknown>)[key] !== value,
        ) ||
        (yield* strays(recorded, gitProviderId)).length > 0;
      return drifted ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }: HookInput) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind((previous as unknown as Recorded).target);
      const recorded = output as unknown as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        const typedId = typedIdOf(recorded);
        const { gitProviderId } = recorded;
        if (typedId === undefined || gitProviderId === undefined) return output as R["Attributes"];
        // The live row, without secrets and with a URL a write would refuse
        // hidden, so drift sees what changed in the dashboard; one no longer
        // shown to be this resource's fails.
        const live = yield* find(typedId);
        if (live === undefined) return undefined;
        if (!sameIdentity(live, gitProviderId)) {
          return yield* new GitConnectionOwnershipChanged({
            provider,
            gitProviderId,
            reason: "identity",
          });
        }
        const expected = workloadMarker(yield* owner(fqn), "created", gitProviderId);
        if (!witnessed(live.gitProvider.name, recorded, expected)) {
          return yield* new GitConnectionOwnershipChanged({
            provider,
            gitProviderId,
            reason: "name",
          });
        }
        return {
          ...recorded,
          ...attributesOf({ typedId, gitProviderId }, shown(live), live, recorded.target),
        } as R["Attributes"];
      }
      // With no state row, the engine admits a fresh declaration before it
      // records it, so its props are refused here and a URL with a
      // credential is never recorded. With a row, it recovers a generation
      // with no attributes, whose props may be ones since corrected: a
      // create is sent only once its token is in state, so that generation
      // sent nothing, and nothing is claimed by name.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as Props);
      }
      return undefined;
    }),

    /**
     * Every connection of this kind an Alchemy stack created on the target,
     * from any stack and stage: those whose name is a `created` marker
     * naming the connection's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN`
     * is the origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const listed = (yield* GitProviderApi.all()).flatMap((row) => {
        const marker = decodeMarker(row.name);
        const typedId = kind.typedIdOf(row);
        return row.providerType === provider &&
          marker?.origin === "created" &&
          marker.projectId === row.gitProviderId &&
          typedId !== undefined
          ? [{ gitProviderId: row.gitProviderId, typedId, name: row.name }]
          : [];
      });
      const found = yield* Effect.forEach(listed, (item) =>
        Effect.map(find(item.typedId), (row) =>
          row === undefined
            ? []
            : [
                {
                  ...attributesOf(item, shown(row), row, stamp),
                  markerValue: item.name,
                },
              ],
        ),
      );
      return found.flat() as Array<R["Attributes"]>;
    }),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }: HookInput) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const target = yield* Target;
      const recorded = output as unknown as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news as Props);
      const user = yield* admit(stamp);
      const recordedId = recorded === undefined ? undefined : typedIdOf(recorded);
      let current: { recorded: Recorded; typedId: string; gitProviderId: string } | undefined =
        recordedId === undefined || recorded?.gitProviderId === undefined
          ? undefined
          : { recorded, typedId: recordedId, gitProviderId: recorded.gitProviderId };
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID();
        const attempt: ConnectionAttempt = { attempt: token, target: stamp };
        const checkpoint = (attr: object) => checkpointAttributes(fqn, TYPE, instanceId, attr);
        let found = recorded === undefined ? undefined : yield* findAttempt(recorded);
        if (found === undefined) {
          yield* target.assertWritable;
          if (!(yield* checkpoint(attempt))) {
            return yield* new GitConnectionRepairNeedsDeploy({ provider, fqn });
          }
          const sent = yield* Effect.result(kind.create(desired, attemptName(token), user.userId));
          const refused = Result.isFailure(sent) ? sent.failure : undefined;
          // Dokploy's handler has finished once an answer arrives, so then
          // the lookup is final.
          found = yield* findAttempt(attempt);
          if (found === undefined) {
            // A 400 is an answer: Dokploy refused, and inserted nothing.
            if (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
              return yield* refused;
            }
            return yield* new GitConnectionCreateUnconfirmed({ provider, fqn });
          }
          // Where Dokploy answers the typed id, the row found must be that one.
          const answered = Result.isSuccess(sent) ? sent.success : undefined;
          if (typeof answered === "string" && answered !== found.typedId) {
            return yield* new GitConnectionOwnershipChanged({
              provider,
              gitProviderId: found.gitProviderId,
              reason: "identity",
            });
          }
        }
        // Both ids are in state before the marker replaces the token in the
        // name, after which no lookup finds the row again. The row holds
        // what a create sent, which a plan compares the props with if this
        // run stops before it returns.
        const checkpointed = {
          ...attributesOf(found, kind.fields(desired), undefined, stamp),
          attempt: token,
        };
        yield* checkpoint(checkpointed);
        current = { recorded: checkpointed, ...found };
      }
      for (const stray of yield* strays(current.recorded, current.gitProviderId)) {
        yield* removeConnection(stray);
      }
      const converged = yield* converge({
        current: { ...current.recorded, gitProviderId: current.gitProviderId },
        typedId: current.typedId,
        desired,
        fqn,
      });
      return converged as R["Attributes"];
    }),

    delete: Effect.fn(function* ({ fqn, output, force }: HookInput) {
      yield* typeChanged(fqn);
      const target = yield* Target;
      const recorded = output as unknown as Recorded;
      yield* target.bind(recorded.target);
      const ids =
        recorded.gitProviderId !== undefined && typedIdOf(recorded) !== undefined
          ? { gitProviderId: recorded.gitProviderId, typedId: typedIdOf(recorded)! }
          : yield* findAttempt(recorded);
      if (ids === undefined) return;
      const { gitProviderId, typedId } = ids;
      for (const stray of yield* strays(recorded, gitProviderId)) yield* removeConnection(stray);
      const live = yield* find(typedId);
      if (live === undefined) return;
      if (!sameIdentity(live, gitProviderId)) {
        return yield* new GitConnectionOwnershipChanged({
          provider,
          gitProviderId,
          reason: "identity",
        });
      }
      if (force === true) {
        // Nuke passes what `list` saw: a created marker naming this id.
        const listed =
          recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
        if (
          listed?.origin !== "created" ||
          listed.projectId !== gitProviderId ||
          live.gitProvider.name !== recorded.markerValue
        ) {
          return yield* new GitConnectionOwnershipChanged({
            provider,
            gitProviderId,
            reason: "name",
          });
        }
      } else {
        const expected = workloadMarker(yield* owner(fqn), "created", gitProviderId);
        if (!witnessed(live.gitProvider.name, recorded, expected)) {
          return yield* new GitConnectionOwnershipChanged({
            provider,
            gitProviderId,
            reason: "name",
          });
        }
      }
      yield* removeConnection(ids);
    }),
  });
};
