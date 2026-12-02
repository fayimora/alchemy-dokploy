import { randomUUID } from "node:crypto";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Redacted, Result } from "effect";
import * as DnsProviderApi from "./api/dnsProvider.ts";
import type { DnsProviderRow } from "./api/dnsProvider.ts";
import * as UserApi from "./api/user.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import {
  DNS_CONFIGS,
  expectedConfig,
  MASK,
  sameConfig,
  type DeclaredConfig,
  type PlainConfig,
} from "./internal/MaskedConfig.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import type { Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  failGone,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { compactMarker, isCompactMarkerOf } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.DnsProvider";

/** The DNS services Dokploy v0.31.4 can hold credentials for. */
export type DnsProviderType = "cloudflare" | "route53" | "porkbun" | "infomaniak" | "ovh";

/** The OVH API endpoints Dokploy accepts. */
export type OvhEndpoint =
  | "ovh-eu"
  | "ovh-ca"
  | "ovh-us"
  | "kimsufi-eu"
  | "kimsufi-ca"
  | "soyoustart-eu"
  | "soyoustart-ca";

const OVH_ENDPOINTS: ReadonlyArray<string> = [
  "ovh-eu",
  "ovh-ca",
  "ovh-us",
  "kimsufi-eu",
  "kimsufi-ca",
  "soyoustart-eu",
  "soyoustart-ca",
];

/**
 * The credentials of one DNS service. Secrets are `Redacted`. Route 53's
 * `accessKeyId` and OVH's `applicationKey` are plain strings: Dokploy
 * shows them in plain text to every owner and admin. Porkbun's `apiKey` is
 * a secret here, although Dokploy shows it too.
 */
export type DnsProviderConfig =
  | { readonly providerType: "cloudflare"; readonly apiToken: Redacted.Redacted<string> }
  | {
      readonly providerType: "route53";
      readonly accessKeyId: string;
      readonly secretAccessKey: Redacted.Redacted<string>;
    }
  | {
      readonly providerType: "porkbun";
      readonly apiKey: Redacted.Redacted<string>;
      readonly secretApiKey: Redacted.Redacted<string>;
    }
  | { readonly providerType: "infomaniak"; readonly apiToken: Redacted.Redacted<string> }
  | {
      readonly providerType: "ovh";
      /** Default `ovh-eu`. */
      readonly endpoint?: OvhEndpoint;
      readonly applicationKey: string;
      readonly applicationSecret: Redacted.Redacted<string>;
      readonly consumerKey: Redacted.Redacted<string>;
      readonly zone?: string;
    };

export interface DnsProviderProps {
  /**
   * The DNS service and its credentials. Secrets are sent with every write
   * and never read back, so one changed in the dashboard is not seen.
   * Another `providerType` is written in place.
   */
  config: DnsProviderConfig;
}

export interface DnsProviderAttributes {
  dnsProviderId: string;
  providerType: DnsProviderType;
  /** The config's identifiers and settings as Dokploy holds them; never a secret. */
  settings: Readonly<Record<string, string>>;
  /** The Dokploy instance and organization the DNS provider lives in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the row's `name` holds. Destroy and every
   * write go ahead only while it still does.
   */
  markerValue?: string;
  /** The create's random token, which the row's `name` holds until the marker replaces it. */
  attempt?: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * known: the random token the create puts in `name`, which is the only
 * thing a retry claims a row by.
 */
interface DnsProviderAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly dnsProviderId?: undefined;
  readonly markerValue?: undefined;
}

type Recorded = DnsProviderAttributes | DnsProviderAttempt;

export type DnsProvider = Resource<
  "Dokploy.DnsProvider",
  DnsProviderProps,
  DnsProviderAttributes,
  never,
  Providers
>;

