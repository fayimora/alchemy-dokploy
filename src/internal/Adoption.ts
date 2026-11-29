/**
 * What a destroy may do with the object a resource holds:
 *
 * - `unclaimed`: the attributes do not say `claimed: true`, so the object
 *   is at most a candidate whose adoption never completed, and is left
 *   alone. A missing flag counts the same as `false`.
 * - `keep`: the stack adopted the object and `deleteAdopted` is not set, so
 *   the object stays.
 * - `delete`: the stack created the object, or adopted it with
 *   `deleteAdopted` set.
 *
 * Each resource decides what keeping means and how to delete.
 */
export type AdoptedDeletion = "unclaimed" | "keep" | "delete";

export const adoptedDeletion = (
  output: { readonly claimed?: boolean; readonly adopted?: boolean },
  props: { readonly deleteAdopted?: boolean } | undefined,
): AdoptedDeletion => {
  if (output.claimed !== true) return "unclaimed";
  if (output.adopted === true && props?.deleteAdopted !== true) return "keep";
  return "delete";
};
