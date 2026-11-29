import { readFileSync } from "node:fs";
import { credentials } from "@distilled.cloud/dokploy/Credentials";
import { Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/** A canned answer: an HTTP status and a body, sent as JSON unless it is a string. */
export interface Reply {
  readonly status: number;
  readonly body: unknown;
}

/** The status and recorded body of a probe fixture, for example `tag.create.duplicate`. */
export const fixtureReply = (name: string): Reply => {
  const fixture = JSON.parse(
    readFileSync(new URL(`../probes/fixtures/${name}.json`, import.meta.url), "utf8"),
  ) as { readonly status: number; readonly sample: unknown };
  return { status: fixture.status, body: fixture.sample };
};

/**
 * The SDK's services pointed at a fake Dokploy that answers each procedure
 * (`tag.one`, `user.get`, ...) from `routes`. Every request is counted in
 * `calls` by procedure. Nothing leaves the process.
 */
export const fakeDokploy = (routes: Record<string, Reply | (() => Reply)>) => {
  const calls: Record<string, number> = {};
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const procedure = url.pathname.replace(/^\/api\//, "");
      calls[procedure] = (calls[procedure] ?? 0) + 1;
      const route = routes[procedure];
      const reply =
        route === undefined
          ? { status: 404, body: "<html>no such route</html>" }
          : typeof route === "function"
            ? route()
            : route;
      const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      const contentType = typeof reply.body === "string" ? "text/html" : "application/json";
      return HttpClientResponse.fromWeb(
        request,
        new Response(text, { status: reply.status, headers: { "content-type": contentType } }),
      );
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    credentials({ url: "https://dokploy.test", apiKey: Redacted.make("fake-key") }),
  );
  return { layer, calls };
};
