import { randomUUID } from "node:crypto";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect, Result } from "effect";
import * as OrganizationApi from "./api/organization.ts";
import type { Scope } from "./api/user.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { currentScope, refuseScopeOrganization } from "./internal/OrgScope.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Organization";

/** The roles a default role may be without a license. */
export type DefaultRole = "member" | "admin";

export interface OrganizationProps {
  /** The organization's name. Names may repeat. */
  name: string;
  /**
   * The logo the dashboard shows: an `http` or `https` URL without user
   * info, or a `data:image/` URL. Left out, the logo is left as it is;
   * `""` clears it.
   */
  logo?: string;
  /**
   * The role Dokploy gives an account that joins through SSO or SCIM.
   * Left out, it is left as it is; `null` resets it, which Dokploy reads as
   * `member`. Custom roles need a license and are refused.
   */
  defaultRole?: DefaultRole | null;
}

export interface OrganizationAttributes {
  organizationId: string;
  /** The slug Dokploy made at create, which never changes. */
  slug: string | null;
  name: string;
  logo: string | null;
  /** `member`, `admin`, a custom role, or `null`. */
  defaultRole: string | null;
  /** The user who owns the organization: the API key's user, for one this resource made. */
  ownerId: string;
  /**
   * The Dokploy instance and the organization the API key acts in. The
   * organization this resource made is `organizationId`, never this one.
   */
  target: TargetStamp;
  /**
   * How the create was confirmed: by its answer, or by finding its token
   * after the answer was lost. Absent for a lookup.
   */
  createdBy?: "answered" | "recovered";
}

/** Find an organization the API key's user belongs to by its id. */
export type OrganizationLookup = { readonly organizationId: string };

/**
 * What state holds from right before the create is sent until the
 * organization is found: the random token the create puts in `name`,
 * which is the only thing a retry claims an organization by.
 */
interface OrganizationAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  /** The user the API key acted as when it sent the create, who owns what it made. */
  readonly creatorId: string;
  readonly organizationId?: undefined;
}

/** What state holds once the organization is known, before its first write returns. */
interface Identified {
  readonly organizationId: string;
  readonly ownerId: string;
  readonly target: TargetStamp;
  readonly createdBy?: "answered" | "recovered";
  readonly attempt?: string;
}

type Recorded = OrganizationAttributes | OrganizationAttempt | Identified;

export type Organization = Resource<
  "Dokploy.Organization",
  OrganizationProps,
  OrganizationAttributes,
  never,
  Providers,
  OrganizationLookup
>;

/** A prop is invalid. Nothing was written, and the value is not repeated here. */
export class OrganizationInvalidProps extends Data.TaggedError("Dokploy.OrganizationInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy Organization ${this.reason} Nothing was written.`;
  }
}

/**
 * The declaration asks for something this provider does not do: adopt an
 * existing organization, run on Dokploy Cloud, or create one with an API
 * key whose user Dokploy does not let create one: on v0.31.5 and later
 * anyone but the instance owner (`instanceOwner`), on v0.31.4 a member
 * (`role`). Nothing was written to Dokploy.
 */
export class OrganizationUnsupported extends Data.TaggedError("Dokploy.OrganizationUnsupported")<{
  readonly reason: "adoption" | "cloud" | "role" | "instanceOwner";
}> {
  override get message() {
    switch (this.reason) {
      case "adoption":
        return "Adopting an existing Dokploy organization is not supported, so nothing was written. Read it with Dokploy.Organization.lookup({ organizationId }) instead.";
      case "cloud":
        return "Dokploy Cloud is not supported for organizations, so nothing was written.";
      case "role":
        return "Creating a Dokploy organization needs an owner's or an admin's API key, so nothing was written.";
      case "instanceOwner":
        return "Only the instance owner can create an organization on Dokploy v0.31.5 or later. Use the instance owner's API key. Nothing was written.";
    }
  }
}

/** `defaultRole` names a role other than `member` or `admin`. Nothing was written. */
export class OrganizationRoleNotAllowed extends Data.TaggedError(
  "Dokploy.OrganizationRoleNotAllowed",
)<{
  readonly role: string;
}> {
  override get message() {
    return `The default role of a Dokploy Organization must be member, admin or null, not ${this.role}: Dokploy refuses owner, and a custom role needs a license. Nothing was written.`;
  }
}

