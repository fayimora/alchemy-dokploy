# `Dokploy.SshKey`

An SSH key pair that Dokploy keeps for its organization. Applications and Compose services clone private Git repositories with it. You can supply a pair or request a generated one.

Dokploy v0.31.9 and v0.31.10 have a broken key generator. On those two releases the provider uses Node to generate an Ed25519 or 4096-bit RSA key in memory. It checks the pair before sending it to Dokploy. If generation fails, `SshKeyGenerationFailed` stops the create. On other supported releases, Dokploy generates the key.

```ts
const deployKey = yield* Dokploy.SshKey("DeployKey", {
  key: { generate: "ed25519" }, // default; or "rsa"
  name: "deploy-key", // defaults to a generated name
});
// deployKey.publicKey goes to the Git host as a read-only deploy key.

yield* Dokploy.SshKey("GivenKey", {
  key: { privateKey: yield* Config.Redacted("DEPLOY_KEY"), publicKey: "ssh-ed25519 AAAA... ci" },
});
```

## Props

### A given private key

`privateKey` must be a `Redacted` string in a format that Dokploy accepts:

- An unencrypted OpenSSH key (`BEGIN OPENSSH PRIVATE KEY`), Ed25519 or RSA.
- A PKCS#1 RSA PEM key (`BEGIN RSA PRIVATE KEY`).

The key must use LF line ends, with the header and the footer each on its own line.

### A given public key

`publicKey` must be one `ssh-ed25519` or `ssh-rsa` line that meets these conditions:

- It has at most 16,384 characters.
- It uses canonical base64.
- It has at most one line end, at the end, and no other line break. U+2028 and U+2029 count as line breaks.

### Refused keys

The provider refuses these keys:

- A private key longer than 16,384 characters, or an RSA key larger than 16384 bits. The provider refuses such a key before it decodes the key.
- A private key whose public key copies, RSA primes, RSA CRT exponents, padding, or check numbers are inconsistent. The provider reads every field of the private key.
- A pair whose public key is not the private key's.
- A pair where a signature that the private key makes does not verify with the public key.
- A key encrypted with a passphrase.
- A PKCS#8 key.
- An ECDSA key.
- A private key that is not `Redacted`.

Each refusal fails with `SshKeyInvalidProps`, which names the field, at plan time and before any write. The error never includes key material. A private key that is put in the wrong field therefore never reaches the printed plan.

### When the checks run

- The plan checks a key field that is already known, even while other props wait on another resource.
- The plan does not check a new key whose other props are not known yet. The declaration itself therefore dies with `SshKeyInvalidProps` on a private key that is not `Redacted`, or on a `publicKey` that is not a public key line. That outcome is a defect, not a failure.
- The rest of the pair check runs when the deploy reaches the key.
- The declaration runs the same checks when the props are given as an Effect, when a key field is a `Config`, and when the constructor is taken with `yield* Dokploy.SshKey`.
- A `Config` is checked as the value that it resolves to.

## Secrets in state

- A given private key sits in state as the `Redacted` prop that it is. It is plain text unless the state store encrypts it, so use a state store approved for secrets.
- A generated private key never reaches state, attributes, errors, logs, or spans. Dokploy is the only place that keeps it.
- The provider never calls `sshKey.one`, which answers the private key. It drops the private key from every other answer before it decodes the answer.

## Key material changes

Dokploy refuses new key material on an update. These changes therefore replace the key:

- Another generated type.
- Another given public key.
- A switch between generated and given.

A replacement runs in this order:

1. The provider makes the new key.
2. Services that the stack manages move to the new id in the same deploy.
3. The old key's delete checks what still uses the old key.

These rules also apply:

- The provider never generates a generated key again while its row exists.
- The provider never generates a key for a type that is not known at plan, such as a type that another changing resource outputs. That plan fails with `SshKeyInvalidProps` (field `key.generate`, or `key`). Declare the type as a literal.
- A given pair in another encoding of the same key keeps the key, because the key in the public key line names the pair.
- The public key line's comment is fixed at create. Dokploy cannot change it in place, so a new comment keeps the key. Dokploy and the `publicKey` attribute keep the first line.
- A `name` change is written in place.

