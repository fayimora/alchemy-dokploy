import * as DokployDestination from "@distilled.cloud/dokploy/destination";
import { Data, Effect, Redacted, Schema, SchemaGetter } from "effect";
import { mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";

// Every answer of the destination router holds the access key and the
// secret key in plain text: `create`, `one`, `all`, `update` and `remove`
// (`backups/destination/*.json`). From v0.31.8 the row can also carry a
// plaintext `encryptionKey`, even when encryption is now off. No schema
// here names these keys, so decoding drops them before the span ends.
// Keep only whether `additionalFlags` is set: a flag can carry a secret
// such as a session token. The endpoint loses any user info, query and
// fragment while decoding, and only whether it had any is kept.

/** No destination with this id exists. */
export class DestinationNotFound extends Data.TaggedError("Dokploy.DestinationNotFound")<{
  readonly destinationId: string;
}> {
  override get message() {
    return `Dokploy has no destination ${this.destinationId}.`;
  }
}

/**
 * Dokploy refused a destination's fields before writing anything: a field
 * missing, or an extra rclone flag that is not `--<name>[=<value>]`.
 */
export class DestinationInputRefused extends Data.TaggedError("Dokploy.DestinationInputRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the destination's fields, so nothing was written.";
  }
}

// `destination.one` and `destination.remove` answer a missing id with a 404
// (`destination.one.not-found.json`, `destination.remove.not-found.json`).
const missing = (destinationId: string) =>
  whenNotFound(/^Destination not found$/, () => new DestinationNotFound({ destinationId }));

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * The storage an endpoint reaches, written one way: scheme, host and port
 * lower-cased and without a default port, the path without trailing
 * slashes, and no user info, query or fragment. rclone reads an endpoint
 * without a scheme as `https`. `undefined` when it is not a URL.
 */
export const storageEndpoint = (endpoint: string): string | undefined => {
  const text = endpoint.trim();
  let url: URL;
  try {
    url = new URL(SCHEME.test(text) ? text : `https://${text}`);
  } catch {
    return undefined;
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
};

const ValidEndpoint = Schema.String.check(
  Schema.makeFilter((text) => storageEndpoint(text) !== undefined),
);

/** An endpoint as {@link storageEndpoint} writes it; one that is not a URL fails to decode. */
export const Endpoint = ValidEndpoint.pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((text) => storageEndpoint(text)!),
    encode: SchemaGetter.transform((endpoint) => endpoint),
  }),
);

/**
 * Whether an endpoint holds user info, a query or a fragment. Dokploy
 * passes the endpoint to rclone as written and logs the command with only
 * the two key flags masked, so any of them reaches its logs.
 */
export const unsafeEndpoint = (endpoint: string): boolean => /[@?#]/.test(endpoint);

const DestinationFields = {
  destinationId: Schema.String,
  name: Schema.String,
  /** rclone's S3 provider; `""` or `null` sends none. */
  provider: Schema.NullOr(Schema.String),
  bucket: Schema.String,
  region: Schema.String,
  organizationId: Schema.String,
};

/**
 * A destination row without its keys. Fixtures: `destination.one.json`,
 * `destination.all.json`, `destination.create.json`,
 * `destination.update.full.json`, `destination.remove.json`.
 */
export const DestinationRow = Schema.Struct({
  ...DestinationFields,
  endpoint: ValidEndpoint,
  additionalFlags: Schema.NullOr(Schema.Array(Schema.String)),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      ...DestinationFields,
      /** See {@link storageEndpoint}. */
      endpoint: Schema.String,
      /** See {@link unsafeEndpoint}. */
      hasUnsafeEndpoint: Schema.Boolean,
      /** Whether Dokploy appends extra rclone flags; their values are not kept. */
      hasAdditionalFlags: Schema.Boolean,
    }),
    {
      decode: SchemaGetter.transform(({ endpoint, additionalFlags, ...row }) => ({
        ...row,
        endpoint: storageEndpoint(endpoint)!,
        hasUnsafeEndpoint: unsafeEndpoint(endpoint),
        hasAdditionalFlags: (additionalFlags?.length ?? 0) > 0,
      })),
      encode: SchemaGetter.transform(({ hasUnsafeEndpoint: _, hasAdditionalFlags, ...row }) => ({
        ...row,
        additionalFlags: hasAdditionalFlags ? ["--set"] : [],
      })),
    },
  ),
);
export type DestinationRow = typeof DestinationRow.Type;

/** Read a destination. Another organization's answers `UNAUTHORIZED`, a `RequestFailed`. */
export const one = (destinationId: string) =>
  DokployDestination.getDestination({ destinationId }).pipe(
    query("destination.one", DestinationRow, missing(destinationId)),
  );

/** Every destination of the caller's organization. */
export const all = () =>
  DokployDestination.listDestinations({}).pipe(
    query("destination.all", Schema.Array(DestinationRow)),
  );

/**
 * Create a destination with no extra rclone flags. The keys are unwrapped
 * only into the request. Sent once, never retried.
 */
export const create = (input: {
  readonly name: string;
  readonly provider: string;
  readonly accessKey: Redacted.Redacted<string>;
  readonly secretAccessKey: Redacted.Redacted<string>;
  readonly bucket: string;
  readonly region: string;
  readonly endpoint: string;
}) =>
  DokployDestination.createDestination({
    ...input,
    accessKey: Redacted.value(input.accessKey),
    additionalFlags: [],
  }).pipe(
    mutation(
      "destination.create",
      DestinationRow,
      whenBadRequest(/^Input validation failed$/, () => new DestinationInputRefused()),
    ),
  );

/**
 * Delete a destination. Dokploy deletes every backup and volume backup
 * that references it, by cascade, without cancelling their jobs, and
 * answers the deleted row (`cascade/destination.remove.referenced.json`).
 * Sent once.
 */
export const remove = (destinationId: string) =>
  DokployDestination.deleteDestination({ destinationId }).pipe(
    mutation(
      "destination.remove",
      Schema.Struct({ destinationId: Schema.String }),
      missing(destinationId),
    ),
    Effect.map((row) => row.destinationId),
  );
