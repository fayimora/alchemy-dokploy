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
    return `Dokploy ${this.operation} returned an unexpected response at ${this.path}. The instance may run a Dokploy release this version of the provider does not support.`;
  }
}

/**
 * A Dokploy call failed in a way this provider has no specific error for.
 * `reason` is the SDK's error tag, for example `BadRequest`, `Unauthorized`
 * or `HttpClientError`. It never carries Dokploy's message, which can quote
 * SQL, row values or input. `description` is written by this provider, and
 * only set where the router recognizes a fixed server message.
 */
export class RequestFailed extends Data.TaggedError("Dokploy.RequestFailed")<{
  readonly operation: string;
  readonly reason: string;
  readonly description?: string;
}> {
  override get message() {
    const description = this.description === undefined ? "" : `: ${this.description}`;
    return `Dokploy ${this.operation} failed (${this.reason})${description}.`;
  }
}

/**
 * Dokploy answered with a 404 whose message means "not found or not
 * permitted". It is not proof that the object is gone: a caller that wants
 * to treat it as absence reads the object again first.
 */
export class NotFoundOrNotPermitted extends Data.TaggedError("Dokploy.NotFoundOrNotPermitted")<{
  readonly operation: string;
  readonly object: "project" | "tag";
  readonly id: string;
}> {
  override get message() {
    return `Dokploy ${this.operation} reported ${this.object} ${this.id} as missing or not permitted for this API key.`;
  }
}

/** The errors every API layer function can fail with. */
export type ApiError = UnexpectedResponse | RequestFailed;
