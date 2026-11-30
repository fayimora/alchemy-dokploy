import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { renamedFrom } from "alchemy/Rename";
import * as State from "alchemy/State";
import { Effect, Layer, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DomainApi from "../../src/api/domain.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as TagApi from "../../src/api/tag.ts";
import { Domain, DomainProvider } from "../../src/Domain.ts";
import { drain, dokployReads, rollout, withApplicationLock } from "../../src/internal/Deploy.ts";
import { apiClients, Providers } from "../../src/Providers.ts";
import { Tag, TagProvider } from "../../src/Tag.ts";
import {
  failure,
  failureTag,
  forgetAttributes,
  guardResolvedCredentials,
  liveTest,
  stateKey,
  TEST_PREFIX,
} from "./helpers.ts";

// Domain is not registered in `providers()` yet, so this file builds its own
// layer. Tag is in it for the type-change test.
const { test } = liveTest();

/** Traefik on the test instance, through the tunnel. */
const TRAEFIK = { host: "127.0.0.1", port: 13080 };

const WHOAMI = "traefik/whoami:v1.10";
const WHOAMI_NAME = `${TEST_PREFIX}domain`;

/** A made-up host that resolves nowhere, inside the test prefix. */
const testHost = () => `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;

interface Answer {
  readonly status: number;
  /** The `Name:` line whoami prints, when it answered. */
  readonly name: string | undefined;
}

/**
 * GET / through Traefik with `host` as the `Host` header, on a new
 * connection each time. `fetch` does not let a caller set `Host`.
 */
const traefikGet = (host: string) =>
  Effect.promise(
    () =>
      new Promise<Answer>((resolve) => {
        const sent = request(
          { ...TRAEFIK, path: "/", headers: { host }, agent: false, timeout: 5_000 },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("end", () => {
              const line = body.split("\n").find((item) => item.startsWith("Name: "));
              resolve({
                status: response.statusCode ?? 0,
                name: line?.slice("Name: ".length).trim(),
              });
            });
          },
        );
        sent.on("timeout", () => sent.destroy());
        sent.on("error", () => resolve({ status: -1, name: undefined }));
        sent.end();
      }),
  );

/** Poll Traefik until the answer for `host` satisfies `done`; fail after 30 seconds. */
const waitFor = (host: string, done: (answer: Answer) => boolean) =>
  Effect.gen(function* () {
    let last: Answer | undefined;
    for (let attempt = 0; attempt < 60; attempt++) {
      last = yield* traefikGet(host);
      if (done(last)) return last;
      yield* Effect.sleep("500 millis");
    }
    return yield* Effect.die(`Traefik never gave the expected answer for ${host}: ${last?.status}`);
  });

const serves = (answer: Answer) => answer.status === 200 && answer.name === WHOAMI_NAME;
const unrouted = (answer: Answer) => answer.status === 404;

/**
 * Make a project with `count` whoami applications, run `body` on them, and
 * delete the applications and the project whatever happens. Each
 * application is deployed, through the waiter, only when `deploy` is set.
 */
const withApplications = <A, E, R>(
  suffix: string,
  options: { readonly count: number; readonly deploy: boolean },
  body: (applications: ReadonlyArray<ApplicationApi.ApplicationRow>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}domain-${suffix}`,
    });
    const applications: Array<ApplicationApi.ApplicationRow> = [];
    const removeApplications = Effect.forEach(applications, (application) =>
      ApplicationApi.remove(application.applicationId).pipe(
        Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
      ),
    );
    return yield* Effect.gen(function* () {
      for (let index = 0; index < options.count; index++) {
        const name = `${TEST_PREFIX}domain-${suffix}-${index}`;
        const application = yield* ApplicationApi.create({
          name,
          appName: name,
          environmentId: environment.environmentId,
        });
        applications.push(application);
        yield* ApplicationApi.saveDockerProvider({
          applicationId: application.applicationId,
          dockerImage: WHOAMI,
        });
        yield* ApplicationApi.update({
          applicationId: application.applicationId,
          env: Redacted.make(`WHOAMI_NAME=${WHOAMI_NAME}`),
        });
        if (options.deploy) yield* deployWhoami(application);
      }
      return yield* body(applications);
    }).pipe(
      Effect.ensuring(
        Effect.andThen(removeApplications, ProjectApi.remove(project.projectId)).pipe(Effect.orDie),
      ),
    );
  });

