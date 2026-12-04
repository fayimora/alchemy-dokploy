/**
 * Process entry for a Dokploy Service image. The generated entry imports this
 * module and the user's `main`, nothing else, and the bundler compiles both
 * into the uploaded program.
 *
 * Runtime only: never import the providers, auth, the SDK or the bundler
 * here. The process gets no panel credentials.
 */
import type { Socket } from "node:net";
import { NodeServices } from "@effect/platform-node";
import { toIncomingMessage, toServerResponse } from "@effect/platform-node/NodeHttpServerRequest";
import { HttpServer, NodeHttpServer, safeHttpEffect } from "alchemy/Http";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import {
  entrypointLayer,
  resolveProgram,
  runProcess,
  stackFromEnv,
} from "alchemy/Runtime/Bootstrap";
import { ManagedHttpShutdown } from "alchemy/Runtime/ManagedHttpShutdown";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

/** Logged in place of a program failure, whose cause can hold config values or URLs. */
export class ServiceStartupFailed extends Data.TaggedError("ServiceStartupFailed")<{
  readonly message: string;
}> {}

/**
 * Swarm kills a task 10 seconds after SIGTERM. On SIGTERM or SIGINT the
 * server stops accepting, drains for 80% of this budget and exits at 90%.
 */
const SHUTDOWN_BUDGET_MS = 8_000;

/**
 * Serve on all interfaces and, once shutdown starts, answer with
 * `Connection: close`. Closing the server drops idle connections only; a
 * proxy that reuses a connection busy at that moment would keep it open with
 * new requests until the drain deadline. A response that began before
 * shutdown and ends after it leaves its connection idle once the server
 * already closed the idle ones, so that connection is closed once its
 * response is sent and no other request on it waits for an answer. No other
 * connection is touched: one still sending a response stays open until it
 * is sent.
 */
const ServiceHttpServer = Layer.effect(
  HttpServer,
  Effect.gen(function* () {
    const server = yield* HttpServer;
    return HttpServer.of({
      serve: (handler, options) =>
        Effect.gen(function* () {
          const shutdown = yield* Effect.serviceOption(ManagedHttpShutdown);
          if (shutdown._tag === "None") return yield* server.serve(handler, options);
          const { isStopping } = shutdown.value;
          // The requests on each connection whose response is not sent yet.
          const unanswered = new WeakMap<Socket, number>();
          return yield* server.serve(
            Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
              const { socket } = toIncomingMessage(request);
              unanswered.set(socket, (unanswered.get(socket) ?? 0) + 1);
              toServerResponse(request).once("finish", () => {
                const left = unanswered.get(socket)! - 1;
                unanswered.set(socket, left);
                if (left === 0 && isStopping()) socket.destroySoon();
              });
              return Effect.map(safeHttpEffect(handler), (response) =>
                isStopping()
                  ? HttpServerResponse.setHeader(response, "connection", "close")
                  : response,
              );
            }),
            options,
          );
        }),
    });
  }),
).pipe(Layer.provide(NodeHttpServer({ hostname: "0.0.0.0" })));

/**
 * Run the bundled program: serve its `fetch` handler on `PORT` on all
 * interfaces and keep its background runners alive until a stop signal.
 */
export const bootstrap = (entrypoint: unknown): Promise<void> => {
  const platform = Layer.mergeAll(
    NodeServices.layer,
    FetchHttpClient.layer,
    SecureRandom.layerWebCrypto,
    Logger.layer([Logger.consolePretty()]),
  );

  const program: Effect.Effect<void, ServiceStartupFailed> = resolveProgram("program").pipe(
    Effect.provide(
      entrypointLayer(entrypoint).pipe(
        Layer.provideMerge(stackFromEnv),
        Layer.provideMerge(ServiceHttpServer),
        Layer.provideMerge(platform),
        Layer.provideMerge(
          Layer.succeed(
            ConfigProvider.ConfigProvider,
            reifyBoundConfigProvider(ConfigProvider.fromEnv(), process.env),
          ),
        ),
      ),
    ),
    Effect.scoped,
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.fail(new ServiceStartupFailed({ message: "The service program failed" })),
    ),
  );

  return runProcess("Dokploy service", program, {
    managedHttpShutdownTimeoutMs: SHUTDOWN_BUDGET_MS,
  });
};
