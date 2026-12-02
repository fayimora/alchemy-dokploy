### `Dokploy.AiProvider`

An AI provider of the organization: the API URL, key and model that Dokploy's AI features use. Nothing in the provider calls the model. Dokploy contacts it only when someone uses an AI feature.

```ts
yield* Dokploy.AiProvider("Assistant", {
  apiUrl: "https://api.openai.com/v1",
  apiKey: yield* Config.Redacted("OPENAI_API_KEY"), // optional, default empty
  model: "gpt-4o-mini",
  enabled: true, // default true
  reuseCredentialAtNewUrl: false, // default false
});
```

- **Props.** `apiUrl` must be an `http` or `https` URL with no user info, query or fragment, because plans, state and the dashboard all show it. `apiKey` must be a `Redacted` string. Dokploy's mask, `********`, is refused as a key, because Dokploy would read it as "keep the stored key". Each refusal fails with `AiProviderInvalidProps`, which names the field and never the value, at plan time and before any write. While some props wait on another resource, the declaration checks the URL and the key already known and dies with `AiProviderInvalidProps` before the plan can print them. It does so also when the props are given as an Effect, a field as a `Config`, or the constructor is taken with `yield* Dokploy.AiProvider`. A `Config` is checked as the value it resolves to.
- **Allowed URLs.** When the organization's list of allowed AI providers is not empty, the declared URL must be on it, a trailing slash aside, or the deploy fails with `AiProviderUrlNotAllowed` before any write. Read the list with `Dokploy.AiProviderAllowlist.lookup({})` and edit it in the dashboard.
- **The key at a new URL.** A change of `apiUrl` to another scheme, host or port that keeps the same `apiKey` fails with `AiProviderCredentialAtNewUrl` and writes nothing, so a URL change alone never sends the key to another server. Declare the key for the new server in the same change, or set `reuseCredentialAtNewUrl: true`. A change of path on the same origin, and a provider with an empty key, move freely. A deploy that resumes a stopped destroy compares the URL with the props of the last deploy.
- **Secrets.** The key is sent with every write and never read back: Dokploy masks it in `ai.one` and leaves it out of `ai.getAll`. A key changed in the dashboard is not seen, and the next deploy that writes, for any reason, puts the declared one back. The key sits in state in plain text, because the engine stores the props as they are, so use a state store approved for secrets. Attributes, errors, logs and spans hold no key.
- **Writes.** A create sends the provider disabled, with a random token as its `name`, after the token is in state. Dokploy answers a create with nothing, so the row is found by that token in `ai.getAll`. Two matches fail with `AiProviderOwnershipAmbiguous`. A lost answer with no row holding the token fails with `AiProviderCreateUnconfirmed`, and the next deploy looks for the same token before it creates again. A create Dokploy refused, such as one for a URL it does not accept, fails with Dokploy's refusal. Then a full write sends the ownership marker as `name`, the URL, the key, the model and the switch. A read follows: a field the row does not hold fails with `AiProviderWriteNotApplied`. A late duplicate of an interrupted create, disabled and still named with its token, is deleted by the next deploy and by destroy. Drift repair does not make a provider gone from Dokploy again, since it cannot record the token first: it fails with `AiProviderRepairNeedsDeploy`, and a deploy makes it again. A URL, model or switch changed in the dashboard shows as drift, and repair writes the declared value back. A URL saved in the dashboard that a write would refuse shows as `(hidden: not an http or https URL without user info, query or fragment)`, never as itself. The dashboard shows the marker as the provider's name.
- **What is refused.** An existing provider cannot be adopted: an `aiId` prop fails with `AiProviderUnsupported` (reason `adoption`). Dokploy Cloud is refused (`cloud`), and so is an API key that is not an owner's or an admin's (`role`), the roles that hold Dokploy's `ai` permission on every instance. A row whose `name` is no longer this resource's marker fails with `AiProviderOwnershipChanged` and is not changed.
- **Attributes.** `aiId`, `apiUrl`, `model`, `enabled`, `target` (the Dokploy instance and organization), `markerValue` and `attempt` (the create's token). No key.
- **Destroy.** The row must still hold the marker, or destroy fails with `AiProviderOwnershipChanged` and removes nothing. A provider still listed after the delete fails with `AiProviderDeleteUnconfirmed`. A provider removed outside the stack counts as removed.
- A provider a read reports gone must also be missing from `ai.getAll`, or the deploy fails with `AbsenceNotConfirmed`. One gone between the plan and its write fails with `ObjectGone`; deploy again, and the plan makes it again.
- For `alchemy unsafe nuke`, `list` returns every provider an Alchemy stack created on the target, by its `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose.

Errors: `AiProviderInvalidProps`, `AiProviderUnsupported`, `AiProviderUrlNotAllowed`, `AiProviderCredentialAtNewUrl`, `AiProviderOwnershipAmbiguous`, `AiProviderOwnershipChanged`, `AiProviderCreateUnconfirmed`, `AiProviderWriteNotApplied`, `AiProviderDeleteUnconfirmed`, `AiProviderRepairNeedsDeploy`, `AiProviderRenameUnsupported` and `AiProviderTypeChanged`.

Limitations: the key sits in state with the other secrets the engine stores as props.
