/**
 * Where a backup or a volume backup writes in its bucket, and whether two
 * such places overlap. A database backup's retention deletes the oldest
 * dumps directly in its folder, whoever wrote them, and every subfolder
 * whole; a volume backup's deletes the oldest tars of its volume name in
 * its folder. So a folder that equals, contains or sits inside another
 * backup's is not safe from that backup's retention, now or once someone
 * turns it on.
 */

/** A folder in a bucket, as `<service appName>/<prefix>/`. */
export interface Folder {
  /** The folder's key prefix, ending in `/`. */
  readonly path: string;
  /**
   * Whether a segment of the path is empty, `.` or `..`. rclone may
   * resolve such a path to another place in the bucket, so it overlaps
   * every folder.
   */
  readonly unbounded: boolean;
}

/**
 * Dokploy's `normalizeS3Path`: the prefix trimmed of spaces and of leading
 * and trailing slashes, with one trailing slash added, or empty.
 */
export const normalizePrefix = (prefix: string): string => {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `${trimmed}/`;
};

const segments = (path: string) => path.slice(0, -1).split("/");

/**
 * The folder a backup with `prefix` writes to under `serviceAppName`: the
 * database's `appName` for a database backup, `<compose appName>_<service>`
 * for a Compose service, the row's own `appName` for a web-server backup.
 */
export const folderOf = (serviceAppName: string, prefix: string | null): Folder => {
  const path = `${serviceAppName}/${normalizePrefix(prefix ?? "")}`;
  return {
    path,
    unbounded: segments(path).some((part) => part === "" || part === "." || part === ".."),
  };
};

/**
 * How folder `b` lies against folder `a`: the same folder; `contains`, `b`
 * inside `a` on a segment boundary; `inside`, `a` inside `b`; `unbounded`
 * when either is; `undefined` when they do not overlap, as `x/` and
 * `x-sibling/` do not.
 */
export const overlap = (
  a: Folder,
  b: Folder,
): "equal" | "contains" | "inside" | "unbounded" | undefined => {
  if (a.unbounded || b.unbounded) return "unbounded";
  const left = segments(a.path);
  const right = segments(b.path);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index++) {
    if (left[index] !== right[index]) return undefined;
  }
  if (left.length === right.length) return "equal";
  return left.length < right.length ? "contains" : "inside";
};

/**
 * Which storage a destination writes to: its endpoint, as the destination
 * API decodes it (scheme and host lower-cased, no trailing slash), and its
 * bucket. Two destinations with the same key write to the same place;
 * region and keys play no part.
 */
export const bucketKey = (destination: {
  readonly endpoint: string;
  readonly bucket: string;
}): string => JSON.stringify([destination.endpoint, destination.bucket]);
