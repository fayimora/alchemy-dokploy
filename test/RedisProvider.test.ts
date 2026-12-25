import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import { databaseProvider } from "../src/internal/Database.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import {
  Redis,
  REDIS,
  RedisProvider,
  type RedisAttributes,
  type RedisProps,
} from "../src/Redis.ts";
import { appliedThenLost, databaseTest } from "./databaseProvider.ts";
import { databaseRow } from "./fakeDatabase.ts";
import { provide } from "./providerHarness.ts";

const { fake, test, recorded, once, serviceOf, ownerOf } = databaseTest(
  "redis",
  Redis,
  RedisProvider(),
);

const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";

const props = (change: Partial<RedisProps> = {}): RedisProps => ({
  environmentId: "e1",
  image: "redis:7.4.2-alpine",
  password: Redacted.make(PASSWORD),
  settle: "10 millis",
  ...change,
});

const declare = (change: Partial<RedisProps> = {}) => Redis("Db", props(change));

/** No password reaches `text`. */
const secretFree = (text: string) => {
  for (const secret of [PASSWORD, NEW_PASSWORD]) expect(text).not.toContain(secret);
};

/** A Redis made in the dashboard, deployed. */
const seed = (change: Record<string, unknown> = {}) => {
  const row = databaseRow("redis", {
    redisId: "rdx",
    appName: "legacy-db-abc123",
    databasePassword: PASSWORD,
    ...change,
  });
  fake.rows.set("rdx", row);
  fake.deploy(row);
  return row;
};

const adopting = () => declare({ redisId: "rdx" }).pipe(adopt(true));