/**
 * Credentials Dokploy keeps for a DNS service (Cloudflare, Route 53,
 * Porkbun, Infomaniak or OVH), which its dashboard uses to manage records.
 * The provider never makes a record, zone or test call: each reaches the
 * DNS service itself.
 *
 * Ownership is the row's `name`, which holds a compact marker, so the
 * dashboard shows the marker as its name. Existing DNS providers cannot be
 * adopted. Needs an owner's or an admin's API key.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * yield* Dokploy.DnsProvider("Cloudflare", {
 *   config: {
 *     providerType: "cloudflare",
 *     apiToken: Redacted.make(process.env.CLOUDFLARE_TOKEN!),
 *   },
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a secret that is not `Redacted`, or that
 * is Dokploy's mask `********`, makes it die with `DnsProviderInvalidProps`
 * before the plan can print it.
 */
export const DnsProvider = guardDeclaration(Resource<DnsProvider>(TYPE), (props) =>
  checkKnownSecrets(isRecord(props) ? props.config : undefined),
);

/** A prop is invalid. Nothing was written, and the value is not repeated here. */
export class DnsProviderInvalidProps extends Data.TaggedError("Dokploy.DnsProviderInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy DnsProvider ${this.reason} Nothing was written.`;
  }
}

/**
 * The props or the target ask for something this provider does not do:
 * adopt an existing DNS provider, write to Dokploy Cloud, or write with a
 * member's API key. Nothing was written.
 */
export class DnsProviderUnsupported extends Data.TaggedError("Dokploy.DnsProviderUnsupported")<{
  readonly reason: "adoption" | "cloud" | "role";
}> {
  override get message() {
    switch (this.reason) {
      case "adoption":
        return "Adopting an existing Dokploy DNS provider is not supported, so nothing was written. Remove dnsProviderId to create a new one.";
      case "cloud":
        return "Dokploy Cloud is not supported for DNS providers, so nothing was written.";
      case "role":
        return "A Dokploy DNS provider needs an owner's or an admin's API key. Nothing was written.";
    }
  }
}

/** The row's name no longer holds this resource's marker or token. Nothing was changed. */
export class DnsProviderOwnershipChanged extends Data.TaggedError(
  "Dokploy.DnsProviderOwnershipChanged",
)<{
  readonly dnsProviderId: string;
}> {
  override get message() {
    return `Dokploy DNS provider ${this.dnsProviderId} is not shown to be this resource's: its name no longer holds this resource's marker. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * The create's answer was lost and no DNS provider holds its token. The
 * next deploy looks for the token again and creates only if none holds it.
 */
export class DnsProviderCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.DnsProviderCreateUnconfirmed",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy was sent the create of the DNS provider of ${this.fqn}, but no DNS provider holds its token. Deploy again: it looks for the token first and creates only if none holds it.`;
  }
}

