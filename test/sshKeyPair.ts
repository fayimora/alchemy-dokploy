import {
  createPrivateKey,
  generateKeyPairSync,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";

// Key pairs for SSH key tests, made in process: the private key in the
// OpenSSH format `ssh-keygen` writes, or as PKCS#1 RSA PEM, and the
// public key as an OpenSSH line.

const sshString = (data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
};
const text = (value: string) => sshString(Buffer.from(value));
const uint32 = (value: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};
const mpint = (data: Buffer) =>
  sshString((data[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), data]) : data);
const field = (jwk: Record<string, unknown>, name: string) =>
  Buffer.from(String(jwk[name]), "base64url");

export interface TestPair {
  readonly privateKey: string;
  readonly publicKey: string;
}

/** Overrides for an OpenSSH private key that is not what `ssh-keygen` writes. */
export interface OpenSshOptions {
  readonly cipher?: string;
  /** The public key the private part repeats, for Ed25519, instead of the true one. */
  readonly innerPublic?: Buffer;
  /** The public key the 64-byte Ed25519 secret ends with, instead of the true one. */
  readonly secretPublic?: Buffer;
  /** The public key blob of the header, instead of the true one. */
  readonly headerBlob?: Buffer;
  /** RSA private parts taken from another key. OpenSSH keys hold no `dp` or `dq`. */
  readonly foreign?: ReadonlyArray<"d" | "p" | "q" | "qi" | "dp" | "dq">;
  /** Padding bytes of zero instead of 1, 2, 3 and on. */
  readonly zeroPadding?: boolean;
  /** Bytes after the private part. */
  readonly trailing?: Buffer;
  /** RSA parts instead of the key's own, the modulus in the public key too. */
  readonly parts?: Partial<Record<"n" | "d", Buffer>>;
}

const openSshPem = (publicBlob: Buffer, inner: Buffer, options: OpenSshOptions) => {
  const check = uint32(0x5eed1234);
  let body = Buffer.concat([check, check, inner, text("alchemy-test")]);
  for (let pad = 1; body.length % 8 !== 0; pad++) {
    body = Buffer.concat([body, Buffer.from([options.zeroPadding ? 0 : pad])]);
  }
  const cipher = options.cipher ?? "none";
  const bytes = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    text(cipher),
    text(cipher === "none" ? "none" : "bcrypt"),
    sshString(Buffer.alloc(0)),
    uint32(1),
    sshString(options.headerBlob ?? publicBlob),
    sshString(body),
    options.trailing ?? Buffer.alloc(0),
  ]);
  const lines = bytes.toString("base64").match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
};

const rsaPublic = (jwk: Record<string, unknown>) =>
  Buffer.concat([text("ssh-rsa"), mpint(field(jwk, "e")), mpint(field(jwk, "n"))]);

const line = (blob: Buffer) => {
  const type = blob.subarray(4, 4 + blob.readUInt32BE(0)).toString();
  return `${type} ${blob.toString("base64")} alchemy-test`;
};

/** A fresh Ed25519 pair, the private key in OpenSSH format. */
export const ed25519Pair = (options: OpenSshOptions = {}): TestPair => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as Record<string, unknown>;
  const seed = field(jwk, "d");
  const pub = field(jwk, "x");
  const blob = Buffer.concat([text("ssh-ed25519"), sshString(pub)]);
  const inner = Buffer.concat([
    text("ssh-ed25519"),
    sshString(options.innerPublic ?? pub),
    sshString(Buffer.concat([seed, options.secretPublic ?? options.innerPublic ?? pub])),
  ]);
  return { privateKey: openSshPem(blob, inner, options), publicKey: line(blob) };
};

const rsaKey = (): KeyObject => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

/** The JWK of a fresh RSA key, with the private parts `foreign` names taken from another. */
const rsaJwk = (foreign: OpenSshOptions["foreign"] = []) => {
  const jwk = rsaKey().export({ format: "jwk" }) as Record<string, unknown>;
  if (foreign.length === 0) return jwk;
  const other = rsaKey().export({ format: "jwk" }) as Record<string, unknown>;
  return { ...jwk, ...Object.fromEntries(foreign.map((name) => [name, other[name]])) };
};

const rsaOpenSshOf = (key: Record<string, unknown>, options: OpenSshOptions): TestPair => {
  const jwk = {
    ...key,
    ...Object.fromEntries(
      Object.entries(options.parts ?? {}).map(([name, part]) => [name, part.toString("base64url")]),
    ),
  };
  const blob = rsaPublic(jwk);
  const inner = Buffer.concat([
    text("ssh-rsa"),
    ...["n", "e", "d", "qi", "p", "q"].map((name) => mpint(field(jwk, name))),
  ]);
  return { privateKey: openSshPem(blob, inner, options), publicKey: line(blob) };
};

const rsaPemOf = (jwk: Record<string, unknown>): TestPair => {
  const key = createPrivateKey({ key: jwk as JsonWebKey, format: "jwk" });
  return {
    privateKey: key.export({ type: "pkcs1", format: "pem" }).toString(),
    publicKey: line(rsaPublic(jwk)),
  };
};

/** A fresh RSA pair, the private key in OpenSSH format. */
export const rsaOpenSshPair = (options: OpenSshOptions = {}): TestPair =>
  rsaOpenSshOf(rsaJwk(options.foreign), options);

/**
 * A fresh RSA pair, the private key as PKCS#1 PEM (`BEGIN RSA PRIVATE KEY`).
 * A foreign `d` keeps the key's own CRT exponents.
 */
export const rsaPemPair = (options: Pick<OpenSshOptions, "foreign"> = {}): TestPair =>
  rsaPemOf(rsaJwk(options.foreign));

/** One fresh RSA key as two pairs with one public key: PKCS#1 PEM, then OpenSSH format. */
export const rsaReencoded = (): readonly [TestPair, TestPair] => {
  const jwk = rsaJwk();
  return [rsaPemOf(jwk), rsaOpenSshOf(jwk, {})];
};

/** The same RSA key as {@link rsaPemPair}, but as PKCS#8 PEM, which Dokploy refuses. */
export const rsaPkcs8Pair = (): TestPair => {
  const key = rsaKey();
  const jwk = key.export({ format: "jwk" }) as Record<string, unknown>;
  return {
    privateKey: key.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: line(rsaPublic(jwk)),
  };
};
