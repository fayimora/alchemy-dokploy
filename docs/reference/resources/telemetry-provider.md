# `Dokploy.TelemetryProvider`

Where Dokploy's telemetry agent ships logs or metrics.

The row only stores the configuration. Nothing ships until someone binds the row to a server or the Dokploy host in the dashboard.

The provider binds nothing. It never calls a connection test, which would push data.

On this page, "the provider" is the Alchemy provider and "the telemetry provider" is the row in Dokploy.

```ts
yield* Dokploy.TelemetryProvider("Logs", {
  name: "logs",
  providerType: "loki",
  signals: ["logs"],
  endpoint: "https://loki.example.com/loki/api/v1/push",
  apiKey: Redacted.make(token), // optional for Loki
  extraConfig: { username: "dokploy", tenantId: "team-a" },
  enabled: true, // default true
  reuseCredentialAtNewUrl: false, // default false
});
```

## Types

`providerType` is one of nine types. `signals` lists what the telemetry provider ships, and each signal must be one that the type supports. A field with `?` is optional.

| `providerType` | Signals | Fields | Settings in `extraConfig` |
|---|---|---|---|
| `loki` | logs | `endpoint`, `apiKey?` | `username?`, `tenantId?` |
| `datadog` | logs, metrics | `apiKey` | `site?` |
| `betterstack` | logs, metrics | `endpoint`, `apiKey` | None. |
| `elasticsearch` | logs, metrics | `endpoint`, `apiKey?` (required with a `username`) | `username?`, `index?` with logs, `metricsIndex?` with metrics |
| `splunk_hec` | logs, metrics | `endpoint`, `apiKey` | `index?` and `sourcetype?` with logs, `metricsIndex` with metrics |
| `aws_cloudwatch` | logs, metrics | `apiKey` (the access key id), `apiSecret` | `region`, `logGroup` and `logStream?` with logs, `metricsNamespace` with metrics (not starting with `AWS/`) |
| `prometheus_remote_write` | metrics | `endpoint`, `apiKey?` | `username?`, `tenantId?` |
| `new_relic` | metrics | `apiKey` | `accountId`, `region?` (`us` or `eu`) |
| `influxdb` | metrics | `endpoint`, `apiKey` | `org`, `bucket` |

Dokploy reads a setting marked "with metrics" or "with logs" only for that signal.

When you leave out a field that the type needs for the declared signals, the deploy fails with `TelemetryFieldsMissing` before any request.

## Endpoint

- `endpoint` must be an `http` or `https` URL with no user name or password and no query at all.
- Put credentials in `apiKey` and `apiSecret`, and settings in `extraConfig`.
- Dokploy never returns the endpoint. The attributes keep only its SHA-256 digest. The prop sits in state as declared, like every prop.

Datadog's `site` setting picks where the key goes. It must be a host name such as `datadoghq.eu`, with no scheme, user info, path, or query. A `site` that was saved in the dashboard and is not a host name reads as `(hidden: not a host name)`, which shows as drift.

## Credentials at a new destination

Credentials go to one destination. That destination is the endpoint's origin (scheme, host, and port), Datadog's `site`, or the type's own service.

- A change of that destination that keeps the same `apiKey` and `apiSecret` fails with `TelemetryProviderCredentialAtNewUrl` before any write. Once the telemetry provider is bound, Dokploy would ship the stored credentials to the new destination.
- To move, declare new credentials in the same change, or set `reuseCredentialAtNewUrl: true`.
- The error names neither destination.

The check compares with the destinations that the `keySentTo` attribute records, never with the props.

- It counts every destination that a write sent the credentials to since the last write that Dokploy confirmed.
- A telemetry provider that is made again after it was removed outside the stack compares with the generation that it replaces. The provider records that before anything can refuse. A destroy that stopped part way through therefore leaves that record in state.

Drift repair cannot record a write in state first. In drift repair, credentials go only to a destination that state records they were sent to. New credentials or a new destination fail with `TelemetryProviderKeyUnrecorded` and write nothing, and a deploy writes them.

## Secrets

- `apiKey` and `apiSecret` are `Redacted`. The provider sends them with every write and never reads them back.
- A change in the props writes the new value.
- The provider does not see a secret that was changed in the dashboard.
- The provider refuses Dokploy's mask, `********`.
- Every `Redacted` prop sits in state in plain text. Use a state store approved for secrets.

Dokploy keeps a stored credential that a write leaves out.

- While the type stays the same, you cannot drop a credential from the props once it was sent. That fails with `TelemetryProviderInvalidProps`.
- If Dokploy's answer to a write was lost, a credential that the write sent counts as stored until a later write is confirmed. A declaration that leaves it out fails with the same error. To go on, declare the credential again.
- A type change clears every credential.

While some props wait on another resource, the declaration checks the endpoint and the secrets that are already known, a `Config`'s value included. It dies with `TelemetryProviderInvalidProps` before the plan can print them.

## Settings

`extraConfig` takes only the settings that the type reads. The provider refuses any other key. That includes `alchemy.owner`, which holds the ownership marker.

### Dropping a setting

Dokploy merges settings key by key. When you drop a setting from the props, the provider therefore runs a reset:

1. It records the reset in state.
2. It clears the settings and disables the telemetry provider. The cleared row could otherwise ship the stored credentials to a default destination, such as Datadog's default site.
3. It writes the settings back with the marker. This full write turns the telemetry provider back on.

These rules apply:

- The next deploy finishes a reset that was interrupted.
- A signal that you drop in the same change goes with the reset. Splunk can therefore go from logs and metrics to logs alone while it drops `metricsIndex`.
- Drift repair cannot record the reset first, so it clears nothing. It fails with `TelemetryProviderRepairNeedsDeploy` (step `reset`), and a deploy drops the key.

Dokploy checks the required settings on every write. Some types have required settings for the declared signals: `splunk_hec` with metrics, `aws_cloudwatch`, `new_relic`, and `influxdb`. For those types, dropping a key fails with `TelemetryProviderInvalidProps`. Remove the key in the dashboard, or replace the resource with a new logical id.

## Writes

A create runs these steps:

1. The provider records a random token in state.
2. It sends every field with `enabled: false` and the token in `extraConfig["alchemy.owner"]`.
3. It sends a full write with every field, credentials included, and the ownership marker in place of the token.
4. It reads the row. A name, type, signal list, switch, or setting that the row does not hold fails with `TelemetryProviderWriteNotApplied`.

Names repeat, so the provider finds a create whose answer was lost by that token, never by name.

- Two rows that hold the token fail with `TelemetryProviderOwnershipAmbiguous`.
- No row that holds the token fails with `TelemetryProviderCreateUnconfirmed`. The next deploy looks for the same token before it creates again.

These rules also apply:

- Later writes send every field too, unless they ship nothing new. See [Bound providers](#bound-providers).
- A read follows each write.
- The provider writes another `providerType` in place, with the same id.
- A row whose marker is no longer this resource's fails with `TelemetryProviderOwnershipChanged`, and the provider does not change it.

## Drift

- Drift detection reads the name, type, signals, `enabled`, and the settings that the type reads. A value that was changed in the dashboard shows as drift, and the next deploy writes the declared value back.
- Drift detection ignores other keys of the row.
- Drift repair does not make a telemetry provider that is gone from Dokploy again. It fails with `TelemetryProviderRepairNeedsDeploy` (step `create`), and a deploy makes the telemetry provider again.

## Bound providers

When a bound telemetry provider changes what it ships, Dokploy rewrites the agent of each bound target over SSH.

- While the telemetry provider is bound, a change to its type, signals, `enabled`, endpoint, credentials, or settings fails with `TelemetryProviderInUse` and writes nothing.
- A rename still goes through.
- A write that ships nothing new, such as a rename, sends the name alone. It therefore never puts back a credential that someone rotated in the dashboard.
- After a credential write whose answer was lost, Dokploy may hold either credential. The next write therefore sends every field, under the same check.

A binding can land between that check and the write. If Dokploy then cannot rewrite an agent, state records the write and the deploy fails with `TelemetryAgentsNotReapplied`, which names the bound targets. A later deploy that changes nothing does not rewrite the agent again, so re-apply it in the dashboard.

## What is refused

These cases fail with `TelemetryProviderUnsupported`:

- A `telemetryProviderId` prop (reason `adoption`). You cannot adopt an existing telemetry provider.
- Dokploy Cloud (reason `cloud`).
- An API key that is not an owner's or an admin's (reason `role`).

Destroy needs an owner's or an admin's key too. A key that is limited to some servers would not see a binding on the others, and Dokploy would undo that binding.

A prop of the wrong shape fails with `TelemetryProviderInvalidProps`, which names the field and never a value.

## Attributes

| Attribute | Value |
|---|---|
| `telemetryProviderId` | The telemetry provider's id. |
| `name` | The name. |
| `providerType` | The type. |
| `signals` | The signals. |
| `extraConfig` | The settings, without the marker. |
| `enabled` | The switch. |
| `endpointDigest` | The SHA-256 digest of the endpoint. |
| `credentials` | Which of `endpoint`, `apiKey`, and `apiSecret` the last write sent. |
| `keySentTo` | SHA-256 digests of each destination that the credentials were sent to, and of the credentials. |
| `credentialsSent` | Present after a write whose answer was lost: the names of the credentials that Dokploy may hold, by provider type. |
| `target` | The Dokploy instance. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token. |
| `extraConfigReset` | Present while a reset of the settings is unfinished. |

## Destroy

- The row must still hold the marker. Otherwise destroy fails with `TelemetryProviderOwnershipChanged` and removes nothing.
- A telemetry provider that is bound to a server or the Dokploy host fails with `TelemetryProviderInUse` and is not removed, because Dokploy would unbind it everywhere. Remove it from those targets in the dashboard first.
- A row that still answers after the removal fails with `TelemetryProviderDeleteUnconfirmed`.
- A binding can land just before the removal. If Dokploy then cannot rewrite an agent, the row is gone and destroy fails with `TelemetryAgentsNotReapplied`. The next destroy finds the row gone.
- A telemetry provider that was removed outside the stack counts as removed.
- A row that Dokploy answers as another organization's fails, and never counts as removed.

## Nuke

For `alchemy unsafe nuke`, `list` returns every telemetry provider that an Alchemy stack created on the target. It finds them by the `created` marker that names the row's own id, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).

The nuke's delete removes a row only under such a marker.
