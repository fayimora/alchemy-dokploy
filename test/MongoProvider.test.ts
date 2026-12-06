import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import { databaseProvider } from "../src/internal/Database.ts";
import {
  Mongo,
  MONGO,
  MongoProvider,
  type MongoAttributes,
  type MongoProps,
} from "../src/Mongo.ts";
import { appliedThenLost, databaseTest, lostBefore } from "./databaseProvider.ts";
import { databaseRow } from "./fakeDatabase.ts";
import { provide } from "./providerHarness.ts";

const { fake, test, recorded, once, serviceOf } = databaseTest("mongo", Mongo, MongoProvider());

const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";

const props = (change: Partial<MongoProps> = {}): MongoProps => ({
  environmentId: "e1",
  image: "mongo:8.0.12",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  settle: "10 millis",
  ...change,
});

const declare = (change: Partial<MongoProps> = {}) => Mongo("Db", props(change));

/** No password reaches `text`. */
const secretFree = (text: string) => {
  for (const secret of [PASSWORD, NEW_PASSWORD]) expect(text).not.toContain(secret);
};

describe("Mongo", () => {
  test.provider(
    "creates without a replica set, deploys Mongo's env once, and keeps the volume",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const db = yield* stack.deploy(declare());
        expect(fake.writes()).toEqual([
          "mongo.create",
          "mongo.update",
          "mongo.update",
          "mongo.deploy",
        ]);
        const [create] = fake.bodies("mongo.create");
        // Dokploy's default image, `mongo:15`, cannot be pulled, so one is always sent.
        expect(create).toMatchObject({ dockerImage: "mongo:8.0.12", databaseUser: "app" });
        expect(create).not.toHaveProperty("replicaSets");
        expect(create).not.toHaveProperty("databaseName");
        expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Mounts[0].Target).toBe("/data/db");
        expect(db).toMatchObject({ mongoId: "mo1", port: 27017, databaseUser: "app" });
        expect(db).not.toHaveProperty("databaseName");
        expectTypeOf<MongoAttributes>().not.toHaveProperty("databaseName");
        secretFree(JSON.stringify((yield* recorded(stack))!.attr));

        yield* stack.destroy();
        expect(fake.writes().at(-1)).toBe("mongo.remove");
        expect(
          fake.sent.some(
            (call) => call.procedure !== "volumeBackups.list" && /volume/i.test(call.procedure),
          ),
        ).toBe(false);
      }),
  );

  test.provider("changes the password in the running database, after any deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      const db = yield* stack.deploy(
        declare({ image: "mongo:8.0.15", password: Redacted.make(NEW_PASSWORD) }),
      );
      expect(fake.writes().slice(before)).toEqual([
        "mongo.update",
        "mongo.deploy",
        "mongo.changePassword",
      ]);
      expect(fake.bodies("mongo.changePassword")).toEqual([
        { mongoId: "mo1", password: NEW_PASSWORD },
      ]);
      expect(db.passwordRevision).toEqual(expect.any(String));
      secretFree(JSON.stringify((yield* recorded(stack))!.attr));
    }),
  );

  test.provider("tells a lost or failed password change to check the database first", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const rotated = declare({ password: Redacted.make(NEW_PASSWORD) });

      once("mongo.changePassword", lostBefore);
      const lost = yield* Effect.flip(stack.deploy(rotated));
      expect(lost).toMatchObject({ _tag: "Dokploy.DatabasePasswordUnconfirmed", row: "unchanged" });
      expect(lost.message).not.toContain("Run again to change it");
      secretFree(String(lost.message));

      // Mongo took the new password, Dokploy did not: the next change logs
      // in with the old one and fails, while the earlier one is pending.
      once("mongo.changePassword", () => ({
        status: 500,
        body: {
          message: "Command execution failed: Command failed: [command omitted]",
          code: "INTERNAL_SERVER_ERROR",
          data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "mongo.changePassword" },
        },
      }));
      const before = fake.writes().length;
      const failed = yield* Effect.flip(stack.deploy(rotated));
      expect(failed).toMatchObject({ _tag: "Dokploy.DatabasePasswordUnsettled" });
      expect(failed.message).toContain("logs in with the password Dokploy holds");
      expect(failed.message).toContain("mongo.update and databasePassword");
      secretFree(String(failed.message));
      expect(fake.writes().slice(before)).toEqual(["mongo.changePassword"]);
      expect(fake.rows.get("mo1")!.databasePassword).toBe(PASSWORD);

      once("mongo.changePassword", appliedThenLost);
      yield* stack.deploy(rotated);
      expect(fake.rows.get("mo1")!.databasePassword).toBe(NEW_PASSWORD);
    }),
  );

  test.provider("refuses a change of the user and keeps the database", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ databaseUser: "other" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseReplacementRefused",
        databaseId: "mo1",
        reason: "databaseUser",
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  test.provider("refuses a replica set, adopted or turned on in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = databaseRow("mongo", {
        mongoId: "mox",
        appName: "legacy-db-abc123",
        databasePassword: PASSWORD,
        replicaSets: true,
      });
      fake.rows.set("mox", row);
      const adopted = yield* Effect.flip(
        stack.deploy(declare({ mongoId: "mox" }).pipe(adopt(true))),
      );
      expect(adopted).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "replicaSets" });
      expect(fake.writes()).toEqual([]);

      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("mo1")!.replicaSets = true;
      const before = fake.writes().length;
      const managed = yield* Effect.flip(stack.deploy(declare({ image: "mongo:8.0.15" })));
      expect(managed).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "replicaSets" });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  for (const [title, image, reason] of [
    ["another release series", "mongo:8.2.1", "series"],
    ["an older release series", "mongo:7.0.25", "series"],
    ["another variant", "mongo:8.0.15-noble", "variant"],
    ["a lower version", "mongo:8.0.11", "downgrade"],
  ] as const) {
    test.provider(`refuses ${title} before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare({ image })));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseImageChangeRefused", reason });
        expect(fake.writes().slice(before)).toEqual([]);
      }),
    );
  }

  for (const [title, change, field] of [
    ["a floating tag", { image: "mongo:8.0" }, "image"],
    ["Dokploy's default image", { image: "mongo:15" }, "image"],
    ["shell options in the env", { env: { SHELLOPTS: "xtrace" } }, "env.SHELLOPTS"],
    ["a version before 6.0", { image: "mongo:5.0.31" }, "image"],
    [
      "an init setting in the env",
      { env: { MONGO_INITDB_DATABASE: "other" } },
      "env.MONGO_INITDB_DATABASE",
    ],
    [
      "WiredTiger settings in the env",
      { env: { WIREDTIGER_CONFIG: "log=(path=/tmp)" } },
      "env.WIREDTIGER_CONFIG",
    ],
  ] as const) {
    test.provider(`refuses ${title} before any request`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as Partial<MongoProps>)));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
        secretFree(String(error.message));
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  const WIREDTIGER = "WIREDTIGER_CONFIG=log=(path=/tmp)";

  /** A Mongo made in the dashboard and deployed with WiredTiger settings, its row's env then set to `env`. */
  const seedWiredTiger = (env: string | null) => {
    const row = databaseRow("mongo", {
      mongoId: "mox",
      appName: "legacy-db-abc123",
      databasePassword: PASSWORD,
      env: WIREDTIGER,
    });
    fake.rows.set("mox", row);
    fake.deploy(row);
    row.env = env;
  };

  for (const [title, env, refusal] of [
    ["stored", WIREDTIGER, { _tag: "Dokploy.DatabaseUnsupported", field: "env" }],
    [
      "running after the row was cleared",
      null,
      { _tag: "Dokploy.DatabaseDataOutsideVolume", field: "WIREDTIGER_CONFIG" },
    ],
  ] as const) {
    test.provider(`refuses to adopt WiredTiger settings ${title}, before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        seedWiredTiger(env);
        const error = yield* Effect.flip(
          stack.deploy(declare({ mongoId: "mox" }).pipe(adopt(true))),
        );
        expect(error).toMatchObject(refusal);
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("deploys nothing over a service running WiredTiger settings", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = yield* stack.deploy(declare());
      serviceOf(db).Spec.TaskTemplate.ContainerSpec.Env.push(WIREDTIGER);
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ image: "mongo:8.0.15" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseDataOutsideVolume",
        field: "WIREDTIGER_CONFIG",
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  it.effect("looks a database up without any secret", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "mo1",
        databaseRow("mongo", { mongoId: "mo1", appName: "db-x1y2z3", databasePassword: PASSWORD }),
      );
      const found = yield* databaseProvider(MONGO).lookup({ mongoId: "mo1" }).pipe(provide(fake));
      expect(found).toMatchObject({ mongoId: "mo1", claimed: false });
      secretFree(JSON.stringify(State.encodeState(found)));
    }),
  );
});
