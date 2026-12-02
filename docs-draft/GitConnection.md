### Git connections

`Dokploy.GiteaConnection`, `Dokploy.GitLabConnection` and `Dokploy.BitbucketConnection` manage the connections Dokploy clones private repositories through. `Dokploy.GitHubConnection` only reads one.

```ts
const gitea = yield* Dokploy.GiteaConnection("Gitea", {
  url: "https://git.example.com", // shown in links
  internalUrl: "http://gitea:3000", // optional; Dokploy clones and calls the API here
  accessToken: Redacted.make(process.env.GITEA_TOKEN!),
});

const gitlab = yield* Dokploy.GitLabConnection("GitLab", {
  url: "https://gitlab.example.com",
  internalUrl: "http://gitlab", // optional
  applicationId: "4f1c...", // the GitLab OAuth application
  secret: Redacted.make(process.env.GITLAB_APP_SECRET!),
  redirectUri: "https://dokploy.example.com/api/providers/gitlab/callback",
  groupName: "acme", // optional; lists only this group's repositories
});

yield* Dokploy.BitbucketConnection("Bitbucket", {
  username: "deploy-bot",
  email: "deploy-bot@example.com", // needed with an API token
  workspace: "acme", // optional
  auth: { apiToken: Redacted.make(process.env.BITBUCKET_TOKEN!) }, // or { appPassword }
});

const github = Dokploy.GitHubConnection.lookup({ githubId: "Abc123" });
```

- **Secrets.** `accessToken`, `secret` and the Bitbucket credential must be `Redacted` non-empty strings, or the plan fails with `GitConnectionInvalidProps`. They sit in state as given, so use a state store that encrypts them. No attribute, checkpoint, error, log line or span holds them, and the provider never reads them back from Dokploy. A secret changed in the dashboard is therefore not seen, and the next deploy that writes the connection puts the declared one back.
- **URLs.** `url`, `internalUrl` and `redirectUri` must be `http` or `https` URLs without user info, query or fragment. Dokploy writes these URLs to its logs and into clone commands, so the plan refuses one that carries a credential before it is recorded (`GitConnectionInvalidProps`, with the field named and the value never quoted).
- **Gitea.** The connection holds only an access token, used as given. Dokploy never refreshes it. The OAuth fields `clientId`, `clientSecret`, `refreshToken`, `expiresAt` and `redirectUri` fail with `GitConnectionUnsupported` (reason `oauth`), since with them Dokploy would refresh the token and overwrite the declared one. Every deploy that writes the connection then calls `gitea.testConnection`, which lists the token's repositories through the internal URL. A token Gitea refuses, or a Gitea Dokploy cannot reach, fails with `GitConnectionFailed` (reason `unauthorized`, `unreachable` or `other`). The connection stays recorded, and the next deploy writes and tests it again.
- **GitLab.** A new connection holds no token. It works only after a person opens it in the dashboard and completes GitLab's OAuth step, and Dokploy then refreshes the tokens itself. The `configured` attribute says whether that step had happened at the last deploy. Changing `url`, `internalUrl` or `applicationId` replaces the connection, because Dokploy would otherwise send the tokens it holds to the new host or application. The new connection needs the OAuth step again. A change of `secret`, `redirectUri` or `groupName` is written in place.
- **Bitbucket.** Nothing checks the credential when the provider writes it. Dokploy keeps any field an update leaves out, so switching between `apiToken` and `appPassword`, or removing `email` or `workspace`, replaces the connection. Other changes are written in place. Applications and Compose services cannot use a Bitbucket source yet: Bitbucket puts the credential in the clone URL, and Git keeps that URL in `.git/config`, where a Dockerfile build can copy it into an image.
- **GitHub.** `Dokploy.GitHubConnection.lookup({ githubId })` reads a GitHub App connection made in the dashboard. Its attributes are `gitProviderId`, `githubId`, `name`, `githubAppName`, `githubInstallationId`, `configured` (whether the app has its private key, app id and installation id) and `target`. None of the app's secrets reach them. The lookup sees connections the API key's user owns and those shared with the organization. Declaring `Dokploy.GitHubConnection("Name", ...)` fails with `GitConnectionUnsupported` (reason `create`), because Dokploy makes GitHub connections only through the GitHub App flow.
- **Writes.** A create sends a random token as the connection's name, after the token is in state. The provider then finds the new row by that token in `gitProvider.getAll`, records its ids, and sends a full write with every field, the secret and the ownership marker as the name. A read follows, and a field the row does not hold fails with `GitConnectionWriteNotApplied`. The dashboard shows the marker as the connection's name. Every deploy that changes the connection sends the full write, because a secret cannot be read to tell whether it changed. After an interrupted create, the provider finds the connection again only by that token, never by its name. Two rows holding it fail with `GitConnectionOwnershipAmbiguous`, and a create that left no row fails with `GitConnectionCreateUnconfirmed`. Drift repair does not make a connection gone from Dokploy again, since it cannot record the token first. It fails with `GitConnectionRepairNeedsDeploy`, and a deploy makes the connection again.
- **Ownership.** A connection belongs to the API key's user and is not shared with the organization. A dashboard user can share it, and the provider leaves sharing alone. A row whose name is no longer this resource's marker, or whose typed row now joins another connection, fails with `GitConnectionOwnershipChanged` and is not changed.
- **What is refused.** An existing connection cannot be adopted. A `gitProviderId`, `giteaId`, `gitlabId` or `bitbucketId` prop fails with `GitConnectionUnsupported` (reason `adoption`). So does Dokploy Cloud (`cloud`), and an API key whose user is neither the organization's owner nor an admin (`role`), before any write.
- **Attributes.** `gitProviderId`, the typed id (`giteaId`, `gitlabId` or `bitbucketId`, which an application's source takes), the declared fields other than secrets, `target` (the Dokploy instance), `markerValue` and, until the marker is written, `attempt`.
- **Destroy.** Dokploy deletes a connection that an application or Compose service uses and leaves those services unable to deploy. Destroy therefore reads every application and Compose service of the organization first, and fails with `GitConnectionInUse` naming their ids. A service a dashboard user points at the connection after that read is not seen. The row must still hold the marker, or before the marker was written the create's token, or destroy fails with `GitConnectionOwnershipChanged` and deletes nothing. A connection still readable after `gitProvider.remove` fails with `GitConnectionDeleteUnconfirmed`.
- For `alchemy unsafe nuke`, `list` returns every connection of its type that an Alchemy stack created on the target, by a `created` marker that names the connection's own id, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose.