/** Dokploy accepted the write, but a read right after it does not hold every declared field. */
export class DnsProviderWriteNotApplied extends Data.TaggedError(
  "Dokploy.DnsProviderWriteNotApplied",
)<{
  readonly dnsProviderId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of DNS provider ${this.dnsProviderId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/** Dokploy answered the removal, but the DNS provider is still there. */
export class DnsProviderDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.DnsProviderDeleteUnconfirmed",
)<{
  readonly dnsProviderId: string;
}> {
  override get message() {
    return `Dokploy accepted the removal of DNS provider ${this.dnsProviderId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The DNS provider would be created where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost could
 * not be found again. Nothing was written.
 */
export class DnsProviderRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.DnsProviderRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy DNS provider of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class DnsProviderTypeChanged extends Data.TaggedError("Dokploy.DnsProviderTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("DnsProvider", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class DnsProviderRenameUnsupported extends Data.TaggedError(
  "Dokploy.DnsProviderRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("DnsProvider", this.fqn, this.formerFqns);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const invalid = (field: string, reason: string) => new DnsProviderInvalidProps({ field, reason });

/** Every field name that is a secret in some DNS config. */
const SECRET_FIELDS = new Set(
  Object.values(DNS_CONFIGS.types).flatMap((fields) =>
    Object.entries(fields)
      .filter(([, field]) => field.kind === "secret")
      .map(([name]) => name),
  ),
);

/** Fail unless `value` is a `Redacted` non-empty string other than Dokploy's mask. */
const checkSecret = (field: string, value: unknown) => {
  const text = Redacted.isRedacted(value) ? Redacted.value(value) : undefined;
  if (!isText(text)) {
    return Effect.fail(
      invalid(field, "must be a Redacted non-empty string, so it never shows in logs or plans."),
    );
  }
  return text.trim() === MASK
    ? Effect.fail(
        invalid(field, `must not be Dokploy's mask ${MASK}, which would keep the stored secret.`),
      )
    : Effect.succeed(value as Redacted.Redacted<string>);
};

/** The secret fields of a config already known, checked as {@link checkSecret} does. */
const checkKnownSecrets = Effect.fn(function* (config: unknown) {
  if (!isRecord(config)) return;
  for (const [name, value] of Object.entries(config)) {
    if (SECRET_FIELDS.has(name) && value !== undefined && isResolved(value)) {
      yield* checkSecret(`config.${name}`, value);
    }
  }
});

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: DnsProviderProps) {
  if (isRecord(props) && "dnsProviderId" in props) {
    return yield* new DnsProviderUnsupported({ reason: "adoption" });
  }
  const config: unknown = isRecord(props) ? props.config : undefined;
  if (!isRecord(config)) return yield* invalid("config", "must be an object.");
  const providerType = config.providerType;
  const fields =
    typeof providerType === "string" && Object.hasOwn(DNS_CONFIGS.types, providerType)
      ? DNS_CONFIGS.types[providerType]!
      : undefined;
  if (fields === undefined) {
    return yield* invalid(
      "config.providerType",
      "must be cloudflare, route53, porkbun, infomaniak or ovh.",
    );
  }
  for (const key of Object.keys(config)) {
    if (key !== "providerType" && !Object.hasOwn(fields, key) && config[key] !== undefined) {
      return yield* invalid(`config.${key}`, `is not a field of a ${String(providerType)} config.`);
    }
  }
  for (const [name, field] of Object.entries(fields)) {
    const value = config[name];
    if (field.kind === "secret") {
      yield* checkSecret(`config.${name}`, value);
    } else if (value === undefined) {
      if (field.optional !== true) return yield* invalid(`config.${name}`, "is required.");
    } else if (!isText(value)) {
      return yield* invalid(`config.${name}`, "must be a non-empty string.");
    }
  }
  if (providerType === "ovh" && config.endpoint !== undefined) {
    if (!OVH_ENDPOINTS.includes(config.endpoint as string)) {
      return yield* invalid("config.endpoint", `must be one of ${OVH_ENDPOINTS.join(", ")}.`);
    }
  }
  return config as unknown as DeclaredConfig;
});

/** The name a create sends: a random token only this attempt knows, 52 characters. */
const attemptName = (token: string) => `alchemy-attempt-${token}`;

/** A config's identifiers and settings, without its type. */
const settingsOf = ({ providerType: _, ...settings }: PlainConfig) =>
  settings as Readonly<Record<string, string>>;

/** The fields of `declared` the read config does not hold, secrets aside. */
const unappliedConfig = (declared: DeclaredConfig, read: PlainConfig) => {
  if (declared.providerType !== read.providerType) return ["config.providerType"];
  const expected = expectedConfig(DNS_CONFIGS, declared);
  const fields = DNS_CONFIGS.types[declared.providerType] ?? {};
  return Object.entries(fields)
    .filter(
      ([name, field]) =>
        field.kind !== "secret" &&
        (expected[name] ?? field.default) !== (read[name] ?? field.default),
    )
    .map(([name]) => `config.${name}`);
};

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/** The row, or `undefined` on a 404. Another organization's row fails, never reads as gone. */
const findRow = (dnsProviderId: string) =>
  DnsProviderApi.one(dnsProviderId).pipe(
    Effect.catchTag("Dokploy.DnsProviderNotFound", () => Effect.undefined),
  );

/** The DNS provider an interrupted create made: the row whose name is the token. Names are unique. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return undefined;
  const name = attemptName(recorded.attempt);
  return (yield* DnsProviderApi.all()).find((row) => row.name === name);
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

/** Whether the DNS provider exists, a 404 confirmed by the list of every DNS provider. */
const rowExists = (recorded: DnsProviderAttributes) =>
  confirmedExists(
    "dns-provider",
    recorded.target,
    recorded.dnsProviderId,
    Effect.map(findRow(recorded.dnsProviderId), (row) => row !== undefined),
    Effect.map(DnsProviderApi.all(), (rows) =>
      rows.some((row) => row.dnsProviderId === recorded.dnsProviderId),
    ),
  );

