import * as Retry from "@distilled.cloud/dokploy/Retry";
import { CredentialsUnavailable } from "alchemy/Auth/Resolve";
import { Effect, LogLevel, Redacted, References, Schema, SchemaGetter, SchemaIssue } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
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
 * reading as "absent"; so does the rule that a 404 whose body is not
 * Dokploy's refusal never reaches the rules (see {@link onlyDokployRefusals}).
 */
export const whenNotFound = statusRule("NotFound");

/** A 400 whose message matches. */
export const whenBadRequest = statusRule("BadRequest");

/** A 409 whose message matches. */
export const whenConflict = statusRule("Conflict");

/** A refusal with a status the SDK has no class for, such as a 412, whose message matches. */
export const whenUnclassified = statusRule("UnknownDokployError");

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

type StatusCodes = Partial<Record<number, string>>;

/** The tRPC code Dokploy puts in a refusal with this status. */
const REFUSAL_CODES: StatusCodes = { 400: "BAD_REQUEST", 404: "NOT_FOUND" };

/** The tRPC code Dokploy puts in a denial with this status. */
const DENIAL_CODES: StatusCodes = { 401: "UNAUTHORIZED", 403: "FORBIDDEN" };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether `text` is Dokploy's tRPC error of `operation` with `status` and
 * its `code`: a JSON object with a string `message` and that `code`, and
 * `data` that says the same: the same code, the same HTTP status and the
 * same procedure path. Dokploy sends all three with every error. A body
 * that leaves any out, or contradicts itself, is not Dokploy's.
 */
const isTrpcError = (code: string, status: number, operation: string, text: string): boolean => {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isObject(body) || typeof body.message !== "string" || body.code !== code) return false;
  const data = body.data;
  return (
    isObject(data) && data.code === code && data.httpStatus === status && data.path === operation
  );
};

/**
 * Whether `text` is Dokploy's tRPC refusal of `operation` with `status`,
 * 400 or 404, as {@link isTrpcError} reads it. Any other status passes.
 */
export const isDokployRefusal = (status: number, operation: string, text: string): boolean => {
  const code = REFUSAL_CODES[status];
  return code === undefined || isTrpcError(code, status, operation, text);
};

const notFromDokploy = (response: HttpClientResponse.HttpClientResponse) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({
      request: response.request,
      response,
      description: "the refusal is not Dokploy's JSON error, so it did not come from Dokploy",
    }),
  });

/**
 * Dokploy answers every refusal with a JSON tRPC error. The SDK turns a
 * body that is not JSON into the same `message` field, so a 400 or 404 page
 * from a proxy, or a body that only claims to be JSON, could otherwise
 * match a rule and read as, say, "absent". A 400 or 404 counts only when
 * its body parses as Dokploy's refusal of this operation with the code and
 * status for its status (see {@link isDokployRefusal}); any other fails as
 * an `HttpClientError`, which no rule matches. The body is
 * read once here and kept, so the SDK reads the same text.
 */
const onlyDokployRefusals =
  (operation: string, codes: StatusCodes = REFUSAL_CODES) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient =>
    HttpClient.transformResponse(client, (sent) =>
      Effect.flatMap(sent, (response) => {
        const code = codes[response.status];
        if (code === undefined) return Effect.succeed(response);
        if (!isJson(response.headers["content-type"])) return Effect.fail(notFromDokploy(response));
        return Effect.flatMap(response.text, (text) =>
          isTrpcError(code, response.status, operation, text)
            ? Effect.succeed(response)
            : Effect.fail(notFromDokploy(response)),
        );
      }),
    );

/**
 * Hold a 401 or 403 answer of the SDK call to the proof a 400 or 404 is
 * held to: Dokploy's JSON tRPC error of `operation` with the code
 * `UNAUTHORIZED` or `FORBIDDEN`, and `data` that says the same (see
 * {@link isDokployRefusal}). A gateway or proxy in front of Dokploy may
 * answer either status with its own page while the request runs on, so
 * any other body fails as an `HttpClientError`, which reads as an answer
 * that never arrived. Apply it to the SDK call, before {@link mutation},
 * where a denial is taken as proof that Dokploy ran nothing.
 */
