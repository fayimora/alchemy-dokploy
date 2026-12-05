import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as DomainApi from "../src/api/domain.ts";
import { isDokployRefusal } from "../src/api/operation.ts";
import { failAgainst, fixtureReply, refusal, type ApiCall } from "./fakeDokploy.ts";
import { ok, recordingDokploy as instance } from "./recordingDokploy.ts";

/** A domain row as Dokploy returns it, from the recorded update. */
const row = (change: Partial<Record<string, unknown>> = {}) => ({
  ...(fixtureReply("deploy/domain.update").body as Record<string, unknown>),
  domainId: "d1",
  applicationId: "a1",
  host: "alchemy-test-a.invalid",
  ...change,
});

const notFound = (procedure: string, message: string) => refusal(procedure, 404, message);

/** A call into the API layer whose failures carry a tag. */
type ApiCallOf = () => ApiCall<unknown, { readonly _tag: string }>;

describe("domain API", () => {
  it.effect("creates a domain with the fields the provider fixes, sent once", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.create": ok(row()) });
      const created = yield* DomainApi.create({
        applicationId: "a1",
        host: "alchemy-test-a.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none",
      }).pipe(Effect.provide(fake.layer));
      expect(created).toEqual({
        domainId: "d1",
        applicationId: "a1",
        host: "alchemy-test-a.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none",
        domainType: "application",
        enabled: true,
        uniqueConfigKey: 31,
        customEntrypoint: null,
        middlewares: [],
      });
      expect(fake.bodies("domain.create")).toEqual([
        {
          applicationId: "a1",
          host: "alchemy-test-a.invalid",
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
          domainType: "application",
          stripPath: false,
          internalPath: "/",
        },
      ]);
    }),
  );

  it.effect("decodes the recorded rows of every operation", () =>
    Effect.gen(function* () {
      const recorded = (name: string) => ({
        ...(fixtureReply(name).body as object),
        domainId: "d1",
        applicationId: "a1",
      });
      const fake = instance({
        "domain.one": ok(recorded("deploy/domain.one.after-update")),
        "domain.update": fixtureReply("deploy/domain.update"),
        "domain.delete": ok(recorded("deploy/domain.delete")),
        "domain.byApplicationId": ok([recorded("deploy/domain.create")]),
      });
      const tuple = {
        host: "alchemy-test-22b619c3.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none",
      } as const;
      const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
        effect.pipe(Effect.provide(fake.layer)) as Effect.Effect<A, E>;
      expect(yield* run(DomainApi.one("d1"))).toMatchObject({ domainId: "d1", ...tuple });
      expect(
        yield* run(DomainApi.update({ domainId: "2QFgdoYwVPMNHLfETtzQG", ...tuple })),
      ).toMatchObject({ domainId: "2QFgdoYwVPMNHLfETtzQG", ...tuple, enabled: true });
      expect(yield* run(DomainApi.remove("d1"))).toMatchObject({ domainId: "d1" });
      expect(yield* run(DomainApi.byApplicationId("a1"))).toEqual([
        {
          domainId: "d1",
          host: "alchemy-test-e3dc751a.invalid",
          path: "/",
          enabled: true,
          https: false,
        },
      ]);
      expect(fake.bodies("domain.update")).toEqual([
        { domainId: "2QFgdoYwVPMNHLfETtzQG", ...tuple },
      ]);
    }),
  );

  const tuple = {
    host: "alchemy-test-a.invalid",
    path: "/",
    port: 80,
    https: false,
    certificateType: "none",
  } as const;

  it.effect.each([
    ["domain.one", () => DomainApi.one("d1")],
    ["domain.update", () => DomainApi.update({ domainId: "d1", ...tuple })],
    ["domain.delete", () => DomainApi.remove("d1")],
  ] as const)("reads Domain not found from %s as DomainNotFound", ([procedure, call]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(procedure, notFound(procedure, "Domain not found"), call());
      expect(error).toMatchObject({ _tag: "Dokploy.DomainNotFound", domainId: "d1" });
    }),
  );

  it.effect("reads a missing application on create and on the domain list", () =>
    Effect.gen(function* () {
      const create = yield* failAgainst(
        "domain.create",
        refusal("domain.create", 400, "Service not found"),
        DomainApi.create({ applicationId: "a1", ...tuple }),
      );
      const list = yield* failAgainst(
        "domain.byApplicationId",
        notFound("domain.byApplicationId", "Service not found"),
        DomainApi.byApplicationId("a1"),
      );
      expect(create).toMatchObject({ _tag: "Dokploy.ApplicationNotFound", applicationId: "a1" });
      expect(list).toMatchObject({ _tag: "Dokploy.ApplicationNotFound", applicationId: "a1" });
    }),
  );

  it.effect("drops the text of any other create refusal", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "domain.create",
        refusal("domain.create", 400, "duplicate key secret-ish detail"),
        DomainApi.create({ applicationId: "a1", ...tuple }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(error.message).not.toContain("secret-ish");
    }),
  );

  it.effect.each([
    ["domain.create", () => DomainApi.create({ applicationId: "a1", ...tuple })],
    ["domain.update", () => DomainApi.update({ domainId: "d1", ...tuple })],
  ] as ReadonlyArray<readonly [string, ApiCallOf]>)(
    "reads a 403 from %s as DomainNotPermitted",
    ([procedure, call]) =>
      Effect.gen(function* () {
        const error = yield* failAgainst(
          procedure,
          {
            status: 403,
            body: { message: "Your role requires HTTPS on domains", code: "FORBIDDEN" },
          },
          call(),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainNotPermitted",
          operation: procedure,
          host: "alchemy-test-a.invalid",
        });
      }),
  );

  it.effect.each([
    ["domain.create", () => DomainApi.create({ applicationId: "a1", ...tuple })],
    ["domain.update", () => DomainApi.update({ domainId: "d1", ...tuple })],
    ["domain.delete", () => DomainApi.remove("d1")],
  ] as ReadonlyArray<readonly [string, ApiCallOf]>)(
    "sends %s only once when it fails with a retryable status",
    ([procedure, call]) =>
      Effect.gen(function* () {
        const fake = instance({
          [procedure]: { status: 503, body: { message: "busy", code: "SERVICE_UNAVAILABLE" } },
        });
        const error = yield* Effect.flip(call().pipe(Effect.provide(fake.layer)));
        expect(error._tag).toBe("Dokploy.RequestFailed");
        expect(fake.count(procedure)).toBe(1);
      }),
  );

  it("reads Dokploy's refusals of the domain procedures as Dokploy's", () => {
    for (const [procedure, status, message] of [
      ["domain.one", 404, "Domain not found"],
      ["domain.create", 400, "Service not found"],
    ] as const) {
      const reply = refusal(procedure, status, message);
      expect(isDokployRefusal(reply.status, procedure, JSON.stringify(reply.body))).toBe(true);
    }
  });
});
