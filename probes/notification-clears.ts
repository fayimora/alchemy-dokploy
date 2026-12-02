import { field, jsonEqual } from "./lib.ts";

/** A full notification update's answer status and the channel row read right after it. */
export interface WrittenChannel {
  readonly status: number;
  readonly channel: unknown;
}

/**
 * Whether a full update cleared each optional channel field. The update
 * before it must have answered 200 and read back each field as `seeded`,
 * a value other than the clear one; the clear must have answered 200 and
 * read back each field of `clears` as sent and each of `omitted` as null.
 * A 200 that leaves a seeded value in place is no clear.
 */
export const clearedEachField = (input: {
  readonly seeded: Readonly<Record<string, unknown>>;
  readonly clears: Readonly<Record<string, unknown>>;
  readonly omitted: ReadonlyArray<string>;
  readonly seed: WrittenChannel;
  readonly clear: WrittenChannel;
}): boolean => {
  const cleared = {
    ...Object.fromEntries(input.omitted.map((key) => [key, null])),
    ...input.clears,
  };
  return (
    input.seed.status === 200 &&
    input.clear.status === 200 &&
    Object.entries(cleared).every(
      ([key, value]) =>
        input.seeded[key] !== undefined &&
        !jsonEqual(input.seeded[key], value) &&
        jsonEqual(field(input.seed.channel, key), input.seeded[key]) &&
        jsonEqual(field(input.clear.channel, key), value),
    )
  );
};
