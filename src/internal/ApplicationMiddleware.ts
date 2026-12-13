import { cached } from "alchemy/Artifacts";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Semaphore } from "effect";
import * as ApplicationApi from "../api/application.ts";
import * as MiddlewareApi from "../api/applicationMiddleware.ts";
import { outcomeUnknown } from "./DeployQueue.ts";
import { withApplicationRoutes } from "./RouteLock.ts";
import { createIntent, recordCreateIntent, stateRow } from "./StateRow.ts";
import { Target, type TargetStamp } from "./Target.ts";

// Shared by `Dokploy.Redirect` and `Dokploy.BasicAuth`: both are rows of an
// application that Dokploy turns into Traefik middlewares at once, with no
// deploy, and whose create answers `true` with no id. `Dokploy.Domain`
// takes the same lock, since a domain write rewrites that file too.

/** What a reconcile names the kind of row in its errors. */
export type MiddlewareObject = "redirect" | "BasicAuth entry";

/**
 * The create of a row was sent and `application.one` does not show the
 * row it marks: Dokploy answered `true` and the row is not there, or the
 * answer was lost. State keeps the attempt, so the next deploy, or a
 * destroy, looks for the row again; until it shows, they fail with
 * {@link MiddlewareAttemptOpen} and send nothing.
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
      ? "Dokploy answered it, but application.one shows no new row with its marker"
      : "its answer was lost, and application.one shows no new row with its marker yet";
    return `A create of a Dokploy ${this.object} on application ${this.applicationId} was sent, and ${what}. State keeps the attempt: deploy again, which claims the row once it shows, and sends no other create while it does not.`;
  }
}

/**
 * More than one row of the application carries the marker of a create this
 * resource sent, as when a create sent again after a lost answer landed
 * twice, so none can be told to be the one it records. Nothing was claimed
 * or changed.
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
    return `Application ${this.applicationId} has ${this.ids.length} new ${this.object} rows (${this.ids.join(", ")}) that each carry the marker of a create this resource sent, so none was claimed and nothing was changed. Delete all but one in the dashboard, then deploy again: the deploy claims the one left.`;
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

/**
 * Dokploy answered a stored row's id with a row of another application,
 * or with another id. The state's record is not taken over by what the
 * answer shows: nothing was read into state, changed or deleted.
 */
export class MiddlewareRowMismatch extends Data.TaggedError("Dokploy.MiddlewareRowMismatch")<{
  readonly object: MiddlewareObject;
  /** The id the state records. */
  readonly id: string;
  /** The application the state records the row on. */
  readonly applicationId: string;
  /** The id Dokploy answered. */
  readonly foundId: string;
  /** The application Dokploy answered. */
  readonly foundApplicationId: string;
}> {
  override get message() {
    return `The state records Dokploy ${this.object} ${this.id} on application ${this.applicationId}, and Dokploy answered ${this.object} ${this.foundId} on application ${this.foundApplicationId} for it, so nothing was read, changed or deleted. Check the row in the dashboard: the state names a row this resource cannot prove it owns.`;
  }
}

/**
 * State records a create of this resource whose outcome is open: Dokploy
 * did not refuse it, and no row of its application carries its marker yet.
 * The row may still land, so the plan, a deploy and a destroy fail before
 * anything is admitted, claimed or sent: a second create could land beside
 * it, and a destroy would drop the only record of it.
 *
 * The recovery never touches state: a replacement's record also holds the
 * older generations, whose rows would be left with no record. Once the
 * create is known to be over, an operator adds a row with the exact
 * marker, which the next run claims as the attempt's.
 */
