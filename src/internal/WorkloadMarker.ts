import { createHash } from "node:crypto";
import {
  decodeMarker,
  encodeMarker,
  isOwner,
  MARKER_PREFIX,
  type Marker,
  type Owner,
} from "./ProjectMarker.ts";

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
  // A Service's row is never an application's to claim, whatever its marker says.
  if (value !== undefined && isServiceMarker(value)) {
    const service = decodeServiceMarker(value);
    return {
      kind: "foreign",
      owner:
        service === undefined
          ? "a Dokploy Service"
          : `${service.stack}/${service.stage}/${service.logicalId}`,
    };
  }
  const marker = value === undefined ? undefined : decodeMarker(value);
  if (marker === undefined || marker.projectId !== id) return { kind: "none" };
  if (!isOwner(marker, owner)) {
    return { kind: "foreign", owner: `${marker.stack}/${marker.stage}/${marker.logicalId}` };
  }
  return { kind: "own", origin: marker.origin, value: value! };
};

/**
 * Every Service marker starts with this, whatever its version. The prefix
 * says both who owns the application and that a Service, not an
 * Application, does: one label, so the kind cannot be lost apart from the
 * owner. An Application never claims a row whose marker has it, valid or
 * not, and a Service never claims one with an Application's marker.
 */
const SERVICE_PREFIX = "alchemy-service/";
const SERVICE_MARKER_PREFIX = `${SERVICE_PREFIX}v1/`;

/** Whether a marker value is a Service's, whether or not it decodes. */
export const isServiceMarker = (value: string): boolean => value.startsWith(SERVICE_PREFIX);

/**
 * The name a Service's create gives its row: the generated name base, then
 * a random token only that attempt knows. The row carries no marker until
 * a second write, and an Application never claims it in between.
 */
export const serviceAttemptName = (base: string, token: string): string =>
  `${base} alchemy-attempt-${token}`;

/** Whether `appName` is `base` with the six characters Dokploy appends. */
export const matchesBase = (appName: string, base: string) =>
  appName.length === base.length + 7 &&
  appName.startsWith(`${base}-`) &&
  /^[a-z0-9]{6}$/.test(appName.slice(base.length + 1));

/**
 * A {@link serviceAttemptName}: a generated name base, then a token that is
 * a version 4 UUID without its dashes, as a Service create draws it.
 */
const SERVICE_ATTEMPT =
  /^([a-z0-9-]{1,48}) alchemy-attempt-[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/;

/**
 * Whether a row's `name` and `appName` are those a Service create gives
 * it: the name of {@link serviceAttemptName}, and `appName` its base with
 * the six characters Dokploy appends.
 */
export const isServiceAttemptName = (name: string, appName: string): boolean => {
  const base = SERVICE_ATTEMPT.exec(name)?.[1];
  return base !== undefined && matchesBase(appName, base);
};

/**
 * The marker a Service writes on the application `id` it created:
 *
 * ```
 * alchemy-service/v1/created/<stack>/<stage>/<logical id>/<application id>
 * ```
 *
 * with the segments of a project marker. A Service never adopts, so there
 * is no other origin.
 */
export const serviceMarker = (owner: Owner, id: string): string =>
  SERVICE_MARKER_PREFIX +
  encodeMarker({ ...owner, origin: "created", projectId: id }).slice(MARKER_PREFIX.length);

/** The Service marker `value` encodes, or `undefined` when it is not a well-formed one. */
export const decodeServiceMarker = (value: string): Marker | undefined => {
  if (!value.startsWith(SERVICE_MARKER_PREFIX)) return undefined;
  const marker = decodeMarker(MARKER_PREFIX + value.slice(SERVICE_MARKER_PREFIX.length));
  return marker?.origin === "created" ? marker : undefined;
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

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** The first `length` characters of the lower-case RFC 4648 base32 encoding of `bytes`. */
const base32 = (bytes: Uint8Array, length: number): string => {
  let out = "";
  for (let bit = 0; out.length < length; bit += 5) {
    const byte = bit >> 3;
    const pair = ((bytes[byte] ?? 0) << 8) | (bytes[byte + 1] ?? 0);
    out += BASE32[(pair >> (11 - (bit & 7))) & 31];
  }
  return out;
};

const COMPACT = /^alchemy-o1-[a-z2-7]{20}-(.+)$/;

/**
 * The marker of a workload whose only free-text field refuses `/`, such as
 * a backup's `customName`, which Dokploy limits to
 * `^([a-zA-Z0-9][a-zA-Z0-9._-]*)?$` and 100 characters:
 *
 * ```
 * alchemy-o1-<owner digest>-<id>
 * ```
 *
 * The owner digest is the first 20 base32 characters of the SHA-256 of
 * `[stack, stage, logical id]`, so the marker of a 21-character id is 53
 * characters. It cannot be decoded back to an owner: compare a value with
 * the marker computed for the current owner. Only a `created` origin
 * exists.
 */
export const compactMarker = (owner: Owner, id: string): string => {
  const digest = createHash("sha256")
    .update(JSON.stringify([owner.stack, owner.stage, owner.logicalId]))
    .digest();
  return `alchemy-o1-${base32(digest, 20)}-${id}`;
};

/** Whether `value` is the compact marker of some owner on the workload `id`. */
export const isCompactMarkerOf = (value: string | null | undefined, id: string): boolean =>
  value != null && COMPACT.exec(value)?.[1] === id;

/** The labels without the marker, every other key kept. */
export const withoutMarker = (
  labels: Readonly<Record<string, string>> | null,
): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(labels ?? {}).filter(([key]) => key !== MARKER_LABEL));
