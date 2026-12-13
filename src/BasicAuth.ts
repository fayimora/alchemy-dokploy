import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect, Redacted } from "effect";
import * as SecurityApi from "./api/security.ts";
import {
  confirmedPresent,
  createAndFind,
  recoverCreate,
  rowsOfApplication,
  withMiddlewareLock,
  type MiddlewareKind,
} from "./internal/ApplicationMiddleware.ts";
import { recordedElsewhere } from "./internal/Claim.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  destroyUnfinishedAdvice,
  refuseTypeChange,
  resumedDestroy,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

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
   * The password. Changing it rotates the credentials in place. Dokploy
   * stores it in plain text and returns it on reads; Traefik gets a bcrypt
   * hash of it.
   */
  password: Redacted.Redacted<string>;
}

export interface BasicAuthAttributes {
  securityId: string;
  applicationId: string;
  username: string;
  /** The Dokploy instance and organization the entry lives in. */
  target: TargetStamp;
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
 * Ownership is the id in state. Dokploy's create answers `true` with no
 * id: the provider records the application's entries before the create,
 * and claims the one new entry with the declared username that
 * `application.one` lists after it, even when the create's answer was
 * lost. Dokploy removes a user from the middleware by name, so before a
 * create, rename or delete the provider fails with
 * {@link BasicAuthUsernameTaken} or {@link BasicAuthUsernameShared} when
 * another entry of the application has the same username. Writes on one
 * instance take turns in one process.
 *
 * The password is never in the attributes, in an error or in a log line.
 * A password or username changed in the dashboard is set back on the next
 * deploy; an entry deleted there is replaced.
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
export const BasicAuth = Resource<BasicAuth>("Dokploy.BasicAuth");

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

const TYPE = "Dokploy.BasicAuth";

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
  if (!Redacted.isRedacted(password)) {
    return Effect.fail(
      new InvalidBasicAuthProps({
        field: "password",
        reason: "must be a Redacted string, for example Redacted.make(value).",
      }),
    );
  }
  const text: unknown = Redacted.value(password);
  if (typeof text !== "string" || text === "") {
    return Effect.fail(
      new InvalidBasicAuthProps({ field: "password", reason: "must be a non-empty string." }),
    );
  }
  return Effect.succeed({ username, password });
};

const sameSecret = (a: Redacted.Redacted<string>, b: Redacted.Redacted<string>) =>
  Redacted.value(a) === Redacted.value(b);

const sameCredentials = (live: SecurityApi.SecurityRow, desired: SecurityApi.Credentials) =>
  live.username === desired.username && sameSecret(live.password, desired.password);

/** A create intent matches by username only: state never records the password. */
interface Match {
  readonly username: string;
}

const kind: MiddlewareKind<SecurityApi.SecurityRow, Match> = {
  resourceType: TYPE,
  object: "BasicAuth entry",
  idOf: (row) => row.securityId,
  rowsOf: (middlewares) => middlewares.security,
  matches: (row, match) => row.username === match.username,
};

const toAttributes = (row: SecurityApi.SecurityRow, target: TargetStamp): BasicAuthAttributes => ({
  securityId: row.securityId,
  applicationId: row.applicationId,
  username: row.username,
  target,
});

const findEntry = (securityId: string) =>
  SecurityApi.one(securityId).pipe(
    Effect.catchTag("Dokploy.SecurityNotFound", () => Effect.undefined),
  );

