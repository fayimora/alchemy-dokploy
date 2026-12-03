/**
 * Process entry for a Dokploy Service image. The generated entry imports this
 * module and the user's `main`, nothing else, and the bundler compiles both
 * into the uploaded program.
 *
 * Runtime only: never import the providers, auth, the SDK or the bundler
 * here. The process gets no panel credentials.
 */
import { NodeServices } from "@effect/platform-node";
import { NodeHttpServer } from "alchemy/Http";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import {
  entrypointLayer,
  resolveProgram,
  runProcess,
  stackFromEnv,
} from "alchemy/Runtime/Bootstrap";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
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
        Layer.provideMerge(NodeHttpServer({ hostname: "0.0.0.0" })),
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
