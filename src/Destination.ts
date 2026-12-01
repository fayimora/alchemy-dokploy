import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect } from "effect";
import * as DestinationApi from "./api/destination.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/**
 * A Dokploy S3 destination, as a lookup reads it: where backups land,
 * without the keys, the endpoint's user info or the values of any extra
 * rclone flags.
 */
export interface DestinationAttributes {
  destinationId: string;
  /** The name the dashboard shows. */
  name: string;
  /** rclone's S3 provider, such as `Minio`; `null` or `""` sends none. */
  provider: string | null;
  bucket: string;
  region: string;
  /** The endpoint, scheme and host lower-cased, without user info, query, fragment or trailing slash. */
  endpoint: string;
  /**
   * Whether the endpoint Dokploy holds has user info, a query or a
   * fragment, which Dokploy writes to its logs as they are. A backup
   * refuses such a destination.
   */
  hasUnsafeEndpoint: boolean;
  /**
   * Whether Dokploy appends extra rclone flags to every upload. Their values
   * are not read: one can be as secret as the keys. A backup refuses a
   * destination that has any.
   */
  hasAdditionalFlags: boolean;
  /** The Dokploy instance and organization the destination lives in. */
  target: TargetStamp;
}

/** Find a destination by id. */
export type DestinationLookup = { readonly destinationId: string };

export type Destination = Resource<
  "Dokploy.Destination",
  never,
  DestinationAttributes,
  never,
  Providers,
  DestinationLookup
>;

/**
 * An S3 destination for backups, read without being managed. Only
 * `Dokploy.Destination.lookup({ destinationId })` is offered: deleting a
 * destination makes Dokploy delete every backup that writes to it,
 * including ones no API key of the organization can list, and changing its
 * endpoint or bucket redirects every one of them. Create destinations in
 * the dashboard.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const bucket = Dokploy.Destination.lookup({ destinationId: "Abc123" });
 *
 * yield* Dokploy.Backup("Nightly", {
 *   database: { postgresId: db.postgresId },
 *   destinationId: bucket.destinationId,
 *   schedule: "0 3 * * *",
 * });
 * ```
 */
export const Destination = Resource<Destination>("Dokploy.Destination");

/** A destination was declared as a managed resource, which this provider does not offer. Nothing was written. */
export class DestinationUnsupported extends Data.TaggedError("Dokploy.DestinationUnsupported")<{
  readonly fqn: string;
}> {
  override get message() {
    return `${this.fqn} declares a Dokploy destination, which this provider only reads, so nothing was written. Create it in the dashboard and use Dokploy.Destination.lookup({ destinationId }).`;
  }
}

/** The attributes of a destination row read on `target`. */
export const destinationAttributes = (
  row: DestinationApi.DestinationRow,
  target: TargetStamp,
): DestinationAttributes => ({
  destinationId: row.destinationId,
  name: row.name,
  provider: row.provider,
  bucket: row.bucket,
  region: row.region,
  endpoint: row.endpoint,
  hasUnsafeEndpoint: row.hasUnsafeEndpoint,
  hasAdditionalFlags: row.hasAdditionalFlags,
  target,
});

export const DestinationProvider = () =>
  Provider.succeed(Destination, {
    lookup: Effect.fn(function* ({ destinationId }) {
      const stamp = yield* (yield* Target).bind();
      const row = yield* DestinationApi.one(destinationId).pipe(
        Effect.catchTag("Dokploy.DestinationNotFound", () => Effect.undefined),
      );
      return row === undefined ? undefined : destinationAttributes(row, stamp);
    }),

    reconcile: ({ fqn }) => Effect.fail(new DestinationUnsupported({ fqn })),

    // Nothing is ever created, so there is nothing to delete.
    delete: () => Effect.void,
  });
