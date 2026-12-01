import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Redacted, Schema } from "effect";
import { mutation, query, whenBadRequest, whenKnown, whenNotFound } from "./operation.ts";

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
 * caller's organization, and answers an empty body
 * (`sshKey.create.with-organization.json`), so the row is found with
 * {@link all}. Names are not unique. The private key is unwrapped only into
 * the request. Sent once, never retried.
 */
export const create = (input: {
  readonly name: string;
  readonly description: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly publicKey: string;
  readonly organizationId: string;
}) =>
  Dokploy.sshKey.createSshKey({ ...input, privateKey: Redacted.value(input.privateKey) }).pipe(
    mutation(
      "sshKey.create",
      Schema.Unknown,
      whenBadRequest(/^Input validation failed$/, () => new SshKeyInputRefused()),
    ),
    Effect.asVoid,
  );

/** Every SSH key of the caller's organization, newest first, without private keys. */
export const all = () =>
  Dokploy.sshKey.listSshKeys({}).pipe(query("sshKey.all", Schema.Array(SshKeyRow)));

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
  Dokploy.sshKey
    .updateSshKey(input)
    .pipe(
      mutation(
        "sshKey.update",
        SshKeyRow,
        whenKnown("BadRequest", /^Error updating this SSH key$/, "Dokploy did not update the key"),
      ),
    );

/**
 * Delete a key. Dokploy does not refuse a key in use: it sets the
 * application's and Compose service's `customGitSSHKeyId` and the server's
 * `sshKeyId` to null (`sshKey.remove.in-use.json`). Sent once.
 */
export const remove = (sshKeyId: string) =>
  Dokploy.sshKey
    .deleteSshKey({ sshKeyId })
    .pipe(mutation("sshKey.remove", SshKeyRow, missing(sshKeyId)));

/** A new pair in OpenSSH format, not stored by Dokploy. */
export const generate = (type: "rsa" | "ed25519") =>
  Dokploy.sshKey.generateSshKey({ type }).pipe(query("sshKey.generate", GeneratedPair));