const gone = (dnsProviderId: string) =>
  new ObjectGone({ object: "dns-provider", id: dnsProviderId, replaceable: true });

const attributesOf = (
  row: DnsProviderRow,
  target: TargetStamp,
): Pick<DnsProviderAttributes, "dnsProviderId" | "providerType" | "settings" | "target"> => ({
  dnsProviderId: row.dnsProviderId,
  providerType: row.config.providerType as DnsProviderType,
  settings: settingsOf(row.config),
  target,
});

/** Fail unless the target is self-hosted and the API key is an owner's or an admin's. */
const admit = Effect.fn(function* (stamp: TargetStamp) {
  if (stamp.instanceId === undefined) return yield* new DnsProviderUnsupported({ reason: "cloud" });
  const { role } = yield* UserApi.get();
  if (role !== "owner" && role !== "admin") {
    return yield* new DnsProviderUnsupported({ reason: "role" });
  }
});

/**
 * Bring the DNS provider to the props: read it, check the witness, write
 * the marker as its name and the whole config, every secret included, and
 * read it back.
 */
const converge = Effect.fn(function* (input: {
  readonly current: Recorded & { readonly dnsProviderId: string };
  readonly config: DeclaredConfig;
  readonly owner: Owner;
}) {
  const { current, config } = input;
  const { dnsProviderId } = current;
  const expected = compactMarker(input.owner, dnsProviderId);
  const readLive = Effect.flatMap(findRow(dnsProviderId), (row) =>
    row === undefined ? Effect.fail(gone(dnsProviderId)) : Effect.succeed(row),
  );
  const live = yield* readLive;
  if (!witnessed(live.name, current, expected)) {
    return yield* new DnsProviderOwnershipChanged({ dnsProviderId });
  }
  yield* (yield* Target).assertWritable;
  yield* DnsProviderApi.update(dnsProviderId, { name: expected, config }).pipe(
    Effect.catchTag("Dokploy.DnsProviderNotFound", () => Effect.fail(gone(dnsProviderId))),
  );
  const written = yield* readLive;
  const fields = [
    ...(written.name === expected ? [] : ["name"]),
    ...unappliedConfig(config, written.config),
  ];
  if (fields.length > 0) return yield* new DnsProviderWriteNotApplied({ dnsProviderId, fields });
  return {
    dnsProviderId,
    providerType: config.providerType as DnsProviderType,
    settings: settingsOf(expectedConfig(DNS_CONFIGS, config)),
    target: current.target,
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
  } satisfies DnsProviderAttributes;
});

