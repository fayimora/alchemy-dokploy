# `Dokploy.AiProviderAllowlist`

The organization's list of allowed AI provider URLs. You edit the list in the dashboard, and the provider only reads it.

```ts
const allowlist = Dokploy.AiProviderAllowlist.lookup({});
```

## Lookup

`Dokploy.AiProviderAllowlist.lookup({})` reads the list of the API key's organization.

| Attribute | Value |
|---|---|
| `providers` | The entries in Dokploy's order, each with a `name` and an `apiUrl`. |
| `target` | The Dokploy instance and organization. |

A URL with user info, a query, or a fragment shows as `(hidden: not an http or https URL without user info, query or fragment)`.

## What the list does

- An empty list allows every URL.
- Otherwise [`Dokploy.AiProvider`](ai-provider.md#allowed-urls) accepts only a URL on the list. A trailing slash makes no difference.
- The list limits which URLs AI providers can be saved with. It does not limit where Dokploy sends requests, so it is not egress control.

## What is refused

You cannot declare the list as a managed resource. `Dokploy.AiProviderAllowlist("Name", ...)` fails with `AiProviderAllowlistUnsupported` before any write.

Dokploy replaces the whole list on every write and does not check what the list held. A write could therefore drop an entry that someone added in the dashboard a moment before.
