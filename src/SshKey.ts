import {
  createPrivateKey,
  createPublicKey,
  generateKeyPair,
  type KeyObject,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Redacted, Result } from "effect";
import * as SshKeyApi from "./api/sshKey.ts";
import * as UserApi from "./api/user.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { readInventory, sshKeyUsers } from "./internal/References.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.SshKey";

/**
 * The key pair: one generated, of the type given, or one given. Dokploy
 * generates it, except on v0.31.9 and v0.31.10, whose generation fails:
 * there the provider makes it in memory as Dokploy does, an RSA key of
 * 4096 bits or an Ed25519 key in OpenSSH format, commented `dokploy`.
 * A given pair must be in a format Dokploy accepts: the private key an
 * unencrypted OpenSSH key (`BEGIN OPENSSH PRIVATE KEY`) or a PKCS#1 RSA
 * PEM key (`BEGIN RSA PRIVATE KEY`), the public key an `ssh-ed25519` or
 * `ssh-rsa` line. The public key derived from the private one must be
 * the one given.
 */
export type SshKeyMaterial =
  | { readonly generate: "ed25519" | "rsa" }
  | { readonly privateKey: Redacted.Redacted<string>; readonly publicKey: string };

export interface SshKeyProps {
  /** Display name. Defaults to a generated name. */
  name?: string;
  /**
   * Default `{ generate: "ed25519" }`. Key material cannot change in place:
   * another type, another given pair or a switch between generated and
   * given replaces the key. A generated key is never generated again while
   * its row exists. A given private key sits in state as the `Redacted`
   * prop it is, in plain text unless the state store encrypts it; a
   * generated one is kept only by Dokploy.
   */
  key?: SshKeyMaterial;
}

export interface SshKeyAttributes {
  sshKeyId: string;
  name: string;
  /** The public key as Dokploy holds it, an `ssh-ed25519` or `ssh-rsa` line. */
  publicKey: string;
  /** The Dokploy instance and organization the key lives in. */
  target: TargetStamp;
  /** Whether the key was generated or supplied. */
  material?: "generated" | "given";
  /**
   * The exact ownership marker the row's `description` holds. Destroy and
   * every write go ahead only while it still does.
   */
  markerValue?: string;
  /**
   * The create's random token. The row's `description` holds it until the
   * marker replaces it; state keeps it after that, to find and delete a
   * row that a create whose answer was lost made late.
   */
  attempt?: string;
  /**
   * The public keys earlier creates with the same token sent, latest
   * first, up to ten: a generated key's retry sends a new pair, and a
   * create whose answer was lost may still make its row later.
   */
  earlierPublicKeys?: ReadonlyArray<string>;
}

/**
 * What state holds from right before the create is sent until the row is
 * found: the token the create puts in `description`, which is the only
 * thing a retry claims a key by, and the public key it was sent with.
 */
interface SshKeyAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly publicKey: string;
  readonly material?: KeyOrigin;
  readonly earlierPublicKeys?: ReadonlyArray<string>;
  readonly sshKeyId?: undefined;
  readonly markerValue?: undefined;
}

type Recorded = SshKeyAttributes | SshKeyAttempt;

type KeyOrigin = "generated" | "given";

const MAX_EARLIER_PUBLIC_KEYS = 10;

const originOf = (material: SshKeyMaterial): KeyOrigin =>
  "generate" in material ? "generated" : "given";

export type SshKey = Resource<"Dokploy.SshKey", SshKeyProps, SshKeyAttributes, never, Providers>;

/**
 * An SSH key pair Dokploy keeps for its organization, which applications
 * and Compose services clone private Git repositories with. The pair
 * can be generated or supplied.
 *
 * Ownership is the row's `description`, which holds the marker. The
 * provider never reads the private key back: `sshKey.one` is never
 * called. Destroy refuses while an application, a Compose service or a
 * server uses the key, which needs an owner's or an admin's API key; so
 * does every create and update. Existing keys cannot be adopted.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const deployKey = yield* Dokploy.SshKey("DeployKey", {
 *   key: { generate: "ed25519" },
 * });
 * // Add deployKey.publicKey to the repository as a read-only deploy key.
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a private key that is not `Redacted`,
 * or a public key that is not a public key line, makes it die with
 * `SshKeyInvalidProps` before the plan can print it.
 */
export const SshKey = guardDeclaration(Resource<SshKey>(TYPE), (props) =>
  checkPendingMaterial(isRecord(props) ? props.key : undefined),
);

/** A prop is invalid or not supported. Nothing was sent. */
export class SshKeyInvalidProps extends Data.TaggedError("Dokploy.SshKeyInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy SshKey ${this.reason} Nothing was written.`;
  }
}

/**
 * The props or the target ask for something this provider does not do:
 * adopt an existing key, write to Dokploy Cloud, or manage keys with a
 * member's API key. Nothing was written.
 */
export class SshKeyUnsupported extends Data.TaggedError("Dokploy.SshKeyUnsupported")<{
  readonly reason: "adoption" | "cloud" | "role";
  /** The key id for `adoption`. */
  readonly id: string | undefined;
}> {
  override get message() {
    if (this.reason === "adoption") {
      return `Adopting an existing Dokploy SSH key${this.id === undefined ? "" : ` (${this.id})`} is not supported, so nothing was written. Remove sshKeyId to create a new one.`;
    }
    if (this.reason === "cloud") {
      return "This provider manages SSH keys on self-hosted Dokploy only, not Dokploy Cloud, so nothing was written.";
    }
    return "Deleting an SSH key safely means reading what uses it across the organization, which needs an owner's or an admin's API key. This one is a member's, so nothing was written.";
  }
}

