import { cached } from "alchemy/Artifacts";
import { Data, Effect, Semaphore } from "effect";
import * as MiddlewareApi from "../api/applicationMiddleware.ts";
import { outcomeUnknown } from "./DeployQueue.ts";
import { createIntent, recordCreateIntent } from "./StateRow.ts";
import type { TargetStamp } from "./Target.ts";

// Shared by `Dokploy.Redirect` and `Dokploy.BasicAuth`: both are rows of an
// application that Dokploy turns into Traefik middlewares at once, with no
// deploy, and whose create answers `true` with no id.

/** What a reconcile names the kind of row in its errors. */
export type MiddlewareObject = "redirect" | "BasicAuth entry";

/**
 * The create of a row was sent and `application.one` does not show a new
 * row that matches it: Dokploy answered `true` and the row is not there,
 * or the answer was lost. State keeps the attempt, so the next deploy
 * looks for the row again before it sends another create.
 */
export class MiddlewareCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.MiddlewareCreateUnconfirmed",
)<{
  readonly object: MiddlewareObject;
  readonly applicationId: string;
  /** Whether Dokploy answered the create, rather than losing the answer. */
  readonly answered: boolean;
}> {
  override get message() {
    const what = this.answered
      ? "Dokploy answered it, but application.one shows no new row that matches it"
      : "its answer was lost, and application.one shows no new row that matches it yet";
    return `A create of a Dokploy ${this.object} on application ${this.applicationId} was sent, and ${what}. State keeps the attempt: deploy again, which looks for the row before it sends another create.`;
  }
}

/**
 * More than one row of the application appeared since a create of this
 * resource was sent, and each matches it, so none can be told to be the
 * one it made. Nothing was claimed or changed.
 */
export class MiddlewareCreateAmbiguous extends Data.TaggedError(
  "Dokploy.MiddlewareCreateAmbiguous",
)<{
  readonly object: MiddlewareObject;
  readonly applicationId: string;
  /** The ids of the rows that match. */
  readonly ids: ReadonlyArray<string>;
}> {
  override get message() {
    return `Application ${this.applicationId} has ${this.ids.length} new ${this.object} rows (${this.ids.join(", ")}) that each match a create this resource sent, so none was claimed and nothing was changed. Delete all but one in the dashboard, then deploy again: the deploy claims the one left.`;
  }
}

/**
 * A direct read of a stored row said it is gone, and its application's
 * listing still shows it. Nothing is planned on either answer.
 */
export class MiddlewareAbsenceNotConfirmed extends Data.TaggedError(
  "Dokploy.MiddlewareAbsenceNotConfirmed",
)<{
  readonly object: MiddlewareObject;
  readonly id: string;
}> {
  override get message() {
    return `Dokploy reported ${this.object} ${this.id} as missing, but its application still lists it, so nothing was planned for it. Run the deploy again.`;
  }
}

/** The create intent state records for an attempt: never a password. */
export interface CreateIntent<Match> {
  readonly applicationId: string;
  /** The ids of the application's rows of this kind before the create was sent. */
  readonly before: ReadonlyArray<string>;
  /** What the new row must hold to be the one the create made. */
  readonly match: Match;
}

/** How a kind of middleware row is read and matched. */
export interface MiddlewareKind<Row, Match> {
  readonly resourceType: "Dokploy.Redirect" | "Dokploy.BasicAuth";
  readonly object: MiddlewareObject;
  readonly idOf: (row: Row) => string;
  readonly rowsOf: (middlewares: MiddlewareApi.ApplicationMiddlewares) => ReadonlyArray<Row>;
  readonly matches: (row: Row, match: Match) => boolean;
}

const locks = new Map<string, Semaphore.Semaphore>();

/**
 * Run `self` holding the in-process lock for middleware writes on one
 * Dokploy instance. Dokploy reads, changes and writes back one shared
 * middlewares file for every redirect and BasicAuth write, so two writes
 * at once could each drop the other's change; and a create finds its row
 * by what appeared since it was sent. Deploys in other processes are not
 * locked out.
 */
export const withMiddlewareLock =
  (origin: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let lock = locks.get(origin);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(origin, lock);
      }
      return lock.withPermits(1)(self);
    });

/**
 * Whether a failed create may still have made its row: the answer was
 * lost or was not Dokploy's refusal, or a 2xx came back in a shape not
 * read. A refusal (400, 404, 401, 403) rolls Dokploy's transaction back.
 */
export const createOutcomeOpen = (error: { readonly _tag: string }): boolean =>
  error._tag === "Dokploy.UnexpectedResponse" || outcomeUnknown(error);

