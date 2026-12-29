import { attemptText } from "./RowOwnership.ts";

/** What state records of a resource's claim on its row. */
interface Witness {
  /** The ownership marker, once a write recorded it. */
  readonly markerValue?: string | undefined;
  /** The create's token, until the marker is recorded. */
  readonly attempt?: string | undefined;
}

/**
 * Whether `value`, what the row's marker field holds, is this resource's
 * witness: the marker state recorded, or, before the marker was recorded,
 * the create's token, as `attempt` spells it, or the marker a write whose
 * answer was lost left.
 */
export const witnessed = (
  value: unknown,
  recorded: Witness,
  expected: string,
  attempt: (token: string) => string = attemptText,
) =>
  recorded.markerValue !== undefined
    ? recorded.markerValue === expected && value === expected
    : value === expected || (recorded.attempt !== undefined && value === attempt(recorded.attempt));
