import { posix } from "node:path";
import { Data, Redacted } from "effect";
import type { ServiceMount } from "../api/docker.ts";
import type { LiveMount } from "../api/mount.ts";

/** A mount as the props declare it, checked, before the app name is known. */
export type DeclaredMount =
  | {
      readonly key: string;
      readonly type: "volume";
      readonly mountPath: string;
      /** `undefined` takes the default, `<appName>-<key>`. */
      readonly volumeName: string | undefined;
    }
  | {
      readonly key: string;
      readonly type: "file";
      readonly mountPath: string;
      readonly content: Redacted.Redacted<string>;
    };

/** A mount with its volume name or file path filled in. */
export type DesiredMount =
  | {
      readonly key: string;
      readonly type: "volume";
      readonly mountPath: string;
      readonly volumeName: string;
    }
  | {
      readonly key: string;
      readonly type: "file";
      readonly mountPath: string;
      readonly filePath: string;
      readonly content: Redacted.Redacted<string>;
    };

/** A mount row this resource made and manages, as its attributes record it. No content. */
export type ManagedMount =
  | {
      readonly key: string;
      readonly mountId: string;
      readonly type: "volume";
      readonly mountPath: string;
      readonly volumeName: string;
    }
  | {
      readonly key: string;
      readonly mountId: string;
      readonly type: "file";
      readonly mountPath: string;
      readonly filePath: string;
    };

/** A mount key: lowercase letters, digits and inner dashes, at most 32 characters. */
export const MOUNT_KEY = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** A Docker volume name. */
export const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,254}$/;

/**
 * Why `path` is not a mount path the provider accepts, or `undefined`: an
 * absolute, normalized path that is not `/`, with no empty, `.` or `..`
 * segment, no trailing slash, and no whitespace, control character, comma
 * or colon.
 */
export const mountPathProblem = (path: unknown): string | undefined => {
  if (typeof path !== "string" || !path.startsWith("/")) return "must be an absolute path";
  if (path.length > 4096) return "must be at most 4096 characters";
  // oxlint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f,:]/.test(path)) {
    return "must have no whitespace, control character, comma or colon";
  }
  if (path === "/") return "must not be the root of the container";
  const segments = path.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "must be normalized: no empty, . or .. segment, and no trailing slash";
  }
  return undefined;
};

/** The volume a declared mount uses by default: one per application and key. */
export const defaultVolumeName = (appName: string, key: string) => `${appName}-${key}`;

/** Where Dokploy keeps a managed file, under the application's `files` folder. */
export const filePathOf = (key: string) => `alchemy-${key}`;

/**
 * The host path Dokploy binds a managed file from:
 * `/etc/dokploy/applications/<appName>/files/<filePath>`, as probed on the
 * Dokploy server (`extras/docker.getConfig.mount-after-deploy.json`). A
 * remote server is not probed; another path there fails the rollout check
 * rather than passing it.
 */
export const fileSource = (appName: string, filePath: string) =>
  `/etc/dokploy/applications/${appName}/files/${filePath}`;

/**
 * The file a row's `filePath` names under the application's `files`
 * folder. Dokploy joins the two with `path.join`, so `./alchemy-k`,
 * `alchemy-k/` and `alchemy-k` all name the same file.
 */
const backingFile = (filePath: string) => posix.join("files", filePath).replace(/\/+$/, "");

/** The declared mounts with their volume names and file paths, for `appName`. */
export const resolveMounts = (
  appName: string,
  declared: ReadonlyArray<DeclaredMount>,
): ReadonlyArray<DesiredMount> =>
  declared.map((mount) =>
    mount.type === "volume"
      ? { ...mount, volumeName: mount.volumeName ?? defaultVolumeName(appName, mount.key) }
      : { ...mount, filePath: filePathOf(mount.key) },
  );

const sourceOf = (mount: DesiredMount | ManagedMount) =>
  mount.type === "volume" ? mount.volumeName : mount.filePath;

/**
 * The mounts as one sorted list of `key=type:source:mountPath`, for
 * comparing rollouts. Content is not part of it, so neither state nor a
 * log ever holds it or a digest of it: a reconcile deploys when it writes
 * a file's content or the props change it, and records the rollout
 * pending until the deploy succeeds.
 */
export const mountsComponent = (
  mounts: ReadonlyArray<DesiredMount | ManagedMount>,
): ReadonlyArray<string> =>
  mounts
    .map((mount) => `${mount.key}=${mount.type}:${sourceOf(mount)}:${mount.mountPath}`)
    .toSorted();

