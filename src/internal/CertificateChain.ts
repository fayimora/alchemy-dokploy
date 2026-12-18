import { createHash, X509Certificate } from "node:crypto";
import * as DokployCertificates from "@distilled.cloud/dokploy/certificates";
import { Effect, Redacted, Schema } from "effect";
import { queryNarrowed } from "../api/operation.ts";

// What a certificate chain says, read with `node:crypto`, and the
// certificate rows with the names their leaf serves. The chain is public;
// the private key Dokploy answers next to it is never decoded.

/** The leaf of a chain: the certificate Traefik presents first. */
export interface Leaf {
  /** Its DNS subject alternative names, lowercase; `*.` covers one label. */
  readonly names: ReadonlyArray<string>;
  /** When it becomes valid, as an ISO timestamp. */
  readonly validFrom: string;
  /** When it expires, as an ISO timestamp. */
  readonly notAfter: string;
  /** SHA-256 of its DER, in lowercase hex. */
  readonly fingerprint: string;
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g;

/** {@link PEM_BLOCK} without the global flag, for a test that keeps no state between calls. */
const PEM_BLOCK_WHOLE = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/;

/**
 * Whether `pem` is one or more certificate blocks and nothing else but
 * whitespace before, between and after them: no other block, no text,
 * no fragment of one. Text outside a block could be anything, such as
 * part of a private key pasted after the chain, and a block that is not
 * a certificate, such as a private key, has a label of its own, so
 * neither is left once the certificate blocks are taken out. Dokploy
 * writes a chain to the chain file as sent, where Traefik serves no key
 * and any read of the file returns it.
 */
export const certificatesAlone = (pem: string): boolean =>
  PEM_BLOCK_WHOLE.test(pem) && /^[ \t\r\n]*$/.test(pem.replace(PEM_BLOCK, ""));

/** The hex SHA-256 of a text, such as one Dokploy stores as `certificateData`. */
export const certificateDataSha256 = (certificateData: string): string =>
  createHash("sha256").update(certificateData).digest("hex");

/** What {@link chainSha256Of} answers for a text that is not a certificate chain alone. */
export const UNKNOWN_CHAIN_SHA256 = "unknown";

/**
 * The SHA-256 of a chain Dokploy holds, for an attribute, a log or an
 * error: only once the whole text is certificate blocks that parse,
 * with nothing but whitespace around them, as `checkProps` requires of
 * a chain this provider sends ({@link certificatesAlone}), and
 * {@link UNKNOWN_CHAIN_SHA256} otherwise. A row made outside this
 * provider may hold a private key, or part of one, next to its chain,
 * and a digest of that would fingerprint the key.
 */
export const chainSha256Of = (certificateData: string): string =>
  certificatesAlone(certificateData) && parseChain(certificateData) !== undefined
    ? certificateDataSha256(certificateData)
    : UNKNOWN_CHAIN_SHA256;

/**
 * The SHA-256 of whatever a row or a chain file holds, for comparing two
 * reads with each other and nothing else. It may fingerprint a private
 * key, so it stays in `Redacted` and is never recorded.
 */
export const chainDigestOf = (certificateData: string): Redacted.Redacted<string> =>
  Redacted.make(certificateDataSha256(certificateData));

/** Whether two {@link chainDigestOf} digests are of the same text. */
export const sameDigest = (
  one: Redacted.Redacted<string>,
  other: Redacted.Redacted<string> | string | null | undefined,
): boolean =>
  typeof other === "string"
    ? Redacted.value(one) === other
    : other !== null && other !== undefined && Redacted.value(one) === Redacted.value(other);

/** The certificates of a PEM chain in order, or `undefined` when there is none or one does not parse. */
export const parseChain = (pem: string): ReadonlyArray<X509Certificate> | undefined => {
  const blocks = pem.match(PEM_BLOCK) ?? [];
  if (blocks.length === 0) return undefined;
  try {
    return blocks.map((block) => new X509Certificate(block));
  } catch {
    return undefined;
  }
};

export const leafOf = (certificate: X509Certificate): Leaf => ({
  names: (certificate.subjectAltName ?? "")
    .split(", ")
    .filter((entry) => entry.startsWith("DNS:"))
    .map((entry) => entry.slice("DNS:".length).toLowerCase()),
  validFrom: new Date(certificate.validFrom).toISOString(),
  notAfter: new Date(certificate.validTo).toISOString(),
  fingerprint: certificate.fingerprint256.replaceAll(":", "").toLowerCase(),
});

/**
 * Whether one of `names` covers `host` as Traefik matches a name: equal,
 * ignoring case and a trailing dot, or `*.<rest>` for a host of exactly
 * one more label.
 */
export const covers = (names: ReadonlyArray<string>, host: string): boolean => {
  const wanted = host.toLowerCase().replace(/\.$/, "");
  const parent = wanted.slice(wanted.indexOf(".") + 1);
  return names.some((name) =>
    name.startsWith("*.") ? wanted.includes(".") && name.slice(2) === parent : name === wanted,
  );
};

const LiveRow = Schema.Struct({
  certificateId: Schema.String,
  name: Schema.String,
  certificatePath: Schema.String,
  serverId: Schema.NullOr(Schema.String),
  certificateData: Schema.String,
});

/** A certificate row with what its chain serves, never its private key. */
export interface ServedRow {
  readonly certificateId: string;
  readonly name: string;
  readonly certificatePath: string;
  readonly serverId: string | null;
  /** See {@link chainSha256Of}. */
  readonly certificateDataSha256: string;
  /** See {@link chainDigestOf}. */
  readonly chainDigest: Redacted.Redacted<string>;
  /** `undefined` when the chain Dokploy holds does not parse: Traefik serves nothing from it. */
  readonly leaf: Leaf | undefined;
}

/**
 * Every certificate of the caller's organization with the leaf of the
 * chain it holds now (`certificates.all`, `deps-a/certificate/certificates.all.json`).
 * The chain is reduced to its digests and its leaf inside the read's span,
 * so the span never ends with a row's chain text: a row made outside this
 * provider may hold a private key there.
 */
export const served = () =>
  DokployCertificates.listCertificates({}).pipe(
    queryNarrowed("certificates.all", Schema.Array(LiveRow), (rows) =>
      Effect.succeed(
        rows.map(({ certificateData, ...row }): ServedRow => {
          const leaf = parseChain(certificateData)?.[0];
          return {
            ...row,
            certificateDataSha256: chainSha256Of(certificateData),
            chainDigest: chainDigestOf(certificateData),
            leaf: leaf === undefined ? undefined : leafOf(leaf),
          };
        }),
      ),
    ),
  );
