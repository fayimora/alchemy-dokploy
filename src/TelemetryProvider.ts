import { createHash, randomUUID } from "node:crypto";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect, Redacted, Result } from "effect";
import * as TelemetryApi from "./api/telemetryProvider.ts";
import {
  TELEMETRY_TYPES,
  type Signal,
  type TelemetryRow,
  type TelemetryType,
} from "./api/telemetryProvider.ts";
import { currentOwner } from "./internal/CurrentOwner.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { MASK } from "./internal/MaskedConfig.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { identityChecks, renameUnsupportedMessage } from "./internal/Rename.ts";
import { attemptText } from "./internal/RowOwnership.ts";
import { requireSelfHostedAdmin } from "./internal/SelfHostedAdmin.ts";
import {
  checkpointAttributes,
  failGone,
  replacedKeySentTo,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { isRequired, TELEMETRY_TYPE_INFO, type Credential } from "./internal/TelemetryTypes.ts";
import { witnessed } from "./internal/Witness.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

export type { Signal as TelemetrySignal, TelemetryType } from "./api/telemetryProvider.ts";

const TYPE = "Dokploy.TelemetryProvider";

/** The `extraConfig` key that holds the create token, then the ownership marker. */
export const OWNER_KEY = "alchemy.owner";

export interface TelemetryProviderProps {
  /** The name the dashboard shows. Names may repeat. */
  name: string;
  /** Another type is written in place: Dokploy clears the credentials and settings first. */
  providerType: TelemetryType;
  /** What the provider ships, each one the type supports: `logs`, `metrics` or both. */
  signals: ReadonlyArray<Signal>;
  /**
   * The URL data is shipped to, for the types that take one. It must be
   * `http` or `https` with no user name or password and no query: put
   * credentials in `apiKey` and `apiSecret`. Dokploy never returns it;
   * the attributes keep its digest, and state keeps the prop as declared.
   */
  endpoint?: string;
  /** Sent with every write and never read back. */
  apiKey?: Redacted.Redacted<string>;
  /** Sent with every write and never read back. AWS CloudWatch only. */
  apiSecret?: Redacted.Redacted<string>;
  /** The type's settings, such as Loki's `tenantId`. Only keys the type reads. */
  extraConfig?: Readonly<Record<string, string>>;
  /** Default `true`. A disabled provider ships nothing. */
  enabled?: boolean;
  /**
   * Allow a change of where the credentials go (the endpoint's scheme,
   * host or port, Datadog's `site`, or the type) that keeps the same
   * `apiKey` and `apiSecret`. Without it such a change is refused, so a
   * credential never follows a destination change alone. Default `false`.
   */
  reuseCredentialAtNewUrl?: boolean;
}

export interface TelemetryProviderAttributes {
  telemetryProviderId: string;
  name: string;
  providerType: TelemetryType;
  signals: ReadonlyArray<Signal>;
  /** The type's settings as Dokploy holds them, without the ownership marker. */
  extraConfig: Readonly<Record<string, string>>;
  enabled: boolean;
  /** SHA-256 of the endpoint last written, so a change shows without reading it. */
  endpointDigest?: string;
  /** Which of `endpoint`, `apiKey` and `apiSecret` the last write sent. */
  credentials: ReadonlyArray<Credential>;
  /** The Dokploy instance and organization the provider lives in. */
  target: TargetStamp;
  /** The exact ownership marker `extraConfig["alchemy.owner"]` holds. */
  markerValue?: string;
  /** The create's random token, which the row holds until the marker replaces it. */
  attempt?: string;
  /**
   * The settings were cleared to drop a key and not yet written back, so
   * the row may hold no marker.
   */
  extraConfigReset?: boolean;
  /**
   * Where the credentials may sit: each destination a write sent them to
   * since the last write Dokploy confirmed, with their SHA-256 digest. A
   * declared destination is compared with these, never with the props,
   * which the engine records before they are applied.
   */
  keySentTo?: ReadonlyArray<KeySent>;
  /**
   * The names of the credentials the row may hold, by the provider type it
   * may have, while a write that Dokploy has not confirmed was sent.
   */
  credentialsSent?: CredentialsSent;
}

/** Dokploy clears every credential when the type changes, so what a row holds goes with its type. */
type CredentialsSent = Partial<Readonly<Record<TelemetryType, ReadonlyArray<Credential>>>>;

/**
 * The SHA-256 digests of a destination a write sent credentials to (an
 * endpoint's origin, Datadog's site, or the type's own service) and of
 * the credentials.
 */
export interface KeySent {
  readonly destinationDigest: string;
  readonly keyDigest: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * known: the random token the create puts in `extraConfig`, which is the
 * only thing a retry claims a row by. A replacement records where the
 * generations it replaces sent the credentials before it has a token.
 */
interface TelemetryProviderAttempt {
  readonly attempt?: string;
  readonly target: TargetStamp;
  readonly keySentTo: ReadonlyArray<KeySent>;
  readonly credentialsSent?: CredentialsSent;
  readonly telemetryProviderId?: undefined;
  readonly markerValue?: undefined;
  readonly extraConfigReset?: undefined;
}

type Recorded = TelemetryProviderAttributes | TelemetryProviderAttempt;

export type TelemetryProvider = Resource<
  "Dokploy.TelemetryProvider",
  TelemetryProviderProps,
  TelemetryProviderAttributes,
  never,
  Providers
>;

/**
 * Where Dokploy's telemetry agent ships logs or metrics: Loki, Datadog,
 * Better Stack, Elasticsearch, Splunk HEC, AWS CloudWatch, Prometheus
 * remote write, New Relic or InfluxDB. The row ships nothing until
 * someone binds it to a server in the dashboard; this provider binds
 * nothing.
 *
 * Ownership is `extraConfig["alchemy.owner"]`, which holds a marker.
 * Existing telemetry providers cannot be adopted. Needs an owner's or an
 * admin's API key.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * yield* Dokploy.TelemetryProvider("Logs", {
 *   name: "logs",
 *   providerType: "loki",
 *   signals: ["logs"],
 *   endpoint: "https://loki.example.com",
 *   apiKey: Redacted.make(process.env.LOKI_TOKEN!),
 *   extraConfig: { username: "dokploy" },
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: an endpoint with a user name, a password
 * or a query, a Datadog `site` that is not a host name, or a secret that
 * is not `Redacted` or is Dokploy's mask `********`, makes it die with
 * `TelemetryProviderInvalidProps` before the plan can print it.
 */
export const TelemetryProvider = guardDeclaration(Resource<TelemetryProvider>(TYPE), (props) =>
  checkKnown(props),
);

/** A prop is invalid. Nothing was written, and the value is not repeated here. */
export class TelemetryProviderInvalidProps extends Data.TaggedError(
  "Dokploy.TelemetryProviderInvalidProps",
)<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy TelemetryProvider ${this.reason} Nothing was written.`;
  }
}

/** The props leave out fields the type needs for the declared signals. Nothing was written. */
export class TelemetryFieldsMissing extends Data.TaggedError("Dokploy.TelemetryFieldsMissing")<{
  readonly providerType: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `A Dokploy ${this.providerType} telemetry provider needs ${this.fields.join(", ")} for the declared signals. Nothing was written.`;
  }
}

/**
 * The props or the target ask for something this provider does not do:
 * adopt an existing telemetry provider, write to Dokploy Cloud, or write
 * with a member's API key. Nothing was written.
 */
export class TelemetryProviderUnsupported extends Data.TaggedError(
  "Dokploy.TelemetryProviderUnsupported",
)<{
  readonly reason: "adoption" | "cloud" | "role";
}> {
  override get message() {
    switch (this.reason) {
      case "adoption":
        return "Adopting an existing Dokploy telemetry provider is not supported, so nothing was written. Remove telemetryProviderId to create a new one.";
      case "cloud":
        return "Dokploy Cloud is not supported for telemetry providers, so nothing was written.";
      case "role":
        return "A Dokploy telemetry provider needs an owner's or an admin's API key. Nothing was written.";
    }
  }
}

/**
 * The declared destination differs from the one the credentials were last
 * sent to, with the same `apiKey` and `apiSecret`. Nothing was written.
 * Neither destination is named, since the endpoint is kept out of errors.
 */
export class TelemetryProviderCredentialAtNewUrl extends Data.TaggedError(
  "Dokploy.TelemetryProviderCredentialAtNewUrl",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy telemetry provider of ${this.fqn} moves to another endpoint origin, Datadog site or type with the same credentials, which would ship them to the new destination. Nothing was written. Declare the credentials for the new destination in the same change, or set reuseCredentialAtNewUrl: true.`;
  }
}

