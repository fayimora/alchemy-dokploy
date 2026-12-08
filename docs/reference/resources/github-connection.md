# `Dokploy.GitHubConnection`

A GitHub App connection, made in the dashboard. The provider only reads it.

```ts
const github = Dokploy.GitHubConnection.lookup({ githubId: "Abc123" });
```

## Lookup

`Dokploy.GitHubConnection.lookup({ githubId })` reads a GitHub App connection that was made in the dashboard.

The attributes are `gitProviderId`, `githubId`, `name`, `githubAppName`, `githubInstallationId`, `configured`, and `target`.

- `configured` says whether the app has its private key, app id, and installation id.
- None of the app's secrets reach the attributes.
- The lookup sees the connections that the API key's user owns, and the connections that are shared with the organization.

An application's `github` source takes `githubId`. See [Application sources](application-sources.md).

## Why GitHub connections are read only

Declaring `Dokploy.GitHubConnection("Name", ...)` fails with `GitConnectionUnsupported` (reason `create`). Dokploy makes GitHub connections only through the GitHub App flow.
