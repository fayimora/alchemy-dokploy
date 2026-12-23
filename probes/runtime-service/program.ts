// The Service program the runtime probe uploads, built on Alchemy's platform
// primitives and the package's bootstrap. It answers every path with its
// version, a random id drawn at start, the user it runs as, and only the
// presence of the canary env and of `.env` files, never a value or a line.
// `/close-listener` stops accepting new connections, so the image health
// check fails while the process keeps running.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { Platform, type Main, type PlatformProps } from "alchemy/Platform";
import type { Resource } from "alchemy/Resource";
import { createHostRuntimeContext, type HostRuntimeContext } from "alchemy/Runtime/Process";
import type { ServerHost } from "alchemy/Runtime/ServerHost";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { CANARY_NAME } from "./names.ts";

interface ProbeHostProps extends PlatformProps {
  main: string;
}

type ProbeHost = Resource<"Dokploy.ProbeHost", ProbeHostProps, {}>;

export const ProbeHost: Platform<
  ProbeHost,
  ServerHost,
  Main<ServerHost>,
  HostRuntimeContext
> = Platform("Dokploy.ProbeHost", {
  createRuntimeContext: createHostRuntimeContext("Dokploy.ProbeHost"),
});

/** How many files named `.env` or `.env.*` lie under `dir`, three levels deep at most. */
const countDotenv = (dir: string, depth = 3): number => {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let found = 0;
  for (const entry of entries) {
    if (entry.isFile() && /^\.env(?:\..*)?$/.test(entry.name)) found++;
    if (entry.isDirectory() && depth > 0) found += countDotenv(join(dir, entry.name), depth - 1);
  }
  return found;
};

interface ClosableSource {
  readonly socket?: { readonly server?: { readonly close?: () => void } };
}

/** A program that serves the report for `version`. */
export const serve = (version: string) =>
  Effect.gen(function* () {
    const boot = randomBytes(4).toString("hex");
    const canary = Option.isSome(yield* Config.option(Config.String(CANARY_NAME)));
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.url === "/close-listener") {
          (request.source as ClosableSource).socket?.server?.close?.();
          return HttpServerResponse.text("closing");
        }
        return HttpServerResponse.text(
          JSON.stringify({
            version,
            boot,
            user: userInfo().username,
            canary: canary ? "present" : "absent",
            appDotenv: existsSync("/app/.env"),
            cwd: process.cwd(),
            dotenvUnderCwd: countDotenv(process.cwd()),
          }),
        );
      }),
    };
  });
