import * as DokploySshKey from "@distilled.cloud/dokploy/ssh_key";
import { Data, Redacted, Schema } from "effect";
import { Ignored, mutation, query, whenBadRequest, whenKnown, whenNotFound } from "./operation.ts";

// `sshKey.one`, `sshKey.update` and `sshKey.remove` answer the row with its
// private key in plain text (`deps-a/ssh-key/sshKey.one.json`,
// `sshKey.update.name-only.json`, `sshKey.remove.in-use.json`). This module
// has no function for `sshKey.one`, and the other answers are decoded
// without the private key. `sshKey.all` leaves it out (`sshKey.all.json`).
// `sshKey.generate` answers a new pair; its private key is decoded straight
// into `Redacted`.

/** No SSH key with this id exists in the caller's organization. */
export class SshKeyNotFound extends Data.TaggedError("Dokploy.SshKeyNotFound")<{
  readonly sshKeyId: string;
}> {
  override get message() {
    return `Dokploy has no SSH key ${this.sshKeyId}.`;
  }
}

/**
 * Dokploy refused the key's fields before writing anything: a field
 * missing, or a public key that is neither `ssh-rsa` nor `ssh-ed25519`
 * (`sshKey.create.bad-public-key.json`).
 */
export class SshKeyInputRefused extends Data.TaggedError("Dokploy.SshKeyInputRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the SSH key's fields, so nothing was written.";
  }
}

// `sshKey.remove` answers a missing id with a 404
// (`sshKey.remove.not-found.json`).
const missing = (sshKeyId: string) =>
  whenNotFound(/^SSH Key not found$/, () => new SshKeyNotFound({ sshKeyId }));

/**
 * An SSH key row without its private key. Fixtures: `sshKey.all.json`,
 * `sshKey.update.name-only.json`, `sshKey.remove.in-use.json`.
 */
export const SshKeyRow = Schema.Struct({
  sshKeyId: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  publicKey: Schema.String,
});
export type SshKeyRow = typeof SshKeyRow.Type;

/** A pair `sshKey.generate` made and did not store (`sshKey.generate.ed25519.json`). */
export const GeneratedPair = Schema.Struct({
  privateKey: Schema.RedactedFromValue(Schema.String),
  publicKey: Schema.String,
});
export type GeneratedPair = typeof GeneratedPair.Type;

/**
 * Store a key pair. Dokploy requires `organizationId` but stores the
 * caller's organization. Through v0.31.10 the answer is empty
 * (`sshKey.create.with-organization.json`); v0.31.11 returns the row with
 * a blank private key. Discard either answer before tracing it and find the
 * row with {@link all}. Names are not unique. The private key is unwrapped
 * only into the request. Sent once, never retried.
 */
export const create = (input: {
  readonly name: string;
  readonly description: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly publicKey: string;
  readonly organizationId: string;
}) =>
  DokploySshKey.createSshKey(input).pipe(
    mutation(
      "sshKey.create",
      Ignored,
      whenBadRequest(/^Input validation failed$/, () => new SshKeyInputRefused()),
    ),
  );

/** Every SSH key of the caller's organization, newest first, without private keys. */
export const all = () =>
  DokploySshKey.listSshKeys({}).pipe(query("sshKey.all", Schema.Array(SshKeyRow)));

/**
 * Write a key's `name` and `description`, the only fields Dokploy changes;
 * key material is refused. Dokploy answers any failure, a missing id
 * included, with the same 400 (`sshKey.update.not-found.json`,
 * `sshKey.update.key-material.json`), so it never reads as absence. Sent once.
 */
export const update = (input: {
  readonly sshKeyId: string;
  readonly name: string;
  readonly description: string;
}) =>
  DokploySshKey.updateSshKey(input).pipe(
    mutation(
      "sshKey.update",
      SshKeyRow,
      whenKnown("BadRequest", /^Error updating this SSH key$/, "Dokploy did not update the key"),
    ),
  );

/**
 * Delete a key. From v0.31.7 Dokploy refuses deletion if a cloud server
 * uses it. Otherwise it clears the application's and Compose service's
 * `customGitSSHKeyId` and the server's `sshKeyId` (`sshKey.remove.in-use.json`).
 * Sent once.
 */
export const remove = (sshKeyId: string) =>
  DokploySshKey.deleteSshKey({ sshKeyId }).pipe(
    mutation(
      "sshKey.remove",
      SshKeyRow,
      missing(sshKeyId),
      whenKnown(
        "BadRequest",
        /^This SSH key is used by a cloud server and cannot be deleted\.$/,
        "a cloud server still uses the SSH key",
      ),
    ),
  );

/** A new pair in OpenSSH format, not stored by Dokploy. */
export const generate = (type: "rsa" | "ed25519") =>
  DokploySshKey.generateSshKey({ type }).pipe(query("sshKey.generate", GeneratedPair));
