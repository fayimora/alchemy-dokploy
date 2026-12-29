// How the rows of a server and a schedule show whose they are. They have no
// field that can hold an ownership marker: only the id state recorded shows
// whose a row is. A provider version for an earlier Dokploy release kept the
// create's token, and then the marker, in a `description` that Dokploy
// v0.32.0 dropped, so state it wrote may hold a token no row shows.

/** What state holds of an owned row. */
interface RecordedOwnership {
  readonly markerValue?: string;
  readonly attempt?: string;
  /**
   * The create sent the token in `name`. Absent when an older provider
   * version sent it, only in `description`.
   */
  readonly tokenInName?: true;
}

/**
 * What a create puts in the row's `name`, or in another field that will
 * hold its marker, until the declared name or the marker replaces it: a
 * random token only this attempt knows.
 */
export const attemptText = (token: string) => `alchemy-create-attempt/v1/${token}`;

/** Whether the row holds the recorded create token in its name. */
export const holdsToken = (row: { readonly name: string }, recorded: RecordedOwnership) =>
  recorded.attempt !== undefined &&
  recorded.tokenInName === true &&
  row.name === attemptText(recorded.attempt);

/** Whether the create sent its token only in `description`, so no row can show it. */
export const tokenIsLost = (recorded: RecordedOwnership) =>
  recorded.attempt !== undefined && recorded.tokenInName !== true;

/**
 * Whether the row state names by its id, or the create's token found, is
 * this resource's: it is, unless state records another owner's marker.
 */
export const isRecordedOwner = (recorded: RecordedOwnership, expected: string) =>
  recorded.markerValue === undefined || recorded.markerValue === expected;