const deployWhoami = (application: ApplicationApi.ApplicationRow) =>
  Effect.gen(function* () {
    const drained = yield* drain(dokployReads, {
      applicationId: application.applicationId,
      queueTimeout: "2 minutes",
    });
    return yield* rollout(dokployReads, drained, {
      applicationId: application.applicationId,
      appName: application.appName,
      logicalId: "Web",
      image: WHOAMI,
      replicas: 1,
      config: {
        command: null,
        args: null,
        resources: {
          memoryLimit: null,
          memoryReservation: null,
          cpuLimit: null,
          cpuReservation: null,
        },
        env: undefined,
        ports: undefined,
        removedPorts: [],
      },
      timeout: "2 minutes",
      settle: "3 seconds",
    });
  }).pipe(withApplicationLock("live-domain-test", application.applicationId));

/** The ids of the application's domains. */
const domainIds = (applicationId: string) =>
  Effect.map(DomainApi.byApplicationId(applicationId), (routes) =>
    routes.map((route) => route.domainId),
  );

const findDomain = (domainId: string) =>
  DomainApi.one(domainId).pipe(Effect.catchTag("Dokploy.DomainNotFound", () => Effect.undefined));

test.provider(
  "routes a host at once, moves it on a host change, and removes it on destroy",
  (stack) =>
    withApplications("lifecycle", { count: 1, deploy: true }, ([application]) =>
      Effect.gen(function* () {
        const applicationId = application!.applicationId;
        const host = testHost();
        const rowsBefore = (yield* DeploymentApi.all(applicationId)).length;
        expect(yield* traefikGet(host)).toMatchObject({ status: 404 });

        // Mixed case and a trailing dot are stored in Traefik's form.
        const declared = { applicationId, host: `${host.toUpperCase()}.`, port: 80 };
        const created = yield* stack.deploy(Domain("Web", declared));
        expect(created).toMatchObject({
          applicationId,
          host,
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
          adopted: false,
          claimed: true,
        });
        yield* waitFor(host, serves);
        expect((yield* stack.plan(Domain("Web", declared))).resources.Web?.action).toBe("noop");

        const moved = testHost();
        const changed = { applicationId, host: moved, port: 80 };
        expect((yield* stack.plan(Domain("Web", changed))).resources.Web?.action).toBe("update");
        const updated = yield* stack.deploy(Domain("Web", changed));
        expect(updated.domainId).toBe(created.domainId);
        expect(updated.host).toBe(moved);
        yield* waitFor(moved, serves);
        yield* waitFor(host, unrouted);
        expect(yield* domainIds(applicationId)).toEqual([created.domainId]);
        // A domain applies without a deploy.
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rowsBefore);

        yield* stack.destroy();
        yield* waitFor(moved, unrouted);
        expect(yield* findDomain(created.domainId)).toBe(undefined);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rowsBefore);
      }),
    ),
  { timeout: 240_000 },
);

test.provider("refuses a second domain on the same route, and bad props before any call", (stack) =>
  withApplications("conflict", { count: 1, deploy: false }, ([application]) =>
    Effect.gen(function* () {
      const applicationId = application!.applicationId;
      const host = testHost();
      const first = yield* stack.deploy(Domain("First", { applicationId, host, port: 80 }));

      const both = Effect.gen(function* () {
        yield* Domain("First", { applicationId, host, port: 80 });
        yield* Domain("Second", { applicationId, host: `${host.toUpperCase()}.`, port: 8080 });
      });
      expect(yield* failure(stack.deploy(both))).toMatchObject({
        _tag: "Dokploy.DomainConflict",
        applicationId,
        domainId: first.domainId,
        host,
        path: "/",
      });
      expect(yield* domainIds(applicationId)).toEqual([first.domainId]);

      const insecure = Domain("Insecure", {
        applicationId,
        host: testHost(),
        port: 80,
        https: true,
      });
      expect(yield* failure(stack.deploy(insecure))).toMatchObject({
        _tag: "Dokploy.InvalidDomainProps",
        field: "certificateType",
      });
      expect(yield* domainIds(applicationId)).toEqual([first.domainId]);

      yield* stack.destroy();
      expect(yield* domainIds(applicationId)).toEqual([]);
    }),
  ),
);