## Writes

A create runs these steps:

1. The provider generates the pair, if you asked for a generated key.
2. It records a random token and the public key in state.
3. It sends the pair with the token in `description`.
4. It sends a write with the name, and the ownership marker in `description`.
5. It reads the row. A field that the row does not hold fails with `SshKeyWriteNotApplied`.

Through v0.31.10, Dokploy returns no id on create. Later releases return the row. On every release, the provider finds the key by its token and public key, never by its name.

- Two matches fail with `SshKeyOwnershipAmbiguous`.
- A create whose answer is lost, with no row that holds the token, fails with `SshKeyCreateUnconfirmed`. The next deploy looks for the token before it creates another key.

### Late duplicates

State keeps the token after the marker replaces it. A lost create can make a key after its retry made its own key.

- The next deploy, and destroy, delete a key that holds the token and the public key. They first run the same check of what uses the key.
- The provider leaves a key that holds the token with another public key.
- A retry of a generated key generates a new pair. State therefore also keeps the public keys that the last ten earlier attempts sent. The provider deletes a key that holds the token and one of those public keys in the same way.
- A key that an attempt older than those ten made late stays. Find it in the dashboard by the token in its `description`.

### Gone keys

- Drift repair does not make a key that is gone from Dokploy again. It fails with `SshKeyRepairNeedsDeploy`, and a deploy makes the key.
- A key that goes between the plan and its write fails with `ObjectGone`. Deploy again, and the plan makes the key again.

## What is refused

These cases fail with `SshKeyUnsupported`:

- An `sshKeyId` prop (reason `adoption`). You cannot adopt an existing key.
- Dokploy Cloud (reason `cloud`).
- A create or update with an API key that is not an owner's or an admin's (reason `role`). The delete reads what uses the key across the organization, and Dokploy shows a member only what the member was given.

These rows fail with `SshKeyOwnershipChanged`, and the provider does not change them. Drift detection fails the same way.

- A row whose `description` is no longer this resource's marker.
- A row that holds another public key than state records.

A name that was changed in the dashboard shows as drift, and drift repair writes the declared name back.

## Attributes

| Attribute | Value |
|---|---|
| `sshKeyId` | The key's id. |
| `name` | The key's name. |
| `publicKey` | The public key line. |
| `target` | The Dokploy instance. |
| `material` | `generated` or `given`. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token. |
| `earlierPublicKeys` | The public keys of earlier attempts with that token. |

No attribute holds a private key.

## Destroy

Dokploy can delete a key that an application, Compose service, or server still uses. The next clone can then fail. Starting with v0.31.7, Dokploy refuses deletion if a cloud server uses the key.

- Destroy first reads every application, Compose service, and server of the organization. It fails with `SshKeyInUse`, which names their ids by kind, while any of them uses the key.
- That read needs an owner's or an admin's API key. Another role fails with `ReferenceInventoryIncomplete`.
- Destroy does not see a dashboard user who points a service at the key between that read and the delete.
- The row must still hold the marker and the public key that state records. Before the marker was written, the row must hold the create's token.
- A key that is still listed after the delete fails with `SshKeyDeleteUnconfirmed`.
- Under `RemovalPolicy.retain()`, a replaced key stays in Dokploy, unmanaged. Services outside the stack may still use it.

A deploy after a destroy that stopped resumes the key and does not replace it. If the declared key is another generated type, another given pair, or a switch between generated and given, that deploy fails with `SshKeyMaterialChanged` and changes nothing. Deploy the key material that the key holds, then change it in a later deploy.

## Nuke

For `alchemy unsafe nuke`, `list` returns every key that an Alchemy stack created on the target. It finds them by their `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).

The key's own provider declares no `nuke.dependsOn`. Applications and Compose services must list `Dokploy.SshKey` in theirs, so that nuke deletes them first. Otherwise the key's delete fails with `SshKeyInUse` until they are gone.
