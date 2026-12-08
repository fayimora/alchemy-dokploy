# `Dokploy.BitbucketConnection`

A Bitbucket connection. The [rules for all Git connections](git-connections.md) apply.

```ts
yield* Dokploy.BitbucketConnection("Bitbucket", {
  username: "deploy-bot",
  email: "deploy-bot@example.com", // required with an API token
  workspace: "acme", // optional
  auth: { apiToken: Redacted.make(process.env.BITBUCKET_TOKEN!) }, // or { appPassword }
});
```

## Credential

- Nothing checks the credential when the provider writes it.
- An API token needs `email`, because Dokploy refuses every repository listing without it. The plan fails with `GitConnectionInvalidProps` when `email` is missing.
- An app password works without `email`.

## Changes

- Dokploy keeps any field that an update leaves out. Switching between `apiToken` and `appPassword` therefore replaces the connection. So does removing `email` or `workspace`.
- Other changes are written in place.
- A resumed connection that differs from the declaration in those fields fails with `GitConnectionAuthorityChanged`. See [Fields that only a replacement changes](git-connections.md#fields-that-only-a-replacement-changes).

## No Bitbucket source yet

Applications and Compose services cannot use a Bitbucket source yet. Bitbucket puts the credential in the clone URL. Git keeps that URL in `.git/config`, where a Dockerfile build can copy it into an image.

## Attributes

The typed id is `bitbucketId`.