/** More than one key holds this resource's create token and public key, so none is claimed. */
export class SshKeyOwnershipAmbiguous extends Data.TaggedError("Dokploy.SshKeyOwnershipAmbiguous")<{
  readonly sshKeyIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy SSH keys hold this resource's create token: ${this.sshKeyIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The row no longer holds the description or the public key recorded,
 * so it is not shown to be this resource's. Nothing was changed.
 */
export class SshKeyOwnershipChanged extends Data.TaggedError("Dokploy.SshKeyOwnershipChanged")<{
  readonly sshKeyId: string;
  readonly reason: "description" | "publicKey";
}> {
  override get message() {
    const what =
      this.reason === "description"
        ? "its description no longer holds this resource's marker"
        : "it holds another public key than the one recorded";
    return `Dokploy SSH key ${this.sshKeyId} is not shown to be this resource's: ${what}. Nothing was changed. Check it in the dashboard.`;
  }
}

/** The create was sent, and no key holds its token and public key. */
export class SshKeyCreateUnconfirmed extends Data.TaggedError("Dokploy.SshKeyCreateUnconfirmed")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The answer to the create of Dokploy SSH key ${this.fqn} was lost, and no key holds its token yet. Deploy again: it looks for the token before it creates another.`;
  }
}

/**
 * Dokploy accepted the write, but a read right after it does not hold
 * every declared field. The next deploy writes it again.
 */
export class SshKeyWriteNotApplied extends Data.TaggedError("Dokploy.SshKeyWriteNotApplied")<{
  readonly sshKeyId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of SSH key ${this.sshKeyId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * Applications, Compose services or servers still use the key. Dokploy
 * would delete it anyway and leave them without it, so nothing was
 * deleted.
 */
export class SshKeyInUse extends Data.TaggedError("Dokploy.SshKeyInUse")<{
  readonly sshKeyId: string;
  readonly applicationIds: ReadonlyArray<string>;
  readonly composeIds: ReadonlyArray<string>;
  readonly serverIds: ReadonlyArray<string>;
}> {
  override get message() {
    const users = [
      ["applications", this.applicationIds],
      ["Compose services", this.composeIds],
      ["servers", this.serverIds],
    ] as const;
    const named = users
      .filter(([, ids]) => ids.length > 0)
      .map(([kind, ids]) => `${kind} ${ids.join(", ")}`);
    return `Dokploy SSH key ${this.sshKeyId} is used by ${named.join("; ")}, so it was not deleted. Point them at another key, or remove them, then destroy again.`;
  }
}

/**
 * The key is not the declared one, and this deploy resumes it after a
 * destroy that stopped, which the engine does instead of replacing it.
 * Nothing was changed.
 */
export class SshKeyMaterialChanged extends Data.TaggedError("Dokploy.SshKeyMaterialChanged")<{
  readonly sshKeyId: string;
}> {
  override get message() {
    return `Dokploy SSH key ${this.sshKeyId} holds another key than the one declared, and this deploy resumes it after a destroy that did not finish, so it cannot replace it. Nothing was changed. Deploy it with the key material it holds, then change that in a later deploy.`;
  }
}

/** Dokploy answered the delete, but the key is still there. */
export class SshKeyDeleteUnconfirmed extends Data.TaggedError("Dokploy.SshKeyDeleteUnconfirmed")<{
  readonly sshKeyId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of SSH key ${this.sshKeyId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The key would be created where state cannot record its create token
 * first, as in drift repair, so a create whose answer is lost could not
 * be found again. Nothing was written.
 */
export class SshKeyRepairNeedsDeploy extends Data.TaggedError("Dokploy.SshKeyRepairNeedsDeploy")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy SSH key of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class SshKeyTypeChanged extends Data.TaggedError("Dokploy.SshKeyTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("SshKey", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class SshKeyRenameUnsupported extends Data.TaggedError("Dokploy.SshKeyRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("SshKey", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in. */
export interface DesiredSshKey {
  readonly name: string | undefined;
  readonly key: SshKeyMaterial;
}

const GENERATED: SshKeyMaterial = { generate: "ed25519" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const invalid = (field: string, reason: string) => new SshKeyInvalidProps({ field, reason });

// The formats Dokploy's `sshKeyCreate` accepts (`db/validations/index.ts`),
// with the header and the footer each on its own line, as the SSH client
// needs them.
const RSA_PEM =
  /^-----BEGIN RSA PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+\n)-----END RSA PRIVATE KEY-----\s*$/;
const OPENSSH_PEM =
  /^-----BEGIN OPENSSH PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+\n)-----END OPENSSH PRIVATE KEY-----\s*$/;

// Far longer than the PEM of any key OpenSSH makes, a 16384-bit RSA key's included.
const MAX_PRIVATE_KEY = 16_384;

const PUBLIC_KEY_TYPES = ["ssh-rsa", "ssh-ed25519"] as const;
// Far longer than the line of any RSA key OpenSSH makes.
const MAX_PUBLIC_LINE = 16_384;
const BLANK = /[ \t]/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
// What ends a line for Dokploy's validator, which refuses a comment holding one.
const LINE_BREAK = /[\n\r\u2028\u2029]/;

interface PublicLine {
  readonly type: (typeof PUBLIC_KEY_TYPES)[number];
  /** The decoded base64 field: the key itself, which the comment is not part of. */
  readonly blob: Buffer;
}

/**
 * The type and key of a public key line: the type, blanks, the base64
 * field, then optionally blanks and a comment, with at most one line end,
 * at the end. `undefined` for anything else, a longer line included.
 * Dokploy accepts every line this does.
 */
const parsePublicLine = (text: string): PublicLine | undefined => {
  if (text.length > MAX_PUBLIC_LINE) return undefined;
  const line = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  if (LINE_BREAK.test(line)) return undefined;
  const typeEnd = line.search(BLANK);
  const type = PUBLIC_KEY_TYPES.find((known) => known === line.slice(0, typeEnd));
  if (typeEnd < 0 || type === undefined) return undefined;
  const rest = line.slice(typeEnd).replace(/^[ \t]+/, "");
  const fieldEnd = rest.search(BLANK);
  const field = fieldEnd < 0 ? rest : rest.slice(0, fieldEnd);
  if (!BASE64.test(field)) return undefined;
  const blob = Buffer.from(field, "base64");
  return blob.toString("base64") === field ? { type, blob } : undefined;
};

const OPENSSH_MAGIC = Buffer.from("openssh-key-v1\0");
// The DER of a PKCS#8 Ed25519 private key, up to its 32-byte seed (RFC 8410).
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

const sshString = (data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
};

/** An SSH mpint: big-endian, no leading zeros, and a zero byte in front when the top bit is set. */
const mpint = (data: Buffer) => {
  let start = 0;
  while (start < data.length - 1 && data[start] === 0) start++;
  const value = data.subarray(start);
  return sshString((value[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
};

/** An SSH public key blob, as the base64 field of a public key line holds it. */
const publicBlob = {
  rsa: (e: Buffer, n: Buffer) =>
    Buffer.concat([sshString(Buffer.from("ssh-rsa")), mpint(e), mpint(n)]),
  ed25519: (key: Buffer) => Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(key)]),
};

/** Reads the SSH wire encoding; throws past the end and on a negative mpint. */
const wireReader = (bytes: Buffer, start = 0) => {
  let at = start;
  const uint32 = () => {
    if (at + 4 > bytes.length) throw new RangeError("truncated");
    const value = bytes.readUInt32BE(at);
    at += 4;
    return value;
  };
  const string = () => {
    const length = uint32();
    if (at + length > bytes.length) throw new RangeError("truncated");
    const value = bytes.subarray(at, at + length);
    at += length;
    return value;
  };
  /** A non-negative mpint, without its leading zeros. */
  const mpint = () => {
    const value = string();
    if ((value[0] ?? 0) & 0x80) throw new RangeError("negative");
    let first = 0;
    while (first < value.length && value[first] === 0) first++;
    return value.subarray(first);
  };
  return { uint32, string, mpint, rest: () => bytes.subarray(at), done: () => at === bytes.length };
};

type Derived =
  | { readonly type: PublicLine["type"]; readonly blob: Buffer; readonly key: KeyObject }
  | { readonly refused: string };

const UNREADABLE = { refused: "cannot be read." };
const INCONSISTENT = {
  refused: "is not consistent: a public key it holds is not the one its private part makes.",
};

const integer = (bytes: Buffer) => BigInt(`0x${bytes.toString("hex") || "0"}`);
const base64url = (value: bigint) => {
  const hex = value.toString(16);
  return Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex").toString("base64url");
};

// The largest RSA key OpenSSH makes, 16384 bits.
const MAX_RSA_BYTES = 2048;

/**
 * The RSA private key of these parts, or a refusal unless the modulus is
 * at most 16384 bits and every other part no longer, the primes make the
 * modulus, `qi` is the inverse of `q` modulo `p`, and the CRT exponents
 * given, if any, are the ones `d` makes. The sizes are checked before
 * any arithmetic. The key signs with exponents made from `d`, so a wrong
 * `d` makes signatures that do not verify.
 */
const rsaPrivateKey = (
  parts: Record<"n" | "e" | "d" | "p" | "q" | "qi", Buffer> & {
    readonly dp?: Buffer;
    readonly dq?: Buffer;
  },
): KeyObject | { readonly refused: string } => {
  if (
    parts.n.length > MAX_RSA_BYTES ||
    Object.values(parts).some((part) => part !== undefined && part.length > parts.n.length)
  ) {
    return {
      refused: "holds an RSA key larger than 16384 bits, the largest OpenSSH makes.",
    };
  }
  const n = integer(parts.n);
  const e = integer(parts.e);
  const d = integer(parts.d);
  const p = integer(parts.p);
  const q = integer(parts.q);
  const qi = integer(parts.qi);
  if (e <= 1n || p <= 1n || q <= 1n || p * q !== n || (q * qi) % p !== 1n) return INCONSISTENT;
  const [dp, dq] = [d % (p - 1n), d % (q - 1n)];
  if (parts.dp !== undefined && integer(parts.dp) !== dp) return INCONSISTENT;
  if (parts.dq !== undefined && integer(parts.dq) !== dq) return INCONSISTENT;
  const jwk = {
    kty: "RSA",
    n: base64url(n),
    e: base64url(e),
    d: base64url(d),
    p: base64url(p),
    q: base64url(q),
    qi: base64url(qi),
    dp: base64url(dp),
    dq: base64url(dq),
  };
  return createPrivateKey({ key: jwk, format: "jwk" });
};

/**
 * The type, public key blob and private key of an unencrypted OpenSSH
 * private key (`PROTOCOL.key` in OpenSSH), every field read: the header's
 * public key and the private part's copies must be the one the private
 * part makes, and the padding and the check ints what OpenSSH writes.
 */
const fromOpenSsh = (base64: string): Derived => {
  const text = base64.replaceAll("\n", "");
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) return UNREADABLE;
  if (!bytes.subarray(0, OPENSSH_MAGIC.length).equals(OPENSSH_MAGIC)) {
    return { refused: "is not an OpenSSH private key." };
  }
  const outer = wireReader(bytes, OPENSSH_MAGIC.length);
  const cipher = outer.string().toString();
  const kdf = outer.string().toString();
  const kdfOptions = outer.string();
  if (cipher !== "none" || kdf !== "none") {
    return { refused: "is encrypted with a passphrase, which Dokploy cannot use." };
  }
  if (outer.uint32() !== 1) return { refused: "must hold exactly one key." };
  const header = outer.string();
  const section = outer.string();
  if (kdfOptions.length > 0 || !outer.done() || section.length % 8 !== 0) return UNREADABLE;
  const inner = wireReader(section);
  if (inner.uint32() !== inner.uint32()) return UNREADABLE;
  const type = inner.string().toString();
  let derived: Derived;
  if (type === "ssh-ed25519") {
    const pub = inner.string();
    const secret = inner.string();
    if (pub.length !== 32 || secret.length !== 64) return UNREADABLE;
    // The secret is the 32-byte seed and the public key: derive from the seed.
    const key = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8, secret.subarray(0, 32)]),
      format: "der",
      type: "pkcs8",
    });
    const { x = "" } = createPublicKey(key).export({ format: "jwk" });
    if (!pub.equals(Buffer.from(x, "base64url")) || !secret.subarray(32).equals(pub)) {
      return INCONSISTENT;
    }
    derived = { type, blob: publicBlob.ed25519(pub), key };
  } else if (type === "ssh-rsa") {
    const n = inner.mpint();
    const e = inner.mpint();
    const d = inner.mpint();
    const qi = inner.mpint();
    const p = inner.mpint();
    const q = inner.mpint();
    const key = rsaPrivateKey({ n, e, d, p, q, qi });
    if ("refused" in key) return key;
    derived = { type, blob: publicBlob.rsa(e, n), key };
  } else {
    return { refused: "must be an ssh-ed25519 or ssh-rsa key, the types Dokploy accepts." };
  }
  inner.string();
  const padding = inner.rest();
  if (padding.length >= 8 || padding.some((byte, index) => byte !== index + 1)) return UNREADABLE;
  return header.equals(derived.blob) ? derived : INCONSISTENT;
};

/** The type, public key blob and private key of a PKCS#1 RSA PEM key. */
const fromRsaPem = (pem: string): Derived => {
  const jwk = createPrivateKey(pem).export({ format: "jwk" });
  const part = (value: string | undefined) => Buffer.from(value ?? "", "base64url");
  const [n, e] = [part(jwk.n), part(jwk.e)];
  const key = rsaPrivateKey({
    n,
    e,
    d: part(jwk.d),
    p: part(jwk.p),
    q: part(jwk.q),
    qi: part(jwk.qi),
    dp: part(jwk.dp),
    dq: part(jwk.dq),
  });
  return "refused" in key ? key : { type: "ssh-rsa", blob: publicBlob.rsa(e, n), key };
};

const NOT_PUBLIC_LINE =
  "must be an ssh-ed25519 or ssh-rsa public key line, the formats Dokploy accepts.";

const PROOF = Buffer.from("alchemy-dokploy SSH key pair check");

/** Whether `key` signs a fixed message so that the public key of `line` verifies it. */
const signsFor = (key: KeyObject, line: PublicLine) => {
  const blob = wireReader(line.blob);
  blob.string();
  try {
    if (line.type === "ssh-ed25519") {
      const x = blob.string().toString("base64url");
      const declared = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
      return verify(null, PROOF, declared, sign(null, PROOF, key));
    }
    const e = blob.mpint().toString("base64url");
    const n = blob.mpint().toString("base64url");
    const declared = createPublicKey({ key: { kty: "RSA", n, e }, format: "jwk" });
    return verify("sha256", PROOF, declared, sign("sha256", PROOF, key));
  } catch {
    return false;
  }
};

/**
 * Fail unless `privateKey` and `publicKey` are in formats Dokploy accepts,
 * `privateKey` reads whole and consistent, `publicKey` is its public
 * half, and a signature `privateKey` makes verifies with `publicKey`.
 * The refusal names a field and never any key material.
 */
export const checkPair = (
  privateKey: string,
  publicKey: string,
): Effect.Effect<void, SshKeyInvalidProps> => {
  const line = parsePublicLine(publicKey);
  if (line === undefined) return Effect.fail(invalid("key.publicKey", NOT_PUBLIC_LINE));
  if (privateKey.length > MAX_PRIVATE_KEY) {
    return Effect.fail(
      invalid(
        "key.privateKey",
        "is longer than 16384 characters, more than any private key of the types Dokploy accepts.",
      ),
    );
  }
  const openSsh = OPENSSH_PEM.exec(privateKey);
  if (openSsh === null && !RSA_PEM.test(privateKey)) {
    return Effect.fail(
      invalid(
        "key.privateKey",
        "must be an OpenSSH private key (BEGIN OPENSSH PRIVATE KEY) or a PKCS#1 RSA PEM key (BEGIN RSA PRIVATE KEY) with LF line ends, the formats Dokploy accepts.",
      ),
    );
  }
  let derived: Derived;
  try {
    derived = openSsh === null ? fromRsaPem(privateKey) : fromOpenSsh(openSsh[1]!);
  } catch {
    derived = UNREADABLE;
  }
  if ("refused" in derived) return Effect.fail(invalid("key.privateKey", derived.refused));
  if (line.type !== derived.type || !line.blob.equals(derived.blob)) {
    return Effect.fail(invalid("key.publicKey", "is not the public half of key.privateKey."));
  }
  if (!signsFor(derived.key, line)) {
    return Effect.fail(
      invalid("key.privateKey", "makes signatures that key.publicKey does not verify."),
    );
  }
  return Effect.void;
};

/**
 * The releases whose `sshKey.generate` fails: their build broke the import
 * of ssh2, which Dokploy generates keys with (fixed in Dokploy 7bd444bd4,
 * first released in v0.31.11).
 */
const BROKEN_GENERATE: ReadonlySet<string> = new Set(["v0.31.9", "v0.31.10"]);

// What Dokploy's `generateSSHKey` passes to ssh2 (`utils/filesystem/ssh.ts`).
const GENERATED_COMMENT = "dokploy";
const GENERATED_RSA_BITS = 4096;

const uint32 = (value: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};

/** Local key generation failed before the provider sent a create. */
export class SshKeyGenerationFailed extends Data.TaggedError("Dokploy.SshKeyGenerationFailed")<{
  readonly type: "rsa" | "ed25519";
}> {
  override get message() {
    return `Could not generate an ${this.type} key locally. Check that Node supports this key type or supply a key pair. No key was sent to Dokploy.`;
  }
}

/** Generate asynchronously: a 4096-bit RSA key can take several seconds. */
const newKeyObject = (type: "rsa" | "ed25519") =>
  new Promise<KeyObject>((resolve, reject) => {
    const done = (error: Error | null, _public: KeyObject, privateKey: KeyObject) =>
      error === null ? resolve(privateKey) : reject(error);
    if (type === "rsa") generateKeyPair("rsa", { modulusLength: GENERATED_RSA_BITS }, done);
    else generateKeyPair("ed25519", undefined, done);
  });

/**
 * A new pair in the format ssh2's `generateKeyPairSync` writes for
 * Dokploy: an unencrypted OpenSSH private key with the comment
 * `dokploy`, its base64 in lines of 64, and the public key line with the
 * same comment. node:crypto makes the key; this only encodes it. The
 * buffers holding private parts are zeroed once encoded; the strings
 * cannot be, and the private key is only ever held as `Redacted`.
 */
const encodeGenerated = (key: KeyObject) => {
  const jwk = key.export({ format: "jwk" });
  const part = (value: string | undefined) => Buffer.from(value ?? "", "base64url");
  const secrets: Array<Buffer> = [];
  const secret = (data: Buffer) => {
    secrets.push(data);
    return data;
  };
  let type: PublicLine["type"];
  let blob: Buffer;
  let inner: Buffer;
  if (jwk.kty === "OKP") {
    type = "ssh-ed25519";
    const pub = part(jwk.x);
    blob = publicBlob.ed25519(pub);
    const seedAndPublic = secret(Buffer.concat([secret(part(jwk.d)), pub]));
    inner = Buffer.concat([
      sshString(Buffer.from(type)),
      sshString(pub),
      secret(sshString(seedAndPublic)),
    ]);
  } else {
    type = "ssh-rsa";
    const [n, e] = [part(jwk.n), part(jwk.e)];
    blob = publicBlob.rsa(e, n);
    // OpenSSH's order: n, e, d, iqmp, p, q.
    const privates = [jwk.d, jwk.qi, jwk.p, jwk.q].map((value) =>
      secret(mpint(secret(part(value)))),
    );
    inner = Buffer.concat([sshString(Buffer.from(type)), mpint(n), mpint(e), ...privates]);
  }
  secrets.push(inner);
  const comment = sshString(Buffer.from(GENERATED_COMMENT));
  const checkInt = randomBytes(4);
  const unpadded = 8 + inner.length + comment.length;
  const padding = Buffer.from(Array.from({ length: (8 - (unpadded % 8)) % 8 }, (_, i) => i + 1));
  const section = secret(Buffer.concat([checkInt, checkInt, inner, comment, padding]));
  const bytes = secret(
    Buffer.concat([
      OPENSSH_MAGIC,
      sshString(Buffer.from("none")),
      sshString(Buffer.from("none")),
      sshString(Buffer.alloc(0)),
      uint32(1),
      sshString(blob),
      secret(sshString(section)),
    ]),
  );
  const base64 = bytes.toString("base64");
  for (const buffer of secrets) buffer.fill(0);
  return {
    privateKey: Redacted.make(
      `-----BEGIN OPENSSH PRIVATE KEY-----\n${base64.match(/.{1,64}/g)!.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
    ),
    publicKey: `${type} ${blob.toString("base64")} ${GENERATED_COMMENT}`,
  };
};