/** More than one organization holds this resource's create token, so none is claimed. */
export class OrganizationOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.OrganizationOwnershipAmbiguous",
)<{
  readonly organizationIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy organizations hold this resource's create token: ${this.organizationIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The organization is not owned by the user state records, or the API key
 * acts as another user, so it is not shown to be this resource's. Nothing
 * was changed.
 */
export class OrganizationOwnerChanged extends Data.TaggedError("Dokploy.OrganizationOwnerChanged")<{
  /** Absent for a create whose organization is not known yet. */
  readonly organizationId?: string;
  readonly reason: "owner" | "credential";
}> {
  override get message() {
    const which =
      this.organizationId === undefined
        ? "The organization this resource started to create"
        : `Dokploy organization ${this.organizationId}`;
    const what =
      this.reason === "owner"
        ? "its owner is not the API key's user"
        : "the API key acts as another user than the one that created it";
    return `${which} is not shown to be this resource's: ${what}. Nothing was changed. Point DOKPLOY_API_KEY back at a key of the user that created it, or check it in the dashboard.`;
  }
}

/**
 * No organization holds the create's token: its answer was lost, or
 * Dokploy made nothing. The next deploy looks for the token before it
 * creates another.
 */
export class OrganizationCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.OrganizationCreateUnconfirmed",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The create of the Dokploy organization of ${this.fqn} is not confirmed: no organization holds its token yet. Deploy again: it looks for the token before it creates another.`;
  }
}

/**
 * The organization state records does not answer the API key. Dokploy
 * answers the same way when it was deleted and when the key's user is no
 * longer a member, so it is not made again. Nothing was written.
 */
export class OrganizationNotReachable extends Data.TaggedError("Dokploy.OrganizationNotReachable")<{
  readonly organizationId: string;
}> {
  override get message() {
    return `Dokploy organization ${this.organizationId} does not answer the API key: it was deleted, or the key's user is no longer a member of it, and Dokploy answers both the same way. Nothing was written, and no organization is made in its place. Check it in the dashboard. If it was deleted, destroy this resource, then declare it again.`;
  }
}

