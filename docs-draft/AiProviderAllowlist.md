### `Dokploy.AiProviderAllowlist`

The organization's list of allowed AI provider URLs, edited in the dashboard. The provider only reads it.

```ts
const allowlist = Dokploy.AiProviderAllowlist.lookup({});
```

- `Dokploy.AiProviderAllowlist.lookup({})` reads the list of the API key's organization. Its attributes are `providers`, each with a `name` and an `apiUrl` in Dokploy's order, and `target`. A URL with user info, a query or a fragment shows as `(hidden: not an http or https URL without user info, query or fragment)`. An empty list allows every URL. Otherwise `Dokploy.AiProvider` accepts only a URL on the list, a trailing slash aside.
- The list cannot be declared as a managed resource: `Dokploy.AiProviderAllowlist("Name", ...)` fails with `AiProviderAllowlistUnsupported` before anything is written. Dokploy replaces the list whole on every write, with no check of what it held, so a write could drop an entry added in the dashboard a moment before.
- The list limits which URLs AI providers can be saved with. It does not limit where Dokploy sends requests, so it is not egress control.

Errors: `AiProviderAllowlistUnsupported`.
