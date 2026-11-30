import { decodeMarker, encodeMarker, isOwner, type Owner } from "./ProjectMarker.ts";

/**
 * Ownership markers for workloads such as applications. A workload carries
 * its marker in a Swarm label, which Dokploy stores in `labelsSwarm` and
 * hands to the containers at the next deploy. A Compose holds it in its
 * row's `description`, and its rendered file gives it to every service as
 * the same label. The functions take the value from wherever the caller
 * reads it. The value has the same
 * encoding as a project marker tag's name, with the workload's own id in
 * place of the project id:
 *
 * ```
 * alchemy-owner/v1/<origin>/<stack>/<stage>/<logical id>/<workload id>
 * ```
 */
export const MARKER_LABEL = "run.alchemy.owner";

/** The marker value for `owner` on the workload `id`. */
export const workloadMarker = (owner: Owner, origin: "created" | "adopted", id: string): string =>
  encodeMarker({ ...owner, origin, projectId: id });

/** The value of the marker label, or `undefined` when the labels have none. */
export const markerLabel = (
  labels: Readonly<Record<string, string>> | null | undefined,
): string | undefined => labels?.[MARKER_LABEL];

/**
 * What the marker label says about the workload `id` and `owner`:
 *
 * - `none`: no label, a value that does not decode, or a marker that names
 *   another id, such as the copy `project.duplicate` makes. It proves
 *   nothing.
 * - `own`: a marker for this id and this owner, with its origin.
 * - `foreign`: a marker for this id and another stack, stage or logical id.
 */
export type MarkerReading =
  | { readonly kind: "none" }
  | { readonly kind: "own"; readonly origin: "created" | "adopted"; readonly value: string }
  | { readonly kind: "foreign"; readonly owner: string };

export const readMarker = (value: string | undefined, id: string, owner: Owner): MarkerReading => {
  const marker = value === undefined ? undefined : decodeMarker(value);
  if (marker === undefined || marker.projectId !== id) return { kind: "none" };
  if (!isOwner(marker, owner)) {
    return { kind: "foreign", owner: `${marker.stack}/${marker.stage}/${marker.logicalId}` };
  }
  return { kind: "own", origin: marker.origin, value: value! };
};

/**
 * The labels with the marker set to `value`, every other key kept. Dokploy
 * replaces the whole map on update, so pass the labels of the latest read:
 * a label another writer adds after it is lost.
 */
export const withMarker = (
  labels: Readonly<Record<string, string>> | null,
  value: string,
): Readonly<Record<string, string>> => ({ ...labels, [MARKER_LABEL]: value });

/** The labels without the marker, every other key kept. */
export const withoutMarker = (
  labels: Readonly<Record<string, string>> | null,
): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(labels ?? {}).filter(([key]) => key !== MARKER_LABEL));