/** The volume names a {@link mountsComponent} mounts. */
export const mountedVolumes = (component: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(component.flatMap((entry) => /^[^=]+=volume:([^:]+):/.exec(entry)?.[1] ?? []));

/**
 * A live mount that state does not record holds a path or a volume the
 * props declare, a file this resource would write or delete, or a path an
 * interrupted deploy of this resource was writing. Nothing proves who made
 * the row, so it is never changed or taken over, even when it matches the
 * props. Nothing was written.
 */
export class ApplicationMountConflict extends Data.TaggedError("Dokploy.ApplicationMountConflict")<{
  readonly applicationId: string;
  readonly mountId: string;
  readonly mountPath: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} already has a mount on ${this.mountPath} (row ${this.mountId}), which this resource does not manage. It is on a declared path, uses a declared volume, or shares the file of a mount this resource would write or remove, so no mount was changed. Remove that mount in the dashboard and deploy again, or declare the mount on another path. If no deploy of this resource was interrupted while writing ${this.mountPath}, leaving it out of the props also works.`;
  }
}

/**
 * A managed mount would change what it holds: the props give its key
 * another type or volume, which would mount another volume, maybe an empty
 * one, in its place; or its live row now has another type, volume or file
 * than this resource wrote. Nothing was written.
 */
export class ApplicationMountChanged extends Data.TaggedError("Dokploy.ApplicationMountChanged")<{
  readonly applicationId: string;
  readonly key: string;
  readonly reason: "type" | "volumeName" | "live";
}> {
  override get message() {
    const what = {
      type: "The props give it another type",
      volumeName:
        "The props give it another volume, which would mount another volume, maybe an empty one, in its place",
      live: "Its row in Dokploy now has another type, volume or file than this resource wrote",
    }[this.reason];
    const fix =
      this.reason === "live"
        ? "Put the mount back in the dashboard, or remove it there and leave it out of the props"
        : "Keep the mount as it was, or declare the new one under a new key";
    return `Mount ${this.key} of Dokploy application ${this.applicationId} would change what it holds. ${what}, so no mount was changed. ${fix}, and deploy again.`;
  }
}

/** A recorded mount whose path or content changes in place. */
export interface MountUpdate {
  readonly mount: ManagedMount;
  /** The new path, or `undefined` when it stays. */
  readonly mountPath?: string;
  /** The new content of a file, or `undefined` when it stays. */
  readonly content?: Redacted.Redacted<string>;
}

/** The mount writes that bring the live rows to the props, worked out before any is sent. */
export interface MountPlan {
  /** Recorded rows that already match; nothing is sent for them. */
  readonly keep: ReadonlyArray<ManagedMount>;
  readonly update: ReadonlyArray<MountUpdate>;
  readonly create: ReadonlyArray<DesiredMount>;
  /** Recorded rows the props no longer list and that are still live. */
  readonly remove: ReadonlyArray<ManagedMount>;
  /** Paths of live mounts this resource does not manage. */
  readonly siblings: ReadonlyArray<string>;
}

const sameContent = (live: LiveMount, content: Redacted.Redacted<string>) =>
  live.content !== null && Redacted.value(live.content) === Redacted.value(content);

/** Whether the live row still is the mount this resource wrote: same type, volume and file. */
const holds = (live: LiveMount, mount: ManagedMount) =>
  live.type === mount.type &&
  (mount.type === "volume"
    ? live.volumeName === mount.volumeName
    : live.filePath === mount.filePath);

/**
 * Plan the mount writes for `desired` against the rows `recorded` in state
 * and the `live` rows, or find the error that forbids them.
 *
 * - A recorded row that is live and matches is kept, with no write.
 * - A recorded row whose path or file content differs is updated in place.
 * - A recorded row that is gone is made again, on the same volume or file.
 * - A declared key with no recorded row is made.
 * - A recorded row whose key the props no longer list is deleted. Its
 *   volume stays.
 * - A recorded row that now has another type, volume or file, and a key
 *   the props give another type or volume, is an {@link ApplicationMountChanged}.
 * - A live row that state does not record is never changed. One on a path
 *   the props declare or an `unsettled` path, one that uses a declared
 *   volume, or one whose file is, once normalized, a declared or recorded
 *   file, which a write or delete of the managed row would change, is an
 *   {@link ApplicationMountConflict}.
 *
 * `desired` undefined means the props leave mounts alone: nothing is
 * written and the recorded rows stay recorded. A recorded row that now
 * holds another type, volume or file is still an
 * {@link ApplicationMountChanged}, since a deploy would mount it, and a
 * live row on an `unsettled` path still an {@link ApplicationMountConflict}.
 */
export const planMounts = (
  applicationId: string,
  desired: ReadonlyArray<DesiredMount> | undefined,
  recorded: ReadonlyArray<ManagedMount>,
  live: ReadonlyArray<LiveMount>,
  unsettled: ReadonlyArray<string> = [],
): MountPlan | ApplicationMountConflict | ApplicationMountChanged => {
  const recordedIds = new Set(recorded.map((mount) => mount.mountId));
  const unrecorded = live.filter((row) => !recordedIds.has(row.mountId));
  const siblings = unrecorded.map((row) => row.mountPath).toSorted();
  const paths = new Set([...(desired ?? []).map((mount) => mount.mountPath), ...unsettled]);
  const volumes = new Set(
    (desired ?? []).flatMap((mount) => (mount.type === "volume" ? [mount.volumeName] : [])),
  );
  // Dokploy deletes a file with its row and writes it on create or update,
  // so a file the props declare or a managed row holds is never shared.
  const files = new Set(
    (desired === undefined ? [] : [...desired, ...recorded]).flatMap((mount) =>
      mount.type === "file" ? [backingFile(mount.filePath)] : [],
    ),
  );
  const held = unrecorded.find(
    (row) =>
      paths.has(row.mountPath) ||
      (row.volumeName !== null && volumes.has(row.volumeName)) ||
      (row.filePath !== null && files.has(backingFile(row.filePath))),
  );
  if (held !== undefined) {
    return new ApplicationMountConflict({
      applicationId,
      mountId: held.mountId,
      mountPath: held.mountPath,
    });
  }
  const liveById = new Map(live.map((row) => [row.mountId, row]));
  const drifted = recorded.find((mount) => {
    const row = liveById.get(mount.mountId);
    return row !== undefined && !holds(row, mount);
  });
  if (drifted !== undefined) {
    return new ApplicationMountChanged({ applicationId, key: drifted.key, reason: "live" });
  }
  if (desired === undefined) return { keep: [], update: [], create: [], remove: [], siblings };

  const keep: Array<ManagedMount> = [];
  const update: Array<MountUpdate> = [];
  const create: Array<DesiredMount> = [];
  for (const mount of desired) {
    const own = recorded.find((entry) => entry.key === mount.key);
    if (own !== undefined && own.type !== mount.type) {
      return new ApplicationMountChanged({ applicationId, key: mount.key, reason: "type" });
    }
    if (own?.type === "volume" && mount.type === "volume" && own.volumeName !== mount.volumeName) {
      return new ApplicationMountChanged({ applicationId, key: mount.key, reason: "volumeName" });
    }
    const row = own === undefined ? undefined : liveById.get(own.mountId);
    if (own === undefined || row === undefined) {
      create.push(mount);
      continue;
    }
    const managed = { ...own, mountPath: mount.mountPath };
    const mountPath = row.mountPath === mount.mountPath ? undefined : mount.mountPath;
    const content =
      mount.type === "file" && !sameContent(row, mount.content) ? mount.content : undefined;
    if (mountPath === undefined && content === undefined) keep.push(managed);
    else {
      update.push({
        mount: managed,
        ...(mountPath === undefined ? {} : { mountPath }),
        ...(content === undefined ? {} : { content }),
      });
    }
  }
  const keys = new Set(desired.map((mount) => mount.key));
  const remove = recorded.filter((mount) => !keys.has(mount.key) && liveById.has(mount.mountId));
  return { keep, update, create, remove, siblings };
};

/** The mounts a deploy must leave on the service, and the paths it must leave free. */
export interface MountCheck {
  readonly appName: string;
  readonly present: ReadonlyArray<DesiredMount | ManagedMount>;
  /** Paths of mounts the deploy removed or moved, which no mount may target. */
  readonly absent: ReadonlyArray<string>;
}

/**
 * Whether the service runs `check`: each named volume mounted whole on its
 * path, each file bound from exactly its {@link fileSource} on its path,
 * and nothing mounted on an absent path.
 */
export const runsMounts = (check: MountCheck, mounts: ReadonlyArray<ServiceMount>): boolean =>
  check.present.every((wanted) =>
    mounts.some((mount) =>
      wanted.type === "volume"
        ? mount.type === "volume" &&
          mount.source === wanted.volumeName &&
          mount.target === wanted.mountPath &&
          (mount.subpath === undefined || mount.subpath === "")
        : mount.type === "bind" &&
          mount.target === wanted.mountPath &&
          mount.source === fileSource(check.appName, wanted.filePath),
    ),
  ) && !mounts.some((mount) => check.absent.includes(mount.target));