/** Whether the entry exists, with a reported absence confirmed by its application. */
const entryPresent = (output: BasicAuthAttributes) =>
  confirmedPresent(
    "BasicAuth entry",
    output.target,
    output.securityId,
    Effect.map(findEntry(output.securityId), (live) => live !== undefined),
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
 * The entry a create of this generation made when its answer was lost,
 * unless another resource in this stack records it.
 */
const recovered = Effect.fn(function* (fqn: string, instanceId: string, stamp: TargetStamp) {
  const found = yield* recoverCreate(kind, fqn, instanceId);
  if (found === undefined) return undefined;
  if ((yield* managedElsewhere(fqn, found.row.securityId, stamp)) !== undefined) return undefined;
  return found.row;
});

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

export const BasicAuthProvider = () =>
  Provider.succeed(BasicAuth, {
    stables: ["securityId", "applicationId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new BasicAuthRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BasicAuthTypeChanged);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const applicationId = (news as { readonly applicationId?: unknown }).applicationId;
      const known = isResolved(applicationId);
      if (known && applicationId !== output.applicationId) return { action: "replace" as const };
      if (!(yield* entryPresent(output))) return { action: "replace" as const };
      if (!known || !isResolved(news)) return { action: "update" as const };
      const desired = yield* desiredCredentials(news);
      if (desired.username !== output.username) return { action: "update" as const };
      // State holds no password, so the live row is compared: a rotation
      // and a change made in the dashboard both show there.
      const live = yield* findEntry(output.securityId);
      if (live !== undefined && !sameCredentials(live, desired)) {
        return { action: "update" as const };
      }
      return undefined;
    }),

    read: Effect.fn(function* ({ fqn, instanceId, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new BasicAuthRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, BasicAuthTypeChanged);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findEntry(output.securityId);
        return live === undefined ? undefined : toAttributes(live, output.target);
      }
      // Only the entry a create of this generation made, found through the
      // attempt the state records, is claimed.
      const row = yield* recovered(fqn, instanceId, stamp);
      return row === undefined ? undefined : toAttributes(row, stamp);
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

      return yield* withMiddlewareLock(stamp.origin)(
        Effect.gen(function* () {
          let current = output;
          if (current === undefined) {
            const row = yield* recovered(fqn, instanceId, stamp);
            if (row !== undefined) current = toAttributes(row, stamp);
          }

          if (current === undefined) {
            const rows = yield* rowsOfApplication(kind, applicationId);
            yield* refuseCollision(fqn, stamp, applicationId, rows, desired.username);
            yield* target.assertWritable;
            const created = yield* createAndFind(kind, {
              fqn,
              instanceId,
              applicationId,
              before: rows.map((row) => row.securityId),
              match: { username: desired.username },
              send: SecurityApi.create({ applicationId, ...desired }),
            });
            // A new entry with the username is this create's: Dokploy keeps
            // usernames unique per application. Its password is checked as
            // for any other entry.
            if (sameCredentials(created, desired)) return toAttributes(created, stamp);
            current = toAttributes(created, stamp);
          }

          const { securityId } = current;
          if (current.applicationId !== applicationId) {
            return yield* new BasicAuthApplicationChanged({
              securityId,
              recorded: current.applicationId,
              declared: applicationId,
            });
          }
          const live = yield* findEntry(securityId);
          if (live === undefined) {
            return yield* new BasicAuthGone({
              securityId,
              destroyUnfinished: (yield* resumedDestroy(fqn, TYPE, instanceId)) !== undefined,
            });
          }
          if (sameCredentials(live, desired)) return toAttributes(live, stamp);
          const rows = yield* rowsOfApplication(kind, applicationId);
          yield* refuseCollision(fqn, stamp, applicationId, rows, desired.username, live);
          yield* target.assertWritable;
          yield* SecurityApi.update({ securityId, ...desired });
          // The answer is empty, so only a read shows the change.
          const after = yield* findEntry(securityId);
          if (after === undefined) {
            return yield* new BasicAuthGone({ securityId, destroyUnfinished: false });
          }
          if (!sameCredentials(after, desired)) {
            return yield* new BasicAuthUpdateUnconfirmed({ securityId });
          }
          return toAttributes(after, stamp);
        }),
      );
    }),

    delete: Effect.fn(function* ({ fqn, output }) {
      yield* refuseTypeChange(fqn, TYPE, BasicAuthTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      yield* withMiddlewareLock(output.target.origin)(
        Effect.gen(function* () {
          // Dokploy looks the entry up on the whole instance, so "not found"
          // means it is gone, as when its application was deleted first.
          const live = yield* findEntry(output.securityId);
          if (live === undefined) return;
          const rows = yield* rowsOfApplication(kind, live.applicationId);
          const sharing = rows.filter(
            (row) => row.securityId !== live.securityId && row.username === live.username,
          );
          if (sharing.length > 0) {
            return yield* new BasicAuthUsernameShared({
              securityId: live.securityId,
              applicationId: live.applicationId,
              username: live.username,
              others: sharing.map((row) => row.securityId),
            });
          }
          yield* target.assertDeletable;
          yield* SecurityApi.remove(output.securityId).pipe(
            Effect.catchTag("Dokploy.SecurityNotFound", () => Effect.void),
          );
        }),
      );
    }),
  });
