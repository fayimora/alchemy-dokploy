import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, LogLevel, References, Schema, SchemaIssue } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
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

/** Turns one kind of SDK failure of `operation` into a provider error, or passes. */
export type ErrorRule<E> = (failure: SdkFailure, operation: string) => E | undefined;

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
 * reading as "absent"; so does the rule that a 404 without a JSON body never
 * reaches the rules (see {@link onlyJsonRefusals}).
 */
export const whenNotFound = statusRule("NotFound");

/** A 400 whose message matches. */
export const whenBadRequest = statusRule("BadRequest");

/**
 * A failure with a fixed server message this provider recognizes. It becomes
 * {@link RequestFailed} with `description`, which the provider writes; the
 * server's own text is still dropped.
 */
export const whenKnown =
  (tag: string, message: RegExp, description: string): ErrorRule<RequestFailed> =>
  (failure, operation) =>
    failure._tag === tag && message.test(failure.message)
      ? new RequestFailed({ operation, reason: tag, description })
      : undefined;

const classify = <E>(
  operation: string,
  failure: SdkFailure,
  rules: ReadonlyArray<ErrorRule<E>>,
): E | RequestFailed => {
  for (const rule of rules) {
    const error = rule(failure, operation);
    if (error !== undefined) return error;
  }
  return new RequestFailed({ operation, reason: failure._tag });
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

const isJson = (contentType: string | undefined) =>
  contentType !== undefined && /^application\/json\b/i.test(contentType);

/**
 * Dokploy answers every refusal with a JSON tRPC error. The SDK turns a
 * plain-text body into the same `message` field, so a 400 or 404 page from
 * a proxy could otherwise match a rule and read as, say, "absent". Such a
 * response fails as an `HttpClientError` instead, which no rule matches.
 */
const onlyJsonRefusals = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transformResponse(client, (sent) =>
    Effect.flatMap(sent, (response) =>
      (response.status === 400 || response.status === 404) &&
      !isJson(response.headers["content-type"])
        ? Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.StatusCodeError({
                request: response.request,
                response,
                description: "the refusal has no JSON body, so it did not come from Dokploy",
              }),
            }),
          )
        : Effect.succeed(response),
    ),
  );

/**
 * Run one SDK call. The SDK's debug log lines carry the call's input and
 * output, env values included, so the call runs with the minimum log level
 * raised to at least `Info`, whatever the caller enabled.
 */
const sdkCall = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(References.MinimumLogLevel, (level) =>
    self.pipe(
      Effect.updateService(HttpClient.HttpClient, onlyJsonRefusals),
      Effect.provideService(
        References.MinimumLogLevel,
        LogLevel.isGreaterThanOrEqualTo(level, "Info") ? level : "Info",
      ),
    ),
  );

const finish =
  <A, E>(operation: string, schema: Schema.Decoder<A>, rules: ReadonlyArray<ErrorRule<E>>) =>
  <F extends SdkFailure, R>(
    self: Effect.Effect<unknown, F, R>,
  ): Effect.Effect<A, E | ApiError, R | HttpClient.HttpClient> =>
    sdkCall(self).pipe(
      Effect.mapError((failure) => classify(operation, failure, rules)),
      Effect.flatMap(decodeResponse(operation, schema)),
    );

/**
 * Finish a read: map its errors and decode its response. Use it for every
 * operation that is safe to repeat, whatever its HTTP method: reads keep the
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
