// How the rows of a server and a schedule show whose they are. Through
// v0.31.13 their `description` holds the create's token, then the ownership
// marker. Dokploy v0.32.0 dropped that column: a row then has no
// `description` field at all, and only the id state recorded shows whose it
// is. A row whose field is there but `null` is an older release's, whose
// marker is gone.

/** The parts of a row that show whose it is. */
export interface OwnedRow {
  readonly name: string;
  /** Absent from Dokploy v0.32.0 on; `null` is an empty description. */
  readonly description?: string | null;
}

/** What state holds of an owned row. */
interface RecordedOwnership {
  readonly markerValue?: string;
  readonly attempt?: string;
  /**
   * The create sent the token in `name` too. Absent when an older provider
   * version sent it, only in `description`.
   */
  readonly tokenInName?: true;
}

/**
 * What a create puts in the row until the marker and the declared name
 * replace it: a random token only this attempt knows. It goes in both
 * `name`, which every release keeps, and `description`.
 */
export const attemptText = (token: string) => `alchemy-create-attempt/v1/${token}`;

/** Whether the row's release keeps a `description`, and so the marker. */
export const keepsDescription = (row: OwnedRow) => row.description !== undefined;

/**
 * Whether the row holds the recorded create token: in its description, or
 * in its name when the create sent it there.
 */
export const holdsToken = (row: OwnedRow, recorded: RecordedOwnership) =>
  recorded.attempt !== undefined &&
  (row.description === attemptText(recorded.attempt) ||
    (recorded.tokenInName === true && row.name === attemptText(recorded.attempt)));

/**
 * Whether one of `rows` may be the recorded create's although none holds
 * its token: the create sent it only in `description`, which the rows no
 * longer have.
 */
export const mayBeUnidentified = (rows: ReadonlyArray<OwnedRow>, recorded: RecordedOwnership) =>
  recorded.tokenInName !== true && rows.some((row) => !keepsDescription(row));

/**
 * Whether the row, read by the id state records or found by the create's
 * token, is this resource's. Where it has a `description`, that must be the
 * marker state recorded or, before the marker was recorded, the create's
 * token or the marker a write whose answer was lost left. Where it has
 * none, the id is the proof, unless state records another owner's marker.
 */
export const isWitnessed = (row: OwnedRow, recorded: RecordedOwnership, expected: string) => {
  if (recorded.markerValue !== undefined && recorded.markerValue !== expected) return false;
  if (!keepsDescription(row)) return true;
  return (
    row.description === expected ||
    (recorded.markerValue === undefined &&
      recorded.attempt !== undefined &&
      row.description === attemptText(recorded.attempt))
  );
};
