# `Dokploy.DnsProvider`

Credentials that Dokploy keeps for a DNS service. The dashboard uses them to manage records.

- The provider never makes a record, zone, or connection-test call, because each one reaches the DNS service itself.
- Records that were made through a DNS provider stay in the zone after the DNS provider is removed.
- The package has no record resource. For records in a stack, use an Alchemy provider for that DNS service directly.

On this page, "the provider" is the Alchemy provider and "the DNS provider" is the row in Dokploy.

```ts
yield* Dokploy.DnsProvider("Cloudflare", {
  config: {
    providerType: "cloudflare",
    apiToken: Redacted.make(token),
  },
});
```

## Types

`config.providerType` is one of five types, each with its own fields. A field with `?` is optional.

| `config.providerType` | Secret fields | Other fields |
|---|---|---|
| `cloudflare` | `apiToken` | None. |
| `route53` | `secretAccessKey` | `accessKeyId` |
| `porkbun` | `apiKey`, `secretApiKey` | None. |
| `infomaniak` | `apiToken` | None. |
| `ovh` | `applicationSecret`, `consumerKey` | `applicationKey`, `endpoint?`, `zone?` |

For `ovh`, `endpoint` is `ovh-eu`, `ovh-ca`, `ovh-us`, `kimsufi-eu`, `kimsufi-ca`, `soyoustart-eu`, or `soyoustart-ca`. The default is `ovh-eu`.

## Secrets

- Secrets are `Redacted`. The provider sends them with every write and never reads them back.
- A change in the props writes the new value.
- The provider does not see a secret that was changed in the dashboard. The next deploy that writes puts the declared secret back.
- The provider refuses Dokploy's mask, `********`, as a secret, because Dokploy would keep the stored secret.
- Every `Redacted` prop sits in state in plain text, because the engine stores the props as they are. Use a state store approved for secrets.

Some identifiers are plain props, and one is not:

- Route 53's `accessKeyId` and OVH's `applicationKey` are plain props. Dokploy shows them in plain text to every owner and admin.
- Porkbun's `apiKey` is a secret here, although Dokploy shows it the same way. Attributes therefore never hold it.

While some props wait on another resource, the declaration checks the secrets that are already known, a `Config`'s value included. It dies with `DnsProviderInvalidProps` before the plan can print a secret that is not `Redacted` or that is the mask.

## Writes

A create runs these steps:

1. The provider records a token of the form `alchemy-attempt-<uuid>` in state.
2. It sends the config with the token as its `name`.
3. It sends a full write with the ownership marker as `name` and the whole config, every secret included.
4. It reads the row. An identifier or setting that the row does not hold fails with `DnsProviderWriteNotApplied`.

The dashboard shows the marker as the DNS provider's name.

These rules also apply:

- Names are unique in an organization. The provider therefore finds a create whose answer was lost by that token, never by anything else.
- When no row holds the token, the deploy fails with `DnsProviderCreateUnconfirmed`. The next deploy looks for the same token before it creates again.
- The provider writes another `providerType` in place, with the same id.
- A row whose name is no longer this resource's marker fails with `DnsProviderOwnershipChanged`, and the provider does not change it.

## Drift

- Drift detection reads the identifiers and settings. A value that was changed in the dashboard shows as drift, and the next deploy writes the declared value back.
- Drift repair does not make a DNS provider that is gone from Dokploy again, because it cannot record the token first. It fails with `DnsProviderRepairNeedsDeploy`, and a deploy makes the DNS provider again.

## What is refused

These cases fail with `DnsProviderUnsupported`:

- A `dnsProviderId` prop (reason `adoption`). You cannot adopt an existing DNS provider.
- Dokploy Cloud (reason `cloud`).
- An API key that is not an owner's or an admin's (reason `role`). Destroy needs an owner's or an admin's key too.

A prop of the wrong shape, an unknown field, or a missing field fails with `DnsProviderInvalidProps`, which names the field and never a value.

## Name clashes

Dokploy answers a write that takes a name already used in the organization with a 500. The message of that 500 quotes the query, secrets included.

- The provider's names are a fresh token, then a marker that holds the row's own id. The provider therefore never sends a name that is already used.
- If a clash happened anyway, the error is `Dokploy.RequestFailed` with none of Dokploy's text. Nothing below `Info` is logged.

## Attributes

| Attribute | Value |
|---|---|
| `dnsProviderId` | The DNS provider's id. |
| `providerType` | The type. |
| `settings` | The identifiers and settings, never a secret. |
| `target` | The Dokploy instance. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token. |

## Destroy

- The row must still hold the marker. Otherwise destroy fails with `DnsProviderOwnershipChanged` and removes nothing.
- A row that still answers after the removal fails with `DnsProviderDeleteUnconfirmed`.
- A DNS provider that was removed outside the stack counts as removed.
- A row that Dokploy answers as another organization's fails, and never counts as removed.

## Nuke

For `alchemy unsafe nuke`, `list` returns every DNS provider that an Alchemy stack created on the target. It finds them by the marker that names the row's own id, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).