/**
 * A new pair of `type`, in memory only: Dokploy's on a release whose
 * `sshKey.generate` works, this process's like Dokploy's otherwise. It
 * is checked as a given pair is, and is never logged or written to disk.
 */
const generatePair = Effect.fn(function* (type: "rsa" | "ed25519") {
  const version = yield* (yield* Target).version;
  if (!BROKEN_GENERATE.has(version)) return yield* SshKeyApi.generate(type);
  const failed = () => new SshKeyGenerationFailed({ type });
  const pair = yield* Effect.tryPromise({
    try: () => newKeyObject(type).then(encodeGenerated),
    catch: failed,
  });
  yield* checkPair(Redacted.value(pair.privateKey), pair.publicKey).pipe(Effect.mapError(failed));
  return pair;
});

const NOT_REDACTED = "must be a Redacted string, so it stays out of logs and plans.";

/**
 * Fail when a key material prop that is not resolved yet already holds a
 * resolved field that is wrong: a private key that is not `Redacted`, or
 * a public key that is not a public key line, such as a private key.
 */
const checkPendingMaterial = Effect.fn(function* (value: unknown) {
  if (!isRecord(value)) return;
  const { privateKey, publicKey } = value;
  if (privateKey !== undefined && isResolved(privateKey) && !Redacted.isRedacted(privateKey)) {
    return yield* invalid("key.privateKey", NOT_REDACTED);
  }
  if (
    publicKey !== undefined &&
    isResolved(publicKey) &&
    (typeof publicKey !== "string" || parsePublicLine(publicKey) === undefined)
  ) {
    return yield* invalid("key.publicKey", NOT_PUBLIC_LINE);
  }
});

