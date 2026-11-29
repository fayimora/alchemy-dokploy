/**
 * Ownership markers for projects. Dokploy projects have no labels, so the
 * provider records ownership in a tag attached to the project. The tag's name
 * says which stack, stage and logical id own the project, how the stack came
 * to own it, and the id of the project itself:
 *
 * ```
 * alchemy-owner/v1/<origin>/<stack>/<stage>/<logical id>/<project id>
 * ```
 *
 * `<origin>` is `created` or `adopted`. Every part after the version is
 * percent-encoded, so none of them can contain `/`.
 */
export const MARKER_PREFIX = "alchemy-owner/v1/";

/** The stack, stage and logical id a resource belongs to. */
export interface Owner {
  readonly stack: string;
  readonly stage: string;
  readonly logicalId: string;
}

export interface Marker extends Owner {
  /** Whether the stack created the project or adopted an existing one. */
  readonly origin: "created" | "adopted";
  /** The id of the project the marker belongs on. */
  readonly projectId: string;
}

/** Whether a tag name uses the marker prefix, whether or not it decodes. */
export const isMarkerName = (name: string): boolean => name.startsWith(MARKER_PREFIX);

export const encodeMarker = (marker: Marker): string =>
  MARKER_PREFIX +
  [marker.origin, marker.stack, marker.stage, marker.logicalId, marker.projectId]
    .map(encodeURIComponent)
    .join("/");

const decodePart = (part: string): string | undefined => {
  try {
    const decoded = decodeURIComponent(part);
    return decoded === "" || encodeURIComponent(decoded) !== part ? undefined : decoded;
  } catch {
    return undefined;
  }
};

/** The marker a tag name encodes, or `undefined` when it is not a well-formed marker. */
export const decodeMarker = (name: string): Marker | undefined => {
  if (!isMarkerName(name)) return undefined;
  const parts = name.slice(MARKER_PREFIX.length).split("/").map(decodePart);
  if (parts.length !== 5 || parts.some((part) => part === undefined)) return undefined;
  const [origin, stack, stage, logicalId, projectId] = parts as Array<string>;
  if (origin !== "created" && origin !== "adopted") return undefined;
  return { origin, stack: stack!, stage: stage!, logicalId: logicalId!, projectId: projectId! };
};

/** A project as far as marker checks need it: its id and the names of its tags. */
export interface TaggedProject {
  readonly projectId: string;
  readonly projectTags: ReadonlyArray<{ readonly tagId: string; readonly tag: { name: string } }>;
}

/** The markers attached to a project that name that project's own id. */
export const projectMarkers = (
  project: TaggedProject,
): ReadonlyArray<Marker & { readonly tagId: string }> =>
  project.projectTags.flatMap((link) => {
    const marker = decodeMarker(link.tag.name);
    return marker === undefined || marker.projectId !== project.projectId
      ? []
      : [{ ...marker, tagId: link.tagId }];
  });

/**
 * The marker that proves `owner` owns `project`, if one is attached. A marker
 * verifies only on the project whose id it names, so a copy made by
 * `project.duplicate`, or a tag with the same name on another project, never
 * reads as owned.
 */
export const verifiedMarker = (project: TaggedProject, owner: Owner) =>
  projectMarkers(project).find((marker) => isOwner(marker, owner));

/** Whether two owners name the same stack, stage and logical id. */
export const isOwner = (marker: Owner, owner: Owner): boolean =>
  marker.stack === owner.stack &&
  marker.stage === owner.stage &&
  marker.logicalId === owner.logicalId;

/**
 * The owners other than `owner` that the project's verifying markers name,
 * each as `<stack>/<stage>/<logical id>`. A marker that does not name the
 * project's own id proves nothing and is not counted, nor is the marker tag
 * `ownTagId`, which the caller has already proved its own.
 */
export const otherProjectOwners = (
  project: TaggedProject,
  owner: Owner,
  ownTagId?: string,
): ReadonlyArray<string> =>
  projectMarkers(project)
    .filter((marker) => marker.tagId !== ownTagId && !isOwner(marker, owner))
    .map((marker) => `${marker.stack}/${marker.stage}/${marker.logicalId}`);

/** Whether any tag on the project uses the marker prefix. */
export const hasAnyMarker = (project: TaggedProject): boolean =>
  project.projectTags.some((link) => isMarkerName(link.tag.name));