export class MiddlewareAttemptOpen extends Data.TaggedError("Dokploy.MiddlewareAttemptOpen")<{
  readonly object: MiddlewareObject;
  /** The application the open create was sent to. */
  readonly applicationId: string;
  /** The marker the open create's row carries: a username or a regex, never a secret. */
  readonly marker: string;
  /** The path of the resource's state record: `<stack>/<stage>/<fqn>`. */
  readonly statePath: string;
}> {
  override get message() {
    const placeholder =
      this.object === "redirect"
        ? `a redirect whose regex is exactly ${this.marker}, which matches no URL, with any replacement`
        : `a BasicAuth user named exactly ${this.marker}, with a strong random password used nowhere else`;
    return `A create of a Dokploy ${this.object} on application ${this.applicationId}, marked ${this.marker}, which state records at ${this.statePath}, was sent and Dokploy did not refuse it, and the application shows no ${this.object} with that marker yet, so it may still land. Nothing was planned, claimed or sent. If the application lists a ${this.object} with that marker, run again: it is claimed. If none shows, and only once Dokploy's logs rule out that the create is still in flight, add ${placeholder} to application ${this.applicationId} in the dashboard. Then deploy: it claims that ${this.object}, sets it to the declaration and deletes any older ${this.object} it replaces; run a destroy after that if the resource should go. Do not remove the record from state: it may also hold an older ${this.object}, which would stay in Dokploy with no record.`;
  }
}

/**
 * The resource is being replaced, and the create its replacement sent has
 * no recorded outcome: state records the attempt and no attributes. The
 * engine drops that record once the last older generation is deleted, so
 * a row the create made or makes would be left with no record. Nothing of
 * the older generation was deleted.
 */
export class MiddlewareReplacementOpen extends Data.TaggedError(
  "Dokploy.MiddlewareReplacementOpen",
)<{
  readonly object: MiddlewareObject;
  /** The application of the older generation, which keeps its row. */
  readonly applicationId: string;
  /** The application the replacement's create was sent to. */
  readonly replacementApplicationId: string;
  /** The marker the replacement's row carries until it is set: a username or a regex, never a secret. */
  readonly marker: string;
}> {
  override get message() {
    return `A replacement of the Dokploy ${this.object} on application ${this.applicationId} sent a create to application ${this.replacementApplicationId}, marked ${this.marker}, and state records no outcome for it. Deleting the old ${this.object} now would drop the only record of that create, so nothing was deleted. Deploy again with the declaration that made the replacement, which claims its row once it shows and then deletes the old one; then run the destroy again. If that deploy fails with MiddlewareAttemptOpen, follow its steps.`;
  }
}

/**
 * State records a create attempt of this resource without the Dokploy
 * target, application or marker it was sent with, so the attempt cannot be
 * looked for where it was sent. Nothing was read, claimed or sent.
 */
export class MiddlewareAttemptUnreadable extends Data.TaggedError(
  "Dokploy.MiddlewareAttemptUnreadable",
)<{
  readonly object: MiddlewareObject;
  readonly fqn: string;
}> {
  override get message() {
    return `State records a create of Dokploy ${this.object} ${this.fqn} without the Dokploy target, application or marker it was sent with, so it cannot be looked for where it was sent. Nothing was read, claimed or sent. Check the applications on that Dokploy instance for a ${this.object} this resource made and delete it, then remove ${this.fqn} from state and deploy again.`;
  }
}

/**
 * The application runs on a remote server. Dokploy v0.31.4 writes a
 * redirect's middleware there after it answers a create, and no read shows
 * the middlewares file of a remote server to an API key, so the provider
 * cannot prove a write there took effect. Nothing was sent.
 */