describe("Redis", () => {
  test.provider("creates, deploys Redis's command line once, and keeps the volume", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual([
        "redis.create",
        "redis.update",
        "redis.update",
        "redis.deploy",
      ]);
      const [create] = fake.bodies("redis.create");
      expect(create).toMatchObject({ dockerImage: "redis:7.4.2-alpine" });
      expect(create).not.toHaveProperty("databaseUser");
      const spec = serviceOf(db).Spec.TaskTemplate.ContainerSpec;
      expect(spec.Command).toEqual(["/bin/sh"]);
      expect(spec.Mounts[0].Target).toBe("/data");
      expect(db).toMatchObject({
        redisId: "rd1",
        port: 6379,
        rollout: { image: "redis:7.4.2-alpine", password: db.passwordRevision },
      });
      expect(db).not.toHaveProperty("databaseUser");
      expectTypeOf<RedisAttributes>().not.toHaveProperty("databaseName");
      expectTypeOf<RedisAttributes>().not.toHaveProperty("databaseUser");
      secretFree(JSON.stringify((yield* recorded(stack))!.attr));

      yield* stack.destroy();
      expect(fake.writes().at(-1)).toBe("redis.remove");
      expect(
        fake.sent.some(
          (call) => call.procedure !== "volumeBackups.list" && /volume/i.test(call.procedure),
        ),
      ).toBe(false);
    }),
  );

  for (const [title, before, after] of [
    ["on Dokploy v0.32.0", "v0.32.0", "v0.32.0"],
    ["across an upgrade to Dokploy v0.32.0", "v0.31.12", "v0.32.0"],
  ] as const) {
    test.provider(`deploys, plans no change, redeploys and is adopted ${title}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.state.version = before;
        const first = yield* stack.deploy(declare());
        const args = (secret: string, version: string) => [
          "-c",
          `${version === "v0.32.0" ? "exec " : ""}redis-server --requirepass ${secret}`,
        ];
        const running = () => serviceOf(first).Spec.TaskTemplate.ContainerSpec.Args;
        expect(running()).toEqual(args(PASSWORD, before));
        // The service keeps its command line until its next deploy.
        fake.state.version = after;
        const writes = fake.writes().length;
        expect(yield* stack.deploy(declare())).toEqual(first);
        expect(fake.writes().length).toBe(writes);
        expect(running()).toEqual(args(PASSWORD, before));
        const second = yield* stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) }));
        expect(fake.writes().slice(writes)).toEqual(["redis.update", "redis.deploy"]);
        expect(running()).toEqual(args(NEW_PASSWORD, after));
        expect(second.rollout?.password).toBe(second.passwordRevision);
        yield* stack.destroy();

        // A Redis made in the dashboard, whichever command line it runs.
        fake.reset();
        fake.state.version = before;
        seed();
        fake.state.version = after;
        expect((yield* stack.deploy(adopting())).rollout).toBeDefined();
        expect(fake.writes()).toEqual(["redis.update"]);
      }),
    );
  }

  test.provider(
    "changes the password by writing it and deploying, never by changePassword",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare());
        const before = fake.writes().length;
        const db = yield* stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) }));
        expect(fake.writes().slice(before)).toEqual(["redis.update", "redis.deploy"]);
        expect(fake.bodies("redis.update").at(-1)).toEqual({
          redisId: "rd1",
          databasePassword: NEW_PASSWORD,
        });
        // The deploy is verified against the new command line.
        expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Args.at(-1)).toContain(NEW_PASSWORD);
        expect(db.passwordRevision).not.toBe(first.passwordRevision);
        expect(db.rollout?.password).toBe(db.passwordRevision);
        secretFree(JSON.stringify((yield* recorded(stack))!.attr));
        expect(fake.sent.some((call) => call.procedure === "redis.changePassword")).toBe(false);
      }),
  );

  test.provider(
    "keeps the password revision and deploys nothing when resuming a refused destroy",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare());
        once("redis.remove", () => ({
          status: 400,
          body: {
            message: "refused",
            code: "BAD_REQUEST",
            data: { code: "BAD_REQUEST", httpStatus: 400, path: "redis.remove" },
          },
        }));
        yield* Effect.flip(stack.destroy());
        expect((yield* recorded(stack))!.status).toBe("deleting");
        const before = fake.writes().length;
        const resumed = yield* stack.deploy(declare({ name: "cache" }));
        expect(fake.writes().slice(before)).toEqual(["redis.update"]);
        expect(resumed.passwordRevision).toBe(first.passwordRevision);
        expect(resumed.rollout).toEqual(first.rollout);
      }),
  );

  test.provider("waits out a rotation's deploy that answers before its new task starts", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      once("redis.deploy", (_body, _url, real) => {
        const reply = real();
        fake.startLater(first.appName);
        return reply;
      });
      const db = yield* stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) }));
      const tasks = fake.services.get(first.appName)!.tasks;
      expect(tasks.at(-1)!.state).toBe("running");
      expect(tasks.at(-2)!.state).toBe("shutdown");
      expect(db.rollout?.password).toBe(db.passwordRevision);
      expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Args.at(-1)).toContain(NEW_PASSWORD);
    }),
  );

  test.provider("deploys the new password after its write's answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("redis.update", appliedThenLost, (body) => body.databasePassword !== undefined);
      const rotated = declare({ password: Redacted.make(NEW_PASSWORD) });
      yield* Effect.flip(stack.deploy(rotated));
      expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
      const before = fake.writes().length;
      const db = yield* stack.deploy(rotated);
      expect(fake.writes().slice(before)).toEqual(["redis.deploy"]);
      expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Args.at(-1)).toContain(NEW_PASSWORD);
    }),
  );

  test.provider(
    "refuses stored arguments, even none, and a stored command, with nothing sent",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        seed({ args: [] });
        const adopted = yield* Effect.flip(stack.deploy(adopting()));
        expect(adopted).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "args" });
        expect(fake.writes()).toEqual([]);

        fake.reset();
        yield* stack.deploy(declare());
        const before = fake.writes().length;
        for (const [column, value] of [
          ["args", []],
          ["command", "redis-server"],
        ] as const) {
          fake.rows.get("rd1")![column] = value;
          const error = yield* Effect.flip(
            stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })),
          );
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: column });
          secretFree(String(error.message));
          fake.rows.get("rd1")![column] = null;
        }
        expect(fake.writes().slice(before)).toEqual([]);
      }),
  );

  for (const [title, args] of [
    [
      "another data directory after exec",
      ["-c", `exec redis-server --requirepass ${PASSWORD} --dir /srv`],
    ],
    ["exec twice", ["-c", `exec exec redis-server --requirepass ${PASSWORD}`]],
    ["another program before Redis", ["-c", `nice redis-server --requirepass ${PASSWORD}`]],
    ["another data directory", ["-c", `redis-server --requirepass ${PASSWORD} --dir /srv`]],
    [
      "a snapshot file elsewhere",
      ["-c", `redis-server --requirepass ${PASSWORD} --dbfilename ../x`],
    ],
    ["a second command", ["-c", `redis-server --requirepass ${PASSWORD};true`]],
    ["an option in the password's place", ["-c", "redis-server --requirepass --dir"]],
    ["another argument list", ["-c", `redis-server --requirepass ${PASSWORD}`, "x"]],
    ["a second word", ["-c", `redis-server --requirepass ${PASSWORD} x`]],
    ["an expansion", ["-c", "redis-server --requirepass $HOME"]],
    ["a command substitution", ["-c", "redis-server --requirepass a`id`"]],
    ["a quoted password", ["-c", `redis-server --requirepass '${PASSWORD}'`]],
    ["a glob", ["-c", "redis-server --requirepass a*"]],
    ["braces", ["-c", "redis-server --requirepass a{b,c}"]],
    ["a redirection", ["-c", `redis-server --requirepass ${PASSWORD}>/tmp/x`]],
    ["a pipe", ["-c", `redis-server --requirepass ${PASSWORD}|true`]],
    ["a comment", ["-c", "redis-server --requirepass #x"]],
    ["a home directory", ["-c", "redis-server --requirepass ~x"]],
  ] as const) {
    test.provider(`refuses to adopt a service run with ${title} before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed();
        serviceOf(row).Spec.TaskTemplate.ContainerSpec.Args = [...args];
        const error = yield* Effect.flip(stack.deploy(adopting()));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDataOutsideVolume", field: "args" });
        secretFree(String(error.message));
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("refuses to adopt a Redis whose row stops it in less than ten seconds", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed({ stopGracePeriodSwarm: 1_000_000_000 });
      const error = yield* Effect.flip(stack.deploy(adopting()));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseUnsupported",
        field: "stopGracePeriodSwarm",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "refuses to adopt a Redis whose service stops it in less than ten seconds",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed();
        serviceOf(row).Spec.TaskTemplate.ContainerSpec.StopGracePeriod = 1_000_000_000;
        const error = yield* Effect.flip(stack.deploy(adopting()));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseUnsupported",
          field: "stopGracePeriodSwarm",
        });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider("adopts a Redis stopped in Docker's default ten seconds", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = seed();
      delete serviceOf(row).Spec.TaskTemplate.ContainerSpec.StopGracePeriod;
      yield* stack.deploy(adopting());
      expect(fake.writes()).toEqual(["redis.update"]);
    }),
  );

  test.provider(
    "adopts with the running command line as the baseline only when it is the row's",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed();
        const db = yield* stack.deploy(adopting());
        expect(fake.writes()).toEqual(["redis.update"]);
        expect(db).toMatchObject({
          markerValue: workloadMarker(ownerOf(stack), "adopted", "rdx"),
          rollout: { image: "redis:7.4.2-alpine", password: db.passwordRevision },
        });
        yield* stack.destroy();

        // The row's password changed in the dashboard without a deploy: Redis
        // still runs the old one, so nothing runs the row's command line.
        fake.reset();
        seed({ databasePassword: "dashboardpassword012345" });
        fake.rows.get("rdx")!.databasePassword = PASSWORD;
        const unsettled = yield* stack.deploy(adopting());
        expect(unsettled.rollout).toBeUndefined();
        expect(unsettled.passwordRevision).toEqual(expect.any(String));
        const before = fake.writes().length;
        yield* stack.deploy(adopting());
        expect(fake.writes().slice(before)).toEqual(["redis.update", "redis.deploy"]);
        expect(fake.bodies("redis.update").at(-1)).toEqual({
          redisId: "rdx",
          rollbackConfigSwarm: { Parallelism: 1, Order: "stop-first" },
        });
        expect(serviceOf(row).Spec.TaskTemplate.ContainerSpec.Args.at(-1)).toContain(PASSWORD);
      }),
  );

  test.provider(
    "adopts a dashboard password the shell reads as it is, such as one with . and @",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        // Dokploy accepts it, and its command line runs it as one word.
        seed({ databasePassword: "dash.board@pass#1~x" });
        const db = yield* stack.deploy(adopting());
        expect(fake.writes()).toEqual(["redis.update"]);
        expect(db).toMatchObject({ adopted: true, claimed: true });
        const before = fake.writes().length;
        // The next run writes the declared password and deploys it.
        const rotated = yield* stack.deploy(adopting());
        expect(fake.writes().slice(before)).toEqual(["redis.update", "redis.deploy"]);
        expect(serviceOf(rotated).Spec.TaskTemplate.ContainerSpec.Args.at(-1)).toContain(PASSWORD);
        expect(fake.rows.get("rdx")!.databasePassword).toBe(PASSWORD);
      }),
  );

  for (const [title, image, refusal] of [
    [
      "another major version",
      "redis:8.0.2-alpine",
      { _tag: "Dokploy.DatabaseImageChangeRefused", reason: "series" },
    ],
    ["a Debian variant", "redis:7.4.7", { _tag: "Dokploy.DatabaseInvalidProps", field: "image" }],
    [
      "a lower version",
      "redis:7.2.9-alpine",
      { _tag: "Dokploy.DatabaseImageChangeRefused", reason: "downgrade" },
    ],
  ] as const) {
    test.provider(`refuses ${title} before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare({ image })));
        expect(error).toMatchObject(refusal);
        expect(fake.writes().slice(before)).toEqual([]);
      }),
    );
  }

  test.provider("refuses to adopt a Debian Redis, whatever image is declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed({ dockerImage: "redis:7.4.2" });
      const same = yield* Effect.flip(
        stack.deploy(declare({ redisId: "rdx", image: "redis:7.4.2" }).pipe(adopt(true))),
      );
      expect(same).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field: "image" });
      const alpine = yield* Effect.flip(stack.deploy(adopting()));
      expect(alpine).toMatchObject({
        _tag: "Dokploy.DatabaseImageChangeRefused",
        reason: "variant",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("moves up a minor version with one write and one deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      yield* stack.deploy(declare({ image: "redis:7.4.7-alpine" }));
      expect(fake.writes().slice(before)).toEqual(["redis.update", "redis.deploy"]);
    }),
  );

  for (const [title, change, field] of [
    ["a floating tag", { image: "redis:7.4-alpine" }, "image"],
    ["a bare major version", { image: "redis:8" }, "image"],
    ["shell options in the env", { env: { SHELLOPTS: "xtrace" } }, "env.SHELLOPTS"],
    // Their shell keeps Redis from its shutdown snapshot.
    ["a Debian image", { image: "redis:7.4.7" }, "image"],
    ["a bookworm image", { image: "redis:7.4.7-bookworm" }, "image"],
    ["the password key in the env", { env: { REDIS_PASSWORD: "x" } }, "env.REDIS_PASSWORD"],
    ["a password with a space", { password: Redacted.make(`${PASSWORD} --dir /tmp`) }, "password"],
  ] as const) {
    test.provider(`refuses ${title} before any request`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as Partial<RedisProps>)));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
        secretFree(String(error.message));
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  it.effect("looks a database up without any secret", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "rd1",
        databaseRow("redis", { redisId: "rd1", appName: "db-x1y2z3", databasePassword: PASSWORD }),
      );
      const found = yield* databaseProvider(REDIS).lookup({ redisId: "rd1" }).pipe(provide(fake));
      expect(found).toMatchObject({ redisId: "rd1", claimed: false });
      secretFree(JSON.stringify(State.encodeState(found)));
    }),
  );
});
