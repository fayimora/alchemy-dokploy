import { randomBytes } from "node:crypto";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect, Redacted } from "effect";
import * as ApplicationApi from "./api/application.ts";
import * as SecurityApi from "./api/security.ts";
import {
  confirmedPresent,
  createMarked,
  createOutcomeOpen,
  localApplication,
  MiddlewareRepairNeedsDeploy,
  ownedRow,
  proveRecovered,
  recordProof,
  recoverAttempt,
  refuseOpenReplacement,
  rowsOfApplication,
  withMiddlewareLock,
  type MiddlewareKind,
} from "./internal/ApplicationMiddleware.ts";
import {
  ACK_PREFIX,
  guarded,
  linesOf,
  newGuardUsername,
  readProtection,
  refused,
  RESERVED_PREFIXES,
  type Protection,
  type Unverifiable,
} from "./internal/BasicAuthGuard.ts";
import { recordedElsewhere } from "./internal/Claim.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  refuseTypeChange,
  resumedDestroy,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.BasicAuth";

export interface BasicAuthProps {
  /**
   * The application whose Traefik routers ask for the credentials.
   * Changing it replaces the entry: the new one is made on the other
   * application, then this one is deleted.
   */
  applicationId: string;
  /**
   * The user name, unique in the application. Changing it renames the
   * entry in place. It must not contain `:`.
   */
  username: string;
  /**
   * The password, at most 72 bytes in UTF-8. Changing it rotates the
   * credentials in place. Dokploy stores it in plain text and returns it on
   * reads; Traefik gets a bcrypt hash of it, which ignores bytes after the
   * 72nd. A plain string makes the declaration die with
   * {@link InvalidBasicAuthProps} before the plan can print it.
   */
  password: Redacted.Redacted<string>;
}

export interface BasicAuthAttributes {
  securityId: string;
  applicationId: string;
  username: string;
  /** The Dokploy instance and organization the entry lives in. */
  target: TargetStamp;
  /**
   * A guard user a change of the entry added and has not removed yet:
   * set only after a change failed. The next deploy, or a destroy,
   * removes it.
   */
  guard?: BasicAuthGuard;
  /**
   * The username a rename of the entry sent, recorded before it was sent:
   * set only after a change failed before the rename was confirmed.
   * Dokploy writes the user under the new name before it saves the row,
   * and keeps that line when the save fails. Until the entry, read by its
   * id, has the name, or Dokploy answered the rename (`renameSettled`),
   * the request may still save it, so every write and destroy fails with
   * {@link BasicAuthRenameOpen}; after that, until no line has the name,
   * every deploy and destroy checks Traefik for it.
   *
   * A change that keeps the username records a recovery name here
   * instead, `alchemy-attempt-update-` and random hex, which it never
   * sends: no read can tell that change from one still on its way, so
   * until Dokploy answered it, or the entry has the recovery name, every
   * write and destroy fails with {@link BasicAuthUpdateOpen}.
   */
  renaming?: string;
  /**
   * Dokploy answered or refused the change recorded in `renaming`, or the
   * entry showed it committed, so its request ended and no line with that
   * name can show later.
   */
  renameSettled?: true;
  /**
   * A username made for the change recorded in `renaming`, recorded with
   * it and never sent: `alchemy-ack-` and random hex. Dokploy reads the
   * entry before it removes the user's line by name, so while that change
   * is not answered and the entry is gone, the plan, every deploy, a
   * refresh and a destroy fail with {@link BasicAuthChangeOpen}, until a
   * user with this name, which an operator adds once Dokploy's logs rule
   * the request out, is on the application. The provider never changes or
   * removes that user.
   */
  acknowledgement?: string;
  /**
   * Dokploy refused a change that kept the username after it may have
   * written the new line, and rolled the row back. The row and the
   * username then match while Traefik may hold the password sent, so the
   * next deploy writes the declared credentials again, behind a guard when
   * needed, even when the row has them.
   */
  rewrite?: true;
}

/**
 * A guard user the provider adds before a change that would remove the
 * application's last user line, recorded before it is sent. Never holds a
 * password.
 */
export interface BasicAuthGuard {
  /** Its user name, made for the change. */
  readonly username: string;
  /** The ids of the application's entries before it was sent. */
  readonly before: ReadonlyArray<string>;
  /** Its id, once the one new entry with its name is seen. */
  readonly securityId?: string;
  /**
   * Dokploy refused its create, which rolls the row back. Without this
   * or an id, its create may still land, and nothing is sent, changed or
   * removed until an entry with its name shows.
   */
  readonly refused?: true;
}

export type BasicAuth = Resource<
  "Dokploy.BasicAuth",
  BasicAuthProps,
  BasicAuthAttributes,
  never,
  Providers
>;

/**
 * A BasicAuth user on a Dokploy application. Dokploy adds every user of an
 * application to one Traefik `basicAuth` middleware, `auth-<appName>`, on
 * the application's routers, as soon as the entry is created, changed or
 * deleted, with no deploy.
 *
 * Ownership is the id in state, and an entry is read, changed or deleted
 * only when Dokploy answers that id on the recorded application. Dokploy's
 * create answers `true` with no id, so a create first adds a user named
 * with a random marker made for that attempt, with a random password that
 * is never stored, records the id of the one entry with that name, and
 * only then renames it to the declared username and password. A create
 * whose answer was lost is found again by that marker, never by the
 * declared username. Dokploy removes a user from the middleware by name, so
 * before a create, rename or delete the provider fails with
 * {@link BasicAuthUsernameTaken} or {@link BasicAuthUsernameShared} when
 * another entry of the application has the same username. Writes on one
 * instance take turns in one process.
 *
 * The password is in the props, which state keeps as it keeps any
 * `Redacted` value; it is never in the attributes, the create intent, an
 * error or a log line. A password or username changed in the dashboard is
 * set back on the next deploy; an entry deleted there is replaced.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * yield* Dokploy.BasicAuth("Stage", {
 *   applicationId: app.applicationId,
 *   username: "preview",
 *   password: Redacted.make(process.env.STAGE_PASSWORD!),
 * });
 * ```
 */
export const BasicAuth = guardDeclaration(
  Resource<BasicAuth>(TYPE),
  (props) => refusePlainPassword(props),
  { resolved: true, secrets: ["password"] },
);

/** The BasicAuth props are not valid. Nothing was sent to Dokploy. */
export class InvalidBasicAuthProps extends Data.TaggedError("Dokploy.InvalidBasicAuthProps")<{
  readonly field: "username" | "password";
  /** Why, written by the provider. */
  readonly reason: string;
}> {
  override get message() {
    return `The Dokploy BasicAuth ${this.field} ${this.reason}`;
  }
}

/**
 * Another entry of the application already has the username, and Dokploy
 * keeps one user per name in the middleware. Nothing was changed.
 */
