### `Dokploy.TelemetryProvider`

Where Dokploy's telemetry agent ships logs or metrics. The row only stores the configuration: nothing ships until someone binds it to a server or the Dokploy host in the dashboard. The provider binds nothing and never calls a connection test, which would push data.

```ts
yield* Dokploy.TelemetryProvider("Logs", {
  name: "logs",
  providerType: "loki",
  signals: ["logs"],
  endpoint: "https://loki.example.com/loki/api/v1/push",
  apiKey: Redacted.make(token), // optional for Loki
  extraConfig: { username: "dokploy", tenantId: "team-a" },
  enabled: true, // default true
});
```

- **Types.** `providerType` is one of nine. `signals` lists what it ships, each one the type supports, and settings marked "with metrics" or "with logs" are read only for that signal:
  - `loki` (logs): `endpoint`, `apiKey?`, settings `username?`, `tenantId?`
  - `datadog` (logs, metrics): `apiKey`, setting `site?`
  - `betterstack` (logs, metrics): `endpoint`, `apiKey`
  - `elasticsearch` (logs, metrics): `endpoint`, `apiKey?` (required with a `username`), settings `username?`, `index?` with logs, `metricsIndex?` with metrics
  - `splunk_hec` (logs, metrics): `endpoint`, `apiKey`, settings `index?` and `sourcetype?` with logs, `metricsIndex` with metrics
  - `aws_cloudwatch` (logs, metrics): `apiKey` (the access key id) and `apiSecret`, settings `region`, `logGroup` and `logStream?` with logs, `metricsNamespace` with metrics (not starting with `AWS/`)
  - `prometheus_remote_write` (metrics): `endpoint`, `apiKey?`, settings `username?`, `tenantId?`
  - `new_relic` (metrics): `apiKey`, settings `accountId`, `region?` (`us` or `eu`)
  - `influxdb` (metrics): `endpoint`, `apiKey`, settings `org`, `bucket`

  A field the type needs for the declared signals that is left out fails with `TelemetryFieldsMissing`, before any request.
- **Endpoint.** `endpoint` must be an `http` or `https` URL with no user name or password and no query parameter that looks like a credential (a name containing `token`, `key`, `secret`, `pass`, `auth`, `sig`, `credential` or `session`). Put credentials in `apiKey` and `apiSecret`. Dokploy never returns it, so state keeps only its SHA-256 digest.
- **Secrets.** `apiKey` and `apiSecret` are `Redacted`, sent with every write and never read back. A change in the props writes the new value; a secret changed in the dashboard is not seen. Dokploy's mask `********` is refused. Dokploy keeps a stored credential that a write leaves out, so a credential once sent cannot be dropped from the props while the type stays the same (`TelemetryProviderInvalidProps`); a type change clears every credential. Every `Redacted` prop sits in state in plain text; use a state store approved for secrets. While some props wait on another resource, the declaration checks the endpoint and the secrets already known, a `Config` included, and dies with `TelemetryProviderInvalidProps` before the plan can print them.
- **Settings.** `extraConfig` takes only the settings the type reads; any other key is refused, `alchemy.owner` included, which holds the ownership marker. Dokploy merges settings key by key, so dropping one from the props clears the settings first and then writes them back with the marker. State records the reset before it is sent, and the next deploy finishes one that was interrupted. Dokploy checks the required settings on every write, so a type with required settings for the declared signals (`splunk_hec` with metrics, `aws_cloudwatch`, `new_relic`, `influxdb`) refuses to drop a key with `TelemetryProviderInvalidProps`: remove it in the dashboard, or replace the resource with a new logical id.
- **Writes.** A create sends every field with `enabled: false` and a random token in `extraConfig["alchemy.owner"]`, after the token is in state. Names repeat, so a create whose answer was lost is found by that token, never by name: two rows holding it fail with `TelemetryProviderOwnershipAmbiguous`, none with `TelemetryProviderCreateUnconfirmed`, and the next deploy looks for the same token before it creates again. Then a full write sends every field, credentials included, with the ownership marker in place of the token, and a read follows: a name, type, signal list, switch or setting the row does not hold fails with `TelemetryProviderWriteNotApplied`. Another `providerType` is written in place, with the same id. Drift detection reads the name, type, signals, `enabled` and the settings the type reads, so one changed in the dashboard shows as drift and the next deploy writes it back; other keys of the row are ignored. A row whose marker is no longer this resource's fails with `TelemetryProviderOwnershipChanged` and is not changed. Drift repair does not make a provider gone from Dokploy again: it fails with `TelemetryProviderRepairNeedsDeploy`, and a deploy makes it again.
- **Bound providers.** A provider bound in the dashboard makes Dokploy rewrite the agent of each bound target over SSH on any change to what it ships. So while it is bound, a change to its type, signals, `enabled`, endpoint, credentials or settings fails with `TelemetryProviderInUse` and writes nothing; a rename still goes through. If a binding lands between that check and the write and Dokploy cannot rewrite an agent, state records the write and the deploy fails with `TelemetryAgentsNotReapplied`, naming the bound targets. A later deploy that changes nothing does not rewrite the agent again, so re-apply it in the dashboard.
- **What is refused.** An existing telemetry provider cannot be adopted: a `telemetryProviderId` prop fails with `TelemetryProviderUnsupported` (reason `adoption`), as does Dokploy Cloud (`cloud`) and an API key that is not an owner's or an admin's (`role`). A prop of the wrong shape fails with `TelemetryProviderInvalidProps`, which names the field and never a value.
- **Attributes.** `telemetryProviderId`, `name`, `providerType`, `signals`, `extraConfig` (the settings, without the marker), `enabled`, `endpointDigest`, `credentials` (which of `endpoint`, `apiKey` and `apiSecret` the last write sent), `target` (the Dokploy instance), `markerValue`, `attempt` (the create's token) and `extraConfigReset` while a reset of the settings is unfinished.
- **Destroy.** The row must still hold the marker, or destroy fails with `TelemetryProviderOwnershipChanged` and removes nothing. A provider bound to a server or the Dokploy host fails with `TelemetryProviderInUse` and is not removed, since Dokploy would unbind it everywhere: remove it from those targets in the dashboard first. A removal still answered by the row fails with `TelemetryProviderDeleteUnconfirmed`. If a binding lands just before the removal and Dokploy cannot rewrite an agent, the row is gone and destroy fails with `TelemetryAgentsNotReapplied`; the next destroy finds it gone. A provider removed outside the stack counts as removed; a row Dokploy answers as another organization's fails instead.
- For `alchemy unsafe nuke`, `list` returns every telemetry provider an Alchemy stack created on the target, by the `created` marker naming its own id, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose.

Errors to add to the list: a telemetry provider has its own: `TelemetryProviderInvalidProps`, `TelemetryFieldsMissing`, `TelemetryProviderUnsupported`, `TelemetryProviderOwnershipAmbiguous`, `TelemetryProviderOwnershipChanged`, `TelemetryProviderCreateUnconfirmed`, `TelemetryProviderWriteNotApplied`, `TelemetryProviderDeleteUnconfirmed`, `TelemetryProviderRepairNeedsDeploy`, `TelemetryProviderInUse`, `TelemetryAgentsNotReapplied`, `TelemetryProviderRenameUnsupported` and `TelemetryProviderTypeChanged`.
