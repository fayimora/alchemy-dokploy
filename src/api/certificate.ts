import { createHash } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Redacted, Schema, SchemaGetter } from "effect";
import { mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";

// `certificates.create`, `one`, `all` and `update` answer the row with its
// private key in plain text; Dokploy stores it as sent
// (`deps-a/certificate/certificates.one.json`). No schema here names it, so
// it is dropped while decoding. The certificate chain is public, but only
// its SHA-256 is kept, to compare with what was sent.

/** No certificate with this id exists in the caller's organization. */
export class CertificateNotFound extends Data.TaggedError("Dokploy.CertificateNotFound")<{
  readonly certificateId: string;
}> {
  override get message() {
    return `Dokploy has no certificate ${this.certificateId}.`;
  }
}

/**
 * Dokploy refused the certificate's fields before writing anything: a
 * field missing (`certificates.create.missing-fields.json`).
 */
export class CertificateInputRefused extends Data.TaggedError("Dokploy.CertificateInputRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the certificate's fields, so nothing was written.";
  }
}

// `certificates.one`, `update` and `remove` answer a missing id with a 404
// (`certificates.one.after-remove.json`, `certificates.remove.not-found.json`).
const missing = (certificateId: string) =>
  whenNotFound(/^Certificate not found$/, () => new CertificateNotFound({ certificateId }));

/** The hex SHA-256 of the text Dokploy stores as `certificateData`. */
export const certificateDataSha256 = (certificateData: string): string =>
  createHash("sha256").update(certificateData).digest("hex");

const CertificateFields = {
  certificateId: Schema.String,
  name: Schema.String,
  /** The folder under Traefik's `dynamic/certificates/` that holds the files. */
  certificatePath: Schema.String,
  autoRenew: Schema.NullOr(Schema.Boolean),
  serverId: Schema.NullOr(Schema.String),
};

/**
 * A certificate row without its private key, with the chain only as its
 * SHA-256. Fixtures: `certificates.create.json`, `certificates.one.json`,
 * `certificates.all.json`, `certificates.update.new-pair.json`.
 */
export const CertificateRow = Schema.Struct({
  ...CertificateFields,
  certificateData: Schema.String,
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      ...CertificateFields,
      /** See {@link certificateDataSha256}. */
      certificateDataSha256: Schema.String,
    }),
    {
      decode: SchemaGetter.transform(({ certificateData, ...row }) => ({
        ...row,
        certificateDataSha256: certificateDataSha256(certificateData),
      })),
      encode: SchemaGetter.transform(({ certificateDataSha256: _, ...row }) => ({
        ...row,
        certificateData: "",
      })),
    },
  ),
);
export type CertificateRow = typeof CertificateRow.Type;

/**
 * Store a certificate and write its files, on the Dokploy host or, with
 * `serverId`, on that server over SSH. Dokploy requires `organizationId`,
 * inserts the row and writes the files in separate steps, and answers the
 * row; a failed SSH write fails the request after the row is inserted
 * (`createCertificate` in `P/services/certificate.ts`). Never renewed by
 * Dokploy. The private key is unwrapped only into the request. Sent once,
 * never retried.
 */
export const create = (input: {
  readonly name: string;
  readonly certificateData: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly organizationId: string;
  readonly serverId?: string;
}) =>
  Dokploy.certificates
    .createCertificate({ ...input, privateKey: Redacted.value(input.privateKey), autoRenew: false })
    .pipe(
      mutation(
        "certificates.create",
        CertificateRow,
        whenBadRequest(/^Input validation failed$/, () => new CertificateInputRefused()),
      ),
    );

export const one = (certificateId: string) =>
  Dokploy.certificates
    .getCertificate({ certificateId })
    .pipe(query("certificates.one", CertificateRow, missing(certificateId)));

/** Every certificate of the caller's organization. */
export const all = () =>
  Dokploy.certificates
    .listCertificates({})
    .pipe(query("certificates.all", Schema.Array(CertificateRow)));

/**
 * Write the name and the pair. Dokploy rewrites the files only when the
 * pair is sent (`certificates.update.name-only.json`,
 * `certificates.update.new-pair.json`), so both are always sent. Sent once.
 */
export const update = (input: {
  readonly certificateId: string;
  readonly name: string;
  readonly certificateData: string;
  readonly privateKey: Redacted.Redacted<string>;
}) =>
  Dokploy.certificates
    .updateCertificate({ ...input, privateKey: Redacted.value(input.privateKey) })
    .pipe(mutation("certificates.update", CertificateRow, missing(input.certificateId)));

/** Delete the files, then the row. Answers `true` (`certificates.remove.json`). Sent once. */
export const remove = (certificateId: string) =>
  Dokploy.certificates
    .deleteCertificate({ certificateId })
    .pipe(
      mutation("certificates.remove", Schema.Literal(true), missing(certificateId)),
      Effect.asVoid,
    );
