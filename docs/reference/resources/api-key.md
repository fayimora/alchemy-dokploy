# `Dokploy.ApiKey`

An API key of the Dokploy user that the provider acts as. The key acts in one organization that the user belongs to. Its `key` attribute is the secret, for another resource, stack, or service to use.

```ts
const ci = yield* Dokploy.ApiKey("CiKey", {
  organizationId: team.organizationId, // defaults to the provider's own organization
  prefix: "ci", // optional; the start of the key
  expiresInSeconds: 90 * 24 * 60 * 60, // optional; defaults to never
  rateLimit: { timeWindowMs: 60_000, max: 100 }, // optional; defaults to none
  access: { type: "readOnly" }, // optional; defaults to full access
});
// ci.key is Redacted. Hand it to the CI system's secret store.
```

## Props

- `organizationId` must name an organization that the provider's user is a member of. Otherwise the deploy fails with `ApiKeyOrganizationNotJoined` before any write. The key acts in that organization with that user's role.
- `prefix` is 1 to 32 letters, digits, `-`, or `_`.
- `expiresInSeconds` is a whole number from 86,400 (one day) to 31,536,000 (365 days), which is the range that Dokploy allows.
- `rateLimit` counts uses, and every tRPC call spends two. Its `timeWindowMs` and `max` are whole numbers from 1 to 2,147,483,647, the largest value that Dokploy stores.
- Without `rateLimit`, the key has no limit. The provider never uses Dokploy's own default, which allows 10 uses a day and so refuses the sixth call.
- `access` limits what the key may do. See [Access](#access).
- Each refusal fails with `ApiKeyInvalidProps`, which names the field, at plan time and before any write.

## Access

Without `access`, a key may do everything that its user may do. With `access`, it may do less. It never gets more rights than its user has.

| `access.type` | What the key may do |
|---|---|
| `readOnly` | Read what it reaches. Dokploy leaves secrets out of the answers. |
| `custom` | Act as an organization member with the `capabilities` that you turn on. A capability that you leave out is off. |
| `role` | Act with the custom role named in `role`. |

```ts
yield* Dokploy.ApiKey("DeployKey", {
  access: {
    type: "custom",
    capabilities: { canCreateServices: true },
    resources: {
      accessedProjects: [project.projectId],
      accessedEnvironments: [project.defaultEnvironmentId],
      accessedServices: [web.applicationId],
    },
  },
});
```

The capabilities are `canCreateProjects`, `canDeleteProjects`, `canCreateEnvironments`, `canDeleteEnvironments`, `canCreateServices`, `canDeleteServices`, `canAccessToDocker`, `canAccessToTraefikFiles`, `canAccessToSSHKeys`, and `canAccessToGitProviders`.

`resources` lists what the key reaches:

- If you leave `resources` out, the key reaches everything that its user reaches.
- Each list holds ids of its own kind. The id of a project does not include its environments or services, so list those too.
- A list that you leave out is empty. A key with `resources: {}` and `canCreateProjects: true` reaches only what it creates itself.
- Dokploy adds each project, environment, and service that a key creates to the key's lists. That does not count as a change.
- A list may grow only if the key can create that kind of resource. Any other list must stay as declared, or the next deploy replaces the key. With `canCreateProjects`, all three lists may grow, because a new project brings an environment and a duplicated one brings services. `canCreateEnvironments` and `canCreateServices` each let their own list grow. All lists of a `role` key may grow, and none of a `readOnly` key.

Rules and errors:

- `access` needs Dokploy v0.32.0 or later. An earlier release would ignore it and make a full-access key, so the provider fails with `DokployReleaseRequired` before it sends anything.
- A custom role needs a Dokploy enterprise license, and the provider's user must be an owner or admin of the organization. Otherwise the create fails with `ApiKeyRoleRefused`. A key stops working if the license ends or the role is deleted.
- A resource that does not exist or that the user cannot reach fails with `ApiKeyResourcesRefused`.
- Dokploy makes the key first and limits it afterwards. The provider therefore reads the key back before it keeps the secret. If the read does not show the declared access, the provider deletes the key and fails with `ApiKeyAccessNotApplied`. The secret does not reach state, logs, or errors.
- If the provider cannot delete such a key, the error names it. Delete it in the dashboard at once, because it may have full access. Deploy and destroy refuse while it exists.
- Under `RemovalPolicy.retain()`, a change of `access` fails with `ApiKeyUnsupported` (reason `retained`). The engine would keep the old key, which would go on working with its old access while no state records it. Deploy the change without `retain()`, then add `retain()` back. Changes of other props replace a retained key as before. If `access` uses an output that is not known at plan time, the provider compares it during the deploy, before it makes a key.

Do not run Alchemy with a restricted key. Dokploy does not let a restricted key read its own user, which the provider needs before every operation. The provider then fails with `ProviderKeyRestricted`.

## The secret

- Dokploy answers the key once, at create. No read returns it again.
- The provider decodes the key straight into a `Redacted` value, and records it in state with the key's id in the same step. A key with `access` is recorded only after the provider has checked its access.
- The key sits in state in plain text unless the state store encrypts it, so use a state store approved for secrets.
- No other attribute, error, log line, or span holds the key.

## Every change replaces the key

Dokploy cannot change a key. A change of any prop therefore makes a new key with a new secret. So does a key that was deleted outside the stack.

- The provider makes the new key first.
- Resources in the same stack that take `key` move to the new key in the same deploy. The provider deletes the old key only after they move.
- When one of those resources fails to update, both keys stay until a later deploy finishes.
- An expired key is not replaced by itself. Change a prop, or rotate the key.

A consumer outside the stack, such as another stack or a CI system, gets no such wait. Rotate its key with two declared keys:

1. Declare the second key and deploy.
2. Switch the consumer to the second key and check that it works.
3. Remove the first key's declaration and deploy again.

## Whose key it is

- A key belongs to the user that the provider acted as when the key was made. State records that user before the provider sends the create.
- Dokploy shows each user only its own keys.
- If the provider later acts as another user, even one in the same organization, it cannot read or delete the key. Every deploy, read, and destroy of the key then fails with `ApiKeyIssuerChanged`, which names the user. Use an API key of that user again.
- Withdrawing the user's API access in the dashboard (`canAccessToAPI`) does not stop keys that already exist.

## Writes

Before the create, state records the user, the organization, and a random name. The name has the form `alchemy-k-` followed by 22 hex digits. The create sends that name, and the key keeps it for its life.

### A lost create

The secret is unknown when the create's answer is lost, or when Dokploy answers with an error that does not prove that nothing was made. The deploy then fails with `ApiKeyCreateLost`. For a key without `access`, the error says that the name was not checked.

The provider never claims a key by its name, because a name does not prove which request made the key. It deletes a key by its name only in the run that lost the create, for a key declared with `access`:

- The provider looks at once for the random name that it just sent. If it finds exactly one key, it deletes the key and fails with `ApiKeyAccessNotApplied`. Deploy again.
- If it finds several keys, someone copied the name in the dashboard, and nothing shows which key the create made. The provider deletes none of them and fails with `ApiKeyCreateLost`, which names their ids.
- If it finds no key, Dokploy can still insert one later, and that key may have full access.
- After either of these two results, every later deploy fails with `ApiKeyCreateLost` and sends nothing, even if you remove `access`. The error names the keys that hold the name, if any.

To recover:

1. In the dashboard, open **Settings**, then **Profile**, then **API keys**.
2. Check that each key with that name is the key that the lost create made. Delete only those keys, and leave any key that you are not sure of.
3. For a key without `access`, deploy again. For a key with `access`, remove its declaration and deploy, which forgets the attempt. Then declare the key again.

A removal policy changes step 3 for a key with `access`:

- `RemovalPolicy.protect()`: Alchemy refuses to delete the resource, and dropping `protect()` does not help, because the deploy fails before state records the change. Check in the dashboard that no key holds the name. Then run `alchemy state rm <stack>/<stage>/<resource>`, with the path that `alchemy state ls -r <stack>/<stage>` lists. The command forgets only that resource and changes only state. The next deploy makes the key.
- `RemovalPolicy.retain()`: when you remove the declaration, Alchemy forgets the attempt without asking the provider, even while a key holds the name. Check in the dashboard first that no key holds it. No state records such a key afterwards, and it may have full access.

Without a removal policy, deploy and destroy both fail while a key holds the name. The error names the ids of those keys. Every create uses a new name.

Drift repair does not make a key that is gone from Dokploy again, because it cannot record the attempt first. It fails with `ApiKeyRepairNeedsDeploy`, and a deploy makes the key.

## What is refused

- An `apiKeyId` prop fails with `ApiKeyUnsupported` (reason `adoption`). You cannot adopt an existing key, because its secret cannot be read.
- Dokploy Cloud fails with `ApiKeyUnsupported` (reason `cloud`).
- A key whose name is no longer the name that it was made with fails with `ApiKeyIdentityChanged`, and the provider does not change it. Drift detection fails the same way.

## Attributes

| Attribute | Value |
|---|---|
| `apiKeyId` | The key's id. |
| `name` | The key's name. |
| `organizationId` | The organization that the key acts in. |
| `userId` | The user that the key belongs to. |
| `prefix` | The declared prefix. |
| `start` | The first characters, which the dashboard shows. |
| `expiresAt` | When the key expires. |
| `expiresInSeconds` | As declared. |
| `rateLimit` | As declared. |
| `access` | As declared, with every capability and list filled in. Absent for full access. If the key in Dokploy has another access, a refresh or drift detection shows that access here. |
| `key` | The secret, as a `Redacted` value. |
| `target` | The Dokploy instance and the provider's own organization. |

## Destroy

- A key that is already gone counts as deleted.
- Dokploy lets a key delete itself. Destroy therefore compares the key, in memory, with the key that the provider acts with. It fails with `ApiKeyIsCredential` when they are the same. Destroy such a key with another API key of the same user.
- A key that is still listed after the delete fails with `ApiKeyDeleteUnconfirmed`.

A deploy after a destroy that stopped resumes the key and does not replace it:

- When the key's props differ from the declared props, the deploy fails with `ApiKeyPropsChanged`, which names the fields, and changes nothing. Deploy the key with the props that it was made with, then change them in a later deploy.
- When the key is gone, the deploy fails with `ApiKeyGone` and makes nothing in its place. Every later deploy resumes the key the same way. Finish the destroy, or deploy once without the key's declaration, then declare the key again.

## Nuke

For `alchemy unsafe nuke`, `list` returns nothing. A key's name carries no marker that a scan could trust, so leak scans and nuke never find or delete keys.