/** Fail unless `value` is a key material prop. */
const checkMaterial = Effect.fn(function* (value: unknown) {
  if (value === undefined) return GENERATED;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort().join(",");
    if (keys === "generate" && (value.generate === "ed25519" || value.generate === "rsa")) {
      return { generate: value.generate } satisfies SshKeyMaterial;
    }
    if (keys === "privateKey,publicKey") {
      if (!Redacted.isRedacted(value.privateKey)) {
        return yield* invalid("key.privateKey", NOT_REDACTED);
      }
      const privateKey = Redacted.value(value.privateKey);
      if (typeof privateKey !== "string" || typeof value.publicKey !== "string") {
        return yield* invalid(
          "key",
          "must hold a Redacted privateKey and a publicKey, each a string.",
        );
      }
      yield* checkPair(privateKey, value.publicKey);
      return {
        privateKey: value.privateKey as Redacted.Redacted<string>,
        publicKey: value.publicKey,
      } satisfies SshKeyMaterial;
    }
  }
  return yield* invalid(
    "key",
    'must be { generate: "ed25519" | "rsa" } or { privateKey, publicKey }.',
  );
});

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never any key material.
 */
export const checkProps = Effect.fn(function* (props: SshKeyProps) {
  const sshKeyId = (props as { readonly sshKeyId?: unknown }).sshKeyId;
  if (sshKeyId !== undefined) {
    return yield* new SshKeyUnsupported({
      reason: "adoption",
      id: typeof sshKeyId === "string" ? sshKeyId : undefined,
    });
  }
  if (props.name !== undefined && !isText(props.name)) {
    return yield* invalid("name", "must be a non-empty string.");
  }
  return { name: props.name, key: yield* checkMaterial(props.key) } satisfies DesiredSshKey;
});

