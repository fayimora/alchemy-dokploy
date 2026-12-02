### `Dokploy.DnsProvider`

Credentials Dokploy keeps for a DNS service, which its dashboard uses to manage records. The provider never makes a record, zone or connection-test call, since each one reaches the DNS service itself. Records made through a DNS provider stay in the zone after it is removed. There is no record resource: a stack that wants records should use an Alchemy provider for that DNS service directly.

```ts
yield* Dokploy.DnsProvider("Cloudflare", {
  config: {
    providerType: "cloudflare",
    apiToken: Redacted.make(token),
  },
});
```

- **Types.** `config.providerType` is one of five, each with its own fields:
  - `cloudflare`: `apiToken` (secret)
  - `route53`: `accessKeyId`, `secretAccessKey` (secret)
  - `porkbun`: `apiKey` and `secretApiKey` (secrets)
  - `infomaniak`: `apiToken` (secret)
  - `ovh`: `endpoint?` (`ovh-eu`, `ovh-ca`, `ovh-us`, `kimsufi-eu`, `kimsufi-ca`, `soyoustart-eu` or `soyoustart-ca`, default `ovh-eu`), `applicationKey`, `applicationSecret` and `consumerKey` (secrets), `zone?`
- **Secrets.** Secrets are `Redacted`, sent with every write and never read back. A change in the props writes the new value. A secret changed in the dashboard is not seen, and the next deploy that writes puts the declared one back. Dokploy's mask `********` is refused as a secret, since Dokploy would keep the stored one. Route 53's `accessKeyId` and OVH's `applicationKey` are plain props: Dokploy shows them in plain text to every owner and admin. Porkbun's `apiKey` is a secret here although Dokploy shows it the same way, so attributes never hold it. Every `Redacted` prop sits in state in plain text, because the engine stores the props as they are; use a state store approved for secrets. While some props wait on another resource, the declaration checks the secrets already known, a `Config` included, and dies with `DnsProviderInvalidProps` before the plan can print one that is not `Redacted` or is the mask.
- **Writes.** A create sends the config with `alchemy-attempt-<uuid>` as its `name`, after that token is in state. Names are unique in an organization, so a create whose answer was lost is found by that token, never by anything else; when none holds it the deploy fails with `DnsProviderCreateUnconfirmed`, and the next deploy looks for the same token before it creates again. Then a full write sends the ownership marker as `name` and the whole config, every secret included, and a read follows: an identifier or setting the row does not hold fails with `DnsProviderWriteNotApplied`. The dashboard shows the marker as the provider's name. Another `providerType` is written in place, with the same id. Drift detection reads the identifiers and settings, so one changed in the dashboard shows as drift and the next deploy writes it back. A row whose name is no longer this resource's marker fails with `DnsProviderOwnershipChanged` and is not changed. Drift repair does not make a DNS provider gone from Dokploy again, since it cannot record the token first: it fails with `DnsProviderRepairNeedsDeploy`, and a deploy makes it again.
- **What is refused.** An existing DNS provider cannot be adopted: a `dnsProviderId` prop fails with `DnsProviderUnsupported` (reason `adoption`), as does Dokploy Cloud (`cloud`) and an API key that is not an owner's or an admin's (`role`). Destroy needs an owner's or an admin's key too. A prop of the wrong shape, an unknown field or a missing one fails with `DnsProviderInvalidProps`, which names the field and never a value.
- **Name clashes.** Dokploy answers a write that takes a name already used in the organization with a 500 whose message quotes the query, secrets included. The provider's names are a fresh token, then a marker holding the row's own id, so it never sends one; if it happened anyway, the error is `Dokploy.RequestFailed` with none of Dokploy's text, and nothing below `Info` is logged.
- **Attributes.** `dnsProviderId`, `providerType`, `settings` (the identifiers and settings, never a secret), `target` (the Dokploy instance), `markerValue` and `attempt` (the create's token).
- **Destroy.** The row must still hold the marker, or destroy fails with `DnsProviderOwnershipChanged` and removes nothing. A removal still answered by the row fails with `DnsProviderDeleteUnconfirmed`. A DNS provider removed outside the stack counts as removed. A row Dokploy answers as another organization's fails instead and is never counted as removed.
- For `alchemy unsafe nuke`, `list` returns every DNS provider an Alchemy stack created on the target, by the marker naming its own id, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose.

Errors to add to the list: a DNS provider has its own: `DnsProviderInvalidProps`, `DnsProviderUnsupported`, `DnsProviderOwnershipChanged`, `DnsProviderCreateUnconfirmed`, `DnsProviderWriteNotApplied`, `DnsProviderDeleteUnconfirmed`, `DnsProviderRepairNeedsDeploy`, `DnsProviderRenameUnsupported` and `DnsProviderTypeChanged`.
