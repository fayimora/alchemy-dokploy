import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DomainApi from "../../src/api/domain.ts";
import { Application, Domain, Project } from "../../src/index.ts";
import { liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;
const NAME = `${TEST_PREFIX}end-to-end`;

/** GET / through Traefik on the test instance with `host` as the `Host` header. */
const traefikGet = (host: string) =>
  Effect.promise(
    () =>
      new Promise<{ status: number; body: string }>((resolve) => {
        const sent = request(
          {
            host: "127.0.0.1",
            port: 13080,
            path: "/",
            headers: { host },
            agent: false,
            timeout: 5_000,
          },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          },
        );
        sent.on("timeout", () => sent.destroy());
        sent.on("error", () => resolve({ status: -1, body: "" }));
        sent.end();
      }),
  );

/** Poll Traefik until `done` holds for the answer to `host`, for up to 30 seconds. */
const waitFor = (host: string, done: (answer: { status: number; body: string }) => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 60; attempt++) {
      const answer = yield* traefikGet(host);
      if (done(answer)) return answer;
      yield* Effect.sleep("500 millis");
    }
    return yield* Effect.die(`Traefik never gave the expected answer for ${host}`);
  });

test.provider(
  "deploys whoami from a stack and reaches it through Traefik by its domain",
  (stack) =>
    Effect.gen(function* () {
      const host = `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;
      const program = Effect.gen(function* () {
        const project = yield* Project("Site", { name: `${TEST_PREFIX}end-to-end-project` });
        const app = yield* Application("Web", {
          name: NAME,
          environmentId: project.defaultEnvironmentId,
          source: { type: "docker", image: "traefik/whoami:v1.10" },
          env: { WHOAMI_NAME: NAME },
          rollout,
        });
        const domain = yield* Domain("WebDomain", {
          applicationId: app.applicationId,
          host,
          port: 80,
        });
        return { app, domain };
      });

      const { app, domain } = yield* stack.deploy(program);
      const served = yield* waitFor(host, (answer) => answer.status === 200);
      expect(served.body).toContain(`Name: ${NAME}`);
      expect((yield* stack.plan(program)).resources.Web?.action).toBe("noop");

      yield* stack.destroy();
      expect(yield* waitFor(host, (answer) => answer.status === 404)).toMatchObject({
        status: 404,
      });
      expect(
        yield* ApplicationApi.one(app.applicationId).pipe(
          Effect.as("present"),
          Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed("gone")),
        ),
      ).toBe("gone");
      expect(
        yield* DomainApi.one(domain.domainId).pipe(
          Effect.as("present"),
          Effect.catchTag("Dokploy.DomainNotFound", () => Effect.succeed("gone")),
        ),
      ).toBe("gone");
    }),
  { timeout: 300_000 },
);
