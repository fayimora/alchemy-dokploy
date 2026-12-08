# `Dokploy.GitLabConnection`

A GitLab connection that Dokploy clones private repositories through. The [rules for all Git connections](git-connections.md) apply.

```ts
const gitlab = yield* Dokploy.GitLabConnection("GitLab", {
  url: "https://gitlab.example.com",
  internalUrl: "http://gitlab", // optional
  applicationId: "4f1c...", // the GitLab OAuth application
  secret: Redacted.make(process.env.GITLAB_APP_SECRET!),
  redirectUri: "https://dokploy.example.com/api/providers/gitlab/callback",
  groupName: "acme", // optional; lists only this group's repositories
});
```

## OAuth step

- A new connection holds no token. It works only after a person opens it in the dashboard and completes GitLab's OAuth step.
- After the OAuth step, Dokploy refreshes the tokens itself.
- The `configured` attribute says whether Dokploy holds both the access token and the refresh token, which it needs to clone.
- Every deploy reads `configured`. The deploy after the OAuth step writes `true` to state.

## Changes

- Changing `url`, `internalUrl`, or `applicationId` replaces the connection. Dokploy would otherwise send the tokens that it holds to the new host or application.
- The new connection needs the OAuth step again.
- A change of `secret`, `redirectUri`, or `groupName` is written in place.
- A resumed connection whose `url`, `internalUrl`, or `applicationId` differs from the declaration fails with `GitConnectionAuthorityChanged`. See [Fields that only a replacement changes](git-connections.md#fields-that-only-a-replacement-changes).

## Attributes

The typed id is `gitlabId`. An application's `gitlab` source takes it. See [Application sources](application-sources.md).