export class BasicAuthUsernameTaken extends Data.TaggedError("Dokploy.BasicAuthUsernameTaken")<{
  readonly applicationId: string;
  readonly username: string;
  /** The entry that holds the username. */
  readonly securityId: string;
  /** The fqn of the resource in this stack that records it, if any. */
  readonly managedBy?: string;
}> {
  override get message() {
    const held = `BasicAuth entry ${this.securityId} of Dokploy application ${this.applicationId} already has the username ${this.username}, so nothing was changed.`;
    return this.managedBy === undefined
      ? `${held} No resource in this stack records it, so it is not claimed: it may be someone else's, or left by a create whose state was lost. Delete it in the dashboard if it is not wanted, then deploy again.`
      : `${held} It is managed by ${this.managedBy} in this stack. Declare each username once per application.`;
  }
}

/**
 * Other entries of the application have the same username as this one.
 * Dokploy removes a user from the middleware by name, so writing or
 * deleting this entry would drop theirs too. Nothing was changed.
 */
export class BasicAuthUsernameShared extends Data.TaggedError("Dokploy.BasicAuthUsernameShared")<{
  readonly securityId: string;
  readonly applicationId: string;
  readonly username: string;
  /** The other entries with the username. */
  readonly others: ReadonlyArray<string>;
}> {
  override get message() {
    return `BasicAuth entry ${this.securityId} of Dokploy application ${this.applicationId} shares the username ${this.username} with ${this.others.join(", ")}. Dokploy removes a user from Traefik by name, so changing or deleting it would remove the others' user too, and nothing was changed. Delete the entries that are not wanted in the dashboard, then run again.`;
  }
}

/**
 * The entry the state records no longer exists. The plan replaces an
 * entry it sees gone; this is one that went after the plan.
 */
export class BasicAuthGone extends Data.TaggedError("Dokploy.BasicAuthGone")<{
  readonly securityId: string;
  /** The engine resumes this generation after a destroy that did not finish. */
  readonly destroyUnfinished: boolean;
}> {
  override get message() {
    const next = this.destroyUnfinished
      ? destroyUnfinishedAdvice("BasicAuth entry")
      : "Deploy again: the plan then replaces it with a new entry.";
    return `Dokploy BasicAuth entry ${this.securityId}, which the state records, no longer exists, so nothing was changed. ${next}`;
  }
}

/**
 * The declaration names another application than the one the entry the
 * state records is on. Seen only once the id resolved, after the plan;
 * nothing was changed.
 */
export class BasicAuthApplicationChanged extends Data.TaggedError(
  "Dokploy.BasicAuthApplicationChanged",
)<{
  readonly securityId: string;
  readonly recorded: string;
  readonly declared: string;
}> {
  override get message() {
    return `Dokploy BasicAuth entry ${this.securityId} is on application ${this.recorded}, and the declaration names ${this.declared}. An entry cannot move, so nothing was changed. Deploy again: once the plan sees the new application id, it replaces the entry.`;
  }
}

/**
 * Dokploy answered the change of the entry's credentials, and a read
 * after it does not show them. Dokploy answers the change with an empty
 * body, so only that read confirms it. The next deploy sends it again.
 */
export class BasicAuthUpdateUnconfirmed extends Data.TaggedError(
  "Dokploy.BasicAuthUpdateUnconfirmed",
)<{
  readonly securityId: string;
}> {
  override get message() {
    return `Dokploy answered the change of BasicAuth entry ${this.securityId}, but a read after it does not show the declared username and password. Deploy again: the next deploy compares them and sends the change again.`;
  }
}

/**
 * The Traefik files of the Dokploy host could not be read, so a change of
 * BasicAuth there could not be checked: Dokploy refused the API key, which
 * needs the admin role to read the middlewares file, or answered something
 * that is not a file, as Dokploy Cloud does. Refused before a write
 * (`written` false), nothing was sent.
 */
export class BasicAuthUnverifiable extends Data.TaggedError("Dokploy.BasicAuthUnverifiable")<{
  readonly applicationId: string;
  readonly reason: Unverifiable;
  readonly written: boolean;
}> {
  override get message() {
    const why =
      this.reason === "refused"
        ? "Dokploy refused the API key settings.readMiddlewareTraefikConfig or application.readTraefikConfig: use an admin API key"
        : "Dokploy did not answer them as files, as on Dokploy Cloud, where the provider cannot manage BasicAuth";
    const done = this.written
      ? "A write went out before the read, so its effect is unchecked; run again once the files can be read."
      : "Nothing was sent.";
    return `The provider checks every BasicAuth change of application ${this.applicationId} in the Traefik files of the Dokploy host, and could not read them: ${why}. ${done}`;
  }
}

/**
 * After a write, the Traefik files of the Dokploy host do not show the
 * user the write was for in the application's `auth-<appName>` middleware,
 * or that middleware on every router of the application. `guard`: the
 * guard user added before a change that would remove the last user; the
 * entry was not changed. `update`: the declared user, after the change.
 * A guard user stays until the declared one shows, so the application
 * keeps asking for credentials.
 */
export class BasicAuthProtectionUnconfirmed extends Data.TaggedError(
  "Dokploy.BasicAuthProtectionUnconfirmed",
)<{
  readonly applicationId: string;
  readonly securityId: string;
  readonly step: "guard" | "update";
}> {
  override get message() {
    const what =
      this.step === "guard"
        ? "the guard user added so that the change could not leave the application without BasicAuth does not show, so the entry was not changed"
        : "the declared user of the entry does not show after the change; any guard user stays, so the application keeps asking for credentials";
    return `In the Traefik files of the Dokploy host, for BasicAuth entry ${this.securityId} of application ${this.applicationId}, ${what}. Deploy again: the next deploy checks the files and writes the change again.`;
  }
}

/**
 * Traefik's middlewares file still holds a user of the application with a
 * name whose entry was deleted: Dokploy deletes the row before it rewrites
 * the file, and can fail in between. A missing row is never taken for a
 * removed user, and a line is never matched to an entry by count.
 */
export class BasicAuthRevocationUnconfirmed extends Data.TaggedError(
  "Dokploy.BasicAuthRevocationUnconfirmed",
)<{
  readonly applicationId: string;
  readonly username: string;
}> {
  override get message() {
    return `The Traefik middleware of application ${this.applicationId} still has a user named ${this.username} after the provider deleted its entry, so the user may still get in. Dokploy can delete the row and fail before it rewrites the middleware, and a line cannot be told apart from another entry's with the same name. In the dashboard, add a BasicAuth user with that name to the application, or take one that has it, and delete it, which removes every line with the name; add back any entry with that name that should stay. Then run again.`;
  }
}

/**
 * Entries of the application have the name of the guard user this
 * resource recorded, and it cannot prove that only the one it made has
 * it. Dokploy removes a user from Traefik by name, so removing the guard
 * would remove the others' user too. Nothing was removed or changed, and
 * any guard keeps the application asking for credentials.
 */
export class BasicAuthGuardConflict extends Data.TaggedError("Dokploy.BasicAuthGuardConflict")<{
  readonly applicationId: string;
  /** The guard user's name. */
  readonly username: string;
  /** The entries with the name. */
  readonly ids: ReadonlyArray<string>;
  /** The guard's id, when state records it. */
  readonly guardId?: string;
}> {
  override get message() {
    const proof =
      this.guardId === undefined
        ? "which one, if any, it made"
        : `that ${this.guardId} is the only one`;
    return `Application ${this.applicationId} has BasicAuth entries ${this.ids.join(", ")} named ${this.username}, the guard user this resource added for a change, and it cannot prove ${proof}, so nothing was removed or changed. Dokploy removes a user from Traefik by name, so removing the guard would remove the others too. In the dashboard, rename or delete the entries with that name that this stack did not make, then run again.`;
  }
}

