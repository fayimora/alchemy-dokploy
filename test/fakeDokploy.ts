import { readFileSync } from "node:fs";
import { credentials } from "@distilled.cloud/dokploy/Credentials";
import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Duration, Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * A canned answer: an HTTP status and a body, sent as JSON unless it is a
 * string. `contentType` overrides the media type the body would get.
 */
export interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly contentType?: string;
  /** Fail the connection instead of answering, with this cause under the transport error. */
  readonly unreachable?: unknown;
  /** Never answer, as a read that stalls. */
  readonly stalls?: boolean;
  /** Answer only after this long on the clock, as a slow read. */
  readonly delay?: Duration.Input;
}

/** How a fake procedure answers: always the same, or by the request URL. */
export type Route = Reply | ((url: URL) => Reply);

/**
 * Dokploy's tRPC refusal of `procedure` with `status`, as it sends every
 * one: the code, the HTTP status and the procedure path in `data` too.
 */
export const refusal = (procedure: string, status: 400 | 404, message: string): Reply => {
  const code = status === 400 ? "BAD_REQUEST" : "NOT_FOUND";
  return { status, body: { message, code, data: { code, httpStatus: status, path: procedure } } };
};

/**
 * The status and recorded body of a probe fixture, for example
 * `tag.create.duplicate`. A recorded empty body is sent empty, not as
 * `null`: the SDK reads an empty body as `{}` and a JSON `null` as `null`.
 */
export const fixtureReply = (name: string): Reply => {
  const fixture = JSON.parse(
    readFileSync(new URL(`../probes/fixtures/${name}.json`, import.meta.url), "utf8"),
  ) as {
    readonly status: number;
    readonly contentType?: string;
    readonly emptyBody?: boolean;
    readonly sample: unknown;
  };
  return fixture.emptyBody === true
    ? { status: fixture.status, body: "", contentType: fixture.contentType ?? "application/json" }
    : { status: fixture.status, body: fixture.sample };
};

/** A part of a multipart request: its field name and, for a file, its length. */
export interface FormPart {
  readonly name: string;
  /** The byte length of a file part, or `undefined` for a text field. */
  readonly fileBytes: number | undefined;
}

/** The parts of a multipart body, by name and file length; no value is kept. */
const formParts = (form: globalThis.FormData): ReadonlyArray<FormPart> =>
  [...form.entries()].map(([name, value]) => ({
    name,
    fileBytes: typeof value === "string" ? undefined : value.size,
  }));

/**
 * The SDK's services pointed at a fake Dokploy that answers each procedure
 * (`tag.one`, `user.get`, ...) from `routes`. Every request is counted in
 * `calls` by procedure, each JSON request body kept in `bodies` and the
 * parts of each multipart body in `forms`, without their contents. Nothing
 * leaves the process. A route that is a function gets the request URL.
 */
export const fakeDokploy = (routes: Record<string, Route>) => {
  const calls: Record<string, number> = {};
  const bodies: Record<string, Array<unknown>> = {};
  const forms: Record<string, Array<ReadonlyArray<FormPart>>> = {};
  const client = HttpClient.make((request, url) =>
    Effect.suspend(() => {
      const procedure = url.pathname.replace(/^\/api\//, "");
      calls[procedure] = (calls[procedure] ?? 0) + 1;
      if (request.body._tag === "Uint8Array") {
        (bodies[procedure] ??= []).push(JSON.parse(new TextDecoder().decode(request.body.body)));
      }
      if (request.body._tag === "FormData") {
        (forms[procedure] ??= []).push(formParts(request.body.formData));
      }
      const route = routes[procedure];
      const reply =
        route === undefined
          ? { status: 404, body: "<html>no such route</html>" }
          : typeof route === "function"
            ? route(url)
            : route;
      if (reply.stalls === true) return Effect.never;
      if (reply.unreachable !== undefined) {
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "connection reset",
              cause: reply.unreachable,
            }),
          }),
        );
      }
      const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      const contentType =
        reply.contentType ?? (typeof reply.body === "string" ? "text/html" : "application/json");
      const response = Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(text, { status: reply.status, headers: { "content-type": contentType } }),
        ),
      );
      return reply.delay === undefined ? response : Effect.delay(response, reply.delay);
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    credentials({ url: "https://dokploy.test", apiKey: Redacted.make("fake-key") }),
  );
  return { layer, calls, bodies, forms };
};

/** A call into the API layer: it needs the SDK's credentials and HTTP client, nothing more. */
export type ApiCall<A = unknown, E = unknown> = Effect.Effect<A, E, DokployOpContext>;

/** Run `call` against a fake Dokploy that answers `procedure` with `reply`. */
export const against = <A, E>(procedure: string, reply: Reply, call: ApiCall<A, E>) =>
  Effect.provide(call, fakeDokploy({ [procedure]: reply }).layer);

/** What `call` fails with against a fake Dokploy that answers `procedure` with `reply`. */
export const failAgainst = <A, E>(procedure: string, reply: Reply, call: ApiCall<A, E>) =>
  Effect.flip(against(procedure, reply, call));

/**
 * The source, build and Swarm columns `application.one` returns for a
 * Docker application that never had another source or any Swarm setting,
 * with no mounts. The deploy probe's fixtures predate them.
 */
export const DOCKER_APP_COLUMNS = {
  customGitUrl: null,
  customGitBranch: null,
  customGitBuildPath: null,
  customGitSSHKeyId: null,
  enableSubmodules: false,
  buildType: "nixpacks",
  dockerfile: null,
  dockerContextPath: null,
  dockerBuildStage: null,
  herokuVersion: "24",
  railpackVersion: "0.15.4",
  publishDirectory: null,
  isStaticSpa: false,
  createEnvFile: true,
  registryId: null,
  buildRegistryId: null,
  rollbackRegistryId: null,
  buildServerId: null,
  healthCheckSwarm: null,
  restartPolicySwarm: null,
  updateConfigSwarm: null,
  rollbackConfigSwarm: null,
  placementSwarm: null,
  stopGracePeriodSwarm: null,
  mounts: [],
};

/**
 * The columns of every source but a Docker image and a Git URL, as Dokploy
 * gives a new application: unset, with the default build paths.
 */
export const OTHER_SOURCE_COLUMNS = {
  owner: null,
  repository: null,
  branch: null,
  buildPath: "/",
  giteaOwner: null,
  giteaRepository: null,
  giteaBranch: null,
  giteaBuildPath: "/",
  gitlabProjectId: null,
  gitlabPathNamespace: null,
  gitlabOwner: null,
  gitlabRepository: null,
  gitlabBranch: null,
  gitlabBuildPath: "/",
  bitbucketId: null,
  bitbucketOwner: null,
  bitbucketRepository: null,
  bitbucketRepositorySlug: null,
  bitbucketBranch: null,
  bitbucketBuildPath: "/",
  dropBuildPath: null,
} as const;

/** The `swarm` attribute of an application with {@link DOCKER_APP_COLUMNS}: every setting Dokploy's default. */
export const DEFAULT_SWARM = {
  healthCheck: null,
  restartPolicy: null,
  updateConfig: null,
  rollbackConfig: null,
  placement: null,
  stopGracePeriod: null,
};