/**
 * Whether two key material props name the same pair, compared in memory.
 * A given public key is checked to be its private key's, so its key names
 * the pair; its comment and the private key's encoding do not.
 */
const sameMaterial = (a: SshKeyMaterial | undefined, b: SshKeyMaterial | undefined) => {
  const old = a ?? GENERATED;
  const next = b ?? GENERATED;
  if ("generate" in old || "generate" in next) {
    return "generate" in old && "generate" in next && old.generate === next.generate;
  }
  const [oldLine, nextLine] = [parsePublicLine(old.publicKey), parsePublicLine(next.publicKey)];
  return oldLine !== undefined && nextLine !== undefined && oldLine.blob.equals(nextLine.blob);
};

/**
 * Whether the key is of the key material: generated, of the generated
 * type, or given, with the key of the given public key. A key recorded
 * without its origin is checked by its public key alone.
 */
const holds = (material: SshKeyMaterial, current: SshKeyAttributes) => {
  const { publicKey } = current;
  if (current.material !== undefined && current.material !== originOf(material)) return false;
  if ("generate" in material) return publicKey.startsWith(`ssh-${material.generate} `);
  const line = parsePublicLine(publicKey);
  const declared = parsePublicLine(material.publicKey);
  return line !== undefined && declared !== undefined && line.blob.equals(declared.blob);
};

