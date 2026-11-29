/**
 * Why destroy leaves the object a resource holds in Dokploy, or `undefined`
 * when the stack created it and may delete it:
 *
 * - `unclaimed`: the attributes do not say `claimed: true`, so the object
 *   is at most a candidate whose adoption never completed. A missing flag
 *   counts the same as `false`.
 * - `adopted`: the stack adopted the object, which existed before it, so
 *   destroy never deletes it. A missing `adopted` flag counts as adopted.
 *
 * Each resource decides what else, if anything, destroy does then.
 */
export const keptOnDestroy = (output: {
  readonly claimed?: boolean;
  readonly adopted?: boolean;
}): "unclaimed" | "adopted" | undefined => {
  if (output.claimed !== true) return "unclaimed";
  if (output.adopted !== false) return "adopted";
  return undefined;
};
