import type { Signal, TelemetryType } from "../api/telemetryProvider.ts";

// The nine telemetry provider types of Dokploy v0.31.4
// (`services/logs-and-metrics/providers/*.ts`): the signals each can send
// and the fields its adapter reads. `endpoint`, `apiKey` and `apiSecret`
// are columns Dokploy encrypts and never returns; every other field is an
// `extraConfig` key, returned whole. Dokploy checks the required fields of
// the declared signals on every write, against the stored row merged with
// what was sent.

/** The fields Dokploy keeps in encrypted columns. */
export type Credential = "endpoint" | "apiKey" | "apiSecret";

export interface TelemetryField {
  readonly required: boolean;
  /** Read only when the provider sends this signal. */
  readonly signal?: Signal;
}

export interface TelemetryTypeInfo {
  readonly signals: ReadonlyArray<Signal>;
  readonly credentials: Readonly<Partial<Record<Credential, TelemetryField>>>;
  /** The `extraConfig` keys the adapter reads. */
  readonly settings: Readonly<Record<string, TelemetryField>>;
}

const required: TelemetryField = { required: true };
const optional: TelemetryField = { required: false };

export const TELEMETRY_TYPE_INFO: Readonly<Record<TelemetryType, TelemetryTypeInfo>> = {
  loki: {
    signals: ["logs"],
    credentials: { endpoint: required, apiKey: optional },
    settings: { username: optional, tenantId: optional },
  },
  datadog: {
    signals: ["logs", "metrics"],
    credentials: { apiKey: required },
    settings: { site: optional },
  },
  betterstack: {
    signals: ["logs", "metrics"],
    credentials: { endpoint: required, apiKey: required },
    settings: {},
  },
  elasticsearch: {
    signals: ["logs", "metrics"],
    credentials: { endpoint: required, apiKey: optional },
    settings: {
      username: optional,
      index: { required: false, signal: "logs" },
      metricsIndex: { required: false, signal: "metrics" },
    },
  },
  splunk_hec: {
    signals: ["logs", "metrics"],
    credentials: { endpoint: required, apiKey: required },
    settings: {
      index: { required: false, signal: "logs" },
      sourcetype: { required: false, signal: "logs" },
      metricsIndex: { required: true, signal: "metrics" },
    },
  },
  aws_cloudwatch: {
    signals: ["logs", "metrics"],
    credentials: { apiKey: required, apiSecret: required },
    settings: {
      region: required,
      logGroup: { required: true, signal: "logs" },
      logStream: { required: false, signal: "logs" },
      metricsNamespace: { required: true, signal: "metrics" },
    },
  },
  prometheus_remote_write: {
    signals: ["metrics"],
    credentials: { endpoint: required, apiKey: optional },
    settings: { username: optional, tenantId: optional },
  },
  new_relic: {
    signals: ["metrics"],
    credentials: { apiKey: required },
    settings: { accountId: required, region: optional },
  },
  influxdb: {
    signals: ["metrics"],
    credentials: { endpoint: required, apiKey: required },
    settings: { org: required, bucket: required },
  },
};

/** Whether the field is required for a provider sending `signals`. */
export const isRequired = (field: TelemetryField, signals: ReadonlyArray<Signal>) =>
  field.required && (field.signal === undefined || signals.includes(field.signal));
