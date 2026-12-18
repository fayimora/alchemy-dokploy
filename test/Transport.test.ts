import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentials } from "@distilled.cloud/dokploy/Credentials";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { makeClient } from "../probes/lib.ts";
import * as TagApi from "../src/api/tag.ts";
import { transport } from "../src/internal/Transport.ts";
import { assertTestTarget } from "./guard.ts";

const FAKE_KEY = "alchemy-test-redirect-key";

const listen = (server: Server) =>
  new Promise<string>((done) =>
    server.listen(0, "127.0.0.1", () => {
      done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    }),
  );

/**
 * Two local servers: `origin` answers every request with a redirect to
 * `elsewhere`, a different origin, which records the API keys it receives.
 */
const serverPair = (status = 307) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const received: Array<string | undefined> = [];
      const elsewhere = createServer((request, response) => {
        const key = request.headers["x-api-key"];
        received.push(Array.isArray(key) ? key.join(",") : key);
        response.writeHead(200, { "content-type": "application/json" }).end("[]");
      });
      const elsewhereUrl = await listen(elsewhere);
      const origin = createServer((request, response) => {
        response.writeHead(status, { location: `${elsewhereUrl}${request.url ?? "/"}` }).end();
      });
      const originUrl = await listen(origin);
      return { origin, elsewhere, originUrl, received };
    }),
    ({ origin, elsewhere }) =>
      Effect.promise(async () => {
        for (const server of [origin, elsewhere]) {
          server.closeAllConnections();
          await new Promise((done) => server.close(done));
        }
      }),
  );

// A write, so the SDK does not retry the refused redirect.
const createTag = (url: string, client: Layer.Layer<HttpClient.HttpClient>) =>
  TagApi.create({ name: "alchemy-test-redirect" }).pipe(
    Effect.provide(Layer.mergeAll(client, credentials({ url, apiKey: Redacted.make(FAKE_KEY) }))),
    Effect.exit,
  );

describe("redirects", () => {
  it.effect.each([300, 307])("the provider does not forward writes on HTTP %i", (status) =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* serverPair(status);
        // With a plain fetch client the SDK follows the redirect itself, and
        // drops the key on the way to another origin.
        yield* createTag(servers.originUrl, FetchHttpClient.layer);
        expect(servers.received).toEqual([undefined]);

        servers.received.length = 0;
        const exit = yield* createTag(servers.originUrl, transport);
        expect(exit._tag).toBe("Failure");
        expect(servers.received).toEqual([]);
      }),
    ),
  );

  it.effect("the test guard does not follow a redirect with the API key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* serverPair();
        const dir = mkdtempSync(join(tmpdir(), "alchemy-test-guard-"));
        yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(dir, { recursive: true })));
        const recordPath = join(dir, "target.json");
        writeFileSync(
          recordPath,
          JSON.stringify({
            origin: servers.originUrl,
            organizationId: "org",
            marker: "marker",
            dokployVersion: "v0.31.12",
          }),
        );
        const refused = yield* Effect.promise(() =>
          assertTestTarget({ url: servers.originUrl, apiKey: FAKE_KEY, recordPath }).then(
            () => false,
            (error: unknown) => (error as { readonly _tag?: string })._tag === "TestTargetRefused",
          ),
        );
        expect(refused).toBe(true);
        expect(servers.received).toEqual([]);
      }),
    ),
  );

  it.effect("the probe client does not follow a redirect with the API key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* serverPair();
        const client = makeClient(servers.originUrl, FAKE_KEY);
        const refused = yield* Effect.promise(() =>
          client.call("GET", "project.all").then(
            () => false,
            () => true,
          ),
        );
        expect(refused).toBe(true);
        expect(servers.received).toEqual([]);
      }),
    ),
  );
});
