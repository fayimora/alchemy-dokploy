import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect } from "effect";
import type { ApiError } from "./api/errors.ts";
import * as SettingsApi from "./api/settings.ts";
import { CRON_REFUSALS, nextRun } from "./internal/Cron.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { currentScope } from "./internal/OrgScope.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  duringReplacement,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, TargetMismatch, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.InstanceMaintenancePolicy";

export interface InstanceMaintenancePolicyProps {
  /**
   * How many builds the Dokploy host runs at once, a whole number from 1 to
   * 100. Above 1 needs {@link acknowledgeNoSshBuilds}. Left out, it is left
   * as it is.
   */
  buildsConcurrency?: number;
  /**
   * Whether Dokploy prunes unused Docker images, containers, networks and
   * build cache on the host every night at 23:50 host time. Left out, it is
   * left as it is.
   */
  enableDockerCleanup?: boolean;
  /**
   * When Dokploy trims Traefik's access log: five cron fields in the
   * Dokploy process's time zone, or `null` to turn the cleanup off. Left
   * out, it is left as it is.
   */
  logCleanupCron?: string | null;
  /**
   * Required with a `buildsConcurrency` above 1, and refused otherwise. It
   * states that nothing on the instance, in any organization, clones a Git
   * repository over SSH while builds run in parallel: Dokploy's clones
   * share one key file.
   */
  acknowledgeNoSshBuilds?: true;
}

export interface InstanceMaintenancePolicyAttributes {
  /** The id of the instance's settings row, which is also `target.instanceId`. */
  settingsId: string;
  /** The Dokploy instance, and the organization the API key acts in. */
  target: TargetStamp;
  /**
   * `true` once a deploy has claimed the settings for this declaration;
   * `false` on the candidate an adoption reads. Absent for a lookup.
   */
  claimed?: boolean;
  /** The live value of each setting the declaration manages, and every one for a lookup. */
  buildsConcurrency?: number;
  enableDockerCleanup?: boolean;
  logCleanupCron?: string | null;
  /**
   * Set in place of `logCleanupCron` when the live schedule is text this
   * provider would not write, such as an expression saved in the dashboard
   * that never runs. The text itself is never copied.
   */
  invalidLogCleanupCron?: true;
}

/** The instance's settings; it takes no props. */
export type InstanceMaintenancePolicyLookup = Record<never, never>;

export type InstanceMaintenancePolicy = Resource<
  "Dokploy.InstanceMaintenancePolicy",
  InstanceMaintenancePolicyProps,
  InstanceMaintenancePolicyAttributes,
  never,
  Providers,
  InstanceMaintenancePolicyLookup
>;

/** The settings a declaration can manage, in the order a deploy writes them. */
const FIELDS = ["buildsConcurrency", "enableDockerCleanup", "logCleanupCron"] as const;
type Field = (typeof FIELDS)[number];

const OPERATIONS: Record<Field, string> = {
  buildsConcurrency: "settings.updateBuildsConcurrency",
  enableDockerCleanup: "settings.updateDockerCleanup",
  logCleanupCron: "settings.updateLogCleanup",
};

const PROPS = new Set<string>([...FIELDS, "acknowledgeNoSshBuilds"]);

/**
 * The only address that may manage the settings row `settingsId`: the
 * root logical id `Maintenance` in stack `dokploy-maintenance-<settingsId>`,
 * stage `instance`.
 */
export const writerAddress = (settingsId: string) => ({
  stack: `dokploy-maintenance-${settingsId}`,
  stage: "instance",
  fqn: "Maintenance",
});

