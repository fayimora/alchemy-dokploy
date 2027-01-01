# `Dokploy.VaultProvider`

A connection to a secret store that Dokploy reads when it deploys.

Env text in an assigned project or environment refers to a secret as `${{vault.<name>.<ref>}}`. Dokploy resolves the reference at each deploy.

The provider never calls Dokploy's connection test or secret listing, because both reach the store itself.

On this page, "the provider" is the Alchemy provider and "the vault provider" is the row in Dokploy.

```ts
const project = yield* Dokploy.Project("App", { name: "app" });
const vault = yield* Dokploy.VaultProvider("Vault", {
  name: "team-vault",
  config: {
    providerType: "hashicorp",
    url: "https://vault.example.com",
    token: Redacted.make(token),
  },
  assignments: [{ projectId: project.projectId }],
});
// In an env of that project: DATABASE_URL=${{vault.team-vault.app/db:url}}
```

## Types

`config.providerType` is one of nine types, each with its own fields. A field with `?` is optional.

When you leave a field out, it takes Dokploy's default. The read after a write compares with the default applied.

| `config.providerType` | Secret field | Other fields |
|---|---|---|
| `hashicorp` | `token` | `url`, `namespace?`, `mount?` (default `secret`) |
| `infisical` | `clientSecret` | `siteUrl?` (default `https://app.infisical.com`), `clientId`, `projectId`, `environmentSlug`, `secretPath?` (default `/`) |
| `aws` | `secretAccessKey` | `region`, `accessKeyId`, `endpoint?` |
| `aws-parameter-store` | `secretAccessKey` | The fields of `aws`, and `parameterPath?`, which is empty or starts with `/` |
| `doppler` | `serviceToken` | `project?`, `config?` |
| `azure` | `clientSecret` | `vaultUri`, `tenantId`, `clientId` |
| `scaleway` | `secretKey` | `region?` (default `fr-par`), `projectId`, `apiUrl?` (default `https://api.scaleway.com`) |
| `phase` | `token` | `appId`, `env`, `path?` (default `/`), `apiUrl?` (default `https://api.phase.dev`) |
| `onepassword` | `serviceAccountToken` | `environmentId` |

For 1Password, `environmentId` is the id of a 1Password environment, not of a Dokploy environment. The `<ref>` in env text is the name of a variable in it. The type has no URL. The live tests do not read a secret from 1Password.

## Name

`name` is the handle that env text uses. It takes letters, digits, `-`, and `_`, at most 64 characters, and is unique in the organization.

A changed `name` replaces the vault provider:

1. The provider reads the organization's vault providers. A name that another one holds fails with `VaultProviderNameTaken`, which names the holder, and the provider sends no write.
2. The provider creates the new vault provider under the new name.
3. A reference scan reads the env that could still name the old name. While some env does, the deploy fails with `VaultProviderStillReferenced`, and the old vault provider stays.
4. The provider deletes the old vault provider.

References therefore block a rename as they block narrowing and deletion.

A name may come from another resource's output that changes in the same deploy. That name is not known when the deploy is planned, so the provider updates the vault provider and does not replace it.

- When the name then resolves to the name that state records, the update goes ahead.
- When it resolves to another name, the deploy fails with `VaultProviderNameChanged` before any write. The next deploy knows the name and replaces the vault provider.

## Assignments

`assignments` lists the projects whose deploys may use the vault provider. Each entry has a `projectId`, and may have `environmentIds?`. Without `environmentIds`, the entry covers every environment of the project.

The provider reads every project and environment before any write. A project or environment outside the organization fails with `VaultAssignmentRefused`. So does an environment outside its project.

## Secrets

- Secrets are `Redacted`. The provider sends them with every write and never reads them back.
- A change in the props writes the new value.
- The provider does not see a secret that was changed in the dashboard. The next deploy that writes puts the declared secret back.
- The provider refuses Dokploy's mask, `********`, as a secret, because Dokploy would keep the stored secret.
- AWS and AWS Parameter Store `accessKeyId`, and Infisical and Azure `clientId`, are plain props. Dokploy shows them in plain text to every owner and admin.
- Every `Redacted` prop sits in state in plain text, because the engine stores the props as they are. Use a state store approved for secrets.

## URLs

A config URL is `url`, `siteUrl`, `endpoint`, `vaultUri`, or `apiUrl`. It must be `http` or `https`, with no user info, query, or fragment, because state and plans keep it in plain text.

- While some props wait on another resource, the declaration checks the URLs and secrets that are already known, a `Config`'s value included. It dies with `VaultProviderInvalidProps` before the plan can print one.
- Dokploy accepts such a URL from the dashboard. Drift detection and repair then fail with `VaultProviderUnsafeUrl`, which names the field and never the value. A deploy writes the declared URL back.