test.provider("reports the row an interrupted create left as a conflict", (stack) =>
  withApplications("interrupted", { count: 1, deploy: false }, ([application]) =>
    Effect.gen(function* () {
      const applicationId = application!.applicationId;
      const props = { applicationId, host: testHost(), port: 80 };
      const created = yield* stack.deploy(Domain("Web", props));

      // The closest the harness gets to a crash between `domain.create` and
      // the state write: the row goes back to creating, with no attributes.
      yield* forgetAttributes(stack, "Web");

      const error = yield* failure(stack.deploy(Domain("Web", props)));
      expect(error).toMatchObject({ _tag: "Dokploy.DomainConflict", domainId: created.domainId });
      expect(String((error as Error).message)).toContain(`domainId ${created.domainId}`);
      expect(yield* domainIds(applicationId)).toEqual([created.domainId]);

      // Destroy has nothing it may delete, since the state proves no domain,
      // and keeps the attempt while the domain is there, naming it.
      expect(yield* failure(stack.destroy())).toMatchObject({
        _tag: "Dokploy.DomainConflict",
        domainId: created.domainId,
      });
      expect(yield* domainIds(applicationId)).toEqual([created.domainId]);
      yield* DomainApi.remove(created.domainId);
      yield* stack.destroy();
    }),
  ),
);

test.provider("keeps the attempt of an interrupted cutover when the cutover is reverted", (stack) =>
  withApplications("cutover", { count: 2, deploy: false }, ([from, to]) =>
    Effect.gen(function* () {
      const host = testHost();
      const web = Domain("Web", { applicationId: from!.applicationId, host, port: 80 });
      const created = yield* stack.deploy(web);

      // The cutover made the new domain, then stopped before the state
      // recorded it and before the old one was collected.
      const [, next] = yield* stack.deploy(
        Effect.all([web, Domain("Next", { applicationId: to!.applicationId, host, port: 80 })]),
      );
      yield* forgetAttributes(stack, "Next");

      // The revert does not drop the attempt while the new route is there.
      expect(yield* failure(stack.deploy(web))).toMatchObject({
        _tag: "Dokploy.DomainConflict",
        applicationId: to!.applicationId,
        domainId: next.domainId,
      });
      expect(yield* domainIds(to!.applicationId)).toEqual([next.domainId]);
      expect(yield* domainIds(from!.applicationId)).toEqual([created.domainId]);
      const state = yield* yield* State.State;
      expect(yield* state.get(stateKey(stack, "Next"))).toMatchObject({ status: "creating" });

      // Once the domain is deleted in Dokploy, the revert finishes.
      yield* DomainApi.remove(next.domainId);
      yield* stack.deploy(web);
      expect(yield* state.get(stateKey(stack, "Next"))).toBe(undefined);
      expect(yield* domainIds(from!.applicationId)).toEqual([created.domainId]);

      yield* stack.destroy();
      expect(yield* domainIds(from!.applicationId)).toEqual([]);
    }),
  ),
);

test.provider(
  "refuses a retry on another host while the interrupted create's route is there",
  (stack) =>
    withApplications("retried", { count: 1, deploy: false }, ([application]) =>
      Effect.gen(function* () {
        const applicationId = application!.applicationId;
        const first = { applicationId, host: testHost(), port: 80 };
        const created = yield* stack.deploy(Domain("Web", first));
        yield* forgetAttributes(stack, "Web");

        // The retry names another host; the first route is still refused.
        const error = yield* failure(stack.deploy(Domain("Web", { ...first, host: testHost() })));
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainConflict",
          applicationId,
          domainId: created.domainId,
          host: first.host,
        });
        expect(yield* domainIds(applicationId)).toEqual([created.domainId]);
        const state = yield* yield* State.State;
        expect(yield* state.get(stateKey(stack, "Web"))).toMatchObject({ status: "creating" });

        // Declaring that domain by id adopts it, and destroy keeps it.
        const adopted = yield* stack.deploy(
          Domain("Web", { ...first, domainId: created.domainId }).pipe(adopt(true)),
        );
        expect(adopted).toMatchObject({ domainId: created.domainId, adopted: true, claimed: true });
        yield* stack.destroy();
        expect(yield* domainIds(applicationId)).toEqual([created.domainId]);
        yield* DomainApi.remove(created.domainId);
      }),
    ),
);

