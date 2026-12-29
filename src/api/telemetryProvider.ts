import * as Retry from "@distilled.cloud/dokploy/Retry";
import * as DokployTelemetryProvider from "@distilled.cloud/dokploy/telemetry_provider";
import { Data, Effect, Redacted, Schema } from "effect";
import { RequestFailed } from "./errors.ts";
import { query, queryNarrowed, whenNotFound, type ErrorRule } from "./operation.ts";

// Telemetry providers of the caller's organization
// (`probes/fixtures/org-b/telemetry/`). No read returns the endpoint, the
// API key or the API secret; `extraConfig` is returned whole. Names repeat.
// An update or removal of a provider bound to a server rewrites that
// server's agent over SSH, 20 to 40 seconds per unreachable target, and
// reports a failure in `warning`, whose text quotes the SSH error: only its
// presence is kept. Those two calls give up after 120 seconds. Server
// bindings and connection tests get no function.

/** The nine provider types of Dokploy v0.31.4. */
export const TELEMETRY_TYPES = [
  "loki",
  "datadog",
  "betterstack",
  "elasticsearch",
  "splunk_hec",
  "aws_cloudwatch",
  "prometheus_remote_write",
  "new_relic",
  "influxdb",
] as const;
export type TelemetryType = (typeof TELEMETRY_TYPES)[number];

export type Signal = "logs" | "metrics";

/** A telemetry provider row, which never holds its credentials (`telemetryProvider.one.json`). */
export const TelemetryRow = Schema.Struct({
  telemetryProviderId: Schema.String,
  name: Schema.String,
  providerType: Schema.String,
  signals: Schema.Array(Schema.String),
  extraConfig: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  enabled: Schema.Boolean,
});
export type TelemetryRow = typeof TelemetryRow.Type;

// `extraConfig` holds any text someone typed in the dashboard, so the span of
// each call that answers rows ends without them.
const narrowed = <A>(decoded: A) => Effect.succeed(decoded);

/** A row as a write answers it, and whether a bound agent could not be rewritten. */
export interface Written {
  readonly row: TelemetryRow;
  /** Dokploy reported a `warning`; its text is not kept. */
  readonly agentsNotReapplied: boolean;
}

const WrittenWire = Schema.Struct({
  ...TelemetryRow.fields,
  warning: Schema.optional(Schema.Unknown),
});

const toWritten = ({ warning, ...row }: typeof WrittenWire.Type) =>
  Effect.succeed<Written>({
    row,
    agentsNotReapplied: warning !== undefined && warning !== null,
  });

/** A target of the organization that can run a telemetry agent: a server or the Dokploy host. */
export const AgentTarget = Schema.Struct({
  /** `null` for the Dokploy host. */
  serverId: Schema.NullOr(Schema.String),
  name: Schema.String,
  telemetryProviderIds: Schema.Array(Schema.String),
  status: Schema.String,
});
export type AgentTarget = typeof AgentTarget.Type;

/** No telemetry provider with this id exists. */
export class TelemetryProviderNotFound extends Data.TaggedError(
  "Dokploy.TelemetryProviderNotFound",
)<{
  readonly telemetryProviderId: string;
}> {
  override get message() {
    return `Dokploy has no telemetry provider ${this.telemetryProviderId}.`;
  }
}

/** The telemetry provider exists but belongs to another organization. */
export class TelemetryProviderOfAnotherOrganization extends Data.TaggedError(
  "Dokploy.TelemetryProviderOfAnotherOrganization",
)<{
  readonly telemetryProviderId: string;
}> {
  override get message() {
    return `Telemetry provider ${this.telemetryProviderId} belongs to another organization than the API key's.`;
  }
}

const missing = (telemetryProviderId: string) =>
  whenNotFound(
    /^Provider not found$/,
    () => new TelemetryProviderNotFound({ telemetryProviderId }),
  );

const foreign =
  (telemetryProviderId: string): ErrorRule<TelemetryProviderOfAnotherOrganization> =>
  (failure) =>
    failure._tag === "Unauthorized" &&
    /^You are not allowed to access this provider$/.test(failure.message)
      ? new TelemetryProviderOfAnotherOrganization({ telemetryProviderId })
      : undefined;

/** How long an update or a removal may take: Dokploy rewrites every bound agent first. */
export const AGENT_REWRITE_TIMEOUT = "120 seconds";

