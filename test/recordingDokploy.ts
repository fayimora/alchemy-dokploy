import { credentials } from "@distilled.cloud/dokploy/Credentials";
import { Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { TargetStamp } from "../src/internal/Target.ts";
import { fixtureReply, type Reply } from "./fakeDokploy.ts";

/** The target the fake instance resolves to. */
export const stamp: TargetStamp = {
  origin: "https://dokploy.test",
  organizationId: "org-1",
  instanceId: "instance-1",
};

/** A request the fake received: its procedure and its JSON body, if any. */
export interface Sent {
  readonly procedure: string;
  readonly body: any;
}

/** A fixed answer, or one made from the JSON body of a mutation or the URL of a query. */
export type Route = Reply | ((body: any, url: URL) => Reply | Effect.Effect<Reply>);

/** Answers a request instead of the fake; `real` applies it as the fake would and answers. */
export type Intercept = (body: any, url: URL, real: () => Reply) => Reply;

/** A 502 from the gateway: the request may or may not have been applied. */
export const lost: Reply = { status: 502, body: "<html>502 Bad Gateway</html>" };

/** Dokploy applied the request, and its answer was lost. */
export const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The request was lost before Dokploy saw it. */
export const lostBefore: Intercept = () => lost;

/**
 * Sets an intercept in `intercepts` that answers the next request to
 * `procedure` that `when` accepts with `answer`. It is gone before `answer`
 * runs, so `answer` may set another.
 */
export const onceOn =
  (intercepts: Record<string, Intercept>) =>
  (procedure: string, answer: Intercept, when: (body: any) => boolean = () => true) => {
    intercepts[procedure] = (body, url, real) => {
      if (!when(body)) return real();
      delete intercepts[procedure];
      return answer(body, url, real);
    };
  };

/**
 * Answer each procedure of `real` through its intercept, if a test set
 * one, so the test can lose an answer or change a row first. `intercepts`
 * is read on each request, so it may belong to a fake built from these
 * routes. `observe` sees each request before its intercept does.
 */
export const intercepted = (
  real: Record<string, (body: any, url: URL) => Reply>,
  intercepts: () => Record<string, Intercept>,
  observe?: (procedure: string, url: URL) => void,
): Record<string, Route> =>
  Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        observe?.(procedure, url);
        const intercept = intercepts()[procedure];
        return intercept === undefined
          ? answer(body, url)
          : intercept(body, url, () => answer(body, url));
      },
    ]),
  );

/**
 * A fake Dokploy that resolves to {@link stamp} and answers each procedure
 * from `routes`, recording every request with its body. Nothing leaves the
 * process.
 */
export const recordingDokploy = (routes: Record<string, Route>) => {
  const sent: Array<Sent> = [];
  const all: Record<string, Route> = {
    "user.get": { status: 200, body: { organizationId: "org-1", role: "owner" } },
    "settings.isCloud": fixtureReply("settings.isCloud"),
    "settings.getWebServerSettings": { status: 200, body: { id: "instance-1" } },
    "settings.getDokployVersion": { status: 200, body: "v0.32.1" },
    ...routes,
  };
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const procedure = url.pathname.replace(/^\/api\//, "");
      const raw =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const body = raw === "" ? undefined : JSON.parse(raw);
      sent.push({ procedure, body });
      const route = all[procedure];
      const answer =
        route === undefined
          ? { status: 404, body: "<html>no such route</html>" }
          : typeof route === "function"
            ? route(body, url)
            : route;
      const reply = Effect.isEffect(answer) ? yield* answer : answer;
      if (reply.delay !== undefined) yield* Effect.sleep(reply.delay);
      const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      const contentType =
        reply.contentType ?? (typeof reply.body === "string" ? "text/html" : "application/json");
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
  const count = (procedure: string) => sent.filter((call) => call.procedure === procedure).length;
  const bodies = (procedure: string) =>
    sent.filter((call) => call.procedure === procedure).map((call) => call.body);
  /** Requests other than the target checks every hook makes. */
  const domainCalls = () => sent.filter((call) => /^(domain|application)\./.test(call.procedure));
  return { layer, sent, count, bodies, domainCalls };
};

/** A 200 with `body`. */
export const ok = (body: unknown): Reply => ({ status: 200, body });