/** Dokploy accepted the write, but a read right after it does not hold every declared field. */
export class OrganizationWriteNotApplied extends Data.TaggedError(
  "Dokploy.OrganizationWriteNotApplied",
)<{
  readonly organizationId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of organization ${this.organizationId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * The organization would be created where state cannot record its create
 * token first, so a create whose answer is lost could not be found again.
 * Nothing was written.
 */
export class OrganizationRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.OrganizationRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy organization of ${this.fqn} would be created where state cannot record the attempt first, so nothing was written. Run a deploy, which creates it.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class OrganizationTypeChanged extends Data.TaggedError("Dokploy.OrganizationTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Organization", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class OrganizationRenameUnsupported extends Data.TaggedError(
  "Dokploy.OrganizationRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Organization", this.fqn, this.formerFqns);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (field: string, reason: string) => new OrganizationInvalidProps({ field, reason });

/**
 * Why `value` is not a logo the provider writes, or `undefined`. A URL
 * with user info would show in plans, state and the dashboard.
 */
const logoProblem = (value: unknown): string | undefined => {
  if (typeof value !== "string") return "must be a string when given.";
  if (value === "" || /^data:image\//i.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be empty, a data:image URL, or an absolute http or https URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "must be empty, a data:image URL, or an absolute http or https URL.";
  }
  if (url.username !== "" || url.password !== "") {
    return "must not carry user info: plans, state and the dashboard would show it.";
  }
  return undefined;
};

/**
 * What attributes show in place of a live logo a write would refuse, such
 * as a URL with a credential saved in the dashboard.
 */
export const HIDDEN_LOGO =
  "(hidden: not empty, a data:image URL, or an http or https URL without user info)";

/** The props, checked: what a write sends. */
export interface DesiredOrganization {
  readonly name: string;
  readonly logo?: string;
  readonly defaultRole?: DefaultRole | null;
}

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: OrganizationProps) {
  if (!isRecord(props)) return yield* invalid("props", "must be an object.");
  if (props.organizationId !== undefined) {
    return yield* new OrganizationUnsupported({ reason: "adoption" });
  }
  if (typeof props.name !== "string" || props.name.trim() === "") {
    return yield* invalid("name", "must be a non-empty string.");
  }
  if (props.logo !== undefined) {
    const problem = logoProblem(props.logo);
    if (problem !== undefined) return yield* invalid("logo", problem);
  }
  const { defaultRole } = props;
  if (defaultRole !== undefined && defaultRole !== null) {
    if (typeof defaultRole !== "string") {
      return yield* invalid("defaultRole", "must be member, admin or null when given.");
    }
    if (defaultRole !== "member" && defaultRole !== "admin") {
      return yield* new OrganizationRoleNotAllowed({ role: defaultRole });
    }
  }
  return {
    name: props.name,
    ...(props.logo === undefined ? {} : { logo: props.logo }),
    ...(defaultRole === undefined ? {} : { defaultRole }),
  } satisfies DesiredOrganization;
});

/**
 * A Dokploy organization the API key's user creates and then owns. The
 * stack keeps its name, logo and default role; what is inside it is out of
 * reach of the stack's key, which acts in its own organization.
 *
 * Destroy leaves the organization in Dokploy and only forgets it: Dokploy's
 * delete skips its own clean-up of containers, Traefik files and
 * schedules, and the stack's key cannot see inside the organization to
 * prove it empty. Existing organizations cannot be adopted; read one with
 * `Dokploy.Organization.lookup({ organizationId })`. Creating one needs
 * the instance owner's API key on Dokploy v0.31.5 and later, and an
 * owner's or an admin's on v0.31.4. Not on Dokploy Cloud.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const staging = yield* Dokploy.Organization("Staging", {
 *   name: "Staging",
 *   logo: "https://example.com/logo.png",
 *   defaultRole: "member",
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a logo URL with user info makes it die
 * with `OrganizationInvalidProps` before the plan can print it.
 */
export const Organization = guardDeclaration(Resource<Organization>(TYPE), (props) => {
  const logo = isRecord(props) ? props.logo : undefined;
  if (logo === undefined || !isResolved(logo)) return Effect.void;
  const problem = logoProblem(logo);
  return problem === undefined ? Effect.void : Effect.fail(invalid("logo", problem));
});

/** The name a create sends: a random token only this attempt knows. */
const attemptName = (token: string) => `alchemy-create-attempt/v1/${token}`;

/** The declared fields the row does not hold. */
const unapplied = (live: OrganizationApi.Organization, desired: DesiredOrganization) => [
  ...(live.name === desired.name ? [] : ["name"]),
  ...(desired.logo === undefined || (live.logo ?? "") === desired.logo ? [] : ["logo"]),
  ...(desired.defaultRole === undefined || live.defaultRole === desired.defaultRole
    ? []
    : ["defaultRole"]),
];

const toAttributes = (
  live: OrganizationApi.Organization,
  target: TargetStamp,
  createdBy: OrganizationAttributes["createdBy"],
): OrganizationAttributes => ({
  organizationId: live.id,
  slug: live.slug,
  name: live.name,
  logo: live.logo === null || logoProblem(live.logo) === undefined ? live.logo : HIDDEN_LOGO,
  defaultRole: live.defaultRole,
  ownerId: live.ownerId,
  target,
  ...(createdBy === undefined ? {} : { createdBy }),
});

/**
 * The organization, or `undefined` when the API key's user is not a
 * member of it: Dokploy answers a deleted organization the same way.
 */
const findOrganization = (organizationId: string) =>
  OrganizationApi.one(organizationId).pipe(
    Effect.catchTags({
      "Dokploy.OrganizationNotJoined": () => Effect.undefined,
      "Dokploy.OrganizationNotFound": () => Effect.undefined,
    }),
  );

/**
 * Fail unless the API key acts as the user state records as the owner. A
 * key of another user cannot see the organization, which must never read
 * as gone.
 */
const refuseOtherUser = (recorded: Identified, scope: Scope) =>
  recorded.ownerId === scope.userId
    ? Effect.void
    : Effect.fail(
        new OrganizationOwnerChanged({
          organizationId: recorded.organizationId,
          reason: "credential",
        }),
      );

/**
 * The organization state records, or a failure when it does not answer:
 * a deleted organization reads the same as one the key's user left.
 */
const reachable = (organizationId: string, live: OrganizationApi.Organization | undefined) =>
  live === undefined
    ? Effect.fail(new OrganizationNotReachable({ organizationId }))
    : Effect.succeed(live);

/** Fail unless the live organization is still owned by the API key's user. */
const refuseOtherOwner = (live: { readonly id: string; readonly ownerId: string }, scope: Scope) =>
  live.ownerId === scope.userId
    ? Effect.void
    : Effect.fail(new OrganizationOwnerChanged({ organizationId: live.id, reason: "owner" }));

/**
 * The organization, read once per deploy plan, as `diff` may run more
 * than once; `undefined` when it is gone. Only a key of the user that
 * created it may read it as gone.
 */
const readOnce = (recorded: Identified) =>
  Effect.gen(function* () {
    yield* refuseOtherUser(recorded, yield* currentScope);
    return yield* findOrganization(recorded.organizationId);
  }).pipe(
    cached(
      JSON.stringify([
        "organization",
        recorded.target.origin,
        recorded.target.organizationId,
        recorded.target.instanceId,
        recorded.organizationId,
      ]),
    ),
  );

/** The organization an interrupted create made: the one whose name is the token. */
const findAttempt = Effect.fn(function* (token: string) {
  const name = attemptName(token);
  const found = (yield* OrganizationApi.all()).filter((row) => row.name === name);
  if (found.length > 1) {
    return yield* new OrganizationOwnershipAmbiguous({
      organizationIds: found.map((row) => row.id),
    });
  }
  return found[0];
});

/**
 * The organization a lost create made, once it is shown to be the API
 * key's user's and not the key's own: only then does its id go into state.
 */
const claim = Effect.fn(function* (
  found: { readonly id: string; readonly ownerId: string },
  scope: Scope,
  target: TargetStamp,
  token: string,
) {
  yield* refuseScopeOrganization(found.id, scope);
  yield* refuseOtherOwner(found, scope);
  return {
    organizationId: found.id,
    ownerId: found.ownerId,
    target,
    createdBy: "recovered",
    attempt: token,
  } satisfies Identified;
});

/**
 * v0.31.4 reports only the organization role. Keep its owner/admin check.
 * Later releases check instance ownership only for new organizations.
 */
const admit = Effect.fn(function* (stamp: TargetStamp) {
  if (stamp.instanceId === undefined) {
    return yield* new OrganizationUnsupported({ reason: "cloud" });
  }
  const scope = yield* currentScope;
  if (scope.isInstanceOwner === undefined && scope.role !== "owner" && scope.role !== "admin") {
    return yield* new OrganizationUnsupported({ reason: "role" });
  }
  return scope;
});

/**
 * Check instance ownership after recovery. A change of instance owner
 * must not block recovery or updates to an organization the user owns.
 */
const admitCreate = (scope: Scope) =>
  scope.isInstanceOwner === false
    ? Effect.fail(new OrganizationUnsupported({ reason: "instanceOwner" }))
    : Effect.void;

/**
 * Bring the organization to the props: check it is not the key's own and
 * is still the key's user's, write the name and the declared fields, and
 * read it back.
 */
const converge = Effect.fn(function* (current: Identified, desired: DesiredOrganization) {
  const { organizationId } = current;
  const scope = yield* currentScope;
  yield* refuseScopeOrganization(organizationId, scope);
  yield* refuseOtherUser(current, scope);
  yield* refuseOtherOwner(yield* OrganizationApi.one(organizationId), scope);
  yield* (yield* Target).assertWritable;
  // The name always; the logo and the default role only when declared.
  yield* OrganizationApi.update(organizationId, scope, desired);
  const written = yield* OrganizationApi.one(organizationId);
  yield* refuseOtherOwner(written, scope);
  const fields = unapplied(written, desired);
  if (fields.length > 0) {
    return yield* new OrganizationWriteNotApplied({ organizationId, fields });
  }
  return toAttributes(written, current.target, current.createdBy);
});

const renamed = (fqn: string) =>
  refuseRename(fqn, (formerFqns) => new OrganizationRenameUnsupported({ fqn, formerFqns }));

const typeChanged = (fqn: string) => refuseTypeChange(fqn, TYPE, OrganizationTypeChanged);

export const OrganizationProvider = () =>
  Provider.succeed(Organization, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["organizationId", "slug"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      // Checked before any plan is shown, so a logo with user info never
      // reaches it. Props not resolved yet are checked at apply.
      const desired = isResolved(news) ? yield* checkProps(news as OrganizationProps) : undefined;
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (recorded.organizationId === undefined) return undefined;
      const live = yield* reachable(recorded.organizationId, yield* readOnce(recorded));
      if (desired === undefined) return undefined;
      // Undefined leaves the engine to compare the props.
      const drifted = live.ownerId !== recorded.ownerId || unapplied(live, desired).length > 0;
      return drifted ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.organizationId === undefined) return output;
        const scope = yield* currentScope;
        yield* refuseOtherUser(recorded, scope);
        const live = yield* reachable(
          recorded.organizationId,
          yield* findOrganization(recorded.organizationId),
        );
        yield* refuseOtherOwner(live, scope);
        return toAttributes(live, recorded.target, recorded.createdBy);
      }
      if (isRecord(olds) && olds.organizationId !== undefined) {
        return yield* new OrganizationUnsupported({ reason: "adoption" });
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here. With a row, it
      // recovers a generation with no attributes: a create is sent only once
      // its token is in state, so that generation sent nothing.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as OrganizationProps);
      }
      return undefined;
    }),

    lookup: Effect.fn(function* ({ organizationId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* findOrganization(organizationId);
      return live === undefined ? undefined : toAttributes(live, stamp, undefined);
    }),

    /**
     * Always empty: an organization holds no ownership marker, so an
     * account-wide scan cannot tell this provider's organizations from
     * anyone else's. Leak scans cannot find organizations.
     */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      const scope = yield* admit(stamp);
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      let current: Identified | undefined =
        recorded?.organizationId === undefined ? undefined : recorded;
      const pending = recorded?.organizationId === undefined ? recorded : undefined;
      if (pending !== undefined) {
        // Only the user that sent the create can see what it made: another
        // user's key would find nothing and make a second organization.
        if (pending.creatorId !== scope.userId) {
          return yield* new OrganizationOwnerChanged({ reason: "credential" });
        }
        const found = yield* findAttempt(pending.attempt);
        if (found !== undefined) {
          current = yield* claim(found, scope, pending.target, pending.attempt);
          yield* checkpoint(current);
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only an organization that holds it: never one by its name.
        yield* admitCreate(scope);
        const token = pending?.attempt ?? randomUUID();
        const attempt: OrganizationAttempt = {
          attempt: token,
          target: stamp,
          creatorId: scope.userId,
        };
        yield* target.assertWritable;
        if (!(yield* checkpoint(attempt))) {
          return yield* new OrganizationRepairNeedsDeploy({ fqn });
        }
        const sent = yield* Effect.result(
          OrganizationApi.create({
            name: attemptName(token),
            ...(desired.logo === undefined ? {} : { logo: desired.logo }),
          }),
        );
        if (Result.isSuccess(sent)) {
          current = {
            organizationId: sent.success.id,
            ownerId: sent.success.ownerId,
            target: stamp,
            createdBy: "answered",
            attempt: token,
          };
        } else {
          const refused = sent.failure;
          // A 400 is an answer: Dokploy refused, and inserted nothing.
          if (refused._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
            return yield* refused;
          }
          // So is Dokploy's own denial: it is checked before the insert,
          // as when the instance owner changed since the scope was read.
          if (refused._tag === "Dokploy.OrganizationCreateDenied") {
            return yield* new OrganizationUnsupported({ reason: refused.reason });
          }
          const found = yield* findAttempt(token);
          if (found === undefined) return yield* new OrganizationCreateUnconfirmed({ fqn });
          current = yield* claim(found, scope, stamp, token);
        }
        // The id is in state before the declared name replaces the token,
        // after which no lookup finds the organization again.
        yield* checkpoint(current);
      }
      return yield* converge(current, desired);
    }),

    // Dokploy's delete skips its own clean-up of what the organization
    // holds, and nothing here can see inside it: destroy only forgets it.
    delete: Effect.fn(function* ({ fqn, output }) {
      yield* typeChanged(fqn);
      yield* (yield* Target).bind((output as Recorded).target);
    }),
  });