const withinAgentRewrite =
  (operation: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.timeoutOrElse({
        duration: AGENT_REWRITE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new RequestFailed({
              operation,
              reason: "Timeout",
              description: "no answer within 120 seconds; the write may have been applied",
            }),
          ),
      }),
    );

/** The fields of a telemetry write; the SDK unwraps credentials only into the request. */
export interface TelemetryFields {
  readonly name: string;
  readonly providerType: TelemetryType;
  readonly signals: ReadonlyArray<Signal>;
  readonly endpoint?: string;
  readonly apiKey?: Redacted.Redacted<string>;
  readonly apiSecret?: Redacted.Redacted<string>;
  readonly extraConfig?: Readonly<Record<string, string>>;
  readonly enabled: boolean;
}

const body = (fields: Partial<TelemetryFields>) => ({
  ...(fields.name === undefined ? {} : { name: fields.name }),
  ...(fields.providerType === undefined ? {} : { providerType: fields.providerType }),
  ...(fields.signals === undefined ? {} : { signals: [...fields.signals] }),
  ...(fields.endpoint === undefined ? {} : { endpoint: fields.endpoint }),
  ...(fields.apiKey === undefined ? {} : { apiKey: fields.apiKey }),
  ...(fields.apiSecret === undefined ? {} : { apiSecret: fields.apiSecret }),
  ...(fields.extraConfig === undefined ? {} : { extraConfig: { ...fields.extraConfig } }),
  ...(fields.enabled === undefined ? {} : { enabled: fields.enabled }),
});

/** Create a telemetry provider in the caller's organization. Answers the row. Sent once. */
export const create = (fields: TelemetryFields) =>
  DokployTelemetryProvider.createTelemetryProvider({
    ...body(fields),
    name: fields.name,
    providerType: fields.providerType,
    signals: [...fields.signals],
  }).pipe(Retry.none, queryNarrowed("telemetryProvider.create", TelemetryRow, narrowed));

/** Every telemetry provider of the caller's organization. */
export const all = () =>
  DokployTelemetryProvider.listTelemetryProviders({}).pipe(
    queryNarrowed("telemetryProvider.all", Schema.Array(TelemetryRow), narrowed),
  );

/** Read one telemetry provider. */
export const one = (telemetryProviderId: string) =>
  DokployTelemetryProvider.getTelemetryProvider({ telemetryProviderId }).pipe(
    queryNarrowed(
      "telemetryProvider.one",
      TelemetryRow,
      narrowed,
      missing(telemetryProviderId),
      foreign(telemetryProviderId),
    ),
  );

/**
 * Write the given fields; others are left alone. `extraConfig` is merged
 * key by key, and `null` clears it. A type change clears the credentials
 * and `extraConfig` first. Sent once, and given up after 120 seconds.
 */
export const update = (
  telemetryProviderId: string,
  fields: Omit<Partial<TelemetryFields>, "extraConfig"> & {
    readonly extraConfig?: Readonly<Record<string, string>> | null;
  },
) =>
  DokployTelemetryProvider.updateTelemetryProvider({
    telemetryProviderId,
    ...body({ ...fields, extraConfig: fields.extraConfig ?? undefined }),
    ...(fields.extraConfig === null ? { extraConfig: null } : {}),
  }).pipe(
    Retry.none,
    queryNarrowed(
      "telemetryProvider.update",
      WrittenWire,
      toWritten,
      missing(telemetryProviderId),
      foreign(telemetryProviderId),
    ),
    withinAgentRewrite("telemetryProvider.update"),
  );

/**
 * Delete a telemetry provider. Dokploy does not refuse a bound one: it
 * unbinds it everywhere and reports a failed agent rewrite. Sent once, and
 * given up after 120 seconds.
 */
export const remove = (telemetryProviderId: string) =>
  DokployTelemetryProvider.deleteTelemetryProvider({ telemetryProviderId }).pipe(
    Retry.none,
    queryNarrowed(
      "telemetryProvider.remove",
      WrittenWire,
      toWritten,
      missing(telemetryProviderId),
      foreign(telemetryProviderId),
    ),
    withinAgentRewrite("telemetryProvider.remove"),
  );

/** Every target of the organization that can run an agent, with the providers bound to it. */
export const serverStatus = () =>
  DokployTelemetryProvider.getTelemetryProviderServerStatus({}).pipe(
    query("telemetryProvider.serverStatus", Schema.Array(AgentTarget)),
  );