export const DnsProviderProvider = () =>
  Provider.succeed(DnsProvider, {
    stables: ["dnsProviderId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new DnsProviderRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, DnsProviderTypeChanged);
      // Checked before any plan returns, so it never prints a secret given
      // in clear. Props not resolved yet are checked at apply.
      const config = isResolved(news) ? yield* checkProps(news as DnsProviderProps) : undefined;
      if (config === undefined) yield* checkKnownSecrets((news as { config?: unknown }).config);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (recorded.dnsProviderId === undefined) return undefined;
      if (!(yield* rowExists(recorded))) return { action: "replace" } as const;
      if (config === undefined || recorded.markerValue === undefined) return undefined;
      const live = yield* findRow(recorded.dnsProviderId);
      // Undefined leaves the engine to compare the props, Redacted values
      // included, so a changed secret is written without being read.
      return live === undefined ||
        live.name !== recorded.markerValue ||
        !sameConfig(DNS_CONFIGS, config, live.config)
        ? ({ action: "update" } as const)
        : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new DnsProviderRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, DnsProviderTypeChanged);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.dnsProviderId === undefined) return output;
        if (!(yield* rowExists(recorded))) return undefined;
        // The live identifiers and settings, so drift sees what changed in
        // the dashboard; a row no longer shown to be this resource's fails.
        const live = yield* findRow(recorded.dnsProviderId);
        if (live === undefined) return undefined;
        const expected = compactMarker(yield* currentOwner(fqn), recorded.dnsProviderId);
        if (!witnessed(live.name, recorded, expected)) {
          return yield* new DnsProviderOwnershipChanged({ dnsProviderId: recorded.dnsProviderId });
        }
        return { ...recorded, ...attributesOf(live, recorded.target) };
      }
      if (isRecord(olds) && "dnsProviderId" in olds) {
        return yield* new DnsProviderUnsupported({ reason: "adoption" });
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here. A create is sent
      // only once its token is in state, so a row without attributes sent
      // nothing, and no row is claimed by its name.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as DnsProviderProps);
      }
      return undefined;
    }),

    /**
     * Every DNS provider an Alchemy stack created on the target, from any
     * stack and stage: those whose name is a compact marker naming the
     * row's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the origin of
     * the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      return (yield* DnsProviderApi.all())
        .filter((row) => isCompactMarkerOf(row.name, row.dnsProviderId))
        .map(
          (row) =>
            ({
              ...attributesOf(row, stamp),
              markerValue: row.name,
            }) satisfies DnsProviderAttributes,
        );
    }),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new DnsProviderRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, DnsProviderTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const config = yield* checkProps(news);
      yield* admit(stamp);
      const owner = yield* currentOwner(fqn);
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      let current =
        recorded?.dnsProviderId === undefined
          ? undefined
          : { ...recorded, dnsProviderId: recorded.dnsProviderId };
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          current = { ...recorded, ...attributesOf(found, recorded.target) };
          yield* checkpoint(current);
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID();
        const attempt: DnsProviderAttempt = { attempt: token, target: stamp };
        yield* target.assertWritable;
        if (!(yield* checkpoint(attempt))) return yield* new DnsProviderRepairNeedsDeploy({ fqn });
        const sent = yield* Effect.result(
          DnsProviderApi.create({ name: attemptName(token), config }),
        );
        const made = Result.isSuccess(sent) ? sent.success : yield* findAttempt(attempt);
        if (made === undefined) {
          const refused = Result.isFailure(sent) ? sent.failure : undefined;
          // A 400 is an answer: Dokploy refused, and inserted nothing.
          if (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
            return yield* refused;
          }
          return yield* new DnsProviderCreateUnconfirmed({ fqn });
        }
        if (made.name !== attemptName(token)) {
          return yield* new DnsProviderOwnershipChanged({ dnsProviderId: made.dnsProviderId });
        }
        // Recorded before the marker replaces the token the row is found by.
        current = { ...attempt, ...attributesOf(made, stamp) };
        yield* checkpoint(current);
      }
      return yield* converge({ current, config, owner }).pipe(
        Effect.catchTag("Dokploy.ObjectGone", (error) => failGone(fqn, TYPE, instanceId, error)),
      );
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, DnsProviderTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* admit(yield* target.bind(recorded.target));
      const dnsProviderId = recorded.dnsProviderId ?? (yield* findAttempt(recorded))?.dnsProviderId;
      if (dnsProviderId === undefined) return;
      // A 404 after the target matched is absence; another organization's
      // row fails instead.
      const live = yield* findRow(dnsProviderId);
      if (live === undefined) return;
      const owned =
        force === true
          ? // Nuke passes what `list` saw: a compact marker naming this id.
            isCompactMarkerOf(recorded.markerValue, dnsProviderId) &&
            live.name === recorded.markerValue
          : witnessed(live.name, recorded, compactMarker(yield* currentOwner(fqn), dnsProviderId));
      if (!owned) return yield* new DnsProviderOwnershipChanged({ dnsProviderId });
      yield* target.assertDeletable;
      yield* DnsProviderApi.remove(dnsProviderId).pipe(
        Effect.catchTag("Dokploy.DnsProviderNotFound", () => Effect.void),
      );
      if ((yield* findRow(dnsProviderId)) !== undefined) {
        return yield* new DnsProviderDeleteUnconfirmed({ dnsProviderId });
      }
    }),
  });