/** A prop is invalid. Nothing was written, and the value is not repeated here. */
export class InstanceMaintenancePolicyInvalidProps extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyInvalidProps",
)<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy InstanceMaintenancePolicy ${this.reason} Nothing was written.`;
  }
}

/** A build limit above 1 without `acknowledgeNoSshBuilds: true`. Nothing was written. */
export class InstanceMaintenancePolicySshBuildsUnacknowledged extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicySshBuildsUnacknowledged",
)<{
  readonly buildsConcurrency: number;
}> {
  override get message() {
    return `A build limit of ${this.buildsConcurrency} lets Dokploy run builds in parallel, and parallel clones over SSH share one key file. Nothing was written. Set acknowledgeNoSshBuilds: true only when nothing on the instance, in any organization, clones a Git repository over SSH, and nothing will while the limit is above 1.`;
  }
}

/**
 * The declaration asks for something this provider does not do: manage
 * the settings of Dokploy Cloud, with an API key that is not an owner's or
 * an admin's, or by replacing the resource. Nothing was written.
 */
export class InstanceMaintenancePolicyUnsupported extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyUnsupported",
)<{
  readonly reason: "cloud" | "role" | "replacement";
}> {
  override get message() {
    switch (this.reason) {
      case "cloud":
        return "Dokploy Cloud has no instance settings this provider can read or write, so nothing was written.";
      case "role":
        return "Managing the instance's maintenance settings needs an owner's or an admin's API key, so nothing was written.";
      case "replacement":
        return "The instance's maintenance policy cannot be replaced, so nothing was written. Keep its declaration as it is, or destroy it and claim the settings again.";
    }
  }
}

/**
 * The policy is declared somewhere other than its one writer address.
 * Nothing was written.
 */
export class InstanceMaintenancePolicyWrongAddress extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyWrongAddress",
)<{
  readonly part: "stack" | "stage" | "fqn";
  readonly stack: string;
  readonly stage: string;
  readonly fqn: string;
}> {
  override get message() {
    return `The maintenance policy of this Dokploy instance is declared with another ${this.part} than its writer address, so nothing was written. Declare it only as ${this.fqn}, outside any namespace, in stack ${this.stack}, stage ${this.stage}.`;
  }
}

/** Nothing shows this declaration may write the settings. Nothing was written. */
export class InstanceMaintenancePolicyClaimRequired extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyClaimRequired",
)<{
  readonly fqn: string;
  readonly reason: "not-admitted" | "settings-in-claim" | "no-recorded-claim";
}> {
  override get message() {
    switch (this.reason) {
      case "not-admitted":
        return `${this.fqn} has no admitted claim on the instance's maintenance settings, so nothing was written. Deploy it first with no props and adopt(true), or --adopt; the next deploy can add the settings.`;
      case "settings-in-claim":
        return `${this.fqn} claims the instance's maintenance settings for the first time, and a first claim declares no setting and no acknowledgement, so nothing was written. Deploy it with no props first, then add the settings in the next deploy.`;
      case "no-recorded-claim":
        return `The state of ${this.fqn} does not record a completed claim of the instance's maintenance settings, so nothing was written. Destroy it, then claim the settings again with no props and adopt(true).`;
    }
  }
}

/** The state of this resource is not a record this provider wrote. Nothing was written. */
export class InstanceMaintenancePolicyStateInvalid extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyStateInvalid",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The state of ${this.fqn} does not hold a valid record of the instance's maintenance policy, so nothing was written. Restore the state, or remove its row from the state store and claim the settings again.`;
  }
}

/**
 * A setter was sent and not confirmed. The setting it names may have
 * changed; nothing after it was sent, and nothing was undone.
 */
export class InstanceMaintenancePolicyWriteUnconfirmed extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyWriteUnconfirmed",
)<{
  readonly field: Field;
  readonly operation: string;
  /**
   * `refused`: Dokploy answered with a refusal. `unanswered`: the request
   * failed without an answer from Dokploy. `answer`: Dokploy answered
   * something other than `true`. `read-back`: the row read right after
   * does not hold the value, or could not be read.
   */
  readonly reason: "refused" | "unanswered" | "answer" | "read-back";
}> {
  override get message() {
    return `Dokploy ${this.operation} was not confirmed (${this.reason}), so ${this.field} may have changed. Nothing after it was sent, and nothing was undone. Deploy again: it reads the live values and writes only those still different.`;
  }
}

/**
 * After every write, the settings row does not hold the declared values:
 * something else changed them meanwhile. Nothing was undone.
 */