## Where the credential goes

Dokploy asks for the secret again when a URL changes. The provider sends the secret with every write, so it checks the destination itself.

- A change that moves the URL to another origin fails with `VaultProviderCredentialReused`, at plan and at apply. So does a change of `providerType`.
- The change goes through when it also gives a new secret, or sets `reuseCredentialAtNewUrl: true`.
- A vault provider that resumes after a destroy that did not finish has no declared secret to compare with. The provider refuses such a change there even with a new secret.

## References

Dokploy deletes a vault provider, and narrows its assignments, without checking what refers to it. The next deploy that resolves a reference then fails.

The provider therefore scans for references before a delete, and before an update that drops a project or an environment. It reads the env of:

- Every project and environment that would lose the vault provider.
- Each service of those. For an application, that covers env, build args, build secrets, and the preview variants of each. The other services are Compose services, Postgres, MySQL, MariaDB, MongoDB, Redis, and libSQL.

These rules apply:

- A reference fails the change with `VaultProviderStillReferenced`. The error lists the kind and id of each row, and never its env.
- The scan needs an owner's or an admin's API key, and a vault provider is managed only with one. Another key fails with `VaultProviderUnsupported` (reason `role`).
- The scan costs one request per environment and per service that it reads, and one more per application of the organization, which shows whether it keeps saved rollback contexts.
- The provider does not see a reference that a dashboard user adds after the scan and before the write.

Saved rollback contexts can also block the change. No Dokploy read returns their env. A rollback redeploys the env of the environment that it was saved in, and the application may have left that environment since. When nothing else names the vault provider, any application of the organization that keeps saved rollback contexts fails the change with `VaultInventoryIncomplete`.

## Writes

A create runs these steps:

1. The provider records a token of the form `alchemy-attempt-<uuid>` in state.
2. It sends the config with the token as its `name` and no assignment, so nothing can resolve through the vault provider yet.
3. It sends a full write with the name, the whole config with its secret, and the assignments.
4. It reads the row. A field that the row does not hold fails with `VaultProviderWriteNotApplied`.

When the create's answer is lost:

- The provider finds the row by that token, never by name.
- When no row holds the token, the deploy fails with `VaultProviderCreateUnconfirmed`. The next deploy looks for the same token before it creates again.
- A lost create that lands after its retry leaves a second vault provider under the token, with no assignment. The next deploy, changed or not, deletes it and reads it gone, or fails with `VaultProviderDeleteUnconfirmed`.

These rules also apply:

- A row whose name is no longer the name that state records fails with `VaultProviderOwnershipChanged`, and the provider does not change it.
- A vault provider that resumes after a destroy that did not finish, declared with another name, fails with `VaultProviderNameChanged`. The provider does not change it.

## Drift

- Drift detection reads the settings and assignments. A value that was changed in the dashboard shows as drift, and the next deploy writes the declared value back.
- Drift repair does not make a vault provider that is gone from Dokploy again, because it cannot record the token first. It fails with `VaultProviderRepairNeedsDeploy`, and a deploy makes the vault provider again.

## What is refused

- A `vaultProviderId` prop fails with `VaultProviderUnsupported` (reason `adoption`). You cannot adopt an existing vault provider.
- Dokploy Cloud fails with `VaultProviderUnsupported` (reason `cloud`).
- A prop of the wrong shape, an unknown field, or a missing field fails with `VaultProviderInvalidProps`, which names the field and never a value.

## Name clashes

Dokploy answers a write that takes a name already used in the organization with a 500. The message of that 500 quotes the query, secrets included.

- The provider checks the name first.
- If a dashboard user takes the name between the check and the write, the error is `Dokploy.RequestFailed` with none of Dokploy's text. Nothing below `Info` is logged.

## Attributes

| Attribute | Value |
|---|---|
| `vaultProviderId` | The vault provider's id. |
| `name` | The name. |
| `config` | The type, identifiers, and settings with defaults filled in, never a secret. |
| `assignments` | The assignments, sorted. |
| `target` | The Dokploy instance. |
| `attempt` | The create's token. |

## Destroy

- The row must still have the name that state records. Otherwise destroy fails with `VaultProviderOwnershipChanged` and removes nothing.
- The reference scan runs over every project first.
- A row that still answers after the removal fails with `VaultProviderDeleteUnconfirmed`.
- A vault provider that was removed outside the stack counts as removed.

A vault provider that goes between the plan and its write fails with `ObjectGone`. Deploy again, and the plan makes it again.

## Nuke

For `alchemy unsafe nuke`, `list` returns nothing. The name is the handle that env text uses, so the row has no place for an ownership marker. An account-wide scan cannot tell this provider's rows from anyone else's.