/** The description a create sends: a random token only this attempt knows. */
const attemptDescription = (token: string) => `alchemy-create-attempt/v1/${token}`;

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/** The key's row from `sshKey.all`, which never holds a private key, or `undefined`. */
const findKey = (sshKeyId: string) =>
  Effect.map(SshKeyApi.all(), (rows) => rows.find((row) => row.sshKeyId === sshKeyId));

/**
 * Whether the key exists, read once per deploy plan and its apply, so
 * every `diff` of the resource gets the same answer. `sshKey.all` is a
 * listing: it has no 404 to misread.
 */
const keyExists = (output: SshKeyAttributes) =>
  Effect.map(findKey(output.sshKeyId), (row) => row !== undefined).pipe(
    cached(
      JSON.stringify([
        "exists",
        "ssh-key",
        output.target.origin,
        output.target.organizationId,
        output.target.instanceId,
        output.sshKeyId,
      ]),
    ),
  );

/** The key an interrupted create made: the one row holding the token and the public key sent. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return undefined;
  const description = attemptDescription(recorded.attempt);
  const found = (yield* SshKeyApi.all()).filter(
    (row) => row.description === description && row.publicKey === recorded.publicKey,
  );
  if (found.length > 1) {
    return yield* new SshKeyOwnershipAmbiguous({ sshKeyIds: found.map((row) => row.sshKeyId) });
  }
  return found[0];
});

/**
 * The keys other than `own` that hold this resource's create token and
 * a public key state records for it, as a claimed key must: made by a
 * create whose answer was lost, landing after a retry made its own.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string | undefined) {
  if (recorded.attempt === undefined) return [];
  const description = attemptDescription(recorded.attempt);
  const publicKeys = [recorded.publicKey, ...(recorded.earlierPublicKeys ?? [])];
  return (yield* SshKeyApi.all())
    .filter(
      (row) =>
        row.description === description &&
        publicKeys.includes(row.publicKey) &&
        row.sshKeyId !== own,
    )
    .map((row) => row.sshKeyId);
});

/**
 * Delete the keys after the reference inventory shows nothing uses any of
 * them, and read each gone.
 */
const removeKeys = Effect.fn(function* (sshKeyIds: ReadonlyArray<string>) {
  if (sshKeyIds.length === 0) return;
  const inventory = yield* readInventory();
  for (const sshKeyId of sshKeyIds) {
    const users = sshKeyUsers(inventory, sshKeyId);
    if (users.length > 0) {
      const idsOf = (kind: string) =>
        users.filter((user) => user.kind === kind).map((user) => user.id);
      return yield* new SshKeyInUse({
        sshKeyId,
        applicationIds: idsOf("application"),
        composeIds: idsOf("compose"),
        serverIds: idsOf("server"),
      });
    }
  }
  yield* (yield* Target).assertDeletable;
  for (const sshKeyId of sshKeyIds) {
    yield* SshKeyApi.remove(sshKeyId).pipe(
      Effect.catchTag("Dokploy.SshKeyNotFound", () => Effect.void),
    );
  }
  const left = yield* SshKeyApi.all();
  const still = sshKeyIds.find((sshKeyId) => left.some((row) => row.sshKeyId === sshKeyId));
  if (still !== undefined) return yield* new SshKeyDeleteUnconfirmed({ sshKeyId: still });
});

