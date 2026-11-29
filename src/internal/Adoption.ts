/**
 * What a destroy may do with the object a resource holds:
 *
 * - `unclaimed`: the adoption never completed, so the object was only a
 *   candidate and is left alone.
 * - `keep`: the stack adopted the object and `deleteAdopted` is not set, so
 *   the object stays.
 * - `delete`: the stack created the object, or adopted it with
 *   `deleteAdopted` set.
 *
 * Each resource decides what keeping means and how to delete.
 */
export type AdoptedDeletion = "unclaimed" | "keep" | "delete";

export const adoptedDeletion = (
  output: { readonly claimed: boolean; readonly adopted?: boolean },
  props: { readonly deleteAdopted?: boolean } | undefined,
): AdoptedDeletion => {
  if (output.claimed === false) return "unclaimed";
  if (output.adopted === true && props?.deleteAdopted !== true) return "keep";
  return "delete";
};
