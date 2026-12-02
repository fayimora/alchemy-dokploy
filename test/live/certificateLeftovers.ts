import type { ServedRow } from "../../src/internal/CertificateChain.ts";

/**
 * The certificates a live certificate test run left, as the shared
 * leftover sweep does not know certificates: each certificate `markers`
 * records, by id, while its name still holds that marker, and any whose
 * leaf names only `host`, the run's random host, such as one a create
 * whose answer was lost made. Another run's certificates stay.
 */
export const leftoverCertificates = (
  rows: ReadonlyArray<ServedRow>,
  host: string,
  markers: ReadonlyMap<string, string>,
): ReadonlyArray<ServedRow> =>
  rows.filter(
    (row) =>
      markers.get(row.certificateId) === row.name ||
      (row.leaf !== undefined &&
        row.leaf.names.length > 0 &&
        row.leaf.names.every((name) => name === host)),
  );