/**
 * Whether the row's description is this resource's witness: the marker
 * state recorded, or, before the marker was recorded, the create's token
 * or the marker a write whose answer was lost left.
 */
const witnessed = (description: string | null, recorded: Recorded, expected: string) =>
  recorded.markerValue !== undefined
    ? recorded.markerValue === expected && description === expected
    : description === expected ||
      (recorded.attempt !== undefined && description === attemptDescription(recorded.attempt));

/** The fields of the declared row the live one does not hold. */
const unapplied = (
  row: SshKeyApi.SshKeyRow,
  declared: { readonly name: string; readonly description: string; readonly publicKey: string },
) => {
  const fields: Array<string> = [];
  if (row.name !== declared.name) fields.push("name");
  if (row.description !== declared.description) fields.push("description");
  if (row.publicKey !== declared.publicKey) fields.push("publicKey");
  return fields;
};

/**
 * Fail unless the target is self-hosted and the API key is an owner's or
 * an admin's, which the delete's reference inventory needs.
 */
const admit = Effect.fn(function* (stamp: TargetStamp) {
  if (stamp.instanceId === undefined) {
    return yield* new SshKeyUnsupported({ reason: "cloud", id: undefined });
  }
  const { role } = yield* UserApi.get();
  if (role !== "owner" && role !== "admin") {
    return yield* new SshKeyUnsupported({ reason: "role", id: undefined });
  }
});

/**
 * Bring the key to the props: read it, check the witness and the public
 * key, then write the name and the marker in `description`, and read it
 * back.
 */
const converge = Effect.fn(function* (input: {
  readonly current: SshKeyAttributes;
  readonly name: string;
  readonly owner: Owner;
}) {
  const { current, name } = input;
  const { sshKeyId } = current;
  const target = yield* Target;
  const expected = workloadMarker(input.owner, "created", sshKeyId);
  const readLive = Effect.flatMap(findKey(sshKeyId), (live) =>
    live === undefined
      ? Effect.fail(new ObjectGone({ object: "ssh-key", id: sshKeyId, replaceable: true }))
      : Effect.succeed(live),
  );
  const live = yield* readLive;
  if (!witnessed(live.description, current, expected)) {
    return yield* new SshKeyOwnershipChanged({ sshKeyId, reason: "description" });
  }
  if (live.publicKey !== current.publicKey) {
    return yield* new SshKeyOwnershipChanged({ sshKeyId, reason: "publicKey" });
  }
  const declared = { name, description: expected, publicKey: current.publicKey };
  if (unapplied(live, declared).length > 0) {
    yield* target.assertWritable;
    yield* SshKeyApi.update({ sshKeyId, name, description: expected });
    const fields = unapplied(yield* readLive, declared);
    if (fields.length > 0) return yield* new SshKeyWriteNotApplied({ sshKeyId, fields });
  }
  return {
    sshKeyId,
    name,
    publicKey: current.publicKey,
    target: current.target,
    ...(current.material === undefined ? {} : { material: current.material }),
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
    ...(current.earlierPublicKeys === undefined
      ? {}
      : { earlierPublicKeys: current.earlierPublicKeys }),
  } satisfies SshKeyAttributes;
});