/**
 * Traefik's middlewares file has a user of the application named as a
 * rename of this entry sent, and no entry has that name. Dokploy writes the
 * user under the new name before it saves the row, and keeps the line when
 * the save fails, so the line may let someone in with the password that
 * was declared then. A line is never removed by guess, so nothing was
 * changed.
 */
export class BasicAuthStrayUser extends Data.TaggedError("Dokploy.BasicAuthStrayUser")<{
  readonly applicationId: string;
  readonly securityId: string;
  /** The name of the line. */
  readonly username: string;
}> {
  override get message() {
    return `The Traefik middleware of application ${this.applicationId} has a user named ${this.username}, a name a rename of BasicAuth entry ${this.securityId} sent or renamed it from, and no entry of the application has it: Dokploy can write the new name and then fail to save the rename. That user may still get in, so nothing more was changed. In the dashboard, add a BasicAuth user with that name to the application and delete it, which removes every line with the name. Then run again.`;
  }
}

/**
 * A rename of the entry was sent and not answered, and the entry, read by
 * its id, does not have the new name: Dokploy may still save it and write
 * its line. A write now could race it and leave that line with no record,
 * so nothing was sent, changed or deleted.
 */
export class BasicAuthRenameOpen extends Data.TaggedError("Dokploy.BasicAuthRenameOpen")<{
  readonly applicationId: string;
  readonly securityId: string;
  /** The username the rename sent. */
  readonly username: string;
}> {
  override get message() {
    return `A rename of BasicAuth entry ${this.securityId} of application ${this.applicationId} to ${this.username} was sent and not answered, and the entry does not have that name, so Dokploy may still save it. Nothing was sent, changed or deleted. Run again once the entry has the name ${this.username}: the rename is then done. If it does not, and only once Dokploy's logs rule out that the rename is still in flight, rename the entry to ${this.username} in the dashboard, with a strong random password used nowhere else; the next run takes the rename as done, checks Traefik for the old name, and sets the declared credentials.`;
  }
}

/**
 * A change of the entry's password, or a write-back of its user, keeping
 * its username, was sent and not answered: Dokploy may still apply it and
 * set the password sent then, and neither the entry nor Traefik can show
 * whether it will. Nothing was sent, changed or deleted.
 */
export class BasicAuthUpdateOpen extends Data.TaggedError("Dokploy.BasicAuthUpdateOpen")<{
  readonly applicationId: string;
  readonly securityId: string;
  /** The entry's username, which the change kept. */
  readonly username: string;
  /** The name state recorded for the change, which ends it once the entry has it. */
  readonly recoveryUsername: string;
}> {
  override get message() {
    return `A change of BasicAuth entry ${this.securityId} of application ${this.applicationId} that keeps the username ${this.username} was sent and not answered, so Dokploy may still apply it and set the password it sent, even after a revert. Its username, password or Traefik line cannot show whether it will, so nothing was sent, changed or deleted, and any guard user stays. Only once Dokploy's logs rule out that the request is still in flight, rename the entry to ${this.recoveryUsername} in the dashboard, with a strong random password used nowhere else. If ${this.username} is the application's only BasicAuth user, add a temporary user with a strong random password first, so the application keeps asking for credentials, and delete it after the next deploy. The next run takes the change as ended, checks Traefik for ${this.username}, and sets the declared credentials.`;
  }
}

/**
 * A change of the entry was sent and not answered, and the entry is gone
 * while its application stays. Dokploy reads the entry before it removes
 * the user's line by name, so the request may still remove every line
 * named `username`, even one a new entry adds, and leave the application
 * without BasicAuth. Nothing was sent, changed, replaced or deleted, and
 * any guard user stays.
 */
export class BasicAuthChangeOpen extends Data.TaggedError("Dokploy.BasicAuthChangeOpen")<{
  readonly applicationId: string;
  readonly securityId: string;
  /** The entry's username when the change was sent: the request may remove its lines. */
  readonly username: string;
  /** `rename`: the change sent another username; `update`: it kept the username. */
  readonly change: "rename" | "update";
  /** The name of the user that ends it, made for the change, when state records one. */
  readonly acknowledgementUsername?: string;
}> {
  override get message() {
    const what = this.change === "rename" ? "A rename" : "A change that keeps the username";
    const open = `${what} of BasicAuth entry ${this.securityId} of application ${this.applicationId} was sent and not answered, and the entry is gone. Dokploy reads the entry before it removes the user ${this.username} from Traefik by name, so the request may still remove that user, even one a new entry adds, and leave the application without BasicAuth. Nothing was sent, changed, replaced or deleted, and any guard user stays.`;
    const ack = this.acknowledgementUsername;
    if (ack === undefined) {
      return `${open} State records no acknowledgement name for the change, so it stays open while the application exists.`;
    }
    return `${open} Only once Dokploy's logs rule out that the request is still in flight, add a BasicAuth user named ${ack} to application ${this.applicationId} in the dashboard, with a strong random password used nowhere else. It is neither the entry nor a guard: the provider never changes or removes it, and takes it only as proof that the request ended. Keep it until a deploy or destroy succeeds, then delete it.`;
  }
}

/**
 * The guard user this resource recorded, by its id, now has another
 * username, as after a rename in the dashboard. Removing it would remove a
 * login someone may use, and forgetting it would leave it on the
 * application, so nothing was removed or changed.
 */
export class BasicAuthGuardRenamed extends Data.TaggedError("Dokploy.BasicAuthGuardRenamed")<{
  readonly applicationId: string;
  /** The guard's id. */
  readonly securityId: string;
  /** The guard user's name, as state records it. */
  readonly username: string;
}> {
  override get message() {
    return `BasicAuth entry ${this.securityId} of application ${this.applicationId} is the guard user ${this.username} this resource added for a change, and it has another username now, so nothing was removed or changed. In the dashboard, rename it back to ${this.username}, which the next run removes, or delete it if no one needs the login it holds now. Then run again.`;
  }
}

/**
 * A guard user's create was sent and not answered, and the application
 * shows no entry with its name yet, so it may still land. Nothing was sent,
 * changed or removed, and no other guard is sent while it may.
 */
export class BasicAuthGuardOpen extends Data.TaggedError("Dokploy.BasicAuthGuardOpen")<{
  readonly applicationId: string;
  /** The guard user's name, made for the change. */
  readonly username: string;
}> {
  override get message() {
    return `A create of the guard user ${this.username} on application ${this.applicationId} was sent and not answered, and the application shows no entry with that name yet, so it may still land. Nothing was sent, changed or removed. Run again once an entry with that name shows: it is taken for the guard and removed. If none shows, and only once Dokploy's logs rule out that the create is still in flight, add a BasicAuth user with that name to the application in the dashboard, with a strong random password used nowhere else; the next run takes it for the guard and removes it.`;
  }
}