test.provider("adopts a domain by id without a write, and keeps it on destroy", (stack) =>
  withApplications("adopted", { count: 2, deploy: false }, ([application, other]) =>
    Effect.gen(function* () {
      const applicationId = application!.applicationId;
      const host = testHost();
      const made = yield* DomainApi.create({
        applicationId,
        host,
        path: "/",
        port: 3000,
        https: false,
        certificateType: "none",
      });
      const before = yield* DomainApi.one(made.domainId);
      const props = { applicationId, domainId: made.domainId, host, port: 80 };

      expect(yield* failureTag(stack.deploy(Domain("Adopted", props)))).toBe("OwnedBySomeoneElse");
      const adopted = yield* stack.deploy(Domain("Adopted", props).pipe(adopt(true)));
      expect(adopted).toMatchObject({
        domainId: made.domainId,
        port: 3000,
        adopted: true,
        claimed: true,
      });
      expect(yield* DomainApi.one(made.domainId)).toEqual(before);

      // The next deploy applies the props.
      expect((yield* stack.plan(Domain("Adopted", props))).resources.Adopted?.action).toBe(
        "update",
      );
      expect((yield* stack.deploy(Domain("Adopted", props))).port).toBe(80);
      expect((yield* DomainApi.one(made.domainId)).port).toBe(80);

      // An adopted domain never moves to another application.
      const movedProps = { ...props, applicationId: other!.applicationId };
      expect(yield* failure(stack.plan(Domain("Adopted", movedProps)))).toMatchObject({
        _tag: "Dokploy.DomainReplacementRefused",
        domainId: made.domainId,
        reason: "application",
      });
      expect(yield* failureTag(stack.deploy(Domain("Adopted", movedProps)))).toBe(
        "Dokploy.DomainReplacementRefused",
      );
      expect(yield* domainIds(other!.applicationId)).toEqual([]);

      yield* stack.destroy();
      expect(yield* domainIds(applicationId)).toEqual([made.domainId]);
      yield* DomainApi.remove(made.domainId);
    }),
  ),
);

test.provider(
  "claims a domain for only one of two declarations that adopt it in one deploy",
  (stack) =>
    withApplications("twins", { count: 1, deploy: false }, ([application]) =>
      Effect.gen(function* () {
        const applicationId = application!.applicationId;
        const host = testHost();
        const made = yield* DomainApi.create({
          applicationId,
          host,
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
        });
        const props = { applicationId, domainId: made.domainId, host, port: 80 };
        const twins = Effect.gen(function* () {
          yield* Domain("First", props).pipe(adopt(true));
          yield* Domain("Second", props).pipe(adopt(true));
        });
        expect(yield* failure(stack.deploy(twins))).toMatchObject({
          _tag: "Dokploy.DomainManagedElsewhere",
          domainId: made.domainId,
        });
        const state = yield* yield* State.State;
        const claimed = yield* Effect.forEach(["First", "Second"], (fqn) =>
          Effect.map(
            state.get(stateKey(stack, fqn)),
            (row) => (row as { readonly attr?: { readonly claimed?: boolean } } | undefined)?.attr,
          ),
        );
        expect(claimed.filter((attr) => attr?.claimed === true)).toHaveLength(1);

        yield* stack.destroy();
        expect(yield* domainIds(applicationId)).toEqual([made.domainId]);
        yield* DomainApi.remove(made.domainId);
      }),
    ),
);

