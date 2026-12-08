# `Dokploy.GiteaConnection`

A Gitea connection that Dokploy clones private repositories through. The [rules for all Git connections](git-connections.md) apply.

```ts
const gitea = yield* Dokploy.GiteaConnection("Gitea", {
  url: "https://git.example.com", // shown in links
  internalUrl: "http://gitea:3000", // optional; Dokploy clones and calls the API here
  accessToken: Redacted.make(process.env.GITEA_TOKEN!),
});
```

## Access token

- The connection holds only an access token, which Dokploy uses as given. Dokploy never refreshes it.
- The OAuth fields `clientId`, `clientSecret`, `refreshToken`, `expiresAt`, and `redirectUri` fail with `GitConnectionUnsupported` (reason `oauth`). With those fields, Dokploy would refresh the token and overwrite the declared token.

## Connection test

- Every deploy that writes the connection then calls `gitea.testConnection`. That call lists the token's repositories through the internal URL.
- A token that Gitea refuses, or a Gitea that Dokploy cannot reach, fails with `GitConnectionFailed`. The reason is `unauthorized`, `unreachable`, or `other`.
- After such a failure, the connection stays recorded. The next deploy writes and tests it again.

## Attributes

The typed id is `giteaId`. An application's `gitea` source takes it. See [Application sources](application-sources.md).
