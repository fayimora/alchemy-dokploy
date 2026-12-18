import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployMounts from "@distilled.cloud/dokploy/mounts";
import { Data, Effect, Redacted, Schema } from "effect";
import { missingApplication } from "./application.ts";
import { Ignored, mutation, query, whenNotFound } from "./operation.ts";

// A file mount's `content` comes back in plain text from `mounts.one`,
// `application.one` and `mounts.readFileContent` (probe extras, Mounts).
// It is decoded straight into `Redacted`, and an answer that echoes the row
// is decoded without it, so no span or error ever ends with it.

/** No mount with this id exists. */
export class MountNotFound extends Data.TaggedError("Dokploy.MountNotFound")<{
  readonly mountId: string;
}> {
  override get message() {
    return `Dokploy has no mount ${this.mountId}.`;
  }
}

// `mounts.one`, `mounts.update`, `mounts.remove` and
// `mounts.readFileContent` answer a missing id with a 404 "Mount not
// found" (`extras/mounts.*.not-found.json`).
const missing = (mountId: string) =>
  whenNotFound(/^Mount not found$/, () => new MountNotFound({ mountId }));

/** The kinds of mount Dokploy stores: `bind`, `volume` or `file`. */
export type MountType = "bind" | "volume" | "file";

/**
 * A mount of an application as `application.one` nests it. A bind
 * mount's host path is dropped; a file mount's content is `Redacted`.
 * Fixtures: `extras/mounts.create.*.json`, `extras/mounts.listByServiceId.json`.
 */
export const LiveMount = Schema.Struct({
  mountId: Schema.String,
  type: Schema.String,
  mountPath: Schema.String,
  volumeName: Schema.NullOr(Schema.String),
  filePath: Schema.NullOr(Schema.String),
  content: Schema.NullOr(Schema.RedactedFromValue(Schema.String)),
});
export type LiveMount = typeof LiveMount.Type;

const ApplicationMounts = Schema.Struct({
  applicationId: Schema.String,
  mounts: Schema.Array(LiveMount),
});

/** The mounts of an application, read from `application.one`. */
export const ofApplication = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ApplicationMounts, missingApplication(applicationId)),
    Effect.map((row) => row.mounts),
  );

/** The row `mounts.create` answers, without its content. Fixture: `extras/mounts.create.volume.json`. */
const CreatedMount = Schema.Struct({ mountId: Schema.String });

/**
 * Add a named volume or a managed file to an application. Dokploy writes a
 * file mount's content to `files/<filePath>` in the application's folder at
 * once; the service mounts either only at the next deploy. Sent once, never
 * retried.
 */
export const create = (
  input: {
    readonly applicationId: string;
    readonly mountPath: string;
  } & (
    | { readonly type: "volume"; readonly volumeName: string }
    | {
        readonly type: "file";
        readonly filePath: string;
        readonly content: Redacted.Redacted<string>;
      }
  ),
) =>
  DokployMounts.createMount({
    serviceId: input.applicationId,
    serviceType: "application",
    type: input.type,
    mountPath: input.mountPath,
    ...(input.type === "volume"
      ? { volumeName: input.volumeName }
      : { filePath: input.filePath, content: Redacted.value(input.content) }),
  }).pipe(mutation("mounts.create", CreatedMount));

/**
 * Change a mount's path or a file mount's content. Dokploy writes new
 * content to the file at once, and the running container sees it; a new
 * path takes effect at the next deploy. The answer is not read: it can hold
 * the content.
 */
export const update = (input: {
  readonly mountId: string;
  readonly mountPath?: string;
  readonly content?: Redacted.Redacted<string>;
}) =>
  DokployMounts.updateMount({
    mountId: input.mountId,
    ...(input.mountPath === undefined ? {} : { mountPath: input.mountPath }),
    ...(input.content === undefined ? {} : { content: Redacted.value(input.content) }),
  }).pipe(mutation("mounts.update", Ignored, missing(input.mountId)));

/**
 * Delete a mount row. A file mount's file goes at once; a named volume
 * stays. The service drops the mount at the next deploy.
 */
export const remove = (mountId: string) =>
  DokployMounts.deleteMount({ mountId }).pipe(mutation("mounts.remove", Ignored, missing(mountId)));

/**
 * The content of a file mount as the server's disk holds it, read over SSH
 * for a remote server. Fixture: `extras/mounts.readFileContent.file.json`.
 */
export const readFileContent = (mountId: string) =>
  DokployMounts.readMountFileContent({ mountId }).pipe(
    query("mounts.readFileContent", Schema.RedactedFromValue(Schema.String), missing(mountId)),
  );
