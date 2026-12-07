import { X509Certificate } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Schema } from "effect";
import { certificateDataSha256 } from "../api/certificate.ts";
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

/** What follows each `-----BEGIN` up to the end of its line. */
const PEM_BEGIN = /-----BEGIN([^\r\n]*)/g;

/**
 * Whether every PEM block of `pem` is a certificate: each line that opens
 * a block, read whole, so a label with hyphens inside is read whole too,
 * is exactly `-----BEGIN CERTIFICATE-----`. A chain that also holds a
 * private key, or any other block, would be written to the chain file as
 * sent, where Traefik serves no key and any read of the file returns it.
 */
export const onlyCertificates = (pem: string): boolean =>
  [...pem.matchAll(PEM_BEGIN)].every((match) => /^ CERTIFICATE-----[ \t]*$/.test(match[1]!));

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
  readonly certificateDataSha256: string;
  /** `undefined` when the chain Dokploy holds does not parse: Traefik serves nothing from it. */
  readonly leaf: Leaf | undefined;
}

/**
 * Every certificate of the caller's organization with the leaf of the
 * chain it holds now (`certificates.all`, `deps-a/certificate/certificates.all.json`).
 * The chain is reduced to its SHA-256 and its leaf inside the read's span,
 * so the span never ends with a row's chain text: a row made outside this
 * provider may hold a private key there.
 */
export const served = () =>
  Dokploy.certificates.listCertificates({}).pipe(
    queryNarrowed("certificates.all", Schema.Array(LiveRow), (rows) =>
      Effect.succeed(
        rows.map(({ certificateData, ...row }): ServedRow => {
          const leaf = parseChain(certificateData)?.[0];
          return {
            ...row,
            certificateDataSha256: certificateDataSha256(certificateData),
            leaf: leaf === undefined ? undefined : leafOf(leaf),
          };
        }),
      ),
    ),
  );