test.provider("refuses to move a domain, and moves the route under a new logical id", (stack) =>
  withApplications("moved", { count: 2, deploy: false }, ([from, to]) =>
    Effect.gen(function* () {
      const host = testHost();
      const created = yield* stack.deploy(
        Domain("Web", { applicationId: from!.applicationId, host, port: 80 }),
      );

      // A domain never moves: the plan fails and the domain stays.
      const moved = Domain("Web", { applicationId: to!.applicationId, host, port: 80 });
      const refused = {
        _tag: "Dokploy.DomainReplacementRefused",
        domainId: created.domainId,
        reason: "application",
      };
      expect(yield* failure(stack.plan(moved))).toMatchObject(refused);
      expect(yield* failure(stack.deploy(moved))).toMatchObject(refused);
      expect(yield* domainIds(from!.applicationId)).toEqual([created.domainId]);
      expect(yield* domainIds(to!.applicationId)).toEqual([]);

      // Under a new logical id, the new domain is made and the old one deleted.
      const next = yield* stack.deploy(
        Domain("Next", { applicationId: to!.applicationId, host, port: 80 }),
      );
      expect(next.domainId).not.toBe(created.domainId);
      expect(yield* domainIds(from!.applicationId)).toEqual([]);
      expect(yield* domainIds(to!.applicationId)).toEqual([next.domainId]);

      yield* stack.destroy();
      expect(yield* domainIds(to!.applicationId)).toEqual([]);
    }),
  ),
);

test.provider("refuses a rename and a change of resource type, changing nothing", (stack) =>
  withApplications("refusals", { count: 1, deploy: false }, ([application]) =>
    Effect.gen(function* () {
      const applicationId = application!.applicationId;
      const props = { applicationId, host: testHost(), port: 80 };
      const created = yield* stack.deploy(Domain("Before", props));
      const live = yield* DomainApi.one(created.domainId);

      const renamed = Domain("After", props).pipe(renamedFrom("Before"));
      const expected = {
        _tag: "Dokploy.DomainRenameUnsupported",
        fqn: "After",
        formerFqns: ["Before"],
      };
      expect(yield* failure(stack.plan(renamed))).toMatchObject(expected);
      expect(yield* failure(stack.deploy(renamed))).toMatchObject(expected);
      expect(yield* DomainApi.one(created.domainId)).toEqual(live);
      yield* stack.destroy();
      expect(yield* domainIds(applicationId)).toEqual([]);

      // A domain declared where the state records a tag.
      const tagName = `${TEST_PREFIX}domain-kind-${randomUUID().slice(0, 8)}`;
      const tag = yield* stack.deploy(Tag("Res", { name: tagName }));
      expect(yield* failure(stack.deploy(Domain("Res", props)))).toMatchObject({
        _tag: "Dokploy.DomainTypeChanged",
        fqn: "Res",
        recordedType: "Dokploy.Tag",
      });
      expect(yield* domainIds(applicationId)).toEqual([]);
      expect((yield* TagApi.one(tag.tagId)).name).toBe(tagName);
      yield* stack.destroy();
      expect(yield* failureTag(TagApi.one(tag.tagId))).toBe("Dokploy.TagNotFound");
    }),
  ),
);

test.provider("reads Dokploy's answers for a missing domain and a missing application", () =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const domainId = `${TEST_PREFIX}missing-${randomUUID().slice(0, 8)}`;
    const applicationId = `${TEST_PREFIX}missing-${randomUUID().slice(0, 8)}`;
    const tuple = {
      host: testHost(),
      path: "/",
      port: 80,
      https: false,
      certificateType: "none",
    } as const;
    expect(yield* failureTag(DomainApi.one(domainId))).toBe("Dokploy.DomainNotFound");
    expect(yield* failureTag(DomainApi.update({ domainId, ...tuple }))).toBe(
      "Dokploy.DomainNotFound",
    );
    expect(yield* failureTag(DomainApi.remove(domainId))).toBe("Dokploy.DomainNotFound");
    expect(yield* failureTag(DomainApi.byApplicationId(applicationId))).toBe(
      "Dokploy.ApplicationNotFound",
    );
    expect(yield* failureTag(DomainApi.create({ applicationId, ...tuple }))).toBe(
      "Dokploy.ApplicationNotFound",
    );
  }),
);
