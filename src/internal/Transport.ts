import { Effect, Layer, Option } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

/**
 * The HTTP client the providers use: `fetch`, with redirects refused. The
 * SDK sends the API key in the `x-api-key` header, which `fetch` keeps on a
 * redirect to another origin, so following one would send the key there.
 */
export const transport: Layer.Layer<HttpClient.HttpClient> = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, (client) =>
    HttpClient.transform(client, (sent) =>
      Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (init) =>
        Effect.provideService(sent, FetchHttpClient.RequestInit, {
          ...Option.getOrElse(init, () => ({})),
          redirect: "error",
        }),
      ),
    ),
  ),
).pipe(Layer.provide(FetchHttpClient.layer));
