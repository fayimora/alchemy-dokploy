import { randomBytes } from "node:crypto";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect } from "effect";
import * as RedirectApi from "./api/redirect.ts";
import {
  confirmedPresent,
  createMarked,
  localApplication,
  ownedRow,
  proveRecovered,
  recordProof,
  recoverAttempt,
  refuseOpenReplacement,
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

export interface RedirectProps {
  /**
   * The application whose Traefik routers get the redirect. Changing it
   * replaces the redirect: the new one is made on the other application,
   * then this one is deleted.
   */
  applicationId: string;
  /**
   * The regular expression Traefik matches against the full request URL,
   * scheme included, for example `^https?://www\\.example\\.com/(.*)`.
   * Traefik uses Go's regexp syntax. One redirect per regex per application.
   */
  regex: string;
  /** The URL to redirect to; `$1` and so on name the regex's groups. */
  replacement: string;
  /** Answer 301 instead of 302. Default `false`. */
  permanent?: boolean;
}

export interface RedirectAttributes {
  redirectId: string;
  applicationId: string;
  regex: string;
  replacement: string;
  permanent: boolean;
  /** The Dokploy instance and organization the redirect lives in. */
  target: TargetStamp;
}

export type Redirect = Resource<
  "Dokploy.Redirect",
  RedirectProps,
  RedirectAttributes,
  never,
  Providers
>;

/**
 * A regex redirect on a Dokploy application, which Dokploy writes as a
 * Traefik `redirectRegex` middleware on the application's routers. It takes
 * effect as soon as it is created, changed or deleted, with no deploy.
 *
 * A redirect has no place for an ownership marker, so ownership is the id
 * in state, and a redirect is read, changed or deleted only when Dokploy
 * answers that id on the recorded application. Dokploy's create answers
 * `true` with no id, so a create first adds a redirect whose regex is a
 * random marker made for that attempt, which matches no URL, records the
 * id of the one redirect with that regex, and only then sets the declared
 * props. A create whose answer was lost is found again by that marker,
 * never by the declared props. Before a create, or a change of `regex`,
 * the provider fails with {@link RedirectConflict} when another redirect of
 * the application has the same regex. Writes on one instance take turns in
 * one process.
 *
 * A redirect changed in the dashboard is set back on the next deploy; one
 * deleted there is replaced. The logical id cannot be renamed with
 * `renamedFrom`: the plan fails with {@link RedirectRenameUnsupported}.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * yield* Dokploy.Redirect("WWW", {
 *   applicationId: app.applicationId,
 *   regex: "^https?://www\\.example\\.com/(.*)",
 *   replacement: "https://example.com/$1",
 *   permanent: true,
 * });
 * ```
 */
export const Redirect = Resource<Redirect>("Dokploy.Redirect");

/** The redirect props are not valid. Nothing was sent to Dokploy. */
export class InvalidRedirectProps extends Data.TaggedError("Dokploy.InvalidRedirectProps")<{
  readonly field: "regex" | "replacement" | "permanent";
  /** Why, written by the provider. */
  readonly reason: string;
}> {
  override get message() {
    return `The Dokploy redirect ${this.field} ${this.reason}`;
  }
}

/**
 * Another redirect of the application already has the regex, so Traefik
 * would get two middlewares for it. Nothing was changed.
 */
export class RedirectConflict extends Data.TaggedError("Dokploy.RedirectConflict")<{
  readonly applicationId: string;
  /** The redirect that holds the regex. */
  readonly redirectId: string;
  /** The fqn of the resource in this stack that records it, if any. */
  readonly managedBy?: string;
}> {
  override get message() {
    const held = `Dokploy redirect ${this.redirectId} of application ${this.applicationId} already has this regex, so nothing was changed.`;
    return this.managedBy === undefined
      ? `${held} No resource in this stack records it, so it is not claimed: it may be someone else's, or left by a create whose state was lost. Delete it in the dashboard if it is not wanted, then deploy again.`
      : `${held} It is managed by ${this.managedBy} in this stack. Declare each regex once per application.`;
  }
}

/**
 * The redirect the state records no longer exists. The plan replaces a
 * redirect it sees gone; this is one that went after the plan.
 */
export class RedirectGone extends Data.TaggedError("Dokploy.RedirectGone")<{
  readonly redirectId: string;
  /** The engine resumes this generation after a destroy that did not finish. */
  readonly destroyUnfinished: boolean;
}> {
  override get message() {
    const next = this.destroyUnfinished
      ? destroyUnfinishedAdvice("redirect")
      : "Deploy again: the plan then replaces it with a new redirect.";
    return `Dokploy redirect ${this.redirectId}, which the state records, no longer exists, so nothing was changed. ${next}`;
  }
}

/**
 * The declaration names another application than the one the redirect
 * the state records is on. Seen only once the id resolved, after the plan;
 * nothing was changed.
 */
export class RedirectApplicationChanged extends Data.TaggedError(
  "Dokploy.RedirectApplicationChanged",
)<{
  readonly redirectId: string;
  readonly recorded: string;
  readonly declared: string;
}> {
  override get message() {
    return `Dokploy redirect ${this.redirectId} is on application ${this.recorded}, and the declaration names ${this.declared}. A redirect cannot move, so nothing was changed. Deploy again: once the plan sees the new application id, it replaces the redirect.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class RedirectTypeChanged extends Data.TaggedError("Dokploy.RedirectTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("redirect", this.fqn, this.recordedType);
  }
}

/**
 * The declaration claims former logical ids with `renamedFrom`, and a
 * Dokploy redirect cannot move to another logical id. Nothing was changed.
 */
export class RedirectRenameUnsupported extends Data.TaggedError(
  "Dokploy.RedirectRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("redirect", this.fqn, this.formerFqns);
  }
}

const TYPE = "Dokploy.Redirect";

/**
 * The redirect the props ask for, or {@link InvalidRedirectProps} for the
 * first prop Dokploy would refuse.
 */
export const desiredRedirect = (
  props: Pick<RedirectProps, "regex" | "replacement" | "permanent">,
): Effect.Effect<RedirectApi.RedirectTuple, InvalidRedirectProps> => {
  if (typeof props.regex !== "string" || props.regex === "") {
    return Effect.fail(new InvalidRedirectProps({ field: "regex", reason: "must not be empty." }));
  }
  if (typeof props.replacement !== "string" || props.replacement === "") {
    return Effect.fail(
      new InvalidRedirectProps({ field: "replacement", reason: "must not be empty." }),
    );
  }
  if (props.permanent !== undefined && typeof props.permanent !== "boolean") {
    return Effect.fail(
      new InvalidRedirectProps({ field: "permanent", reason: "must be true or false." }),
    );
  }
  return Effect.succeed({
    regex: props.regex,
    replacement: props.replacement,
    permanent: props.permanent ?? false,
  });
};

const sameTuple = (a: RedirectApi.RedirectTuple, b: RedirectApi.RedirectTuple) =>
  a.regex === b.regex && a.replacement === b.replacement && a.permanent === b.permanent;

const kind: MiddlewareKind<RedirectApi.RedirectRow> = {
  resourceType: TYPE,
  object: "redirect",
  idOf: (row) => row.redirectId,
  rowsOf: (middlewares) => middlewares.redirects,
  markerOf: (row) => row.regex,
  // Traefik matches the regex against a URL with its scheme, which never
  // starts with this, so the attempt's redirect does nothing.
  newToken: () => `^alchemy-attempt-${randomBytes(16).toString("hex")}$`,
};

const toAttributes = (row: RedirectApi.RedirectRow, target: TargetStamp): RedirectAttributes => ({
  redirectId: row.redirectId,
  applicationId: row.applicationId,
  regex: row.regex,
  replacement: row.replacement,
  permanent: row.permanent,
  target,
});

/**
 * The redirect `redirectId` on `applicationId`, `undefined` when it is
 * gone, or `MiddlewareRowMismatch` when Dokploy answers another
 * application's.
 */
const findRedirect = (redirectId: string, applicationId: string) =>
  ownedRow(
    kind,
    redirectId,
    applicationId,
    RedirectApi.one(redirectId).pipe(
      Effect.catchTag("Dokploy.RedirectNotFound", () => Effect.undefined),
    ),
  );

/** Whether the redirect exists, with a reported absence confirmed by its application. */
const redirectPresent = (output: RedirectAttributes) =>
  confirmedPresent(
    "redirect",
    output.target,
    output.redirectId,
    Effect.map(findRedirect(output.redirectId, output.applicationId), (live) => live !== undefined),
    Effect.map(rowsOfApplication(kind, output.applicationId), (rows) =>
      rows.some((row) => row.redirectId === output.redirectId),
    ),
  );

const managedElsewhere = (fqn: string, redirectId: string, stamp: TargetStamp) =>
  recordedElsewhere<RedirectAttributes>(TYPE, fqn, stamp, (attr) => attr.redirectId === redirectId);

/** Fail with {@link RedirectConflict} when a redirect other than `ownId` has `regex`. */
const refuseConflict = Effect.fn(function* (
  fqn: string,
  stamp: TargetStamp,
  applicationId: string,
  rows: ReadonlyArray<RedirectApi.RedirectRow>,
  regex: string,
  ownId?: string,
) {
  const clash = rows.find((row) => row.redirectId !== ownId && row.regex === regex);
  if (clash === undefined) return;
  const managedBy = yield* managedElsewhere(fqn, clash.redirectId, stamp);
  return yield* new RedirectConflict({
    applicationId,
    redirectId: clash.redirectId,
    ...(managedBy === undefined ? {} : { managedBy }),
  });
});

export const RedirectProvider = () =>
  Provider.succeed(Redirect, {
    stables: ["redirectId", "applicationId"],

    diff: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new RedirectRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, RedirectTypeChanged);
      if (output === undefined) {
        // A create whose outcome is open is never admitted again.
        yield* recoverAttempt(kind, fqn, instanceId, findRedirect);
        return undefined;
      }
      yield* (yield* Target).bind(output.target);
      const applicationId = (news as { readonly applicationId?: unknown }).applicationId;
      const known = isResolved(applicationId);
      // A redirect cannot move: the new one is made on the other
      // application before this one is deleted.
      if (known && applicationId !== output.applicationId) return { action: "replace" as const };
      // The id is stable, so a redirect deleted outside the stack is
      // replaced, not recreated by an update. Every diff in this deploy
      // plan gets the same answer.
      if (!(yield* redirectPresent(output))) return { action: "replace" as const };
      // Reconcile refuses an id that resolves to another application.
      if (!known) return { action: "update" as const };
      if (!isResolved(news)) return undefined;
      const desired = yield* desiredRedirect(news);
      if (!sameTuple(output, desired)) return { action: "update" as const };
      // A redirect changed in the dashboard is written back.
      const live = yield* findRedirect(output.redirectId, output.applicationId);
      if (live !== undefined && !sameTuple(live, desired)) return { action: "update" as const };
      return undefined;
    }),

    read: Effect.fn(function* ({ fqn, instanceId, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new RedirectRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, RedirectTypeChanged);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findRedirect(output.redirectId, output.applicationId);
        return live === undefined ? undefined : toAttributes(live, output.target);
      }
      // Only the redirect an attempt of this generation made, proven by its
      // marker or its recorded id, is claimed; never one by its props.
      const attempt = yield* recoverAttempt(kind, fqn, instanceId, findRedirect);
      return attempt?.row === undefined ? undefined : toAttributes(attempt.row, stamp);
    }),

    /**
     * Always empty: a redirect has no place for an ownership marker, so an
     * account-wide scan cannot tell this provider's redirects from anyone
     * else's.
     */
    list: () => Effect.succeed([]),

    // Redirects go before the applications that hold them.
    nuke: { dependsOn: ["Dokploy.Application", "Dokploy.Service"] },

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new RedirectRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, RedirectTypeChanged);
      const desired = yield* desiredRedirect(news);
      const { applicationId } = news;
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);

      return yield* withMiddlewareLock(
        stamp.origin,
        applicationId,
      )(
        Effect.gen(function* () {
          // Checked before any write, and before a redirect is reported
          // done: on a remote server Dokploy writes the middleware of a
          // create after it answers, so neither could be proven.
          const local = yield* Effect.cached(localApplication("redirect", applicationId));
          let current = output;
          if (current !== undefined) {
            yield* proveRecovered(kind, fqn, instanceId, current.redirectId, findRedirect);
          } else {
            const attempt = yield* recoverAttempt(kind, fqn, instanceId, findRedirect);
            if (attempt?.row !== undefined) {
              yield* recordProof(kind, fqn, instanceId, attempt);
              current = toAttributes(attempt.row, stamp);
            } else {
              const token = kind.newToken();
              const rows = yield* rowsOfApplication(kind, applicationId);
              yield* refuseConflict(fqn, stamp, applicationId, rows, desired.regex);
              yield* local;
              yield* target.assertWritable;
              // The redirect is made with the marker as its regex, and set
              // to the declared props below once its id is recorded.
              const created = yield* createMarked(kind, {
                fqn,
                instanceId,
                target: stamp,
                applicationId,
                before: rows.map((row) => row.redirectId),
                token,
                send: RedirectApi.create({ applicationId, ...desired, regex: token }),
              });
              current = toAttributes(created, stamp);
            }
          }

          const { redirectId } = current;
          if (current.applicationId !== applicationId) {
            return yield* new RedirectApplicationChanged({
              redirectId,
              recorded: current.applicationId,
              declared: applicationId,
            });
          }
          const live = yield* findRedirect(redirectId, current.applicationId);
          if (live === undefined) {
            return yield* new RedirectGone({
              redirectId,
              destroyUnfinished: (yield* resumedDestroy(fqn, TYPE, instanceId)) !== undefined,
            });
          }
          yield* local;
          if (sameTuple(live, desired)) return toAttributes(live, stamp);
          if (live.regex !== desired.regex) {
            const rows = yield* rowsOfApplication(kind, applicationId);
            yield* refuseConflict(fqn, stamp, applicationId, rows, desired.regex, redirectId);
          }
          yield* target.assertWritable;
          const updated = yield* RedirectApi.update({ redirectId, ...desired });
          return toAttributes(updated, stamp);
        }),
      );
    }),

    delete: Effect.fn(function* ({ fqn, instanceId, output }) {
      yield* refuseTypeChange(fqn, TYPE, RedirectTypeChanged);
      yield* refuseOpenReplacement(kind, fqn, instanceId, output.applicationId);
      const target = yield* Target;
      yield* target.bind(output.target);
      yield* withMiddlewareLock(
        output.target.origin,
        output.applicationId,
      )(
        Effect.gen(function* () {
          // Dokploy looks the redirect up on the whole instance, so "not
          // found" means it is gone, as when its application was deleted
          // first. A redirect answered on another application is refused.
          const live = yield* findRedirect(output.redirectId, output.applicationId);
          if (live === undefined) return;
          yield* target.assertDeletable;
          yield* RedirectApi.remove(output.redirectId).pipe(
            Effect.catchTag("Dokploy.RedirectNotFound", () => Effect.void),
          );
        }),
      );
    }),
  });
