import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Schema, SchemaIssue } from "effect";
import { RequestFailed, UnexpectedResponse, type ApiError } from "./errors.ts";

/**
 * What every SDK failure carries: the SDK sets `_tag` from the HTTP status
 * (`NotFound` is only ever a 404, `BadRequest` a 400) and copies Dokploy's
 * `message`. The SDK keeps neither the status number nor the body's tRPC
 * `code`, so rules match on the tag and the message.
 */
export interface SdkFailure {
  readonly _tag: string;
  readonly message: string;
}

/** Turns one kind of SDK failure into a provider error, or passes. */
export type ErrorRule<E> = (failure: SdkFailure) => E | undefined;

type ErrorOf<Rule> = Rule extends ErrorRule<infer E> ? E : never;

/** The provider errors a list of rules can produce. */
export type RuleError<Rules extends ReadonlyArray<ErrorRule<any>>> = ErrorOf<Rules[number]>;

const statusRule =
  (tag: string) =>
  <E extends { readonly _tag: string }>(message: RegExp, make: () => E): ErrorRule<E> =>
  (failure) =>
    failure._tag === tag && message.test(failure.message) ? make() : undefined;

/**
 * A 404 whose message says the object is missing. The message check keeps a
 * 404 from something else, such as a proxy in front of a wrong URL, from
 * reading as "absent".
 */
export const whenNotFound = statusRule("NotFound");

/** A 400 whose message matches. */
export const whenBadRequest = statusRule("BadRequest");

/**
 * The part of a Dokploy error message that is safe to keep: the first line,
 * cut before any SQL, and dropped entirely when it could quote input or row
 * values.
 */
export const safeDetail = (message: string): string | undefined => {
  const [firstLine = ""] = message.split("\n");
  const [head = ""] = firstLine.split("Failed query");
  const detail = head.replace(/[\s:]+$/, "").trim();
  if (detail === "" || detail.length > 160) return undefined;
  if (/["'`{}[\]<>$=]|params/i.test(detail)) return undefined;
  return detail;
};

const classify = <E>(
  operation: string,
  failure: SdkFailure,
  rules: ReadonlyArray<ErrorRule<E>>,
): E | RequestFailed => {
  for (const rule of rules) {
    const error = rule(failure);
    if (error !== undefined) return error;
  }
  return new RequestFailed({
    operation,
    reason: failure._tag,
    detail: safeDetail(failure.message),
  });
};

const formatPath = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string =>
  path.reduce<string>((out, segment) => {
    const key = typeof segment === "object" ? segment.key : segment;
    return typeof key === "number" ? `${out}[${key}]` : `${out}.${String(key)}`;
  }, "$");

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** The path of the first failing field, without any value or message. */
export const issuePath = (issue: SchemaIssue.Issue): string =>
  formatPath(formatIssues(issue).issues[0]?.path ?? []);

/**
 * Decode an SDK response with a schema that lists only the fields the
 * provider reads. Extra fields are dropped.
 */
export const decodeResponse =
  <A>(operation: string, schema: Schema.Decoder<A>) =>
  (body: unknown): Effect.Effect<A, UnexpectedResponse> =>
    Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(
        (error) => new UnexpectedResponse({ operation, path: issuePath(error.issue) }),
      ),
    );

const finish =
  <A, E>(operation: string, schema: Schema.Decoder<A>, rules: ReadonlyArray<ErrorRule<E>>) =>
  <F extends SdkFailure, R>(
    self: Effect.Effect<unknown, F, R>,
  ): Effect.Effect<A, E | ApiError, R> =>
    self.pipe(
      Effect.mapError((failure) => classify(operation, failure, rules)),
      Effect.flatMap(decodeResponse(operation, schema)),
    );

/**
 * Finish a read: map its errors and decode its response. Reads keep the
 * SDK's default retry for transient failures.
 */
export const query = <A, Rules extends ReadonlyArray<ErrorRule<any>>>(
  operation: string,
  schema: Schema.Decoder<A>,
  ...rules: Rules
) => finish<A, RuleError<Rules>>(operation, schema, rules);

/**
 * Finish a write: like {@link query}, and the SDK never retries it. Dokploy
 * has no idempotency key, so a retried create could make a second object.
 */
export const mutation =
  <A, Rules extends ReadonlyArray<ErrorRule<any>>>(
    operation: string,
    schema: Schema.Decoder<A>,
    ...rules: Rules
  ) =>
  <F extends SdkFailure, R>(self: Effect.Effect<unknown, F, R>) =>
    query(operation, schema, ...rules)(self.pipe(Dokploy.Retry.none));

/** `{ success: true }`, returned by removals (`tag.remove.json`). */
export const Success = Schema.Struct({ success: Schema.Literal(true) });
