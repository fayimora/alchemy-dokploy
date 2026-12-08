import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Redacted, Schema } from "effect";
import {
  certificateDataSha256,
  chainDigestOf,
  chainSha256Of,
} from "../internal/CertificateChain.ts";
import {
  mutation,
  queryNarrowed,
  whenBadRequest,
  whenNotFound,
  type ErrorRule,
} from "./operation.ts";

export { certificateDataSha256 };

// `certificates.create`, `one`, `all` and `update` answer the row with its
// private key in plain text; Dokploy stores it as sent
// (`deps-a/certificate/certificates.one.json`). No schema here names it, so
// it is dropped while decoding. The certificate chain is public, but a row
// made outside this provider may hold a private key there too, so the
// chain is reduced to its digests inside the read's span.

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

const CertificateFields = {
  certificateId: Schema.String,
  name: Schema.String,
  /** The folder under Traefik's `dynamic/certificates/` that holds the files. */
  certificatePath: Schema.String,
  autoRenew: Schema.NullOr(Schema.Boolean),
  serverId: Schema.NullOr(Schema.String),
};

const AnsweredRow = Schema.Struct({ ...CertificateFields, certificateData: Schema.String });

/**
 * A certificate row without its private key, with the chain only as its
 * digests. Fixtures: `certificates.create.json`, `certificates.one.json`,
 * `certificates.all.json`, `certificates.update.new-pair.json`.
 */
export interface CertificateRow {
  readonly certificateId: string;
  readonly name: string;
  /** The folder under Traefik's `dynamic/certificates/` that holds the files. */
  readonly certificatePath: string;
  readonly autoRenew: boolean | null;
  readonly serverId: string | null;
  /**
   * The SHA-256 of the chain, or `unknown` when it holds anything but
   * certificates that parse (`chainSha256Of` in `CertificateChain.ts`).
   */
  readonly certificateDataSha256: string;
  /** The SHA-256 of whatever the row holds, for comparison only (`chainDigestOf`). */
  readonly chainDigest: Redacted.Redacted<string>;
}

const rowOf = ({ certificateData, ...row }: typeof AnsweredRow.Type): CertificateRow => ({
  ...row,
  certificateDataSha256: chainSha256Of(certificateData),
  chainDigest: chainDigestOf(certificateData),
});

/**
 * Decode a row inside the operation's span, which then ends with it in
 * `Redacted`, so no span ends with a digest of what a row made outside
 * this provider holds.
 */
const row = <Rules extends ReadonlyArray<ErrorRule<any>>>(operation: string, ...rules: Rules) =>
  queryNarrowed(operation, AnsweredRow, (answered) => Effect.succeed(rowOf(answered)), ...rules);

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
      Dokploy.Retry.none,
      row(
        "certificates.create",
        whenBadRequest(/^Input validation failed$/, () => new CertificateInputRefused()),
      ),
    );

export const one = (certificateId: string) =>
  Dokploy.certificates
    .getCertificate({ certificateId })
    .pipe(row("certificates.one", missing(certificateId)));

/** Every certificate of the caller's organization. */
export const all = () =>
  Dokploy.certificates
    .listCertificates({})
    .pipe(
      queryNarrowed("certificates.all", Schema.Array(AnsweredRow), (rows) =>
        Effect.succeed(rows.map(rowOf)),
      ),
    );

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
    .pipe(Dokploy.Retry.none, row("certificates.update", missing(input.certificateId)));

/** Delete the files, then the row. Answers `true` (`certificates.remove.json`). Sent once. */
export const remove = (certificateId: string) =>
  Dokploy.certificates
    .deleteCertificate({ certificateId })
    .pipe(
      mutation("certificates.remove", Schema.Literal(true), missing(certificateId)),
      Effect.asVoid,
    );
