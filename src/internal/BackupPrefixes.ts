// Dokploy writes the whole backup row, including its prefix. If a request
// times out, it can still overwrite the prefix after a later deploy succeeds.
// Keep enough evidence to recognize that row and any delayed duplicate create.

/** What state records of a row's prefixes. */
export interface PrefixRecord {
  /** The prefix the row was last confirmed to hold. */
  readonly prefix: string;
  /** The token sent on create, retained after the ownership marker replaces it. */
  readonly attempt?: string | undefined;
  /**
   * One prefix per update that may still take effect. Repeated values
   * represent separate requests, not duplicates to discard.
   */
  readonly unconfirmedPrefixes?: ReadonlyArray<string> | undefined;
  /** The prefix the create's token was sent with, while `prefix` differs from it. */
  readonly createPrefix?: string | undefined;
}

/** Every prefix a row of this resource may hold: the confirmed one, and those of lost writes. */
export const claimedPrefixes = (record: PrefixRecord): ReadonlyArray<string> => [
  record.prefix,
  ...(record.unconfirmedPrefixes ?? []),
];

/**
 * A change from the confirmed prefix to an outstanding one accounts for
 * one request. Seeing the confirmed prefix again tells us nothing about
 * outstanding writes, even if they sent that same prefix.
 */
export const stillUnconfirmed = (
  record: PrefixRecord,
  rowPrefix: string,
): ReadonlyArray<string> => {
  const lost = record.unconfirmedPrefixes ?? [];
  const index = rowPrefix === record.prefix ? -1 : lost.indexOf(rowPrefix);
  return index < 0 ? lost : [...lost.slice(0, index), ...lost.slice(index + 1)];
};

/** A delayed duplicate create uses the original prefix, even after later updates. */
export const createPrefixOf = (record: PrefixRecord) => record.createPrefix ?? record.prefix;

/**
 * Replace the prefix history. Store the original prefix separately only
 * when it differs and we have a token to identify duplicate creates.
 */
export const withPrefixes = <A extends PrefixRecord>(
  attr: A,
  prefix: string,
  unconfirmed: ReadonlyArray<string>,
  origin: string,
): A => {
  const { unconfirmedPrefixes: _unconfirmed, createPrefix: _create, ...rest } = attr;
  return {
    ...rest,
    prefix,
    ...(unconfirmed.length === 0 ? {} : { unconfirmedPrefixes: [...unconfirmed] }),
    ...(attr.attempt !== undefined && origin !== prefix ? { createPrefix: origin } : {}),
  } as A;
};