export const SshKeyProvider = () =>
  Provider.succeed(SshKey, {
    // Neither changes without a replacement.
    stables: ["sshKeyId", "publicKey"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new SshKeyRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, SshKeyTypeChanged);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // Dokploy refuses new key material on an update, so the new key is
      // made first; the old one's delete then checks nothing still uses it.
      const material = (news as { readonly key?: unknown }).key;
      if (!isResolved(material)) {
        yield* checkPendingMaterial(material);
        // A generated key is replaced only for a type known to differ, so
        // it is never generated again for the type it has.
        const old = (olds as SshKeyProps | undefined)?.key ?? GENERATED;
        const keys = isRecord(material) ? Object.keys(material).sort().join(",") : "";
        if ("generate" in old && keys !== "privateKey,publicKey") {
          return yield* invalid(
            keys === "generate" ? "key.generate" : "key",
            "is not known at plan, and the key is a generated one, which is replaced only for another type. Declare the type as a literal.",
          );
        }
        return { action: "replace" } as const;
      }
      const desired = isResolved(news) ? yield* checkProps(news as SshKeyProps) : undefined;
      const declared = desired?.key ?? (yield* checkMaterial(material));
      if (!sameMaterial((olds as SshKeyProps | undefined)?.key, declared)) {
        return { action: "replace" } as const;
      }
      if (recorded.sshKeyId === undefined) return undefined;
      if (!(yield* keyExists(recorded))) return { action: "replace" } as const;
      if ((yield* strays(recorded, recorded.sshKeyId)).length > 0) {
        return { action: "update" } as const;
      }
      if (desired === undefined) return undefined;
      const live = yield* findKey(recorded.sshKeyId);
      if (live === undefined || recorded.markerValue === undefined) {
        return { action: "update" } as const;
      }
      const name = desired.name ?? recorded.name;
      const declaredRow = {
        name,
        description: recorded.markerValue,
        publicKey: recorded.publicKey,
      };
      return unapplied(live, declaredRow).length > 0 ? ({ action: "update" } as const) : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new SshKeyRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, SshKeyTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.sshKeyId === undefined) return output;
        // The live row, so drift sees a changed name and repairs it.
        const live = yield* findKey(recorded.sshKeyId);
        if (live === undefined) return undefined;
        const expected = workloadMarker(yield* currentOwner(fqn), "created", live.sshKeyId);
        if (!witnessed(live.description, recorded, expected)) {
          return yield* new SshKeyOwnershipChanged({
            sshKeyId: live.sshKeyId,
            reason: "description",
          });
        }
        if (live.publicKey !== recorded.publicKey) {
          return yield* new SshKeyOwnershipChanged({
            sshKeyId: live.sshKeyId,
            reason: "publicKey",
          });
        }
        return { ...recorded, name: live.name };
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here: a private key in a
      // field the plan prints never reaches it. With a row, it recovers a
      // create that was recorded, and the props are the ones it was sent with.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as SshKeyProps);
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no key is claimed by its name.
      return undefined;
    }),

    /**
     * Every key an Alchemy stack created on the target, from any stack and
     * stage: those whose description is a `created` marker naming the
     * key's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the origin of
     * the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      return (yield* SshKeyApi.all()).flatMap((row) => {
        const marker = row.description === null ? undefined : decodeMarker(row.description);
        if (marker?.origin !== "created" || marker.projectId !== row.sshKeyId) return [];
        return [
          {
            sshKeyId: row.sshKeyId,
            name: row.name,
            publicKey: row.publicKey,
            target: stamp,
            markerValue: row.description!,
          } satisfies SshKeyAttributes,
        ];
      });
    }),

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new SshKeyRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, SshKeyTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      yield* admit(stamp);
      yield* target.assertWritable;
      const owner = yield* currentOwner(fqn);
      const name = desired.name ?? (yield* createPhysicalName({ id, instanceId }));
      let current = recorded?.sshKeyId === undefined ? undefined : recorded;
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          current = {
            sshKeyId: found.sshKeyId,
            name: found.name,
            publicKey: found.publicKey,
            target: stamp,
            ...(recorded.material === undefined ? {} : { material: recorded.material }),
            attempt: recorded.attempt,
            ...(recorded.earlierPublicKeys === undefined
              ? {}
              : { earlierPublicKeys: recorded.earlierPublicKeys }),
          };
        }
      }
      if (current === undefined) {
        // A generated private key lives only in memory and in Dokploy.
        const pair =
          "generate" in desired.key ? yield* generatePair(desired.key.generate) : desired.key;
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it and this public key: never one
        // by its name.
        const token = recorded?.attempt ?? randomUUID();
        // A retry of a generated key sends a new pair, so the one the
        // earlier attempt sent is kept to find the row it may still make.
        const earlierPublicKeys =
          recorded === undefined || recorded.publicKey === pair.publicKey
            ? recorded?.earlierPublicKeys
            : [recorded.publicKey, ...(recorded.earlierPublicKeys ?? [])].slice(
                0,
                MAX_EARLIER_PUBLIC_KEYS,
              );
        const attempt = {
          attempt: token,
          target: stamp,
          publicKey: pair.publicKey,
          material: originOf(desired.key),
          ...(earlierPublicKeys === undefined ? {} : { earlierPublicKeys }),
        };
        const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
        if (!(yield* checkpoint(attempt))) return yield* new SshKeyRepairNeedsDeploy({ fqn });
        const sent = yield* Effect.result(
          SshKeyApi.create({
            name,
            description: attemptDescription(token),
            privateKey: pair.privateKey,
            publicKey: pair.publicKey,
            organizationId: stamp.organizationId,
          }),
        );
        const refused = Result.isFailure(sent) ? sent.failure : undefined;
        // The one refusal that proves no row was inserted.
        if (refused?._tag === "Dokploy.SshKeyInputRefused") return yield* refused;
        // Before v0.31.11 the answer has no id. Use the same token lookup
        // on every release, including after a lost answer.
        const made = yield* findAttempt(attempt);
        if (made === undefined) {
          // A 400 is an answer: Dokploy refused, and inserted nothing.
          if (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
            return yield* refused;
          }
          return yield* new SshKeyCreateUnconfirmed({ fqn });
        }
        current = {
          sshKeyId: made.sshKeyId,
          name: made.name,
          publicKey: made.publicKey,
          target: stamp,
          material: attempt.material,
          attempt: token,
          ...(earlierPublicKeys === undefined ? {} : { earlierPublicKeys }),
        };
        yield* checkpoint(current);
      }
      // The engine resumes a key it was deleting with the props declared
      // now, which may name other key material; every other run replaces
      // the key for that first.
      if (!holds(desired.key, current)) {
        return yield* new SshKeyMaterialChanged({ sshKeyId: current.sshKeyId });
      }
      yield* removeKeys(yield* strays(current, current.sshKeyId));
      return yield* converge({ current, name, owner });
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, SshKeyTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const sshKeyId = recorded.sshKeyId ?? (yield* findAttempt(recorded))?.sshKeyId;
      const others = yield* strays(recorded, sshKeyId);
      const live = sshKeyId === undefined ? undefined : yield* findKey(sshKeyId);
      if (live === undefined) return yield* removeKeys(others);
      if (force === true) {
        // Nuke passes what `list` saw: a created marker naming this id.
        const listed =
          recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
        if (
          listed?.origin !== "created" ||
          listed.projectId !== live.sshKeyId ||
          live.description !== recorded.markerValue
        ) {
          return yield* new SshKeyOwnershipChanged({
            sshKeyId: live.sshKeyId,
            reason: "description",
          });
        }
      } else {
        const expected = workloadMarker(yield* currentOwner(fqn), "created", live.sshKeyId);
        if (!witnessed(live.description, recorded, expected)) {
          return yield* new SshKeyOwnershipChanged({
            sshKeyId: live.sshKeyId,
            reason: "description",
          });
        }
      }
      if (live.publicKey !== recorded.publicKey) {
        return yield* new SshKeyOwnershipChanged({ sshKeyId: live.sshKeyId, reason: "publicKey" });
      }
      yield* removeKeys([...others, live.sshKeyId]);
    }),
  });
