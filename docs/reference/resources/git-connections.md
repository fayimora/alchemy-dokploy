# Git connections

A Git connection is a connection that Dokploy clones private repositories through. Four resources cover the connection types:

- [`Dokploy.GiteaConnection`](gitea-connection.md) manages a Gitea connection.
- [`Dokploy.GitLabConnection`](gitlab-connection.md) manages a GitLab connection.
- [`Dokploy.BitbucketConnection`](bitbucket-connection.md) manages a Bitbucket connection.
- [`Dokploy.GitHubConnection`](github-connection.md) only reads a GitHub connection.

This page gives the rules that the three managed types share. Each resource page gives the rules of its own type.

## Secrets

- `accessToken`, `secret`, and the Bitbucket credential must be `Redacted` non-empty strings. Otherwise the plan fails with `GitConnectionInvalidProps`.
- The secrets sit in state as given, so use a state store that encrypts them.
- No attribute, checkpoint, error, log line, or span holds a secret.
- The provider never reads a secret back from Dokploy. It therefore does not see a secret that was changed in the dashboard. The next deploy that writes the connection puts the declared secret back.

## URLs

`url`, `internalUrl`, and `redirectUri` must be `http` or `https` URLs without user info, query, or fragment.

Dokploy writes these URLs to its logs and into clone commands. The plan therefore refuses a URL that carries a credential before state records it. The error is `GitConnectionInvalidProps`, which names the field and never quotes the value.

The declaration also checks early:

- When another prop comes from a resource that is not deployed yet, the plan checks no prop of a new connection. The declaration therefore checks each URL and secret that is already known. It dies with the same error before the plan can print or record the value.
- The declaration does so also when the props are given as an Effect, when a field is a `Config`, and when the constructor is taken with `yield*`, as in `yield* Dokploy.GiteaConnection`.
- A `Config` is checked as the value that it resolves to.
- A URL that comes from a resource that is not deployed yet is known only during the deploy. Alchemy writes a new resource's props to state before the provider sees them. Pass such a URL only from a resource that you trust.

## Writes

A create runs these steps:

1. The provider records a random token in state.
2. It sends the create with the token as the connection's name.
3. It finds the new row by that token in `gitProvider.getAll`, and records the row's ids.
4. It sends a full write with every field, the secret, and the ownership marker as the name.
5. It reads the row. A field that the row does not hold fails with `GitConnectionWriteNotApplied`.

The dashboard shows the marker as the connection's name.

- Every deploy that changes the connection sends the full write, because the provider cannot read a secret to tell whether it changed.
- After an interrupted create, the provider finds the connection again only by that token, never by its name. It records the connection's ids before it writes the marker.
- Gitea answers a create with the new connection's id. The provider claims only the row with that id.
- Two rows that hold the token fail with `GitConnectionOwnershipAmbiguous`.
- A create that left no row fails with `GitConnectionCreateUnconfirmed`.

A create whose answer was lost can still land after a retry made the connection. The token stays in state. Every later deploy and destroy deletes a connection of the same type that is still named with the token, after the same in-use check as a destroy.

Drift repair does not make a connection that is gone from Dokploy again, because it cannot record the token first. It fails with `GitConnectionRepairNeedsDeploy`, and a deploy makes the connection again.

## Fields that only a replacement changes

Some fields change only through a replacement:

- GitLab's `url`, `internalUrl`, and `applicationId`.
- Bitbucket's kind of credential, and a removed `email` or `workspace`.

A destroy can fail, for example because an application uses the connection. Alchemy's state then holds the connection as being deleted, and the next deploy resumes the same connection and does not replace it.

- Before every write, the provider compares the connection with the declaration in those fields.
- A difference fails with `GitConnectionAuthorityChanged`, which names the fields. Nothing is written.
- The same failure happens when someone changes those fields in the dashboard.
- Deploy the connection with the values that it holds. Then change the values in a later deploy.

## Ownership

- A connection belongs to the API key's user and is not shared with the organization. A dashboard user can share it, and the provider leaves sharing unchanged.
- A row whose name is no longer this resource's marker fails with `GitConnectionOwnershipChanged`, and the provider does not change it.
- A row whose typed row now joins another connection fails the same way.

## What is refused

These cases fail with `GitConnectionUnsupported`, before any write:

- A `gitProviderId`, `giteaId`, `gitlabId`, or `bitbucketId` prop (reason `adoption`). You cannot adopt an existing connection.
- Dokploy Cloud (reason `cloud`).
- An API key whose user is neither the organization's owner nor an admin (reason `role`).

## Attributes

- `gitProviderId`.
- The typed id, which is `giteaId`, `gitlabId`, or `bitbucketId`. An application's source takes this id.
- The declared fields other than secrets.
- `target`, which is the Dokploy instance.
- `markerValue`.
- `attempt`, which is the create's token.

### Drift

- Drift detection reads the connection from Dokploy, so it reports a field that was changed in the dashboard. It reads no secret.
- Drift detection fails with `GitConnectionOwnershipChanged` when the name no longer holds the marker.
- A URL that was saved in the dashboard and that a write would refuse, such as one with a credential, shows as a fixed hidden text. That applies in drift, plans, and the nuke listing. The value itself never shows.
- The next deploy writes the declared URL back. The exceptions are GitLab's `url` and `internalUrl`, which fail with `GitConnectionAuthorityChanged`.

## Destroy

Dokploy deletes a connection that an application or Compose service uses, and leaves those services unable to deploy.

- Destroy therefore first reads every application and Compose service of the organization. It fails with `GitConnectionInUse`, which names their ids.
- Destroy does not see a service that a dashboard user points at the connection after that read.
- The row must still hold the marker. Before the marker was written, it must hold the create's token. Otherwise destroy fails with `GitConnectionOwnershipChanged` and deletes nothing.
- A connection that is still readable after `gitProvider.remove` fails with `GitConnectionDeleteUnconfirmed`.

## Nuke

For `alchemy unsafe nuke`, `list` returns every connection of its type that an Alchemy stack created on the target. It finds them by a `created` marker that names the connection's own id, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).
