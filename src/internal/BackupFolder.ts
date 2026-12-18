/**
 * Where a backup or a volume backup writes in its bucket, and whether two
 * such places overlap. Before v0.31.8, database retention deleted the oldest
 * dumps directly in its folder, whoever wrote them, and every subfolder
 * whole. Newer releases filter by name but still match legacy dumps.
 * Keep folders apart even when neither backup has retention enabled.
 */

export type BackupLayout = "service-first" | "prefix-first";

/**
 * Dokploy reversed the order for dumps and volume archives in v0.31.8.
 * Keep the old layout on older panels used with the explicit override.
 * This determines paths only. Target checks the exact release before writes.
 */
export const backupLayout = (version: string): BackupLayout => {
  const release = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!release) return "service-first";
  const major = Number(release[1]);
  const minor = Number(release[2]);
  const patch = Number(release[3]);
  return major > 0 || minor > 31 || (minor === 31 && patch >= 8) ? "prefix-first" : "service-first";
};

/** A folder relative to the bucket, including the destination's root. */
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
 * The folder a backup writes to. The service name is the
 * database's `appName` for a database backup, `<compose appName>_<service>`
 * for a Compose service, the row's own `appName` for a web-server backup.
 * `root` is its destination's (see {@link storageOf}).
 */
export const folderOf = (
  serviceAppName: string,
  prefix: string | null,
  root = "",
  layout: BackupLayout = "service-first",
): Folder => {
  const directory = normalizePrefix(prefix ?? "");
  const path =
    layout === "prefix-first"
      ? `${root}${directory}${serviceAppName}/`
      : `${root}${serviceAppName}/${directory}`;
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

/** Where a destination writes, as {@link storageOf} reads it. */
export interface Storage {
  /**
   * Which bucket: the endpoint, as the destination API decodes it (scheme
   * and host lower-cased, no trailing slash), and the bucket's name. Two
   * destinations with the same key write to the same bucket; region and
   * keys play no part.
   */
  readonly key: string;
  /**
   * The path the bucket field holds after the bucket's name, ending in
   * `/`, or empty. Dokploy writes to `<bucket field>/<folder>`, and the
   * first segment names the bucket, so this comes before every folder.
   */
  readonly root: string;
}

/**
 * The segments of a bucket field, as rclone reads it: leading slashes
 * dropped, then the first segment is the bucket.
 */
const bucketSegments = (bucket: string) => bucket.replace(/^\/+/, "").split("/");

/** The bucket a destination's bucket field names; empty when it names none. */
export const bucketNameOf = (bucket: string) => bucketSegments(bucket)[0] ?? "";

/** Split a destination's bucket field into the bucket it names and the path after it. */
export const storageOf = (destination: {
  readonly endpoint: string;
  readonly bucket: string;
}): Storage => {
  const [name = "", ...path] = bucketSegments(destination.bucket);
  return {
    key: JSON.stringify([destination.endpoint, name]),
    root: path.length === 0 ? "" : `${path.join("/")}/`,
  };
};