/** The rows of `rows` that are not in `before` and match `match`. */
export const newMatches = <Row, Match>(
  kind: MiddlewareKind<Row, Match>,
  rows: ReadonlyArray<Row>,
  before: ReadonlyArray<string>,
  match: Match,
): ReadonlyArray<Row> => {
  const seen = new Set(before);
  return rows.filter((row) => !seen.has(kind.idOf(row)) && kind.matches(row, match));
};

/** The application's rows of this kind; a missing application has none. */
export const rowsOfApplication = <Row, Match>(
  kind: MiddlewareKind<Row, Match>,
  applicationId: string,
) =>
  MiddlewareApi.middlewaresOf(applicationId).pipe(
    Effect.map(kind.rowsOf),
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed([] as ReadonlyArray<Row>)),
  );

const single = <Row, Match>(
  kind: MiddlewareKind<Row, Match>,
  applicationId: string,
  found: ReadonlyArray<Row>,
) =>
  found.length > 1
    ? Effect.fail(
        new MiddlewareCreateAmbiguous({
          object: kind.object,
          applicationId,
          ids: found.map(kind.idOf),
        }),
      )
    : Effect.succeed(found[0]);

/**
 * Create a row and find it. The application's rows before the create are
 * recorded with the attempt first, so a later run can tell the row this
 * create made from any that were there. Dokploy answers `true` with no id,
 * so the row is the one new row, since `before`, that matches `match`.
 * A refusal fails as Dokploy's; an answer lost, or one not read, is
 * followed by the same lookup.
 */
export const createAndFind = Effect.fn(function* <
  Row,
  Match,
  E extends { readonly _tag: string },
  R,
>(
  kind: MiddlewareKind<Row, Match>,
  input: {
    readonly fqn: string;
    readonly instanceId: string;
    readonly applicationId: string;
    readonly before: ReadonlyArray<string>;
    readonly match: Match;
    readonly send: Effect.Effect<unknown, E, R>;
  },
) {
  const { applicationId, before, match } = input;
  yield* recordCreateIntent(input.fqn, kind.resourceType, input.instanceId, {
    applicationId,
    before,
    match,
  } satisfies CreateIntent<Match>);
  const answered = yield* input.send.pipe(
    Effect.as(true),
    Effect.catchIf(createOutcomeOpen, () => Effect.succeed(false)),
  );
  const rows = yield* rowsOfApplication(kind, applicationId);
  const found = yield* single(kind, applicationId, newMatches(kind, rows, before, match));
  if (found === undefined) {
    return yield* new MiddlewareCreateUnconfirmed({ object: kind.object, applicationId, answered });
  }
  return found;
});

/**
 * The row a create of the generation `instanceId` made, when state records
 * its attempt and the create's answer was lost: the one new row of the
 * application, since the attempt's `before`, that matches it, or
 * `undefined` when there is no attempt or no such row.
 */
export const recoverCreate = Effect.fn(function* <Row, Match>(
  kind: MiddlewareKind<Row, Match>,
  fqn: string,
  instanceId: string,
) {
  const intent = (yield* createIntent(fqn, kind.resourceType, instanceId)) as
    | CreateIntent<Match>
    | undefined;
  if (intent === undefined) return undefined;
  const rows = yield* rowsOfApplication(kind, intent.applicationId);
  const found = yield* single(
    kind,
    intent.applicationId,
    newMatches(kind, rows, intent.before, intent.match),
  );
  return found === undefined ? undefined : { row: found, intent };
});

/**
 * Whether a stored row exists, for planning: a direct read that finds it
 * settles it; one that reports it gone is checked against its
 * application's listing, which must agree. The answer is kept for one
 * deploy plan and its apply, so every diff gets the same one; a failed
 * check is not kept.
 */
export const confirmedPresent = <E1, R1, E2, R2>(
  object: MiddlewareObject,
  target: TargetStamp,
  id: string,
  found: Effect.Effect<boolean, E1, R1>,
  listed: Effect.Effect<boolean, E2, R2>,
) =>
  Effect.flatMap(found, (exists) =>
    exists
      ? Effect.succeed(true)
      : Effect.flatMap(listed, (still) =>
          still
            ? Effect.fail(new MiddlewareAbsenceNotConfirmed({ object, id }))
            : Effect.succeed(false),
        ),
  ).pipe(
    cached(
      JSON.stringify([
        "exists",
        object,
        target.origin,
        target.organizationId,
        target.instanceId,
        id,
      ]),
    ),
  );