export class InstanceMaintenancePolicyConflict extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyConflict",
)<{
  readonly fields: ReadonlyArray<Field>;
}> {
  override get message() {
    return `After the writes, the instance's settings row does not hold the declared ${this.fields.join(", ")}: another writer changed it meanwhile. Nothing was undone. Stop the other writer, then deploy again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class InstanceMaintenancePolicyTypeChanged extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyTypeChanged",
)<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("InstanceMaintenancePolicy", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class InstanceMaintenancePolicyRenameUnsupported extends Data.TaggedError(
  "Dokploy.InstanceMaintenancePolicyRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("InstanceMaintenancePolicy", this.fqn, this.formerFqns);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (field: string, reason: string) =>
  new InstanceMaintenancePolicyInvalidProps({ field, reason });

/** The cron fields Dokploy's scheduler reads, with the values each allows. */
const CRON_FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

/** One list element: `*`, a number or a range, with an optional step. */
const CRON_ELEMENT = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/;

const elementFits = (element: string, min: number, max: number) => {
  const match = CRON_ELEMENT.exec(element);
  if (match === null) return false;
  const [, from, to, step] = match;
  const inRange = (value: string | undefined) =>
    value === undefined || (Number(value) >= min && Number(value) <= max);
  if (!inRange(from) || !inRange(to)) return false;
  if (to !== undefined && Number(to) < Number(from)) return false;
  // A step applies to `*` or a range, never to a single number.
  if (step !== undefined && from !== undefined && to === undefined) return false;
  return step === undefined || (Number(step) >= 1 && Number(step) <= max);
};

/**
 * Why `value` is not a log cleanup schedule this provider writes, or
 * `undefined`. It takes five numeric cron fields separated by single
 * spaces, each a comma-separated list of `*`, numbers and ranges with
 * optional steps, that run at least once. Never the value itself.
 */
export const cronProblem = (value: unknown): string | undefined => {
  if (typeof value !== "string") return "must be a cron expression or null.";
  if (value.length > 256) return "must be at most 256 characters.";
  const fields = value.split(" ");
  if (fields.length !== CRON_FIELDS.length || fields.some((field) => field === "")) {
    return "must be five cron fields separated by single spaces: minute, hour, day of month, month and day of week.";
  }
  for (const [index, field] of fields.entries()) {
    const { name, min, max } = CRON_FIELDS[index]!;
    if (!field.split(",").every((element) => elementFits(element, min, max))) {
      return `has a ${name} field that is not a list of *, numbers and ranges from ${min} to ${max}, each with an optional step of at least 1.`;
    }
  }
  const run = nextRun(value, undefined);
  if (run.ok) return undefined;
  return run.reason === "never" ? "names a date that never comes." : CRON_REFUSALS[run.reason];
};

/** Why `value` is not valid for `field`, or `undefined`. */
const fieldProblem = (field: Field, value: unknown): string | undefined => {
  switch (field) {
    case "buildsConcurrency":
      return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100
        ? undefined
        : "must be a whole number from 1 to 100 when given.";
    case "enableDockerCleanup":
      return typeof value === "boolean" ? undefined : "must be true or false when given.";
    case "logCleanupCron":
      return value === null ? undefined : cronProblem(value);
  }
};

/**
 * Check the props whose values `known` accepts: no other key, each value
 * valid, and the acknowledgement that goes with a build limit above 1.
 */
const checkFields = Effect.fn(function* (
  props: Readonly<Record<string, unknown>>,
  known: (value: unknown) => boolean,
) {
  for (const key of Object.keys(props)) {
    if (!PROPS.has(key)) return yield* invalid(key, "is not a prop of the policy.");
  }
  for (const field of FIELDS) {
    const value = props[field];
    if (value === undefined || !known(value)) continue;
    const problem = fieldProblem(field, value);
    if (problem !== undefined) return yield* invalid(field, problem);
  }
  const { buildsConcurrency: limit, acknowledgeNoSshBuilds: acknowledged } = props;
  if (acknowledged !== undefined && known(acknowledged) && acknowledged !== true) {
    return yield* invalid("acknowledgeNoSshBuilds", "must be true when given.");
  }
  if (!known(limit) || !known(acknowledged)) return;
  if (typeof limit === "number" && limit > 1) {
    if (acknowledged !== true) {
      return yield* new InstanceMaintenancePolicySshBuildsUnacknowledged({
        buildsConcurrency: limit,
      });
    }
  } else if (acknowledged === true) {
    return yield* invalid(
      "acknowledgeNoSshBuilds",
      "is only for a buildsConcurrency above 1; leave it out otherwise.",
    );
  }
});

/** The settings a declaration manages, checked. */
type Desired = Partial<Pick<InstanceMaintenancePolicyAttributes, Field>>;

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: unknown) {
  if (!isRecord(props)) return yield* invalid("props", "must be an object.");
  yield* checkFields(props, () => true);
  const desired: Desired = {};
  for (const field of FIELDS) {
    if (props[field] !== undefined) Object.assign(desired, { [field]: props[field] });
  }
  return desired;
});

/** The settings `props` manages: the fields it gives. */
const maskOf = (props: unknown): ReadonlyArray<Field> =>
  isRecord(props) ? FIELDS.filter((field) => props[field] !== undefined) : [];

/** Whether `props` declares no setting and no acknowledgement, as a first claim must. */
const claimOnly = (props: unknown) =>
  isRecord(props) && [...PROPS].every((key) => props[key] === undefined);

/**
 * The managed policy. The instance has one settings row, which every
 * organization's owner and admins can change; a declaration manages it
 * only from its writer address (see {@link writerAddress}).
 *
 * The first deploy declares no props and adopts the row: it records the
 * claim and writes nothing. Later deploys add the settings to manage. A
 * setting left out is left as it is, and destroy only forgets the claim.
 * `Dokploy.InstanceMaintenancePolicy.lookup({})` reads the settings from
 * any other stack.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { adopt } from "alchemy/AdoptPolicy";
 *
 * // First deploy, in stack dokploy-maintenance-<settings id>, stage instance:
 * yield* Dokploy.InstanceMaintenancePolicy("Maintenance", {}).pipe(adopt(true));
 *
 * // Next deploy, replacing it:
 * yield* Dokploy.InstanceMaintenancePolicy("Maintenance", {
 *   buildsConcurrency: 1,
 *   enableDockerCleanup: false,
 *   logCleanupCron: "17 3 * * 1",
 * });
 * ```
 *
 * While some props wait on another resource, the declaration checks the
 * ones already known, and dies with the first refusal.
 */
export const InstanceMaintenancePolicy = guardDeclaration(
  Resource<InstanceMaintenancePolicy>(TYPE),
  (props) =>
    isRecord(props)
      ? checkFields(props, isResolved)
      : Effect.fail(invalid("props", "must be an object.")),
);

/** What state records: an admission candidate or a claim. */
interface Recorded {
  readonly settingsId: string;
  readonly target: TargetStamp & { readonly instanceId: string };
  readonly claimed: boolean;
}

const isStamp = (value: unknown): value is Recorded["target"] =>
  isRecord(value) &&
  typeof value.origin === "string" &&
  typeof value.organizationId === "string" &&
  typeof value.instanceId === "string" &&
  value.instanceId !== "";

/** The recorded output, checked, or `undefined` when there is none. */
const recordedOf = (fqn: string, output: unknown) => {
  if (output === undefined) return Effect.succeed(undefined);
  if (
    !isRecord(output) ||
    typeof output.settingsId !== "string" ||
    !isStamp(output.target) ||
    output.target.instanceId !== output.settingsId ||
    typeof output.claimed !== "boolean"
  ) {
    return Effect.fail(new InstanceMaintenancePolicyStateInvalid({ fqn }));
  }
  return Effect.succeed(output as unknown as Recorded);
};

/** Fail on Dokploy Cloud, which has no settings row to read. */
const selfHosted = (stamp: TargetStamp) =>
  stamp.instanceId === undefined
    ? Effect.fail(new InstanceMaintenancePolicyUnsupported({ reason: "cloud" }))
    : Effect.succeed(stamp.instanceId);

/**
 * The maintenance values, read now. The row's id must still be the
 * instance id the target holds, which is resolved once per provider.
 */
const readRow = (instanceId: string) =>
  Effect.flatMap(SettingsApi.readMaintenance(), (live) =>
    live.id === instanceId
      ? Effect.succeed(live)
      : Effect.fail(new TargetMismatch({ part: "instanceId" })),
  );

/** Fail unless the declaration is at the writer address of `settingsId`. */
const refuseOtherAddress = Effect.fn(function* (fqn: string, settingsId: string) {
  const expected = writerAddress(settingsId);
  const stack = yield* Stack;
  const stage = yield* Stage;
  const part =
    stack.name !== expected.stack
      ? "stack"
      : stage !== expected.stage
        ? "stage"
        : fqn !== expected.fqn
          ? "fqn"
          : undefined;
  if (part !== undefined) {
    return yield* new InstanceMaintenancePolicyWrongAddress({ part, ...expected });
  }
});

/**
 * The live values, once the target is self-hosted, the declaration is at
 * the writer address and the API key is an owner's or an admin's.
 */
const admitWriter = Effect.fn(function* (fqn: string, stamp: TargetStamp) {
  const live = yield* readRow(yield* selfHosted(stamp));
  yield* refuseOtherAddress(fqn, live.id);
  const scope = yield* currentScope;
  if (scope.role !== "owner" && scope.role !== "admin") {
    return yield* new InstanceMaintenancePolicyUnsupported({ reason: "role" });
  }
  return live;
});

/** The values of `fields` in `live`, a schedule this provider would not write hidden. */
const projection = (
  live: SettingsApi.MaintenanceSettings,
  fields: ReadonlyArray<Field>,
): Partial<InstanceMaintenancePolicyAttributes> => ({
  ...(fields.includes("buildsConcurrency") ? { buildsConcurrency: live.buildsConcurrency } : {}),
  ...(fields.includes("enableDockerCleanup")
    ? { enableDockerCleanup: live.enableDockerCleanup }
    : {}),
  ...(!fields.includes("logCleanupCron")
    ? {}
    : live.logCleanupCron === null || cronProblem(live.logCleanupCron) === undefined
      ? { logCleanupCron: live.logCleanupCron }
      : { invalidLogCleanupCron: true as const }),
});

/**
 * Fail unless the state row of this generation records a completed claim
 * of the same settings row: a candidate, a guess or a matching value
 * confers no right to write.
 */
const refuseUnrecordedClaim = Effect.fn(function* (
  fqn: string,
  instanceId: string,
  recorded: Recorded,
) {
  const row = yield* stateRow(fqn, TYPE);
  const attr = row?.attr;
  const held =
    row?.instanceId === instanceId &&
    isRecord(attr) &&
    attr.claimed === true &&
    attr.settingsId === recorded.settingsId;
  if (!held) {
    return yield* new InstanceMaintenancePolicyClaimRequired({ fqn, reason: "no-recorded-claim" });
  }
});

const REFUSALS = new Set(["BadRequest", "Unauthorized", "Forbidden", "NotFound"]);

/** Send the setter of `field`; any failure says the field may have changed. */
const write = (field: Field, value: unknown) => {
  const sent =
    field === "buildsConcurrency"
      ? SettingsApi.updateBuildsConcurrency(value as number)
      : field === "enableDockerCleanup"
        ? SettingsApi.updateDockerCleanup(value as boolean)
        : SettingsApi.updateLogCleanup(value as string | null);
  return sent.pipe(
    Effect.mapError(
      (error: ApiError) =>
        new InstanceMaintenancePolicyWriteUnconfirmed({
          field,
          operation: OPERATIONS[field],
          reason:
            error._tag === "Dokploy.UnexpectedResponse"
              ? "answer"
              : REFUSALS.has(error.reason)
                ? "refused"
                : "unanswered",
        }),
    ),
  );
};

/**
 * Bring each declared setting to its value, in a fixed order: read the
 * row, write the setting only when it differs, and read it back before
 * the next. A failure stops the sequence. Finally the log cleanup status,
 * when the schedule is declared, and the row must hold every declared
 * value.
 */
const converge = Effect.fn(function* (instanceId: string, desired: Desired) {
  const target = yield* Target;
  let writable = false;
  for (const field of FIELDS) {
    const value = desired[field];
    if (value === undefined) continue;
    const before = yield* readRow(instanceId);
    if (before[field] === value) continue;
    if (!writable) {
      yield* target.assertWritable;
      writable = true;
    }
    yield* write(field, value);
    const unconfirmed = new InstanceMaintenancePolicyWriteUnconfirmed({
      field,
      operation: OPERATIONS[field],
      reason: "read-back",
    });
    const after = yield* readRow(instanceId).pipe(Effect.mapError(() => unconfirmed));
    if (after[field] !== value) return yield* unconfirmed;
  }
  // The status must agree on every deploy that declares the schedule,
  // whether this one wrote it or an earlier one did.
  if (desired.logCleanupCron !== undefined) {
    const status = yield* SettingsApi.logCleanupStatus();
    if (status.cronExpression !== desired.logCleanupCron) {
      return yield* new InstanceMaintenancePolicyConflict({ fields: ["logCleanupCron"] });
    }
  }
  const final = yield* readRow(instanceId);
  const fields = FIELDS.filter(
    (field) => desired[field] !== undefined && final[field] !== desired[field],
  );
  if (fields.length > 0) return yield* new InstanceMaintenancePolicyConflict({ fields });
  return final;
});

const renamed = (fqn: string) =>
  refuseRename(
    fqn,
    (formerFqns) => new InstanceMaintenancePolicyRenameUnsupported({ fqn, formerFqns }),
  );

const typeChanged = (fqn: string) =>
  refuseTypeChange(fqn, TYPE, InstanceMaintenancePolicyTypeChanged);

const refuseReplacement = (fqn: string, previous: unknown) =>
  Effect.flatMap(duringReplacement(fqn, TYPE, previous), (replacing) =>
    replacing
      ? Effect.fail(new InstanceMaintenancePolicyUnsupported({ reason: "replacement" }))
      : Effect.void,
  );

export const InstanceMaintenancePolicyProvider = () =>
  Provider.succeed(InstanceMaintenancePolicy, {
    // The physical id: a lookup in the writer stack would read the row this
    // stack manages, and the engine refuses it.
    stables: ["settingsId"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      // Props not resolved yet are checked at apply.
      const desired = isResolved(news) ? yield* checkProps(news) : undefined;
      const recorded = yield* recordedOf(fqn, output);
      if (recorded === undefined) return undefined;
      const stamp = yield* (yield* Target).bind(recorded.target);
      if (!recorded.claimed) return undefined;
      const live = yield* admitWriter(fqn, stamp);
      if (desired === undefined) return { action: "update" as const };
      const drifted = FIELDS.some(
        (field) => desired[field] !== undefined && live[field] !== desired[field],
      );
      const masked = maskOf(olds).join() !== maskOf(news).join();
      // Undefined leaves the engine to compare the props.
      return drifted || masked ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      yield* refuseReplacement(fqn, previous);
      const recorded = yield* recordedOf(fqn, output);
      const stamp = yield* (yield* Target).bind(recorded?.target);
      const live = yield* admitWriter(fqn, stamp);
      if (recorded?.claimed === true) {
        yield* checkProps(olds);
        return {
          settingsId: recorded.settingsId,
          target: recorded.target,
          claimed: true,
          ...projection(live, maskOf(olds)),
        } satisfies InstanceMaintenancePolicyAttributes;
      }
      // Only a candidate, whatever props an interrupted create recorded: the
      // engine admits it under an adopt policy, and reconcile records the
      // claim for a declaration with no props.
      return Unowned({ settingsId: live.id, target: stamp, claimed: false });
    }),

    lookup: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      const live = yield* readRow(yield* selfHosted(stamp));
      return {
        settingsId: live.id,
        target: stamp,
        ...projection(live, FIELDS),
      } satisfies InstanceMaintenancePolicyAttributes;
    }),

    /**
     * Always empty: the settings row holds no ownership marker, and destroy
     * never changes it.
     */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* renamed(fqn);
      yield* typeChanged(fqn);
      yield* refuseReplacement(fqn, undefined);
      const recorded = yield* recordedOf(fqn, output);
      const stamp = yield* (yield* Target).bind(recorded?.target);
      const desired = yield* checkProps(news);
      yield* admitWriter(fqn, stamp);
      if (recorded === undefined) {
        return yield* new InstanceMaintenancePolicyClaimRequired({ fqn, reason: "not-admitted" });
      }
      if (!recorded.claimed) {
        if (!claimOnly(news)) {
          return yield* new InstanceMaintenancePolicyClaimRequired({
            fqn,
            reason: "settings-in-claim",
          });
        }
        // The claim writes nothing.
        return { settingsId: recorded.settingsId, target: recorded.target, claimed: true };
      }
      yield* refuseUnrecordedClaim(fqn, instanceId, recorded);
      const live = yield* converge(recorded.settingsId, desired);
      return {
        settingsId: recorded.settingsId,
        target: recorded.target,
        claimed: true,
        ...projection(live, maskOf(news)),
      } satisfies InstanceMaintenancePolicyAttributes;
    }),

    // Nothing is written: the settings stay as the last deploy left them.
    delete: Effect.fn(function* ({ fqn, output, session }) {
      yield* typeChanged(fqn);
      const recorded = yield* recordedOf(fqn, output);
      yield* (yield* Target).bind(recorded?.target);
      yield* session.note(
        "Kept the instance's maintenance settings as they are: destroy only forgets the claim.",
      );
    }),
  });