/** The row's `extraConfig` no longer holds this resource's marker or token. Nothing was changed. */
export class TelemetryProviderOwnershipChanged extends Data.TaggedError(
  "Dokploy.TelemetryProviderOwnershipChanged",
)<{
  readonly telemetryProviderId: string;
}> {
  override get message() {
    return `Dokploy telemetry provider ${this.telemetryProviderId} is not shown to be this resource's: its extraConfig no longer holds this resource's ${OWNER_KEY} marker. Nothing was changed. Check it in the dashboard.`;
  }
}

/** More than one telemetry provider holds this resource's create token, so none is claimed. */
export class TelemetryProviderOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.TelemetryProviderOwnershipAmbiguous",
)<{
  readonly telemetryProviderIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy telemetry providers hold this resource's create token: ${this.telemetryProviderIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The create's answer was lost and no telemetry provider holds its token.
 * The next deploy looks for the token again and creates only if none holds it.
 */
export class TelemetryProviderCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.TelemetryProviderCreateUnconfirmed",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy was sent the create of the telemetry provider of ${this.fqn}, but no telemetry provider holds its token. Deploy again: it looks for the token first and creates only if none holds it.`;
  }
}

/** Dokploy accepted the write, but a read right after it does not hold every declared field. */
export class TelemetryProviderWriteNotApplied extends Data.TaggedError(
  "Dokploy.TelemetryProviderWriteNotApplied",
)<{
  readonly telemetryProviderId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of telemetry provider ${this.telemetryProviderId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/** Dokploy answered the removal, but the telemetry provider is still there. */
export class TelemetryProviderDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.TelemetryProviderDeleteUnconfirmed",
)<{
  readonly telemetryProviderId: string;
}> {
  override get message() {
    return `Dokploy accepted the removal of telemetry provider ${this.telemetryProviderId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The telemetry provider would be created, or its settings cleared to drop
 * a key, where state cannot record that step first, as in drift repair:
 * a create whose answer is lost could not be found again, and a cleared
 * row holds no marker. Nothing was written.
 */
export class TelemetryProviderRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.TelemetryProviderRepairNeedsDeploy",
)<{
  readonly fqn: string;
  readonly step: "create" | "reset";
}> {
  override get message() {
    return this.step === "create"
      ? `The Dokploy telemetry provider of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`
      : `The settings of the Dokploy telemetry provider of ${this.fqn} would be cleared to drop a key where state cannot record that first, as in drift repair, so nothing was written. Run a deploy, which drops it.`;
  }
}

/**
 * The telemetry provider is bound to an agent, on a server or the Dokploy
 * host, so the change would make Dokploy rewrite that agent over SSH, or
 * the removal would unbind it. Nothing was changed. `targets` are server
 * ids, and `dokploy-host` for the Dokploy host.
 */
export class TelemetryProviderInUse extends Data.TaggedError("Dokploy.TelemetryProviderInUse")<{
  readonly telemetryProviderId: string;
  readonly operation: "update" | "delete";
  readonly targets: ReadonlyArray<string>;
}> {
  override get message() {
    const what =
      this.operation === "update"
        ? "a change to what it ships would rewrite their agents"
        : "removing it would unbind it from them";
    return `Dokploy telemetry provider ${this.telemetryProviderId} is bound to ${this.targets.join(", ")}, and ${what}. Nothing was changed. Remove it from those targets in the dashboard first.`;
  }
}

/**
 * Dokploy applied the write or the removal but could not rewrite the agent
 * of a target bound to the provider. A later write that changes nothing
 * does not rewrite it again: re-apply the agent of each target in the
 * dashboard. `targets` are server ids, and `dokploy-host` for the
 * Dokploy host; empty when the removal already unbound them.
 */
export class TelemetryAgentsNotReapplied extends Data.TaggedError(
  "Dokploy.TelemetryAgentsNotReapplied",
)<{
  readonly telemetryProviderId: string;
  readonly targets: ReadonlyArray<string>;
}> {
  override get message() {
    const targets = this.targets.length === 0 ? "" : ` (${this.targets.join(", ")})`;
    return `Dokploy applied the change to telemetry provider ${this.telemetryProviderId} but could not rewrite the agent of a target bound to it${targets}. Re-apply each agent in the dashboard: a later deploy does not.`;
  }
}

/**
 * A write would send credentials, or send them to a destination, that
 * state does not record, where state cannot record that first, as in
 * drift repair. Nothing was written.
 */
export class TelemetryProviderKeyUnrecorded extends Data.TaggedError(
  "Dokploy.TelemetryProviderKeyUnrecorded",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The write of the Dokploy telemetry provider of ${this.fqn} would send credentials, or send them to a destination, that state does not record, where state cannot record that first, as in drift repair. Nothing was written. Run a deploy, which records it before the write.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class TelemetryProviderTypeChanged extends Data.TaggedError(
  "Dokploy.TelemetryProviderTypeChanged",
)<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("TelemetryProvider", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class TelemetryProviderRenameUnsupported extends Data.TaggedError(
  "Dokploy.TelemetryProviderRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("TelemetryProvider", this.fqn, this.formerFqns);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const invalid = (field: string, reason: string) =>
  new TelemetryProviderInvalidProps({ field, reason });

/** Fail unless `value` is an http or https URL with no user info and no query. */
const checkEndpoint = (value: unknown) => {
  if (!isText(value) || /\s/.test(value)) {
    return Effect.fail(invalid("endpoint", "must be a non-empty string with no whitespace."));
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return Effect.fail(invalid("endpoint", "must be an absolute http or https URL."));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Effect.fail(invalid("endpoint", "must be an absolute http or https URL."));
  }
  if (url.username !== "" || url.password !== "" || value.includes("@")) {
    return Effect.fail(
      invalid("endpoint", "must not carry user info: put credentials in apiKey and apiSecret."),
    );
  }
  // Any query name may hold a credential, so none is taken.
  if (url.search !== "" || value.includes("?")) {
    return Effect.fail(
      invalid(
        "endpoint",
        "must not carry a query: put credentials in apiKey and apiSecret, and settings in extraConfig.",
      ),
    );
  }
  return Effect.succeed(value);
};

/** A host name such as `datadoghq.eu`: dot-separated labels of letters, digits and hyphens. */
const HOST_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** What reads record for a Datadog `site` a write would refuse, saved in the dashboard. */
export const HIDDEN_SITE = "(hidden: not a host name)";

/** Fail unless the Datadog `site`, which picks where the key is sent, is a host name. */
const checkSite = (value: unknown) =>
  typeof value === "string" && HOST_NAME.test(value)
    ? Effect.succeed(value)
    : Effect.fail(
        invalid(
          "extraConfig.site",
          "must be a host name such as datadoghq.eu, with no scheme, user info, path or query.",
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
    ? Effect.fail(invalid(field, `must not be the mask ${MASK}.`))
    : Effect.succeed(value as Redacted.Redacted<string>);
};

/** The URL and secrets already known, checked as {@link checkProps} does. */
const checkKnown = Effect.fn(function* (props: unknown) {
  if (!isRecord(props)) return;
  const known = (value: unknown) => value !== undefined && isResolved(value);
  if (known(props.endpoint)) yield* checkEndpoint(props.endpoint);
  if (isRecord(props.extraConfig) && known(props.extraConfig.site)) {
    yield* checkSite(props.extraConfig.site);
  }
  for (const field of ["apiKey", "apiSecret"] as const) {
    if (known(props[field])) yield* checkSecret(field, props[field]);
  }
});

/** The props, checked and with their defaults. */
interface Desired {
  readonly name: string;
  readonly providerType: TelemetryType;
  readonly signals: ReadonlyArray<Signal>;
  readonly endpoint?: string;
  readonly apiKey?: Redacted.Redacted<string>;
  readonly apiSecret?: Redacted.Redacted<string>;
  readonly extraConfig: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly reuseCredentialAtNewUrl: boolean;
}

/** Signals in Dokploy's order, which is the order it stores them in. */
const sortSignals = (signals: ReadonlyArray<string>) =>
  (["logs", "metrics"] as const).filter((signal) => signals.includes(signal));

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: TelemetryProviderProps) {
  if (!isRecord(props)) return yield* invalid("props", "must be an object.");
  if ("telemetryProviderId" in props) {
    return yield* new TelemetryProviderUnsupported({ reason: "adoption" });
  }
  if (!isText(props.name)) return yield* invalid("name", "must be a non-empty string.");
  const providerType = props.providerType as unknown;
  if (typeof providerType !== "string" || !TELEMETRY_TYPES.includes(providerType as never)) {
    return yield* invalid("providerType", `must be one of ${TELEMETRY_TYPES.join(", ")}.`);
  }
  const info = TELEMETRY_TYPE_INFO[providerType as TelemetryType];
  const signals: unknown = props.signals;
  if (!Array.isArray(signals) || signals.length === 0) {
    return yield* invalid("signals", "must be a non-empty list.");
  }
  if (new Set(signals).size !== signals.length) {
    return yield* invalid("signals", "must not name a signal twice.");
  }
  if (!signals.every((signal) => info.signals.includes(signal))) {
    return yield* invalid(
      "signals",
      `must be among ${info.signals.join(", ")}, which a ${providerType} provider can send.`,
    );
  }
  const sorted = sortSignals(signals);
  for (const field of ["endpoint", "apiKey", "apiSecret"] as const) {
    if (props[field] !== undefined && info.credentials[field] === undefined) {
      return yield* invalid(field, `is not a field of a ${providerType} provider.`);
    }
  }
  if (props.endpoint !== undefined) yield* checkEndpoint(props.endpoint);
  for (const field of ["apiKey", "apiSecret"] as const) {
    if (props[field] !== undefined) yield* checkSecret(field, props[field]);
  }
  const extraConfig: unknown = props.extraConfig ?? {};
  if (!isRecord(extraConfig)) return yield* invalid("extraConfig", "must be an object.");
  for (const [key, value] of Object.entries(extraConfig)) {
    // The ownership marker's key is no setting of any type, so it is refused too.
    if (!Object.hasOwn(info.settings, key)) {
      return yield* invalid(
        `extraConfig.${key}`,
        `is not a setting a ${providerType} provider reads.`,
      );
    }
    if (!isText(value)) return yield* invalid(`extraConfig.${key}`, "must be a non-empty string.");
    if (key === "site") yield* checkSite(value);
  }
  for (const field of ["enabled", "reuseCredentialAtNewUrl"] as const) {
    if (props[field] !== undefined && typeof props[field] !== "boolean") {
      return yield* invalid(field, "must be a boolean.");
    }
  }
  const settings = extraConfig as Readonly<Record<string, string>>;
  const missing = [
    ...Object.entries(info.credentials)
      .filter(
        ([field, rule]) => isRequired(rule, sorted) && props[field as Credential] === undefined,
      )
      .map(([field]) => field),
    ...Object.entries(info.settings)
      .filter(([key, rule]) => isRequired(rule, sorted) && settings[key] === undefined)
      .map(([key]) => `extraConfig.${key}`),
  ];
  if (missing.length > 0)
    return yield* new TelemetryFieldsMissing({ providerType, fields: missing });
  if (
    providerType === "elasticsearch" &&
    settings.username !== undefined &&
    props.apiKey === undefined
  ) {
    return yield* new TelemetryFieldsMissing({ providerType, fields: ["apiKey"] });
  }
  if (providerType === "new_relic" && settings.region !== undefined) {
    if (!["us", "eu"].includes(settings.region.trim().toLowerCase())) {
      return yield* invalid("extraConfig.region", "must be us or eu.");
    }
  }
  if (
    providerType === "aws_cloudwatch" &&
    sorted.includes("metrics") &&
    settings.metricsNamespace?.trim().startsWith("AWS/") === true
  ) {
    return yield* invalid("extraConfig.metricsNamespace", "must not start with AWS/.");
  }
  return {
    name: props.name,
    providerType: providerType as TelemetryType,
    signals: sorted,
    ...(props.endpoint === undefined ? {} : { endpoint: props.endpoint }),
    ...(props.apiKey === undefined ? {} : { apiKey: props.apiKey }),
    ...(props.apiSecret === undefined ? {} : { apiSecret: props.apiSecret }),
    extraConfig: settings,
    enabled: props.enabled ?? true,
    reuseCredentialAtNewUrl: props.reuseCredentialAtNewUrl ?? false,
  } satisfies Desired;
});

/**
 * `recorded`, with the credentials an unconfirmed write may have stored when
 * a version that recorded only their digests wrote it: `keySentTo` then holds
 * more than the last confirmed write sent. It does not say for which type, so
 * the key counts for every one.
 */
const withCredentialsSent = (recorded: Recorded | undefined): Recorded | undefined => {
  if (recorded === undefined || recorded.credentialsSent !== undefined) return recorded;
  // Before an attempt, `keySentTo` tells only of the generations it replaces.
  if (recorded.attempt === undefined && recorded.telemetryProviderId === undefined) return recorded;
  const confirmed = "credentials" in recorded ? recorded.credentials : [];
  const stored = confirmed.includes("apiKey") ? 1 : 0;
  if ((recorded.keySentTo ?? []).length <= stored) return recorded;
  const own = "providerType" in recorded ? recorded.providerType : undefined;
  return {
    ...recorded,
    credentialsSent: Object.fromEntries(
      TelemetryApi.TELEMETRY_TYPES.map((type) => [
        type,
        [...new Set<Credential>([...(type === own ? confirmed : []), "apiKey"])],
      ]),
    ),
  };
};

/**
 * The credentials a row of type `live` may hold: those the unconfirmed
 * writes state records may have left there, or else those the last
 * confirmed write stored.
 */
const mayHold = (recorded: Recorded, live: string): ReadonlyArray<Credential> =>
  recorded.credentialsSent?.[live as TelemetryType] ??
  ("credentials" in recorded ? recorded.credentials : []);

/**
 * `earlier` with what a row of type `live` that holds `held` may hold once
 * `desired` is sent, recorded before that. A write whose answer was lost
 * may still land after later ones were sent, so nothing recorded is dropped
 * until a write is confirmed.
 */
const sendingCredentials = (
  earlier: CredentialsSent | undefined,
  live: string,
  held: ReadonlyArray<Credential>,
  desired: Desired,
): CredentialsSent => {
  const sent: CredentialsSent = { ...earlier, [live]: held };
  return {
    ...sent,
    [desired.providerType]: [
      ...new Set([...(sent[desired.providerType] ?? []), ...credentialsOf(desired)]),
    ],
  };
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** The credentials `desired` sends, in a fixed order. */
const credentialsOf = (desired: Desired): ReadonlyArray<Credential> =>
  (["endpoint", "apiKey", "apiSecret"] as const).filter((field) => desired[field] !== undefined);

/** The marker or token the row holds, if any. */
const ownerValue = (row: TelemetryRow) => row.extraConfig?.[OWNER_KEY];

/**
 * The row's settings its type reads, string values only, without the
 * marker. A `site` a write would refuse is hidden.
 */
const settingsOf = (row: TelemetryRow): Readonly<Record<string, string>> => {
  const info = TELEMETRY_TYPE_INFO[row.providerType as TelemetryType];
  if (info === undefined || row.extraConfig === null) return {};
  return Object.fromEntries(
    Object.keys(info.settings).flatMap((key) => {
      const value = row.extraConfig![key];
      if (typeof value !== "string") return [];
      return [[key, key === "site" && !HOST_NAME.test(value) ? HIDDEN_SITE : value] as const];
    }),
  );
};

const sameSettings = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};

const sameSignals = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((signal, index) => signal === b[index]);

/** The fields of `desired` the row does not hold, credentials aside. */
const unapplied = (row: TelemetryRow, desired: Desired, marker: string) => [
  ...(row.name === desired.name ? [] : ["name"]),
  ...(row.providerType === desired.providerType ? [] : ["providerType"]),
  ...(sameSignals(row.signals, desired.signals) ? [] : ["signals"]),
  ...(row.enabled === desired.enabled ? [] : ["enabled"]),
  ...(sameSettings(settingsOf(row), desired.extraConfig) && ownerValue(row) === marker
    ? []
    : ["extraConfig"]),
];

/** The fields a write sends: every one, credentials unwrapped only into the request. */
const fieldsOf = (desired: Desired, marker: string): TelemetryApi.TelemetryFields => ({
  ...desired,
  extraConfig: { ...desired.extraConfig, [OWNER_KEY]: marker },
});

/** The row, or `undefined` on a 404. Another organization's row fails, never reads as gone. */
const findRow = (telemetryProviderId: string) =>
  TelemetryApi.one(telemetryProviderId).pipe(
    Effect.catchTag("Dokploy.TelemetryProviderNotFound", () => Effect.undefined),
  );

/** The telemetry provider an interrupted create made: the one row that holds the token. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return undefined;
  const token = attemptText(recorded.attempt);
  const found = (yield* TelemetryApi.all()).filter((row) => ownerValue(row) === token);
  if (found.length > 1) {
    return yield* new TelemetryProviderOwnershipAmbiguous({
      telemetryProviderIds: found.map((row) => row.telemetryProviderId),
    });
  }
  return found[0];
});

/**
 * Whether the row's marker key is this resource's witness, as
 * {@link witnessed} tells. While a reset of the settings is recorded, a
 * row with no marker counts too.
 */
const markerWitnessed = (value: unknown, recorded: Recorded, expected: string) =>
  (recorded.extraConfigReset === true && value === undefined) ||
  witnessed(value, recorded, expected);

/** Whether the row exists, a 404 confirmed by the list of every telemetry provider. */
const rowExists = (recorded: TelemetryProviderAttributes) =>
  confirmedExists(
    "telemetry-provider",
    recorded.target,
    recorded.telemetryProviderId,
    Effect.map(findRow(recorded.telemetryProviderId), (row) => row !== undefined),
    Effect.map(TelemetryApi.all(), (rows) =>
      rows.some((row) => row.telemetryProviderId === recorded.telemetryProviderId),
    ),
  );

const gone = (telemetryProviderId: string) =>
  new ObjectGone({ object: "telemetry-provider", id: telemetryProviderId, replaceable: true });

/** The targets whose agent the provider is bound to: server ids, or `dokploy-host`. */
const boundTargets = (telemetryProviderId: string) =>
  Effect.map(TelemetryApi.serverStatus(), (targets) =>
    targets
      .filter((target) => target.telemetryProviderIds.includes(telemetryProviderId))
      .map((target) => target.serverId ?? "dokploy-host"),
  );

/** Fail unless the target is self-hosted and the API key is an owner's or an admin's. */
const admit = (stamp: TargetStamp) =>
  requireSelfHostedAdmin(stamp, (reason) => new TelemetryProviderUnsupported({ reason }));

/** Where a write of `desired` sends the credentials: the endpoint's origin, Datadog's site, or the type's service. */
const destinationOf = (desired: Desired) => {
  if (desired.endpoint !== undefined) return new URL(desired.endpoint).origin;
  if (desired.providerType === "datadog") {
    return `datadog site ${desired.extraConfig.site ?? "(default)"}`;
  }
  return desired.providerType;
};

/** Where a write of `desired` sends its credentials, and their digest; none without one. */
const keySent = (desired: Desired): KeySent | undefined => {
  if (desired.apiKey === undefined && desired.apiSecret === undefined) return undefined;
  const values = [desired.apiKey, desired.apiSecret].map((value) =>
    value === undefined ? null : Redacted.value(value),
  );
  return {
    destinationDigest: digest(destinationOf(desired)),
    keyDigest: digest(JSON.stringify(values)),
  };
};

/** `sent` with where a write of `desired` sends the credentials, recorded before it is sent. */
const sending = (sent: ReadonlyArray<KeySent> | undefined, desired: Desired) => {
  const next = keySent(desired);
  const others = (sent ?? []).filter(
    (entry) =>
      entry.destinationDigest !== next?.destinationDigest || entry.keyDigest !== next.keyDigest,
  );
  return next === undefined ? others : [...others, next];
};

/** Whether `sent` records a write of `desired`: its destination with its credentials, if any. */
const alreadySent = (sent: ReadonlyArray<KeySent> | undefined, desired: Desired) => {
  const next = keySent(desired);
  return (
    next === undefined ||
    (sent ?? []).some(
      (entry) =>
        entry.destinationDigest === next.destinationDigest && entry.keyDigest === next.keyDigest,
    )
  );
};

/**
 * Whether `sent` records a write of other credentials or to another
 * destination than `desired`'s, which Dokploy may hold since no later
 * write was confirmed.
 */
const unconfirmedWrite = (sent: ReadonlyArray<KeySent> | undefined, desired: Desired) => {
  const next = keySent(desired);
  return (sent ?? []).some(
    (entry) =>
      entry.destinationDigest !== next?.destinationDigest || entry.keyDigest !== next.keyDigest,
  );
};

/**
 * Fail before any write when the declared credentials may sit at another
 * destination than the declared one: Dokploy would ship the stored ones
 * there once the provider is bound.
 */
const refuseCredentialAtNewUrl = (
  fqn: string,
  sent: ReadonlyArray<KeySent> | undefined,
  desired: Desired,
) => {
  const next = keySent(desired);
  if (next === undefined || desired.reuseCredentialAtNewUrl) return Effect.void;
  const elsewhere = sent?.some(
    (entry) =>
      entry.keyDigest === next.keyDigest && entry.destinationDigest !== next.destinationDigest,
  );
  return elsewhere === true
    ? Effect.fail(new TelemetryProviderCredentialAtNewUrl({ fqn }))
    : Effect.void;
};

const sameSecret = (a: unknown, b: unknown) =>
  a === undefined || b === undefined
    ? a === b
    : Redacted.isRedacted(a) && Redacted.isRedacted(b) && Redacted.value(a) === Redacted.value(b);

/**
 * Bring the telemetry provider to the props: read it, check the witness,
 * refuse what Dokploy cannot write, write every field, credentials
 * included, and read it back. A setting key dropped from the props is
 * removed by clearing the settings first, recorded before it is sent.
 */
const converge = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly instanceId: string;
  readonly current: Recorded & { readonly telemetryProviderId: string };
  readonly desired: Desired;
  readonly owner: Owner;
  /** Where writes sent the credentials so far. */
  readonly sent: ReadonlyArray<KeySent> | undefined;
  /** Whether `apiKey` or `apiSecret` may differ from what Dokploy holds. */
  readonly secretsChanged: boolean;
}) {
  const { current, desired } = input;
  const { telemetryProviderId } = current;
  const target = yield* Target;
  const checkpoint = (attr: Recorded) =>
    checkpointAttributes(input.fqn, TYPE, input.instanceId, attr);
  const expected = workloadMarker(input.owner, "created", telemetryProviderId);
  const readLive = Effect.flatMap(findRow(telemetryProviderId), (row) =>
    row === undefined ? Effect.fail(gone(telemetryProviderId)) : Effect.succeed(row),
  );
  const live = yield* readLive;
  if (!markerWitnessed(ownerValue(live), current, expected)) {
    return yield* new TelemetryProviderOwnershipChanged({ telemetryProviderId });
  }
  const sameType = live.providerType === desired.providerType;
  const credentials = credentialsOf(desired);
  const before = "credentials" in current ? current.credentials : [];
  // Dokploy keeps a stored credential a write leaves out, and has no way
  // to clear one short of a type change.
  const held = mayHold(current, live.providerType);
  // A lost write of the declared type may still land before this one, which
  // then changes no type and clears nothing.
  const mayMeet = sameType ? held : (current.credentialsSent?.[desired.providerType] ?? []);
  const kept = mayMeet.filter((field) => !credentials.includes(field));
  if (kept.length > 0) {
    return yield* invalid(
      kept[0]!,
      "cannot be removed: Dokploy keeps the stored value when a write leaves it out. Declare it again, or replace the resource with a new logical id.",
    );
  }
  // Dokploy merges the settings key by key, so a dropped key needs a reset
  // first; a type change clears them by itself.
  const dropped = sameType
    ? Object.keys(settingsOf(live)).filter((key) => desired.extraConfig[key] === undefined)
    : [];
  const info = TELEMETRY_TYPE_INFO[desired.providerType];
  if (
    dropped.length > 0 &&
    Object.values(info.settings).some((rule) => isRequired(rule, desired.signals))
  ) {
    return yield* invalid(
      `extraConfig.${dropped[0]}`,
      `cannot be dropped from a ${desired.providerType} provider: removing a setting clears them all, and Dokploy refuses a write without its required ones. Remove it in the dashboard, or replace the resource with a new logical id.`,
    );
  }
  const endpointDigest = desired.endpoint === undefined ? undefined : digest(desired.endpoint);
  const recordedDigest = "credentials" in current ? current.endpointDigest : undefined;
  // A write Dokploy has not confirmed left the row's credentials unknown.
  const ships =
    input.secretsChanged ||
    current.credentialsSent !== undefined ||
    !sameType ||
    !sameSignals(live.signals, desired.signals) ||
    live.enabled !== desired.enabled ||
    !sameSettings(settingsOf(live), desired.extraConfig) ||
    ownerValue(live) !== expected ||
    endpointDigest !== recordedDigest ||
    before.length !== credentials.length;
  if (ships) {
    const targets = yield* boundTargets(telemetryProviderId);
    if (targets.length > 0) {
      return yield* new TelemetryProviderInUse({
        telemetryProviderId,
        operation: "update",
        targets,
      });
    }
  }
  const attributes: TelemetryProviderAttributes = {
    telemetryProviderId,
    name: desired.name,
    providerType: desired.providerType,
    signals: desired.signals,
    extraConfig: desired.extraConfig,
    enabled: desired.enabled,
    ...(endpointDigest === undefined ? {} : { endpointDigest }),
    credentials,
    target: current.target,
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
    keySentTo: sending([], desired),
  };
  /** Send a write; a bound agent Dokploy could not rewrite is reported once `written` is in state. */
  const write = Effect.fn(function* (
    fields: Parameters<typeof TelemetryApi.update>[1],
    written: Recorded,
  ) {
    const answer = yield* TelemetryApi.update(telemetryProviderId, fields).pipe(
      Effect.catchTag("Dokploy.TelemetryProviderNotFound", () =>
        Effect.fail(gone(telemetryProviderId)),
      ),
    );
    if (answer.agentsNotReapplied) {
      yield* checkpoint(written);
      return yield* new TelemetryAgentsNotReapplied({
        telemetryProviderId,
        targets: yield* boundTargets(telemetryProviderId),
      });
    }
  });
  yield* target.assertWritable;
  if (dropped.length > 0) {
    const reset = { ...current, extraConfigReset: true } as TelemetryProviderAttributes;
    // The cleared row holds no marker: only the recorded reset witnesses it.
    if (!(yield* checkpoint(reset))) {
      return yield* new TelemetryProviderRepairNeedsDeploy({ fqn: input.fqn, step: "reset" });
    }
    // Dokploy checks the required settings of the signals the row ends up
    // with, so a signal dropped in the same change goes with the reset.
    // The cleared row may ship the stored credentials to a default
    // destination, such as Datadog's site, so it stays disabled until the
    // full write.
    yield* write(
      sameSignals(live.signals, desired.signals)
        ? { extraConfig: null, enabled: false }
        : { extraConfig: null, enabled: false, signals: desired.signals },
      reset,
    );
  }
  const settled = dropped.length > 0 ? { ...current, extraConfigReset: true } : current;
  const adds = !sameType || credentials.some((field) => !held.includes(field));
  if (ships) {
    // Recorded once nothing here refuses the write, and before it is sent:
    // with the answer lost, only this says where the credentials may sit,
    // and which Dokploy may hold that a later declaration leaves out. Where
    // state cannot record it, as in drift repair, they go only where it
    // records they were sent.
    const saved = yield* checkpoint({
      ...settled,
      keySentTo: sending(input.sent, desired),
      ...(adds
        ? {
            credentialsSent: sendingCredentials(
              current.credentialsSent,
              live.providerType,
              held,
              desired,
            ),
          }
        : {}),
    } as Recorded);
    if (!saved && !alreadySent(input.sent, desired)) {
      return yield* new TelemetryProviderKeyUnrecorded({ fqn: input.fqn });
    }
  }
  // Dokploy's update is partial: a write that ships nothing new sends the
  // name alone, so it never restores a credential rotated in the dashboard.
  yield* write(ships ? fieldsOf(desired, expected) : { name: desired.name }, attributes).pipe(
    // A 400 is an answer: Dokploy refused, and stored nothing.
    Effect.tapErrorTag("Dokploy.RequestFailed", (error) =>
      ships && error.reason === "BadRequest" ? checkpoint(settled as Recorded) : Effect.void,
    ),
  );
  const fields = unapplied(yield* readLive, desired, expected);
  if (fields.length > 0) {
    return yield* new TelemetryProviderWriteNotApplied({ telemetryProviderId, fields });
  }
  return attributes;
});

const attributesOf = (
  row: TelemetryRow,
  recorded: Pick<TelemetryProviderAttributes, "target"> & Partial<TelemetryProviderAttributes>,
): TelemetryProviderAttributes => ({
  ...recorded,
  credentials: recorded.credentials ?? [],
  telemetryProviderId: row.telemetryProviderId,
  name: row.name,
  providerType: row.providerType as TelemetryType,
  signals: sortSignals(row.signals),
  extraConfig: settingsOf(row),
  enabled: row.enabled,
});

const checks = identityChecks(
  TYPE,
  TelemetryProviderRenameUnsupported,
  TelemetryProviderTypeChanged,
);

export const TelemetryProviderProvider = () =>
  Provider.succeed(TelemetryProvider, {
    stables: ["telemetryProviderId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* checks.declaration(fqn);
      // Checked before any plan returns, so it never prints a credential.
      // Props not resolved yet are checked at apply.
      const desired = isResolved(news)
        ? yield* checkProps(news as TelemetryProviderProps)
        : undefined;
      if (desired === undefined) yield* checkKnown(news);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (recorded.telemetryProviderId === undefined) return undefined;
      if (!(yield* rowExists(recorded))) return { action: "replace" } as const;
      if (desired === undefined || recorded.markerValue === undefined) return undefined;
      if (recorded.extraConfigReset === true) return { action: "update" } as const;
      const live = yield* findRow(recorded.telemetryProviderId);
      // Undefined leaves the engine to compare the props, Redacted values
      // included, so a changed credential is written without being read.
      return live === undefined || unapplied(live, desired, recorded.markerValue).length > 0
        ? ({ action: "update" } as const)
        : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* checks.declaration(fqn);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.telemetryProviderId === undefined) return output;
        if (!(yield* rowExists(recorded))) return undefined;
        // The live fields, so drift sees what changed in the dashboard; a
        // row no longer shown to be this resource's fails.
        const live = yield* findRow(recorded.telemetryProviderId);
        if (live === undefined) return undefined;
        const expected = workloadMarker(
          yield* currentOwner(fqn),
          "created",
          recorded.telemetryProviderId,
        );
        if (!markerWitnessed(ownerValue(live), recorded, expected)) {
          return yield* new TelemetryProviderOwnershipChanged({
            telemetryProviderId: recorded.telemetryProviderId,
          });
        }
        return attributesOf(live, recorded);
      }
      if (isRecord(olds) && "telemetryProviderId" in olds) {
        return yield* new TelemetryProviderUnsupported({ reason: "adoption" });
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here. A create is sent
      // only once its token is in state, so a row without attributes sent
      // nothing, and no row is claimed by its name.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as TelemetryProviderProps);
      }
      return undefined;
    }),

    /**
     * Every telemetry provider an Alchemy stack created on the target, from
     * any stack and stage: those whose `alchemy.owner` setting is a
     * `created` marker naming the row's own id. Refuses unless
     * `DOKPLOY_NUKE_ORIGIN` is the origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      return (yield* TelemetryApi.all()).flatMap((row) => {
        const value = ownerValue(row);
        const marker = typeof value === "string" ? decodeMarker(value) : undefined;
        if (marker?.origin !== "created" || marker.projectId !== row.telemetryProviderId) {
          return [];
        }
        return [{ ...attributesOf(row, { target: stamp }), markerValue: value as string }];
      });
    }),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, olds, output }) {
      yield* checks.declaration(fqn);
      const target = yield* Target;
      const recorded = withCredentialsSent(output as Recorded | undefined);
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      yield* admit(stamp);
      // Compared with where writes sent the credentials, never with the
      // props the engine wrote into the row. A replacement that recorded
      // nothing yet compares with the generations it replaces.
      const sent =
        recorded?.keySentTo ?? (yield* replacedKeySentTo<KeySent>(fqn, TYPE, instanceId));
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      // Recorded before anything can refuse, so a destroy that drains the
      // generations it replaces leaves a row that still holds their record.
      if (recorded === undefined && sent !== undefined) {
        yield* checkpoint({ target: stamp, keySentTo: sent });
      }
      yield* refuseCredentialAtNewUrl(fqn, sent, desired);
      const owner = yield* currentOwner(fqn);
      let current =
        recorded?.telemetryProviderId === undefined
          ? undefined
          : { ...recorded, telemetryProviderId: recorded.telemetryProviderId };
      let created = false;
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          current = attributesOf(found, recorded);
          yield* checkpoint(current);
          created = true;
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID();
        const attempt = { attempt: token, target: stamp };
        // An earlier create that sent this token may still insert its row.
        const earlier = recorded?.credentialsSent;
        const { providerType } = desired;
        const going: TelemetryProviderAttempt = {
          ...attempt,
          keySentTo: sending(sent, desired),
          credentialsSent: sendingCredentials(
            earlier,
            providerType,
            earlier?.[providerType] ?? [],
            desired,
          ),
        };
        yield* target.assertWritable;
        if (!(yield* checkpoint(going))) {
          return yield* new TelemetryProviderRepairNeedsDeploy({ fqn, step: "create" });
        }
        // Disabled until the full write, so nothing bound to it ships yet.
        const answer = yield* Effect.result(
          TelemetryApi.create({
            ...fieldsOf(desired, attemptText(token)),
            enabled: false,
          }),
        );
        const failure = Result.isFailure(answer) ? answer.failure : undefined;
        // A 400 is an answer: Dokploy refused, and inserted nothing.
        const refused =
          failure?._tag === "Dokploy.RequestFailed" && failure.reason === "BadRequest"
            ? failure
            : undefined;
        const unconfirmed: TelemetryProviderAttempt =
          refused === undefined
            ? going
            : {
                ...attempt,
                keySentTo: sent ?? [],
                credentialsSent: earlier ?? {},
              };
        if (refused !== undefined) yield* checkpoint(unconfirmed);
        const made = Result.isSuccess(answer) ? answer.success : yield* findAttempt(unconfirmed);
        if (made === undefined) {
          return yield* refused ?? new TelemetryProviderCreateUnconfirmed({ fqn });
        }
        if (ownerValue(made) !== attemptText(token)) {
          return yield* new TelemetryProviderOwnershipChanged({
            telemetryProviderId: made.telemetryProviderId,
          });
        }
        // Recorded before the marker replaces the token the row is found by.
        // A row found by its token may be the one an earlier create sent.
        current = attributesOf(
          made,
          Result.isSuccess(answer)
            ? { ...going, credentialsSent: { [providerType]: credentialsOf(desired) } }
            : unconfirmed,
        );
        yield* checkpoint(current);
        created = true;
      }
      // A credential write whose answer was lost may have landed, so the
      // declared credentials are sent again, never the name alone. The last
      // props may be ones that were refused, so they count only for a row
      // whose state does not record what was sent.
      const secretsChanged =
        created ||
        olds === undefined ||
        unconfirmedWrite(sent, desired) ||
        (recorded?.keySentTo === undefined
          ? !sameSecret(olds.apiKey, news.apiKey) || !sameSecret(olds.apiSecret, news.apiSecret)
          : !alreadySent(sent, desired));
      return yield* converge({
        fqn,
        instanceId,
        current,
        desired,
        owner,
        sent,
        secretsChanged,
      }).pipe(
        Effect.catchTag("Dokploy.ObjectGone", (error) => failGone(fqn, TYPE, instanceId, error)),
      );
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* checks.type(fqn);
      const target = yield* Target;
      const recorded = output as Recorded;
      // A key that sees only some servers would miss a binding on another,
      // which the removal would undo.
      yield* admit(yield* target.bind(recorded.target));
      const telemetryProviderId =
        recorded.telemetryProviderId ?? (yield* findAttempt(recorded))?.telemetryProviderId;
      if (telemetryProviderId === undefined) return;
      // A 404 after the target matched is absence; another organization's
      // row fails instead.
      const live = yield* findRow(telemetryProviderId);
      if (live === undefined) return;
      const value = ownerValue(live);
      const listed =
        recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
      const owned =
        force === true
          ? // Nuke passes what `list` saw: a created marker naming this id.
            listed?.origin === "created" &&
            listed.projectId === telemetryProviderId &&
            value === recorded.markerValue
          : markerWitnessed(
              value,
              recorded,
              workloadMarker(yield* currentOwner(fqn), "created", telemetryProviderId),
            );
      if (!owned) return yield* new TelemetryProviderOwnershipChanged({ telemetryProviderId });
      // Dokploy would unbind it and rewrite each agent over SSH.
      const targets = yield* boundTargets(telemetryProviderId);
      if (targets.length > 0) {
        return yield* new TelemetryProviderInUse({
          telemetryProviderId,
          operation: "delete",
          targets,
        });
      }
      yield* target.assertDeletable;
      const answer = yield* TelemetryApi.remove(telemetryProviderId).pipe(
        Effect.catchTag("Dokploy.TelemetryProviderNotFound", () => Effect.undefined),
      );
      if ((yield* findRow(telemetryProviderId)) !== undefined) {
        return yield* new TelemetryProviderDeleteUnconfirmed({ telemetryProviderId });
      }
      // Bound after the check above: the row is gone, and the next destroy
      // finds it so, but an agent still ships with it.
      if (answer?.agentsNotReapplied === true) {
        return yield* new TelemetryAgentsNotReapplied({ telemetryProviderId, targets: [] });
      }
    }),
  });