/**
 * The entry was renamed outside the stack, and state could not record its
 * current username before the delete, as for the old generation of a
 * replacement. A retry after a failed delete would then check Traefik for
 * the wrong name, so nothing was deleted.
 */
export class BasicAuthUsernameUnrecorded extends Data.TaggedError(
  "Dokploy.BasicAuthUsernameUnrecorded",
)<{
  readonly securityId: string;
  readonly applicationId: string;
  /** The username state records. */
  readonly recorded: string;
  /** The username Dokploy has. */
  readonly live: string;
}> {
  override get message() {
    return `Dokploy BasicAuth entry ${this.securityId} of application ${this.applicationId} is named ${this.live}, and state records ${this.recorded}. State could not record the new name before the delete, which a retry checks Traefik for, so nothing was deleted. Rename the entry back to ${this.recorded} in the dashboard, or run a destroy, which records the name; then run again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class BasicAuthTypeChanged extends Data.TaggedError("Dokploy.BasicAuthTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("BasicAuth entry", this.fqn, this.recordedType);
  }
}

/**
 * The declaration claims former logical ids with `renamedFrom`, and a
 * Dokploy BasicAuth entry cannot move to another logical id. Nothing was
 * changed.
 */
export class BasicAuthRenameUnsupported extends Data.TaggedError(
  "Dokploy.BasicAuthRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("BasicAuth entry", this.fqn, this.formerFqns);
  }
}

const PASSWORD_REASON = "must be a Redacted string, for example Redacted.make(value).";

/** The bytes of a password bcrypt reads. */
const MAX_PASSWORD_BYTES = 72;

/**
 * {@link InvalidBasicAuthProps} when the password is known and not
 * `Redacted`, as a plain string the plan would print. Checked at
 * declaration, while other props may still wait on other resources, and in
 * every hook.
 */
const refusePlainPassword = (props: unknown) => {
  const password =
    typeof props === "object" && props !== null
      ? (props as { readonly password?: unknown }).password
      : undefined;
  return password !== undefined && isResolved(password) && !Redacted.isRedacted(password)
    ? Effect.fail(new InvalidBasicAuthProps({ field: "password", reason: PASSWORD_REASON }))
    : Effect.void;
};

/**
 * The credentials the props ask for, or {@link InvalidBasicAuthProps} for
 * the first prop Dokploy would refuse or Traefik could not hold. Neither
 * error names the password.
 */
export const desiredCredentials = (
  props: Pick<BasicAuthProps, "username" | "password">,
): Effect.Effect<SecurityApi.Credentials, InvalidBasicAuthProps> => {
  const { username, password } = props;
  if (typeof username !== "string" || username === "") {
    return Effect.fail(
      new InvalidBasicAuthProps({ field: "username", reason: "must not be empty." }),
    );
  }
  // Traefik keeps each user as `name:hash`, and Dokploy finds a user to
  // remove by the text before the first `:`.
  if (username.includes(":")) {
    return Effect.fail(
      new InvalidBasicAuthProps({ field: "username", reason: "must not contain a colon." }),
    );
  }
  // The provider's markers and guard users carry these, and are never
  // matched to a declared user.
  const reserved = RESERVED_PREFIXES.find((prefix) => username.startsWith(prefix));
  if (reserved !== undefined) {
    return Effect.fail(
      new InvalidBasicAuthProps({
        field: "username",
        reason: `must not start with ${reserved}: the provider names its own users so.`,
      }),
    );
  }
  if (!Redacted.isRedacted(password)) {
    return Effect.fail(new InvalidBasicAuthProps({ field: "password", reason: PASSWORD_REASON }));
  }
  const text: unknown = Redacted.value(password);
  if (typeof text !== "string" || text === "") {
    return Effect.fail(
      new InvalidBasicAuthProps({ field: "password", reason: "must be a non-empty string." }),
    );
  }
  // Dokploy hashes it with bcrypt, which ignores every byte after the 72nd,
  // so a rotation that changed only those would leave the old one working.
  if (Buffer.byteLength(text, "utf8") > MAX_PASSWORD_BYTES) {
    return Effect.fail(
      new InvalidBasicAuthProps({
        field: "password",
        reason: `must be at most ${MAX_PASSWORD_BYTES} bytes in UTF-8: bcrypt ignores the rest.`,
      }),
    );
  }
  return Effect.succeed({ username, password });
};

const sameSecret = (a: Redacted.Redacted<string>, b: Redacted.Redacted<string>) =>
  Redacted.value(a) === Redacted.value(b);

const sameCredentials = (live: SecurityApi.SecurityRow, desired: SecurityApi.Credentials) =>
  live.username === desired.username && sameSecret(live.password, desired.password);

const kind: MiddlewareKind<SecurityApi.SecurityRow> = {
  resourceType: TYPE,
  object: "BasicAuth entry",
  idOf: (row) => row.securityId,
  rowsOf: (middlewares) => middlewares.security,
  markerOf: (row) => row.username,
  // A username no one else picks: no colon, so Traefik and Dokploy keep it
  // whole.
  newToken: () => `alchemy-attempt-${randomBytes(16).toString("hex")}`,
};

/**
 * The password of an attempt's first entry: random, never stored or
 * logged, and replaced by the declared one before the create returns.
 */
const attemptPassword = () => Redacted.make(randomBytes(32).toString("base64url"));

const toAttributes = (row: SecurityApi.SecurityRow, target: TargetStamp): BasicAuthAttributes => ({
  securityId: row.securityId,
  applicationId: row.applicationId,
  username: row.username,
  target,
});

type Unfinished = Pick<
  BasicAuthAttributes,
  "guard" | "renaming" | "renameSettled" | "acknowledgement" | "rewrite"
>;

const RECOVERY_PREFIX = "alchemy-attempt-update-";

/**
 * A recovery name for a change that keeps the username, recorded in
 * `renaming` and never sent. Declared usernames cannot have its reserved
 * prefix, so a real rename never records one.
 */
const newRecoveryUsername = () => `${RECOVERY_PREFIX}${randomBytes(16).toString("hex")}`;

/** An acknowledgement name for one change, recorded with it and never sent. */
const newAcknowledgement = () => `${ACK_PREFIX}${randomBytes(16).toString("hex")}`;

/** The recorded guard, rename and rewrite of `attr`, as a part of attributes. */
const unfinishedOf = (attr: Unfinished) => ({
  ...(attr.guard === undefined ? {} : { guard: attr.guard }),
  ...(attr.renaming === undefined ? {} : { renaming: attr.renaming }),
  ...(attr.renameSettled === undefined ? {} : { renameSettled: attr.renameSettled }),
  ...(attr.acknowledgement === undefined ? {} : { acknowledgement: attr.acknowledgement }),
  ...(attr.rewrite === undefined ? {} : { rewrite: attr.rewrite }),
});

/**
 * {@link BasicAuthRenameOpen} while the rename `attr` records may still
 * land on `live`, or {@link BasicAuthUpdateOpen} for a change that kept
 * the username: it was not answered, and the entry, read by its id, does
 * not have the recorded name. Only the committed row or Dokploy's answer
 * ends it; no read of Traefik does.
 */
const refuseRenameOpen = (attr: Unfinished, live: SecurityApi.SecurityRow) => {
  const { renaming } = attr;
  if (renaming === undefined || attr.renameSettled === true || live.username === renaming) {
    return Effect.void;
  }
  const { applicationId, securityId } = live;
  return Effect.fail(
    renaming.startsWith(RECOVERY_PREFIX)
      ? new BasicAuthUpdateOpen({
          applicationId,
          securityId,
          username: live.username,
          recoveryUsername: renaming,
        })
      : new BasicAuthRenameOpen({ applicationId, securityId, username: renaming }),
  );
};

/** Whether the application exists. */
const applicationExists = (applicationId: string) =>
  ApplicationApi.serverOf(applicationId).pipe(
    Effect.as(true),
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed(false)),
  );

/**
 * {@link BasicAuthChangeOpen} for the entry of `attr`, which is gone, while
 * the change `attr` records was not answered and its application stays:
 * Dokploy read the entry before it removes the user's line by name, so the
 * request may still remove that user. Only a user with the recorded
 * acknowledgement name on the application ends it; the provider never
 * changes or removes that user. Reads only.
 */
const refuseOpenWhileGone = Effect.fn(function* (attr: BasicAuthAttributes) {
  const { applicationId, renaming, acknowledgement } = attr;
  if (renaming === undefined || attr.renameSettled === true) return;
  if (!(yield* applicationExists(applicationId))) return;
  if (
    acknowledgement !== undefined &&
    (yield* entriesNamed(applicationId, acknowledgement)).length > 0
  ) {
    return;
  }
  return yield* new BasicAuthChangeOpen({
    applicationId,
    securityId: attr.securityId,
    username: attr.username,
    change: renaming.startsWith(RECOVERY_PREFIX) ? "update" : "rename",
    ...(acknowledgement === undefined ? {} : { acknowledgementUsername: acknowledgement }),
  });
});

/**
 * The entry `securityId` on `applicationId`, `undefined` when it is gone,
 * or `MiddlewareRowMismatch` when Dokploy answers another application's.
 */
const findEntry = (securityId: string, applicationId: string) =>
  ownedRow(
    kind,
    securityId,
    applicationId,
    SecurityApi.one(securityId).pipe(
      Effect.catchTag("Dokploy.SecurityNotFound", () => Effect.undefined),
    ),
  );

/** Whether the entry exists, with a reported absence confirmed by its application. */
const entryPresent = (output: BasicAuthAttributes) =>
  confirmedPresent(
    "BasicAuth entry",
    output.target,
    output.securityId,
    Effect.map(findEntry(output.securityId, output.applicationId), (live) => live !== undefined),
    Effect.map(rowsOfApplication(kind, output.applicationId), (rows) =>
      rows.some((row) => row.securityId === output.securityId),
    ),
  );

const managedElsewhere = (fqn: string, securityId: string, stamp: TargetStamp) =>
  recordedElsewhere<BasicAuthAttributes>(
    TYPE,
    fqn,
    stamp,
    (attr) => attr.securityId === securityId,
  );

/**
 * Fail before a write when an entry other than `own` has `username`
 * ({@link BasicAuthUsernameTaken}), or one has the username `own` has now
 * ({@link BasicAuthUsernameShared}): Dokploy removes users by name.
 */
const refuseCollision = Effect.fn(function* (
  fqn: string,
  stamp: TargetStamp,
  applicationId: string,
  rows: ReadonlyArray<SecurityApi.SecurityRow>,
  username: string,
  own?: SecurityApi.SecurityRow,
) {
  const others = rows.filter((row) => row.securityId !== own?.securityId);
  if (own !== undefined) {
    const sharing = others.filter((row) => row.username === own.username);
    if (sharing.length > 0) {
      return yield* new BasicAuthUsernameShared({
        securityId: own.securityId,
        applicationId,
        username: own.username,
        others: sharing.map((row) => row.securityId),
      });
    }
  }
  const clash = others.find((row) => row.username === username);
  if (clash === undefined) return;
  const managedBy = yield* managedElsewhere(fqn, clash.securityId, stamp);
  return yield* new BasicAuthUsernameTaken({
    applicationId,
    username,
    securityId: clash.securityId,
    ...(managedBy === undefined ? {} : { managedBy }),
  });
});

/** {@link Protection} of the application, or {@link BasicAuthUnverifiable}. */
const protectionOf = (application: ApplicationApi.ApplicationServer, written: boolean) =>
  Effect.flatMap(readProtection(application), (protection) =>
    typeof protection === "string"
      ? Effect.fail(
          new BasicAuthUnverifiable({
            applicationId: application.applicationId,
            reason: protection,
            written,
          }),
        )
      : Effect.succeed(protection),
  );

/**
 * The application, when it runs on the Dokploy host and the provider can
 * read the Traefik files there, which every change is checked in; checked
 * before any write.
 */
const checkedApplication = (applicationId: string) =>
  Effect.tap(localApplication("BasicAuth entry", applicationId), (application) =>
    protectionOf(application, false),
  );

/** The entries of the application named `username`. */
const entriesNamed = (applicationId: string, username: string) =>
  Effect.map(rowsOfApplication(kind, applicationId), (rows) =>
    rows.filter((row) => row.username === username),
  );

const removeEntry = (securityId: string) =>
  SecurityApi.remove(securityId).pipe(
    Effect.catchTag("Dokploy.SecurityNotFound", () => Effect.void),
  );

/**
 * The entry of the recorded `guard`, or `undefined` when it is gone or
 * Dokploy refused its create: the one with the recorded id, or before one
 * is recorded, the one new entry with its name. A refusal never makes an
 * entry the guard: one with its name that shows later is another's, so it
 * is never claimed, changed or removed. Fails before any write
 * with {@link BasicAuthGuardRenamed} when the entry of the recorded id has
 * another name; with {@link BasicAuthGuardConflict} when any other entry
 * of the application has the name, since removing the guard would remove
 * their user too; and with {@link BasicAuthGuardOpen} while a create that
 * was not answered shows no entry yet.
 */
const guardEntry = Effect.fn(function* (applicationId: string, guard: BasicAuthGuard) {
  if (guard.securityId !== undefined) {
    const row = yield* findEntry(guard.securityId, applicationId);
    if (row !== undefined && row.username !== guard.username) {
      return yield* new BasicAuthGuardRenamed({
        applicationId,
        securityId: guard.securityId,
        username: guard.username,
      });
    }
  }
  const named = yield* entriesNamed(applicationId, guard.username);
  const own = named.filter((row) =>
    guard.securityId === undefined
      ? guard.refused !== true && !guard.before.includes(row.securityId)
      : row.securityId === guard.securityId,
  );
  if (named.length > 1 || own.length !== named.length) {
    return yield* new BasicAuthGuardConflict({
      applicationId,
      username: guard.username,
      ids: named.map((row) => row.securityId),
      ...(guard.securityId === undefined ? {} : { guardId: guard.securityId }),
    });
  }
  if (own[0] === undefined && guard.securityId === undefined && guard.refused !== true) {
    return yield* new BasicAuthGuardOpen({ applicationId, username: guard.username });
  }
  return own[0];
});

/**
 * Record `attr` while the hook runs, so a later run finds its guard user
 * or rename; otherwise {@link MiddlewareRepairNeedsDeploy}, before the
 * write that needs it.
 */
const recordAttributes = (
  fqn: string,
  instanceId: string,
  attr: BasicAuthAttributes,
  step: "guard" | "rename" | "update" | "settle",
) =>
  Effect.flatMap(checkpointAttributes(fqn, TYPE, instanceId, attr), (written) =>
    written
      ? Effect.void
      : Effect.fail(
          new MiddlewareRepairNeedsDeploy({
            object: "BasicAuth entry",
            applicationId: attr.applicationId,
            step,
          }),
        ),
  );

/**
 * Set the entry `live` to `desired`, unless it holds them and the
 * declared user guards the application, and check the change in the
 * Traefik files of the Dokploy host. A change that would remove the
 * application's last user line goes behind a guard user first. The guard
 * is recorded before it is sent, with its id once seen, and goes only
 * once the declared user shows, and only by that id; any failure in
 * between keeps it, and the next deploy finishes. A new username is
 * recorded before the rename is sent, and a recovery name before a change
 * that keeps the username. A rename not answered blocks every write until
 * the entry has the name, and such a change until the entry has its
 * recovery name; one Dokploy answered is checked in Traefik once, and the
 * name a rename leaves after it commits too.
 */
const applyCredentials = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly instanceId: string;
  readonly stamp: TargetStamp;
  readonly application: ApplicationApi.ApplicationServer;
  readonly live: SecurityApi.SecurityRow;
  /** The username state records, and the guard and rename an earlier change left. */
  readonly recorded: Pick<BasicAuthAttributes, "username"> & Unfinished;
  readonly desired: SecurityApi.Credentials;
}) {
  const { fqn, instanceId, stamp, application, desired } = input;
  const { applicationId } = application;
  const { securityId } = input.live;
  const unconfirmed = (step: "guard" | "update") =>
    new BasicAuthProtectionUnconfirmed({ applicationId, securityId, step });
  let live = input.live;
  let { guard, renaming, renameSettled, acknowledgement, rewrite } = input.recorded;
  const record = (step: "guard" | "rename" | "update" | "settle") =>
    recordAttributes(
      fqn,
      instanceId,
      {
        ...toAttributes(live, stamp),
        ...unfinishedOf({ guard, renaming, renameSettled, acknowledgement, rewrite }),
      },
      step,
    );
  const endRename = () => {
    renaming = undefined;
    renameSettled = undefined;
    acknowledgement = undefined;
  };
  const keepGuard = (next: BasicAuthGuard) =>
    Effect.suspend(() => {
      guard = next;
      return record("guard");
    });
  /** The recorded guard's entry, with its id recorded before anything uses it. */
  const provenGuard = Effect.gen(function* () {
    if (guard === undefined) return undefined;
    const row = yield* guardEntry(applicationId, guard);
    if (row !== undefined && guard.securityId === undefined) {
      yield* keepGuard({ ...guard, securityId: row.securityId });
    }
    return row;
  });
  /** {@link BasicAuthStrayUser} when a line has `username` and no entry of the application has it. */
  const refuseStray = (protection: Protection, username: string) =>
    linesOf(protection, username) === 0
      ? Effect.void
      : Effect.flatMap(entriesNamed(applicationId, username), (named) =>
          named.length > 0
            ? Effect.void
            : Effect.fail(new BasicAuthStrayUser({ applicationId, securityId, username })),
        );
  /** Record that Dokploy answered the change sent, so its request ended. */
  const settleRename = Effect.suspend(() => {
    if (renaming === undefined || renameSettled === true) return Effect.void;
    renameSettled = true;
    return record("settle");
  });

  // Checked before any write: a guard that cannot be told apart from
  // another entry's user, or whose create may still land, stops the
  // change; so does a rename that may still land, and a line a rename
  // left.
  const left = yield* provenGuard;
  let protection = yield* protectionOf(application, false);
  if (renaming !== undefined) {
    yield* refuseRenameOpen({ renaming, renameSettled }, live);
    // Ended: committed, so Dokploy removed the old name's line first, or
    // answered, so no line with the new name can show any more.
    yield* refuseStray(protection, live.username === renaming ? input.recorded.username : renaming);
    endRename();
  }
  // A refused change may have left its own line under the same name.
  if (
    rewrite === true ||
    !sameCredentials(live, desired) ||
    !guarded(protection, desired.username)
  ) {
    const rows = yield* rowsOfApplication(kind, applicationId);
    yield* refuseCollision(fqn, stamp, applicationId, rows, desired.username, live);
    yield* (yield* Target).assertWritable;
    if (protection.users.every((user) => user === live.username)) {
      // No guard line is in the middleware, so a guard entry left by an
      // earlier change guards nothing: it goes, and a new one is made.
      if (left !== undefined) yield* removeEntry(left.securityId);
      const next = { username: newGuardUsername(), before: rows.map((row) => row.securityId) };
      yield* keepGuard(next);
      // Sent once: a refusal is recorded, and an answer lost leaves the
      // guard open until its entry shows.
      yield* SecurityApi.create({
        applicationId,
        username: next.username,
        password: attemptPassword(),
      }).pipe(
        Effect.catchIf(createOutcomeOpen, () => Effect.void),
        Effect.tapError(() => keepGuard({ ...next, refused: true })),
      );
      const made = yield* provenGuard;
      protection = yield* protectionOf(application, true);
      if (made === undefined || !guarded(protection, next.username)) {
        return yield* unconfirmed("guard");
      }
    }
    const previous = live.username;
    const renamed = desired.username !== previous;
    if (renamed) {
      // No entry has the new name, so a line with it was left by an
      // earlier write, and would stay beside the renamed user.
      yield* refuseStray(protection, desired.username);
      renaming = desired.username;
    } else {
      // Nothing a read shows ends a change that keeps the username: a
      // recovery name stands for it until Dokploy answers.
      renaming = newRecoveryUsername();
    }
    acknowledgement = newAcknowledgement();
    yield* record(renamed ? "rename" : "update");
    // A change Dokploy answered or refused ended; one not answered stays
    // open until the entry has the recorded name. One that keeps the
    // username never shows that name, so its answer is recorded at once.
    yield* SecurityApi.update({ securityId, ...desired }).pipe(
      Effect.tapError((error) => {
        if (createOutcomeOpen(error)) return Effect.void;
        // Dokploy writes the new line before it saves the row, and keeps
        // it when the save fails; only its denial of the key comes first.
        if (!renamed && !refused(error)) rewrite = true;
        return settleRename;
      }),
      Effect.tap(() => (renamed ? Effect.void : settleRename)),
    );
    // The answer is empty, so only a read shows the change.
    const after = yield* findEntry(securityId, applicationId);
    if (after === undefined) {
      return yield* new BasicAuthGone({ securityId, destroyUnfinished: false });
    }
    if (!sameCredentials(after, desired)) {
      yield* settleRename;
      return yield* new BasicAuthUpdateUnconfirmed({ securityId });
    }
    live = after;
    protection = yield* protectionOf(application, true);
    if (!guarded(protection, desired.username)) return yield* unconfirmed("update");
    // Committed: a line with the old name would still let someone in.
    if (renamed) yield* refuseStray(protection, previous);
    endRename();
    rewrite = undefined;
  }
  // The guard goes once the declared user guards the application.
  if (guard === undefined) return live;
  const { username } = guard;
  const row = yield* provenGuard;
  if (row !== undefined) {
    yield* (yield* Target).assertWritable;
    yield* removeEntry(row.securityId);
  }
  protection = yield* protectionOf(application, true);
  if (linesOf(protection, username) > 0) {
    return yield* new BasicAuthRevocationUnconfirmed({ applicationId, username });
  }
  if (!guarded(protection, desired.username)) return yield* unconfirmed("update");
  return live;
});

/**
 * The application and entry id the attributes of the generation that
 * replaced the generation `instanceId` at `fqn` record, or `undefined`
 * when none replaced it or it records none.
 */
const successorEntry = Effect.fn(function* (fqn: string, instanceId: string) {
  type Generation = {
    readonly instanceId?: string;
    readonly attr?: Partial<Pick<BasicAuthAttributes, "applicationId" | "securityId">>;
    readonly old?: Generation;
  };
  let generation = (yield* stateRow(fqn, TYPE)) as Generation | undefined;
  while (generation?.old !== undefined && generation.old.instanceId !== instanceId) {
    generation = generation.old;
  }
  if (generation?.old === undefined) return undefined;
  const { applicationId, securityId } = generation.attr ?? {};
  return applicationId === undefined || securityId === undefined
    ? undefined
    : { applicationId, securityId };
});

/**
 * Fail with {@link BasicAuthRevocationUnconfirmed} while the Traefik
 * middleware of the application of an entry gone from Dokploy has a line
 * with its username, or the name a rename of it sent: the plan replaces
 * the entry only once none is left, since the old entry's delete cannot
 * tell such a line from the new entry's own. Nothing to check on an
 * application that is gone.
 */
const refuseLeftLines = Effect.fn(function* (output: BasicAuthAttributes) {
  const application = yield* localApplication("BasicAuth entry", output.applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );
  if (application === undefined) return;
  const protection = yield* protectionOf(application, false);
  for (const username of [output.username, output.renaming]) {
    if (username !== undefined && linesOf(protection, username) > 0) {
      return yield* new BasicAuthRevocationUnconfirmed({
        applicationId: output.applicationId,
        username,
      });
    }
  }
});

/**
 * Fail the plan while a change of the entry is unfinished in a way only
 * this generation can finish: a rename that may still land
 * ({@link BasicAuthRenameOpen}), also once the entry is gone
 * ({@link BasicAuthChangeOpen}), or a guard that cannot be removed. Reads
 * only. Returns whether a guard landed whose id state does not record, or
 * the entry shows a change committed that state does not record as ended:
 * an update of this generation records either before any replacement.
 * Nothing to check on an application that is gone, which took its entries
 * along.
 */
const refuseUnfinished = Effect.fn(function* (output: BasicAuthAttributes) {
  const { guard } = output;
  const renameEnded = output.renaming === undefined || output.renameSettled === true;
  if (guard === undefined && renameEnded) return false;
  if (!(yield* applicationExists(output.applicationId))) return false;
  let committed = false;
  if (!renameEnded) {
    const live = yield* findEntry(output.securityId, output.applicationId);
    if (live === undefined) {
      yield* refuseOpenWhileGone(output);
    } else {
      yield* refuseRenameOpen(output, live);
      committed = true;
    }
  }
  if (guard === undefined) return committed;
  const row = yield* guardEntry(output.applicationId, guard);
  return committed || (row !== undefined && guard.securityId === undefined);
});

export const BasicAuthProvider = () =>
  Provider.succeed(BasicAuth, {
    stables: ["securityId", "applicationId"],

    diff: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new BasicAuthRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BasicAuthTypeChanged);
      // The plan checks no prop of a new resource, and would print this one.
      yield* refusePlainPassword(news);
      if (output === undefined) {
        // A create whose outcome is open is never admitted again.
        yield* recoverAttempt(kind, fqn, instanceId, findEntry);
        return undefined;
      }
      yield* (yield* Target).bind(output.target);
      const applicationId = (news as { readonly applicationId?: unknown }).applicationId;
      const known = isResolved(applicationId);
      // Checked before a replacement too, which would leave them to the
      // old generation's cleanup, where nothing can record them.
      const settleFirst = yield* refuseUnfinished(output);
      if (known && applicationId !== output.applicationId) {
        return { action: settleFirst ? ("update" as const) : ("replace" as const) };
      }
      if (!(yield* entryPresent(output))) {
        if (settleFirst) return { action: "update" as const };
        yield* refuseLeftLines(output);
        return { action: "replace" as const };
      }
      // A guard an interrupted change left is removed by an update, and a
      // rename it left is finished or checked.
      if (
        output.guard !== undefined ||
        output.renaming !== undefined ||
        output.rewrite !== undefined
      ) {
        return { action: "update" as const };
      }
      if (!known || !isResolved(news)) return { action: "update" as const };
      const desired = yield* desiredCredentials(news);
      if (desired.username !== output.username) return { action: "update" as const };
      // State holds no password, so the live row is compared: a rotation
      // and a change made in the dashboard both show there.
      const live = yield* findEntry(output.securityId, output.applicationId);
      if (live !== undefined && !sameCredentials(live, desired)) {
        return { action: "update" as const };
      }
      // A change that failed inside Dokploy can leave the row as declared
      // and the user out of Traefik: the update writes it back.
      const application = yield* localApplication("BasicAuth entry", output.applicationId);
      if (!guarded(yield* protectionOf(application, false), desired.username)) {
        return { action: "update" as const };
      }
      return undefined;
    }),

    read: Effect.fn(function* ({ fqn, instanceId, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new BasicAuthRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BasicAuthTypeChanged);
      yield* refusePlainPassword(olds);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findEntry(output.securityId, output.applicationId);
        if (live === undefined) {
          // A change that may still remove the user keeps its record.
          yield* refuseOpenWhileGone(output);
          return undefined;
        }
        // While a change is recorded, the username it started from stays:
        // the next run checks Traefik for its line.
        const username = output.renaming === undefined ? live.username : output.username;
        return { ...toAttributes(live, output.target), username, ...unfinishedOf(output) };
      }
      // Only the entry an attempt of this generation made, proven by its
      // marker or its recorded id, is claimed; never one by its username.
      const attempt = yield* recoverAttempt(kind, fqn, instanceId, findEntry);
      return attempt?.row === undefined ? undefined : toAttributes(attempt.row, stamp);
    }),

    /**
     * Always empty: an entry has no place for an ownership marker, so an
     * account-wide scan cannot tell this provider's entries from anyone
     * else's.
     */
    list: () => Effect.succeed([]),

    // Entries go before the applications that hold them.
    nuke: { dependsOn: ["Dokploy.Application", "Dokploy.Service"] },

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new BasicAuthRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BasicAuthTypeChanged);
      const desired = yield* desiredCredentials(news);
      const { applicationId } = news;
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);

      return yield* withMiddlewareLock(
        stamp.origin,
        applicationId,
      )(
        Effect.gen(function* () {
          const checked = yield* Effect.cached(checkedApplication(applicationId));
          let current = output;
          if (current !== undefined) {
            yield* proveRecovered(kind, fqn, instanceId, current.securityId, findEntry);
          } else {
            const attempt = yield* recoverAttempt(kind, fqn, instanceId, findEntry);
            if (attempt?.row !== undefined) {
              yield* recordProof(kind, fqn, instanceId, attempt);
              current = toAttributes(attempt.row, stamp);
            } else {
              // No attempt, one Dokploy refused, or one whose entry is gone.
              const token = kind.newToken();
              const rows = yield* rowsOfApplication(kind, applicationId);
              yield* refuseCollision(fqn, stamp, applicationId, rows, desired.username);
              yield* checked;
              yield* target.assertWritable;
              // The entry is made under the marker, with a password no one
              // knows, and renamed below once its id is recorded.
              const created = yield* createMarked(kind, {
                fqn,
                instanceId,
                target: stamp,
                applicationId,
                before: rows.map((row) => row.securityId),
                token,
                send: SecurityApi.create({
                  applicationId,
                  username: token,
                  password: attemptPassword(),
                }),
              });
              current = toAttributes(created, stamp);
            }
          }

          // A guard that landed with no id recorded gets it here, before the
          // entry moves or goes: an older generation cannot record it.
          const { guard } = current;
          if (
            guard !== undefined &&
            guard.securityId === undefined &&
            (yield* applicationExists(current.applicationId))
          ) {
            const row = yield* guardEntry(current.applicationId, guard);
            if (row !== undefined) {
              current = { ...current, guard: { ...guard, securityId: row.securityId } };
              yield* recordAttributes(fqn, instanceId, current, "guard");
            }
          }

          const { securityId, renaming } = current;
          const live = yield* findEntry(securityId, current.applicationId);
          if (live === undefined) {
            yield* refuseOpenWhileGone(current);
          } else if (
            renaming !== undefined &&
            current.renameSettled !== true &&
            live.username === renaming
          ) {
            // Committed: recorded as ended before the entry moves or goes,
            // so a retry once it is gone does not wait for the request.
            current = { ...current, renameSettled: true };
            yield* recordAttributes(fqn, instanceId, current, "settle");
          }
          if (current.applicationId !== applicationId) {
            return yield* new BasicAuthApplicationChanged({
              securityId,
              recorded: current.applicationId,
              declared: applicationId,
            });
          }
          if (live === undefined) {
            return yield* new BasicAuthGone({
              securityId,
              destroyUnfinished: (yield* resumedDestroy(fqn, TYPE, instanceId)) !== undefined,
            });
          }
          const after = yield* applyCredentials({
            fqn,
            instanceId,
            stamp,
            application: yield* checked,
            live,
            recorded: current,
            desired,
          });
          return toAttributes(after, stamp);
        }),
      );
    }),

    delete: Effect.fn(function* ({ fqn, instanceId, output }) {
      yield* refuseTypeChange(fqn, TYPE, BasicAuthTypeChanged);
      yield* refuseOpenReplacement(kind, fqn, instanceId, output.applicationId);
      const target = yield* Target;
      yield* target.bind(output.target);
      yield* withMiddlewareLock(
        output.target.origin,
        output.applicationId,
      )(
        Effect.gen(function* () {
          // Dokploy looks the entry up on the whole instance, so "not found"
          // means the row is gone, as when its application was deleted
          // first, which takes its route file and its guard with it. A row
          // gone while its application stays is not taken for a removed
          // user: Dokploy deletes the row before it rewrites the middleware.
          const live = yield* findEntry(output.securityId, output.applicationId);
          const present = yield* applicationExists(output.applicationId);
          if (live === undefined && !present) return;
          const application = yield* checkedApplication(output.applicationId);
          const { applicationId } = application;
          if (live === undefined) {
            yield* refuseOpenWhileGone(output);
          } else {
            yield* refuseRenameOpen(output, live);
          }
          let recorded = output;
          const { guard } = output;
          // Proven, with its id recorded, before anything is deleted: a
          // guard that cannot be told apart from another entry's user
          // stays, and so does the entry.
          const guardRow =
            guard === undefined ? undefined : yield* guardEntry(applicationId, guard);
          if (guard !== undefined && guardRow !== undefined && guard.securityId === undefined) {
            recorded = { ...recorded, guard: { ...guard, securityId: guardRow.securityId } };
            yield* recordAttributes(fqn, instanceId, recorded, "guard");
          }
          if (live !== undefined) {
            const sharing = yield* entriesNamed(applicationId, live.username);
            const others = sharing.filter((row) => row.securityId !== live.securityId);
            if (others.length > 0) {
              return yield* new BasicAuthUsernameShared({
                securityId: live.securityId,
                applicationId,
                username: live.username,
                others: others.map((row) => row.securityId),
              });
            }
            // A change the entry shows committed is recorded as ended
            // first, so a retry once the row is gone does not wait for it.
            if (recorded.renaming !== undefined && recorded.renameSettled !== true) {
              recorded = { ...recorded, renameSettled: true };
              yield* recordAttributes(fqn, instanceId, recorded, "settle");
            }
            // Renamed in the dashboard: the name Traefik has is recorded
            // first, so a retry after a failed delete checks that one. A
            // rename this resource sent records its name already.
            if (live.username !== recorded.username && live.username !== recorded.renaming) {
              recorded = { ...recorded, username: live.username };
              if (!(yield* checkpointAttributes(fqn, TYPE, instanceId, recorded))) {
                return yield* new BasicAuthUsernameUnrecorded({
                  securityId: live.securityId,
                  applicationId,
                  recorded: output.username,
                  live: live.username,
                });
              }
            }
            yield* target.assertDeletable;
            yield* removeEntry(output.securityId);
          }
          if (guardRow !== undefined) {
            yield* target.assertDeletable;
            yield* removeEntry(guardRow.securityId);
          }
          // Any line left with these names may still let someone in. An
          // entry gone with its replacement on the same application is the
          // exception: the plan replaced it only once no line had its
          // names, so one line with the username the replacement's entry,
          // proven by its id, has now is that entry's own.
          const successor = live === undefined ? yield* successorEntry(fqn, instanceId) : undefined;
          const successorRow =
            successor?.applicationId === applicationId
              ? yield* findEntry(successor.securityId, applicationId).pipe(
                  Effect.catchTag("Dokploy.MiddlewareRowMismatch", () => Effect.undefined),
                )
              : undefined;
          const protection = yield* protectionOf(application, true);
          for (const username of [recorded.username, recorded.renaming, guard?.username]) {
            if (username === undefined) continue;
            const own = username === successorRow?.username ? 1 : 0;
            if (linesOf(protection, username) > own) {
              return yield* new BasicAuthRevocationUnconfirmed({ applicationId, username });
            }
          }
        }),
      );
    }),
  });
