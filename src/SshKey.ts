import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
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
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { readInventory, sshKeyUsers } from "./internal/References.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { checkpointAttributes, refuseTypeChange, typeChangedMessage } from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.SshKey";

/**
 * The key pair: one Dokploy generates, of the type given, or one given.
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
  readonly sshKeyId?: undefined;
  readonly markerValue?: undefined;
}

type Recorded = SshKeyAttributes | SshKeyAttempt;

export type SshKey = Resource<"Dokploy.SshKey", SshKeyProps, SshKeyAttributes, never, Providers>;

/**
 * An SSH key pair Dokploy keeps for its organization, which applications
 * and Compose services clone private Git repositories with. Dokploy
 * generates it, or it is given.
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
 */
export const SshKey = Resource<SshKey>(TYPE);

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

// The formats Dokploy's `sshKeyCreate` accepts (`db/validations/index.ts`).
const RSA_PEM =
  /^-----BEGIN RSA PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)-----END RSA PRIVATE KEY-----\s*$/;
const OPENSSH_PEM =
  /^-----BEGIN OPENSSH PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)-----END OPENSSH PRIVATE KEY-----\s*$/;

const PUBLIC_KEY_TYPES = ["ssh-rsa", "ssh-ed25519"] as const;
// Far longer than the line of any RSA key OpenSSH makes.
const MAX_PUBLIC_LINE = 16_384;
const BLANK = /[ \t]/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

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
  if (line.includes("\n") || line.includes("\r")) return undefined;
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

/** Reads the SSH wire encoding; throws past the end. */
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
  return { uint32, string };
};

type Derived = { readonly blob: Buffer } | { readonly refused: string };

/** The public key blob of an unencrypted OpenSSH private key (`PROTOCOL.key` in OpenSSH). */
const fromOpenSsh = (base64: string): Derived => {
  const bytes = Buffer.from(base64.replaceAll("\n", ""), "base64");
  if (!bytes.subarray(0, OPENSSH_MAGIC.length).equals(OPENSSH_MAGIC)) {
    return { refused: "is not an OpenSSH private key." };
  }
  const outer = wireReader(bytes, OPENSSH_MAGIC.length);
  const cipher = outer.string().toString();
  const kdf = outer.string().toString();
  outer.string();
  if (cipher !== "none" || kdf !== "none") {
    return { refused: "is encrypted with a passphrase, which Dokploy cannot use." };
  }
  if (outer.uint32() !== 1) return { refused: "must hold exactly one key." };
  outer.string();
  const inner = wireReader(outer.string());
  if (inner.uint32() !== inner.uint32()) return { refused: "cannot be read." };
  const type = inner.string().toString();
  if (type === "ssh-ed25519") {
    inner.string();
    const secret = inner.string();
    if (secret.length !== 64) return { refused: "cannot be read." };
    // The secret is the 32-byte seed and the public key: derive from the seed.
    const key = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8, secret.subarray(0, 32)]),
      format: "der",
      type: "pkcs8",
    });
    const { x = "" } = createPublicKey(key).export({ format: "jwk" });
    return { blob: publicBlob.ed25519(Buffer.from(x, "base64url")) };
  }
  if (type === "ssh-rsa") {
    // The private part starts with the modulus and the public exponent.
    const n = inner.string();
    const e = inner.string();
    return { blob: publicBlob.rsa(e, n) };
  }
  return { refused: "must be an ssh-ed25519 or ssh-rsa key, the types Dokploy accepts." };
};

/** The public key blob of a PKCS#1 RSA PEM key. */
const fromRsaPem = (pem: string): Derived => {
  const key = createPublicKey(createPrivateKey(pem));
  const { e = "", n = "" } = key.export({ format: "jwk" });
  return { blob: publicBlob.rsa(Buffer.from(e, "base64url"), Buffer.from(n, "base64url")) };
};

/**
 * Fail unless `privateKey` and `publicKey` are in formats Dokploy accepts
 * and `publicKey` is the public half of `privateKey`. The refusal names
 * a field and never any key material.
 */
export const checkPair = (
  privateKey: string,
  publicKey: string,
): Effect.Effect<void, SshKeyInvalidProps> => {
  const line = parsePublicLine(publicKey);
  if (line === undefined) {
    return Effect.fail(
      invalid(
        "key.publicKey",
        "must be an ssh-ed25519 or ssh-rsa public key line, the formats Dokploy accepts.",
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
    derived = { refused: "cannot be read." };
  }
  if ("refused" in derived) return Effect.fail(invalid("key.privateKey", derived.refused));
  const type = wireReader(derived.blob).string().toString();
  if (line.type !== type || !line.blob.equals(derived.blob)) {
    return Effect.fail(invalid("key.publicKey", "is not the public half of key.privateKey."));
  }
  return Effect.void;
};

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
        return yield* invalid(
          "key.privateKey",
          "must be a Redacted string, so it stays out of logs.",
        );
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
 * A given public key is checked to be its private key's, so it names the
 * pair.
 */
const sameMaterial = (a: SshKeyMaterial | undefined, b: SshKeyMaterial | undefined) => {
  const old = a ?? GENERATED;
  const next = b ?? GENERATED;
  if ("generate" in old || "generate" in next) {
    return "generate" in old && "generate" in next && old.generate === next.generate;
  }
  return old.publicKey === next.publicKey;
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
 * The keys other than `own` that hold this resource's create token: made
 * by a create whose answer was lost, landing after a retry made its own.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string | undefined) {
  if (recorded.attempt === undefined) return [];
  const description = attemptDescription(recorded.attempt);
  return (yield* SshKeyApi.all())
    .filter((row) => row.description === description && row.sshKeyId !== own)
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
      ? Effect.fail(new SshKeyApi.SshKeyNotFound({ sshKeyId }))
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
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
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
      if (!isResolved(material)) return { action: "replace" } as const;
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
        return (yield* keyExists(recorded)) ? recorded : undefined;
      }
      const sshKeyId = (olds as { readonly sshKeyId?: unknown } | undefined)?.sshKeyId;
      if (sshKeyId !== undefined) {
        return yield* new SshKeyUnsupported({
          reason: "adoption",
          id: typeof sshKeyId === "string" ? sshKeyId : undefined,
        });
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
            attempt: recorded.attempt,
          };
        }
      }
      if (current === undefined) {
        // A generated private key lives only in memory and in Dokploy.
        const pair =
          "generate" in desired.key ? yield* SshKeyApi.generate(desired.key.generate) : desired.key;
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it and this public key: never one
        // by its name.
        const token = recorded?.attempt ?? randomUUID();
        const attempt = { attempt: token, target: stamp, publicKey: pair.publicKey };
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
        // Dokploy answers no id: the row is found by its token. Its handler
        // has finished once an answer arrives, so then the lookup is final.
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
          attempt: token,
        };
        yield* checkpoint(current);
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
