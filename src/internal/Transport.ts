import { Effect, Layer, Option } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

/**
 * Refuse redirects before the SDK can follow them. Even when the SDK drops
 * the API key, a redirected write could still forward secrets in its body.
 */
export const transport: Layer.Layer<HttpClient.HttpClient> = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, (client) =>
    // Fetch rejects standard redirects; the SDK also follows other 3xx
    // responses with Location (for example 300), which Fetch passes through.
    HttpClient.transform(
      HttpClient.filterStatus(client, (status) => status < 300 || status >= 400),
      (sent) =>
        Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (init) =>
          Effect.provideService(sent, FetchHttpClient.RequestInit, {
            ...Option.getOrElse(init, () => ({})),
            redirect: "error",
          }),
        ),
    ),
  ),
).pipe(Layer.provide(FetchHttpClient.layer));
