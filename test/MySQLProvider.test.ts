import { describe, expect, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import { ResourceContext } from "alchemy/ResourceContext";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import { databaseProvider } from "../src/internal/Database.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { MySQL, MYSQL, MySQLProvider, type MySQLProps } from "../src/MySQL.ts";
import { databaseTest } from "./databaseProvider.ts";
import { databaseRow } from "./fakeDatabase.ts";
import { noteTaker, provide, stamp } from "./providerHarness.ts";

const { fake, test, recorded, serviceOf, ownerOf } = databaseTest("mysql", MySQL, MySQLProvider());

const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";
const ROOT_PASSWORD = "rootcanary0123456789abc";

const props = (change: Partial<MySQLProps> = {}): MySQLProps => ({
  environmentId: "e1",
  image: "mysql:8.4.3",
  databaseName: "app",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  rootPassword: Redacted.make(ROOT_PASSWORD),
  settle: "10 millis",
  ...change,
});

const declare = (change: Partial<MySQLProps> = {}) => MySQL("Db", props(change));

/** No password reaches `text`. */
const secretFree = (text: string) => {
  for (const secret of [PASSWORD, NEW_PASSWORD, ROOT_PASSWORD]) {
    expect(text).not.toContain(secret);
  }
};

describe("MySQL", () => {
  test.provider(
    "creates with the root password, deploys MySQL's env once, and keeps the volume",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const db = yield* stack.deploy(declare());
        expect(fake.writes()).toEqual([
          "mysql.create",
          "mysql.update",
          "mysql.update",
          "mysql.deploy",
        ]);
        expect(fake.bodies("mysql.create")[0]).toMatchObject({
          databaseName: "app",
          databaseUser: "app",
          databaseRootPassword: ROOT_PASSWORD,
        });
        expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Mounts[0].Target).toBe(
          "/var/lib/mysql",
        );
        expect(db).toMatchObject({
          mysqlId: "my1",
          port: 3306,
          databaseName: "app",
          databaseUser: "app",
          rollout: { image: "mysql:8.4.3" },
        });
        secretFree(JSON.stringify((yield* recorded(stack))!.attr));

        yield* stack.destroy();
        expect(fake.writes().at(-1)).toBe("mysql.remove");
        expect(
          fake.sent.some(
            (call) => call.procedure !== "volumeBackups.list" && /volume/i.test(call.procedure),
          ),
        ).toBe(false);
      }),
  );

  test.provider("changes the user's password as the user, never root, after any deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      const db = yield* stack.deploy(
        declare({ image: "mysql:8.4.7", password: Redacted.make(NEW_PASSWORD) }),
      );
      expect(fake.writes().slice(before)).toEqual([
        "mysql.update",
        "mysql.deploy",
        "mysql.changePassword",
      ]);
      expect(fake.bodies("mysql.changePassword")).toEqual([
        { mysqlId: "my1", password: NEW_PASSWORD, type: "user" },
      ]);
      expect(fake.rows.get("my1")!.databaseRootPassword).toBe(ROOT_PASSWORD);
      expect(db.passwordRevision).toEqual(expect.any(String));
      secretFree(JSON.stringify((yield* recorded(stack))!.attr));
    }),
  );

  for (const [field, change] of [
    ["databaseName", { databaseName: "other" }],
    ["databaseUser", { databaseUser: "other" }],
    ["rootPassword", { rootPassword: Redacted.make("otherrootcanary0123456") }],
  ] as const) {
    test.provider(`refuses a change of ${field} and keeps the database`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare(change)));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseReplacementRefused",
          databaseId: "my1",
          reason: field,
        });
        secretFree(String(error.message));
        expect(fake.writes().slice(before)).toEqual([]);
      }),
    );
  }

  it.effect("refuses a root password change in the reconcile, against the last props applied", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "my1",
        databaseRow("mysql", {
          mysqlId: "my1",
          appName: "db-x1y2z3",
          databasePassword: PASSWORD,
          databaseRootPassword: ROOT_PASSWORD,
        }),
      );
      const error = yield* Effect.flip(
        databaseProvider(MYSQL)
          .reconcile({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            session: noteTaker().session,
            news: props({ rootPassword: Redacted.make("otherrootcanary0123456") }),
            olds: props(),
            output: {
              mysqlId: "my1",
              appName: "db-x1y2z3",
              name: "db",
              description: null,
              environmentId: "e1",
              projectId: "p1",
              image: "mysql:8.4.3",
              databaseName: "app",
              databaseUser: "app",
              externalPort: null,
              host: "db-x1y2z3",
              port: 3306,
              dataVolume: "db-x1y2z3-data",
              target: stamp,
              adopted: false,
              claimed: true,
            },
          })
          .pipe(
            Effect.provideService(ResourceContext, {
              logicalId: "Res",
              fqn: "Res",
              instanceId: "instance",
              type: "Dokploy.MySQL",
            }),
            provide(fake),
          ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseReplacementRefused",
        reason: "rootPassword",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  for (const [title, image, reason] of [
    ["another release series", "mysql:9.1.0", "series"],
    ["an older release series", "mysql:8.0.40", "series"],
    ["another variant", "mysql:8.4.7-oracle", "variant"],
    ["a lower version", "mysql:8.4.2", "downgrade"],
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
    ["a floating tag", { image: "mysql:8.4" }, "image"],
    ["a bare major version", { image: "mysql:8" }, "image"],
    ["a version before 8.0", { image: "mysql:5.7.44" }, "image"],
    ["root as the user", { databaseUser: "root" }, "databaseUser"],
    ["a user of 33 characters", { databaseUser: "a".repeat(33) }, "databaseUser"],
    ["a short root password", { rootPassword: Redacted.make("short") }, "rootPassword"],
    [
      "a root password with a quote",
      { rootPassword: Redacted.make(`a'${ROOT_PASSWORD}`) },
      "rootPassword",
    ],
    ["a root host in the env", { env: { MYSQL_ROOT_HOST: "localhost" } }, "env.MYSQL_ROOT_HOST"],
    ["shell options in the env", { env: { SHELLOPTS: "xtrace" } }, "env.SHELLOPTS"],
    ["an option file directory in the env", { env: { MYSQL_HOME: "/etc/alt" } }, "env.MYSQL_HOME"],
  ] as const) {
    test.provider(`refuses ${title} before any request`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as Partial<MySQLProps>)));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
        secretFree(String(error.message));
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  for (const key of ["MYSQL_HOME"]) {
    test.provider(
      `refuses to adopt a clean row whose service runs with ${key}, before any write`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const row = databaseRow("mysql", {
            mysqlId: "myx",
            appName: "legacy-db-abc123",
            databasePassword: PASSWORD,
            databaseRootPassword: ROOT_PASSWORD,
          });
          fake.rows.set("myx", row);
          fake.deploy(row);
          serviceOf(row).Spec.TaskTemplate.ContainerSpec.Env.push(`${key}=/etc/alt`);
          const error = yield* Effect.flip(
            stack.deploy(declare({ mysqlId: "myx" }).pipe(adopt(true))),
          );
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDataOutsideVolume", field: key });
          secretFree(String(error.message));
          expect(fake.writes()).toEqual([]);
        }),
    );
  }

  test.provider("adopts only a database whose root password is the declared one", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = databaseRow("mysql", {
        mysqlId: "myx",
        appName: "legacy-db-abc123",
        databasePassword: PASSWORD,
        databaseRootPassword: "dashboardroot0123456789",
      });
      fake.rows.set("myx", row);
      fake.deploy(row);
      const adopting = declare({ mysqlId: "myx" }).pipe(adopt(true));
      const error = yield* Effect.flip(stack.deploy(adopting));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseIdentityMismatch",
        field: "rootPassword",
      });
      secretFree(String(error.message));
      expect(fake.writes()).toEqual([]);

      row.databaseRootPassword = ROOT_PASSWORD;
      fake.deploy(row);
      const db = yield* stack.deploy(adopting);
      expect(fake.writes()).toEqual(["mysql.update"]);
      expect(db).toMatchObject({
        adopted: true,
        markerValue: workloadMarker(ownerOf(stack), "adopted", "myx"),
        rollout: { image: "mysql:8.4.3" },
      });
    }),
  );

  it.effect("looks a database up without any secret", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "my1",
        databaseRow("mysql", {
          mysqlId: "my1",
          appName: "db-x1y2z3",
          databasePassword: PASSWORD,
          databaseRootPassword: ROOT_PASSWORD,
        }),
      );
      const found = yield* databaseProvider(MYSQL).lookup({ mysqlId: "my1" }).pipe(provide(fake));
      expect(found).toMatchObject({ mysqlId: "my1", claimed: false });
      secretFree(JSON.stringify(State.encodeState(found)));
    }),
  );
});
