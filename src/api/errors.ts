import { Data } from "effect";

/**
 * A 2xx response did not have the shape this provider reads. It names the
 * operation and the path of the first field that failed, never a value.
 */
export class UnexpectedResponse extends Data.TaggedError("Dokploy.UnexpectedResponse")<{
  /** Dokploy procedure name, for example `tag.one`. */
  readonly operation: string;
  /** Path of the failing field, for example `$.tagId` or `$[2].name`. */
  readonly path: string;
}> {
  override get message() {
    return `Dokploy ${this.operation} returned an unexpected response at ${this.path}.`;
  }
}

/**
 * A Dokploy call failed in a way this provider has no specific error for.
 * `reason` is the SDK's error tag, for example `BadRequest`, `Unauthorized`
 * or `HttpClientError`. `detail` is the first part of Dokploy's message, and
 * only when it cannot carry SQL, row values or echoed input.
 */
export class RequestFailed extends Data.TaggedError("Dokploy.RequestFailed")<{
  readonly operation: string;
  readonly reason: string;
  readonly detail?: string;
}> {
  override get message() {
    const detail = this.detail === undefined ? "" : `: ${this.detail}`;
    return `Dokploy ${this.operation} failed (${this.reason})${detail}.`;
  }
}

/** The errors every API layer function can fail with. */
export type ApiError = UnexpectedResponse | RequestFailed;
