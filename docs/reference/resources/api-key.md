# `Dokploy.ApiKey`

An API key of the Dokploy user that the provider acts as. The key acts in one organization that the user belongs to. Its `key` attribute is the secret, for another resource, stack, or service to use.

```ts
const ci = yield* Dokploy.ApiKey("CiKey", {
  organizationId: team.organizationId, // defaults to the provider's own organization
  prefix: "ci", // optional; the start of the key
  expiresInSeconds: 90 * 24 * 60 * 60, // optional; defaults to never
  rateLimit: { timeWindowMs: 60_000, max: 100 }, // optional; defaults to none
});
// ci.key is Redacted. Hand it to the CI system's secret store.
```

## Props

- `organizationId` must name an organization that the provider's user is a member of. Otherwise the deploy fails with `ApiKeyOrganizationNotJoined` before any write. The key acts in that organization with that user's role.
- `prefix` is 1 to 32 letters, digits, `-`, or `_`.
- `expiresInSeconds` is a whole number from 86,400 (one day) to 31,536,000 (365 days), which is the range that Dokploy allows.
- `rateLimit` counts uses, and every tRPC call spends two. Its `timeWindowMs` and `max` are whole numbers from 1 to 2,147,483,647, the largest value that Dokploy stores.
- Without `rateLimit`, the key has no limit. The provider never uses Dokploy's own default, which allows 10 uses a day and so refuses the sixth call.
- Each refusal fails with `ApiKeyInvalidProps`, which names the field, at plan time and before any write.

## The secret

- Dokploy answers the key once, at create. No read returns it again.
- The provider decodes the key straight into a `Redacted` value, and records it in state with the key's id in the same step.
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

The secret is unknown when the create's answer is lost, or when Dokploy answers with an error that does not prove that nothing was made. The deploy then fails with `ApiKeyCreateLost`, which says that the name was not checked.

The provider never claims or deletes a key by its name, because a name does not prove which request made the key. To recover:

1. In the dashboard, open **Settings**, then **Profile**, then **API keys**.
2. Check that each key with that name is the key that the lost create made. Delete only those keys, and leave any key that you are not sure of.
3. Deploy again.

While a key holds the name, deploy and destroy both fail the same way, and name the key ids that hold it. Once no key holds the name, the next deploy makes a key under a new name.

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
