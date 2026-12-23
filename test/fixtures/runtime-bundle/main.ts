// A Service program built on Alchemy's platform primitives. It imports the
// package root only in a plan-only branch, so its bundle must not carry the
// providers, the SDK or the bundler.
import * as Dokploy from "alchemy-dokploy";
import { Platform, type Main, type PlatformProps } from "alchemy/Platform";
import type { Resource } from "alchemy/Resource";
import { createHostRuntimeContext, type HostRuntimeContext } from "alchemy/Runtime/Process";
import type { ServerHost } from "alchemy/Runtime/ServerHost";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Stream from "effect/Stream";

export const planOnly = globalThis.__ALCHEMY_RUNTIME__ ? undefined : Dokploy.providers;

interface FixtureHostProps extends PlatformProps {
  main: string;
}

type FixtureHost = Resource<"Dokploy.FixtureHost", FixtureHostProps, {}>;

const FixtureHost: Platform<
  FixtureHost,
  ServerHost,
  Main<ServerHost>,
  HostRuntimeContext
> = Platform("Dokploy.FixtureHost", {
  createRuntimeContext: createHostRuntimeContext("Dokploy.FixtureHost"),
});

export default class Fixture extends FixtureHost<Fixture>()(
  "Fixture",
  { main: import.meta.url },
  Effect.gen(function* () {
    const greeting = yield* Config.String("FIXTURE_GREETING");
    // Lets a test check that a startup failure never prints its cause.
    if (greeting.startsWith("fail:")) return yield* Effect.die(new Error(greeting));
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // Never answers, so a test can stop the process with a request in flight.
        if (request.url === "/hang") return yield* Effect.never;
        // Answers 32 MiB half a second later, more than the socket buffers
        // hold, so a client that does not read leaves the response unsent.
        if (request.url === "/large") {
          return yield* Effect.as(
            Effect.sleep("500 millis"),
            HttpServerResponse.text("x".repeat(32 * 1024 * 1024)),
          );
        }
        // Answers two seconds later, after a stream started with it ended.
        if (request.url === "/later") {
          return yield* Effect.as(Effect.sleep("2 seconds"), HttpServerResponse.text("later"));
        }
        // Answers after a second, so a test can stop the process while it is in flight.
        if (request.url === "/slow") yield* Effect.sleep("1 second");
        // Sends its first part at once and the rest a second later, so a test
        // can stop the process while the body is still streaming.
        if (request.url === "/stream") {
          const part = (text: string) => new TextEncoder().encode(text);
          return HttpServerResponse.stream(
            Stream.concat(
              Stream.make(part("stream:")),
              Stream.fromEffect(Effect.as(Effect.sleep("1 second"), part(greeting))),
            ),
          );
        }
        return HttpServerResponse.text(`fixture:${greeting}`);
      }),
    };
  }),
) {}