export class MiddlewareRemoteUnsupported extends Data.TaggedError(
  "Dokploy.MiddlewareRemoteUnsupported",
)<{
  readonly object: MiddlewareObject;
  readonly applicationId: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Application ${this.applicationId} runs on remote server ${this.serverId}, where Dokploy writes Traefik middlewares over SSH without reporting a failure, so a ${this.object} there could not be checked. Nothing was sent. Manage it in the dashboard, or declare it on an application on the Dokploy host.`;
  }
}

/**
 * State could not record a step before the write that needs it, as in
 * drift repair, whose row is not in flight. Without the record, a create
 * whose answer is lost, a row set to the declared values before its id is
 * recorded, or a BasicAuth guard user, could not be found again. Nothing
 * more was sent.
 */
export class MiddlewareRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.MiddlewareRepairNeedsDeploy",
)<{
  readonly object: MiddlewareObject;
  readonly applicationId: string;
  /**
   * `create`: the attempt was not recorded, so no create was sent.
   * `proof`: the attempt's row exists and keeps its marker, unchanged.
   * `guard`: a BasicAuth guard user, or its id, was not recorded; the
   * entry was not changed, and any guard sent stays.
   * `rename`: the username a BasicAuth rename would send was not
   * recorded, so no rename was sent.
   * `update`: the recovery name of a BasicAuth change that keeps the
   * username was not recorded, so no change was sent.
   * `settle`: that a BasicAuth change ended, as Dokploy answered it or
   * the entry showed it committed, was not recorded; nothing more was sent.
   */
  readonly step: "create" | "proof" | "guard" | "rename" | "update" | "settle";
}> {
  override get message() {
    const what = {
      create:
        "a create of it needs state to record the attempt first, and state could not, so no create was sent",
      proof:
        "a create of it needs state to record the id of the row it made, and state could not, so the row keeps its marker and was not changed",
      guard:
        "a change of it needs state to record the guard user that keeps the application asking for credentials, and state could not, so the entry was not changed",
      rename:
        "a rename of it needs state to record the new username first, which a later run checks Traefik for, and state could not, so no rename was sent",
      update:
        "a change of its credentials needs state to record a recovery name first, which ends the change if its answer is lost, and state could not, so no change was sent",
      settle:
        "a change of it ended, as Dokploy answered it or the entry showed it committed, and state could not record that, so nothing more was sent; until it does, a later run may take the change for one still in flight",
    }[this.step];
    return `For a Dokploy ${this.object} on application ${this.applicationId}, ${what}. Run a deploy, which records it.`;
  }
}

/**
 * The create intent state records for an attempt, never a secret. The
 * provider first creates a row that carries `token`, a marker made for
 * this attempt that no one else writes, then records the id of the one row
 * that carries it, and only then sets the row to the declared values.
 */
export interface CreateIntent {
  /**
   * The Dokploy instance and organization the create was sent to. Every
   * recovery binds to it before any read or write, so an attempt's id or
   * marker is never looked for on another target.
   */
  readonly target: TargetStamp;
  readonly applicationId: string;
  /** The ids of the application's rows of this kind before the create was sent. */
  readonly before: ReadonlyArray<string>;
  /** The marker the attempt's row carries until it is set to the declared values. */
  readonly token: string;
  /** The id of the row that carried `token`, once seen. */
  readonly id?: string;
  /** Dokploy refused the create, so its transaction was rolled back. */
  readonly refused?: true;
}

/** How a kind of middleware row is read and marked. */
export interface MiddlewareKind<Row extends { readonly applicationId: string }> {
  readonly resourceType: "Dokploy.Redirect" | "Dokploy.BasicAuth";
  readonly object: MiddlewareObject;
  readonly idOf: (row: Row) => string;
  readonly rowsOf: (middlewares: MiddlewareApi.ApplicationMiddlewares) => ReadonlyArray<Row>;
  /** The part of a row an attempt's marker goes in. */
  readonly markerOf: (row: Row) => string;
  /** A new marker, unique to one attempt and inert in Traefik. */
  readonly newToken: () => string;
}

const locks = new Map<string, Semaphore.Semaphore>();

/**
 * Run `self` holding the in-process locks for a write on `applicationId`
 * of one Dokploy instance that touches its Traefik files: first its
 * application's routes ({@link withApplicationRoutes}), then the
 * instance's middlewares. Every redirect, BasicAuth and domain write takes
 * both, always in this order. Dokploy reads, changes and writes back one
 * shared middlewares file for every redirect and BasicAuth write, and for
 * a domain write that rewrites its path middlewares
 * (`manageDomain` in `P/utils/traefik/domain.ts`), so two writes at once,
 * on any applications, could each drop the other's change; and the
 * duplicate checks before a create, a rename or a delete hold only while
 * no other write runs. Deploys in other processes are not locked out.
 */
export const withMiddlewareLock =
  (origin: string, applicationId: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    withApplicationRoutes(
      origin,
      applicationId,
    )(
      Effect.suspend(() => {
        let lock = locks.get(origin);
        if (lock === undefined) {
          lock = Semaphore.makeUnsafe(1);
          locks.set(origin, lock);
        }
        return lock.withPermits(1)(self);
      }),
    );

/**
 * The application, when it runs on the Dokploy host; otherwise
 * {@link MiddlewareRemoteUnsupported}. Checked before every write.
 */
export const localApplication = (object: MiddlewareObject, applicationId: string) =>
  Effect.flatMap(ApplicationApi.serverOf(applicationId), (application) =>
    application.serverId === null
      ? Effect.succeed(application)
      : Effect.fail(
          new MiddlewareRemoteUnsupported({
            object,
            applicationId,
            serverId: application.serverId,
          }),
        ),
  );

/**
 * Whether a failed create may still have made its row: the answer was
 * lost or was not Dokploy's refusal, or a 2xx came back in a shape not
 * read. A refusal (400, 404, 401, 403) rolls Dokploy's transaction back.
 */
export const createOutcomeOpen = (error: { readonly _tag: string }): boolean =>
  error._tag === "Dokploy.UnexpectedResponse" || outcomeUnknown(error);

/** The application's rows of this kind; a missing application has none. */
export const rowsOfApplication = <Row extends { readonly applicationId: string }>(
  kind: MiddlewareKind<Row>,
  applicationId: string,
) =>
  MiddlewareApi.middlewaresOf(applicationId).pipe(
    Effect.map(kind.rowsOf),
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed([] as ReadonlyArray<Row>)),
  );

/**
 * `found`, the row a direct read answered for `id`, when it is that row on
 * `applicationId`; `undefined` when it is gone; otherwise
 * {@link MiddlewareRowMismatch}. A stored id is never rebound to what a
 * read answers.
 */
export const ownedRow = <Row extends { readonly applicationId: string }, E, R>(
  kind: MiddlewareKind<Row>,
  id: string,
  applicationId: string,
  found: Effect.Effect<Row | undefined, E, R>,
) =>
  Effect.flatMap(found, (row) =>
    row === undefined || (kind.idOf(row) === id && row.applicationId === applicationId)
      ? Effect.succeed(row)
      : Effect.fail(
          new MiddlewareRowMismatch({
            object: kind.object,
            id,
            applicationId,
            foundId: kind.idOf(row),
            foundApplicationId: row.applicationId,
          }),
        ),
  );

const isString = (value: unknown): value is string => typeof value === "string";

const isStamp = (value: unknown): value is TargetStamp => {
  if (typeof value !== "object" || value === null) return false;
  const stamp = value as Record<string, unknown>;
  return (
    isString(stamp.origin) &&
    isString(stamp.organizationId) &&
    (stamp.instanceId === undefined || isString(stamp.instanceId))
  );
};

/** `recorded` when it is a whole {@link CreateIntent}, else {@link MiddlewareAttemptUnreadable}. */
const readIntent = (object: MiddlewareObject, fqn: string, recorded: object) => {
  const intent = recorded as Record<string, unknown>;
  const whole =
    isStamp(intent.target) &&
    isString(intent.applicationId) &&
    Array.isArray(intent.before) &&
    intent.before.every(isString) &&
    isString(intent.token) &&
    (intent.id === undefined || isString(intent.id)) &&
    (intent.refused === undefined || intent.refused === true);
  return whole
    ? Effect.succeed(recorded as CreateIntent)
    : Effect.fail(new MiddlewareAttemptUnreadable({ object, fqn }));
};

/** The one row of `rows`, not in the intent's `before`, that carries its marker. */
const markedRow = <Row extends { readonly applicationId: string }>(
  kind: MiddlewareKind<Row>,
  intent: CreateIntent,
  rows: ReadonlyArray<Row>,
) => {
  const before = new Set(intent.before);
  const found = rows.filter(
    (row) =>
      !before.has(kind.idOf(row)) &&
      row.applicationId === intent.applicationId &&
      kind.markerOf(row) === intent.token,
  );
  return found.length > 1
    ? Effect.fail(
        new MiddlewareCreateAmbiguous({
          object: kind.object,
          applicationId: intent.applicationId,
          ids: found.map(kind.idOf),
        }),
      )
    : Effect.succeed(found[0]);
};

/** What {@link recoverAttempt} found for the attempt state records. */
export interface Attempt<Row> {
  readonly intent: CreateIntent;
  /** The attempt's row, proven by its marker or recorded id. */
  readonly row: Row | undefined;
}

/**
 * The attempt state records for the generation `instanceId` of the
 * resource at `fqn`, with its row: the row of the recorded id, read with
 * `find`, which must refuse a row of another application; or, before an
 * id is recorded, the one new row of the application that carries the
 * attempt's marker, never claimed for an attempt Dokploy refused.
 * `undefined` when state records no attempt. Binds to the target the
 * attempt was sent to before any read, and fails with `TargetMismatch`
 * when the credentials reach another. Reads only.
 *
 * An attempt Dokploy did not refuse whose row has not shown fails with
 * {@link MiddlewareAttemptOpen}. The plan's `read` and `diff` call this,
 * so the engine never admits that create again, which would rewrite the
 * state row without the attempt; and no hook sends a second create while
 * the first may still land.
 */
export const recoverAttempt = Effect.fn(function* <
  Row extends { readonly applicationId: string },
  E,
  R,
>(
  kind: MiddlewareKind<Row>,
  fqn: string,
  instanceId: string,
  find: (id: string, applicationId: string) => Effect.Effect<Row | undefined, E, R>,
) {
  const recorded = yield* createIntent(fqn, kind.resourceType, instanceId);
  if (recorded === undefined) return undefined;
  const intent = yield* readIntent(kind.object, fqn, recorded);
  yield* (yield* Target).bind(intent.target);
  if (intent.id !== undefined) {
    const row = yield* find(intent.id, intent.applicationId);
    return { intent, row } satisfies Attempt<Row>;
  }
  // A refusal rolled the create back: a row with its marker is not its.
  if (intent.refused === true) return { intent, row: undefined } satisfies Attempt<Row>;
  const rows = yield* rowsOfApplication(kind, intent.applicationId);
  const row = yield* markedRow(kind, intent, rows);
  if (row === undefined) {
    return yield* new MiddlewareAttemptOpen({
      object: kind.object,
      applicationId: intent.applicationId,
      marker: intent.token,
      statePath: `${(yield* Stack).name}/${yield* Stage}/${fqn}`,
    });
  }
  return { intent, row } satisfies Attempt<Row>;
});

/**
 * Fail with {@link MiddlewareReplacementOpen} when the delete of the
 * generation `instanceId` at `fqn` is the cleanup of an older generation
 * while the replacement records a create attempt that Dokploy did not
 * refuse and no attributes. Called before anything is read or deleted.
 */
export const refuseOpenReplacement = Effect.fn(function* <
  Row extends { readonly applicationId: string },
>(kind: MiddlewareKind<Row>, fqn: string, instanceId: string, applicationId: string) {
  const row = yield* stateRow(fqn, kind.resourceType);
  if (row === undefined || row.instanceId === instanceId || row.attr !== undefined) return;
  const recorded = yield* createIntent(fqn, kind.resourceType, row.instanceId);
  if (recorded === undefined) return;
  const intent = yield* readIntent(kind.object, fqn, recorded);
  if (intent.refused === true) return;
  return yield* new MiddlewareReplacementOpen({
    object: kind.object,
    applicationId,
    replacementApplicationId: intent.applicationId,
    marker: intent.token,
  });
});

/**
 * Record the id of the row an attempt's marker proved, before the row is
 * set to the declared values, so a later run finds it by id. Fails with
 * {@link MiddlewareRepairNeedsDeploy} when state cannot record it.
 */
export const recordProof = Effect.fn(function* <Row extends { readonly applicationId: string }>(
  kind: MiddlewareKind<Row>,
  fqn: string,
  instanceId: string,
  attempt: Attempt<Row>,
) {
  if (attempt.row === undefined || attempt.intent.id !== undefined) return;
  const proof = { ...attempt.intent, id: kind.idOf(attempt.row) };
  if (!(yield* recordCreateIntent(fqn, kind.resourceType, instanceId, proof))) {
    return yield* new MiddlewareRepairNeedsDeploy({
      object: kind.object,
      applicationId: attempt.intent.applicationId,
      step: "proof",
    });
  }
});

/**
 * Record the id of the row `id` when the plan recovered it, by its
 * marker, from an attempt of this generation and the engine hands it to
 * reconcile as `output`: the plan keeps what it read in memory only, so
 * without this the row would be changed before state records it. Nothing
 * to do for an attempt with its id recorded, or for a generation that
 * records none. A marked row other than `id` fails with
 * {@link MiddlewareRowMismatch}.
 */
export const proveRecovered = Effect.fn(function* <
  Row extends { readonly applicationId: string },
  E,
  R,
>(
  kind: MiddlewareKind<Row>,
  fqn: string,
  instanceId: string,
  id: string,
  find: (id: string, applicationId: string) => Effect.Effect<Row | undefined, E, R>,
) {
  const attempt = yield* recoverAttempt(kind, fqn, instanceId, find);
  if (attempt?.row === undefined || attempt.intent.id !== undefined) return;
  if (kind.idOf(attempt.row) !== id) {
    return yield* new MiddlewareRowMismatch({
      object: kind.object,
      id,
      applicationId: attempt.intent.applicationId,
      foundId: kind.idOf(attempt.row),
      foundApplicationId: attempt.row.applicationId,
    });
  }
  yield* recordProof(kind, fqn, instanceId, attempt);
});

/**
 * Create the row `send` makes, which carries `token`, and find it. The
 * attempt, with the application's rows before the create, is recorded
 * first; Dokploy answers `true` with no id, so the row is the one new row
 * that carries the marker, and its id is recorded with the attempt before
 * this returns. A refusal is recorded and fails as Dokploy's; an answer
 * lost, or one not read, is followed by the same lookup. Nothing is sent
 * unless state records the attempt, with the `target` it goes to.
 */
export const createMarked = Effect.fn(function* <
  Row extends { readonly applicationId: string },
  E extends { readonly _tag: string },
  R,
>(
  kind: MiddlewareKind<Row>,
  input: {
    readonly fqn: string;
    readonly instanceId: string;
    /** The target the create goes to, which the caller bound. */
    readonly target: TargetStamp;
    readonly applicationId: string;
    readonly before: ReadonlyArray<string>;
    readonly token: string;
    readonly send: Effect.Effect<unknown, E, R>;
  },
) {
  const { fqn, instanceId, applicationId } = input;
  const intent: CreateIntent = {
    target: input.target,
    applicationId,
    before: input.before,
    token: input.token,
  };
  if (!(yield* recordCreateIntent(fqn, kind.resourceType, instanceId, intent))) {
    return yield* new MiddlewareRepairNeedsDeploy({
      object: kind.object,
      applicationId,
      step: "create",
    });
  }
  const answered = yield* input.send.pipe(
    Effect.as(true),
    Effect.catchIf(createOutcomeOpen, () => Effect.succeed(false)),
    Effect.tapError(() =>
      recordCreateIntent(fqn, kind.resourceType, instanceId, { ...intent, refused: true }),
    ),
  );
  const row = yield* markedRow(kind, intent, yield* rowsOfApplication(kind, applicationId));
  if (row === undefined) {
    return yield* new MiddlewareCreateUnconfirmed({ object: kind.object, applicationId, answered });
  }
  yield* recordProof(kind, fqn, instanceId, { intent, row });
  return row;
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
