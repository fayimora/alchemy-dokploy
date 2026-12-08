# `Dokploy.AiProvider`

An AI provider of the organization. It holds the API URL, key, and model that Dokploy's AI features use.

Nothing in the resource calls the model. Dokploy contacts the model only when someone uses an AI feature.

On this page, "the provider" is the Alchemy provider and "the AI provider" is the row in Dokploy.

```ts
yield* Dokploy.AiProvider("Assistant", {
  apiUrl: "https://api.openai.com/v1",
  apiKey: yield* Config.Redacted("OPENAI_API_KEY"), // optional, default empty
  model: "gpt-4o-mini",
  enabled: true, // default true
  reuseCredentialAtNewUrl: false, // default false
});
```

## Props

- `apiUrl` must be an `http` or `https` URL with no user info, query, or fragment, because plans, state, and the dashboard all show it.
- `apiKey` must be a `Redacted` string.
- The provider refuses Dokploy's mask, `********`, as a key. Dokploy would read the mask as "keep the stored key".
- Each refusal fails with `AiProviderInvalidProps`, which names the field and never the value, at plan time and before any write.

The declaration also checks early:

- While some props wait on another resource, the declaration checks the URL and the key that are already known. It dies with `AiProviderInvalidProps` before the plan can print them.
- The declaration does so also when the props are given as an Effect, when a field is a `Config`, and when the constructor is taken with `yield* Dokploy.AiProvider`.
- A `Config` is checked as the value that it resolves to.

## Allowed URLs

When the organization's list of allowed AI providers is not empty, the declared URL must be on the list. A trailing slash makes no difference. Otherwise the deploy fails with `AiProviderUrlNotAllowed` before any write.

Read the list with [`Dokploy.AiProviderAllowlist.lookup({})`](ai-provider-allowlist.md), and edit it in the dashboard.

## The key at a new URL

A URL change alone never sends the key to another server.

- A change of `apiUrl` to another scheme, host, or port that keeps the same `apiKey` fails with `AiProviderCredentialAtNewUrl` and writes nothing.
- To move, declare the key for the new server in the same change, or set `reuseCredentialAtNewUrl: true`.
- A change of path on the same origin moves freely. So does an AI provider with an empty key.

The provider compares the declared URL with where writes sent the key. The attributes record that origin before each write. The provider does not compare with the props of the last deploy.

- A write whose answer was lost counts as sent, until a later write is confirmed.
- A deploy that resumes a stopped destroy compares with that AI provider's record.
- An AI provider that was removed outside the stack and made again compares with the record of the one that it replaces. The provider records that before anything can refuse. A destroy that stopped part way through therefore leaves that record in state.

Drift repair cannot record a write in state first. In drift repair, the key goes only to an origin that state records it was sent to. A new key or a new origin fails with `AiProviderKeyUnrecorded` and writes nothing, and a deploy writes it.

## Secrets

- The provider sends the key with every write and never reads it back. Dokploy masks the key in `ai.one` and leaves it out of `ai.getAll`.
- The provider does not see a key that was changed in the dashboard. The next deploy that writes, for any reason, puts the declared key back.
- The key sits in state in plain text, because the engine stores the props as they are. Use a state store approved for secrets.
- Attributes, errors, logs, and spans hold no key.

## Writes

A create runs these steps:

1. The provider records a random token in state.
2. It sends the AI provider disabled, with the token as its `name`.
3. It finds the row by that token in `ai.getAll`, because Dokploy answers a create with nothing.
4. It sends a full write with the ownership marker as `name`, the URL, the key, the model, and the switch.
5. It reads the row. A field that the row does not hold fails with `AiProviderWriteNotApplied`.

The dashboard shows the marker as the AI provider's name.

When the create goes wrong:

- Two rows that match the token fail with `AiProviderOwnershipAmbiguous`.
- A lost answer with no row that holds the token fails with `AiProviderCreateUnconfirmed`. The next deploy looks for the same token before it creates again.
- A create that Dokploy refused fails with Dokploy's refusal. An example is a create for a URL that Dokploy does not accept.
- A late duplicate of an interrupted create is disabled and still named with its token. The next deploy deletes it, and so does destroy.

Drift repair does not make an AI provider that is gone from Dokploy again, because it cannot record the token first. It fails with `AiProviderRepairNeedsDeploy`, and a deploy makes the AI provider again.

## Drift

- A URL, model, or switch that was changed in the dashboard shows as drift, and repair writes the declared value back.
- A URL that was saved in the dashboard may be one that a write would refuse. It shows as `(hidden: not an http or https URL without user info, query or fragment)`, never as itself.

## What is refused

- An `aiId` prop fails with `AiProviderUnsupported` (reason `adoption`). You cannot adopt an existing AI provider.
- Dokploy Cloud fails with `AiProviderUnsupported` (reason `cloud`).
- An API key that is not an owner's or an admin's fails with `AiProviderUnsupported` (reason `role`). Those roles hold Dokploy's `ai` permission on every instance.
- A row whose `name` is no longer this resource's marker fails with `AiProviderOwnershipChanged`, and the provider does not change it.

## Attributes

| Attribute | Value |
|---|---|
| `aiId` | The AI provider's id. |
| `apiUrl` | The API URL. |
| `model` | The model. |
| `enabled` | The switch. |
| `target` | The Dokploy instance and organization. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token. |
| `keySentTo` | Each origin that a write sent the key to, with the key's SHA-256 digest. |

No attribute holds the key.

## Destroy

- The row must still hold the marker. Otherwise destroy fails with `AiProviderOwnershipChanged` and removes nothing.
- An AI provider that is still listed after the delete fails with `AiProviderDeleteUnconfirmed`.
- An AI provider that was removed outside the stack counts as removed.

## Gone AI providers

- An AI provider that a read reports gone must also be missing from `ai.getAll`. Otherwise the deploy fails with `AbsenceNotConfirmed`.
- An AI provider that goes between the plan and its write fails with `ObjectGone`. Deploy again, and the plan makes it again.

## Nuke

For `alchemy unsafe nuke`, `list` returns every AI provider that an Alchemy stack created on the target. It finds them by their `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).