export const onlyDokployDenials =
  (operation: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | HttpClient.HttpClient> =>
    self.pipe(
      Effect.updateService(HttpClient.HttpClient, onlyDokployRefusals(operation, DENIAL_CODES)),
    );

/**
 * Run one SDK call. The SDK's debug log lines carry the call's input and
 * output, env values included, so the call runs with the minimum log level
 * raised to at least `Info`, whatever the caller enabled. Its spans would
 * end with the SDK's own failure, whose message is Dokploy's text, so
 * tracing is off inside the call: no span the SDK or the HTTP client makes
 * is exported.
 */
const sdkCall = <A, E, R>(operation: string, self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(References.MinimumLogLevel, (level) =>
    self.pipe(
      Effect.updateService(HttpClient.HttpClient, onlyDokployRefusals(operation)),
      Effect.withTracerEnabled(false),
      Effect.provideService(
        References.MinimumLogLevel,
        LogLevel.isGreaterThanOrEqualTo(level, "Info") ? level : "Info",
      ),
    ),
  );

/**
 * Run the call and map its errors and response, inside one span named for
 * the operation, which ends with the provider's error, never the SDK's.
 */
const finish =
  <A, E>(operation: string, schema: Schema.Decoder<A>, rules: ReadonlyArray<ErrorRule<E>>) =>
  <F extends SdkFailure, R>(
    self: Effect.Effect<unknown, F, R>,
  ): Effect.Effect<A, E | ApiError, R | HttpClient.HttpClient> =>
    finishNarrowed(operation, schema, Effect.succeed<A>, rules)(self);

const isCredentialsUnavailable = Schema.is(CredentialsUnavailable);

const finishNarrowed =
  <A, B, E, E2>(
    operation: string,
    schema: Schema.Decoder<A>,
    narrow: (decoded: A) => Effect.Effect<B, E2>,
    rules: ReadonlyArray<ErrorRule<E>>,
  ) =>
  <F extends SdkFailure, R>(
    self: Effect.Effect<unknown, F, R>,
  ): Effect.Effect<B, E | E2 | ApiError, R | HttpClient.HttpClient> =>
    sdkCall(operation, self).pipe(
      Effect.catch((failure) => {
        // The SDK wraps defects in SdkError. Restore only Alchemy's credential
        // signal so the engine can ask for credentials even on an SDK-first read.
        if (
          failure._tag === "SdkError" &&
          "cause" in failure &&
          isCredentialsUnavailable(failure.cause)
        ) {
          return Effect.die(failure.cause);
        }
        return Effect.fail(classify(operation, failure, rules));
      }),
      Effect.flatMap(decodeResponse(operation, schema)),
      Effect.flatMap(narrow),
      Effect.withSpan(`Dokploy.${operation}`),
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
    query(operation, schema, ...rules)(self.pipe(Retry.none));

/**
 * Finish a read as {@link query} does, then pass the decoded answer to
 * `narrow` inside the operation's span. A span keeps the value it ended
 * with, and an exporter may send it, so the span ends with the narrowed
 * value wrapped in `Redacted`, and the caller receives it unwrapped once
 * the span has ended. Even narrowed, an answer such as a Docker service
 * inspection keeps free text that may hold secrets: a health check
 * command, labels, settings.
 */
export const queryNarrowed =
  <A, B, E2, Rules extends ReadonlyArray<ErrorRule<any>>>(
    operation: string,
    schema: Schema.Decoder<A>,
    narrow: (decoded: A) => Effect.Effect<B, E2>,
    ...rules: Rules
  ) =>
  <F extends SdkFailure, R>(
    self: Effect.Effect<unknown, F, R>,
  ): Effect.Effect<B, RuleError<Rules> | E2 | ApiError, R | HttpClient.HttpClient> =>
    finishNarrowed<A, Redacted.Redacted<B>, RuleError<Rules>, E2>(
      operation,
      schema,
      (decoded) => Effect.map(narrow(decoded), (value) => Redacted.make(value)),
      rules,
    )(self).pipe(Effect.map(Redacted.value));

/**
 * Any answer, decoded to `undefined`, for a write whose answer the provider
 * does not read. The span of the call then ends with nothing, not with an
 * answer that may hold a password, such as the row a database deploy
 * answers.
 */
export const Ignored = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Undefined, {
    decode: SchemaGetter.transform(() => undefined),
    encode: SchemaGetter.transform(() => undefined),
  }),
);

/** `{ success: true }`, returned by removals (`tag.remove.json`). */
export const Success = Schema.Struct({ success: Schema.Literal(true) });

/** A list of rows decoded to their `key` ids, so no other field is kept. */
export const IdsOf = (key: string) =>
  Schema.Array(Schema.Struct({ [key]: Schema.String })).pipe(
    Schema.decodeTo(Schema.Array(Schema.String), {
      decode: SchemaGetter.transform((rows) => rows.map((row) => row[key]!)),
      encode: SchemaGetter.transform((ids) => ids.map((id) => ({ [key]: id }))),
    }),
  );
