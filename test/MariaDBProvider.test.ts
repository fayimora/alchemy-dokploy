import { describe, expect, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import { ResourceContext } from "alchemy/ResourceContext";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import { databaseProvider } from "../src/internal/Database.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { MariaDB, MARIADB, MariaDBProvider, type MariaDBProps } from "../src/MariaDB.ts";
import { databaseTest } from "./databaseProvider.ts";
import { databaseRow } from "./fakeDatabase.ts";
import { noteTaker, provide, stamp } from "./providerHarness.ts";

const { fake, test, recorded, serviceOf, ownerOf } = databaseTest(
  "mariadb",
  MariaDB,
  MariaDBProvider(),
);

const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";
const ROOT_PASSWORD = "rootcanary0123456789abc";

const props = (change: Partial<MariaDBProps> = {}): MariaDBProps => ({
  environmentId: "e1",
  image: "mariadb:11.4.5",
  databaseName: "app",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  rootPassword: Redacted.make(ROOT_PASSWORD),
  settle: "10 millis",
  ...change,
});

const declare = (change: Partial<MariaDBProps> = {}) => MariaDB("Db", props(change));

/** No password reaches `text`. */
const secretFree = (text: string) => {
  for (const secret of [PASSWORD, NEW_PASSWORD, ROOT_PASSWORD]) {
    expect(text).not.toContain(secret);
  }
};

describe("MariaDB", () => {
  test.provider(
    "creates with the root password, deploys MariaDB's env once, and keeps the volume",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const db = yield* stack.deploy(declare());
        expect(fake.writes()).toEqual([
          "mariadb.create",
          "mariadb.update",
          "mariadb.update",
          "mariadb.deploy",
        ]);
        // Dokploy's default image, `mariadb:6`, cannot be pulled, so one is always sent.
        expect(fake.bodies("mariadb.create")[0]).toMatchObject({
          dockerImage: "mariadb:11.4.5",
          databaseName: "app",
          databaseUser: "app",
          databaseRootPassword: ROOT_PASSWORD,
        });
        expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Mounts[0].Target).toBe(
          "/var/lib/mysql",
        );
        expect(db).toMatchObject({
          mariadbId: "ma1",
          port: 3306,
          databaseName: "app",
          databaseUser: "app",
          rollout: { image: "mariadb:11.4.5" },
        });
        secretFree(JSON.stringify((yield* recorded(stack))!.attr));

        yield* stack.destroy();
        expect(fake.writes().at(-1)).toBe("mariadb.remove");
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
        declare({ image: "mariadb:11.4.7", password: Redacted.make(NEW_PASSWORD) }),
      );
      expect(fake.writes().slice(before)).toEqual([
        "mariadb.update",
        "mariadb.deploy",
        "mariadb.changePassword",
      ]);
      expect(fake.bodies("mariadb.changePassword")).toEqual([
        { mariadbId: "ma1", password: NEW_PASSWORD, type: "user" },
      ]);
      expect(fake.rows.get("ma1")!.databaseRootPassword).toBe(ROOT_PASSWORD);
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
          databaseId: "ma1",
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
        "ma1",
        databaseRow("mariadb", {
          mariadbId: "ma1",
          appName: "db-x1y2z3",
          databasePassword: PASSWORD,
          databaseRootPassword: ROOT_PASSWORD,
        }),
      );
      const error = yield* Effect.flip(
        databaseProvider(MARIADB)
          .reconcile({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            session: noteTaker().session,
            news: props({ rootPassword: Redacted.make("otherrootcanary0123456") }),
            olds: props(),
            output: {
              mariadbId: "ma1",
              appName: "db-x1y2z3",
              name: "db",
              description: null,
              environmentId: "e1",
              projectId: "p1",
              image: "mariadb:11.4.5",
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
              type: "Dokploy.MariaDB",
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
    ["another release series", "mariadb:11.8.2", "series"],
    ["an older release series", "mariadb:10.11.10", "series"],
    ["another variant", "mariadb:11.4.7-noble", "variant"],
    ["a lower version", "mariadb:11.4.4", "downgrade"],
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
    ["a floating tag", { image: "mariadb:11.4" }, "image"],
    ["Dokploy's default image", { image: "mariadb:6" }, "image"],
    ["a bare major version", { image: "mariadb:11" }, "image"],
    ["a version before 10.6", { image: "mariadb:10.5.27" }, "image"],
    ["root as the user", { databaseUser: "root" }, "databaseUser"],
    ["a short root password", { rootPassword: Redacted.make("short") }, "rootPassword"],
    [
      "a root password with a quote",
      { rootPassword: Redacted.make(`a'${ROOT_PASSWORD}`) },
      "rootPassword",
    ],
    [
      "a root host in the env",
      { env: { MARIADB_ROOT_HOST: "localhost" } },
      "env.MARIADB_ROOT_HOST",
    ],
    ["a MySQL alias in the env", { env: { MYSQL_ROOT_HOST: "localhost" } }, "env.MYSQL_ROOT_HOST"],
    ["shell options in the env", { env: { SHELLOPTS: "xtrace" } }, "env.SHELLOPTS"],
    [
      "an option file directory in the env",
      { env: { MARIADB_HOME: "/etc/alt" } },
      "env.MARIADB_HOME",
    ],
    [
      "a MySQL option file directory in the env",
      { env: { MYSQL_HOME: "/etc/alt" } },
      "env.MYSQL_HOME",
    ],
  ] as const) {
    test.provider(`refuses ${title} before any request`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as Partial<MariaDBProps>)));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
        secretFree(String(error.message));
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  for (const key of ["MARIADB_HOME", "MYSQL_HOME"]) {
    test.provider(
      `refuses to adopt a clean row whose service runs with ${key}, before any write`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const row = databaseRow("mariadb", {
            mariadbId: "max",
            appName: "legacy-db-abc123",
            databasePassword: PASSWORD,
            databaseRootPassword: ROOT_PASSWORD,
          });
          fake.rows.set("max", row);
          fake.deploy(row);
          serviceOf(row).Spec.TaskTemplate.ContainerSpec.Env.push(`${key}=/etc/alt`);
          const error = yield* Effect.flip(
            stack.deploy(declare({ mariadbId: "max" }).pipe(adopt(true))),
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
      const row = databaseRow("mariadb", {
        mariadbId: "max",
        appName: "legacy-db-abc123",
        databasePassword: PASSWORD,
        databaseRootPassword: "dashboardroot0123456789",
      });
      fake.rows.set("max", row);
      fake.deploy(row);
      const adopting = declare({ mariadbId: "max" }).pipe(adopt(true));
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
      expect(fake.writes()).toEqual(["mariadb.update"]);
      expect(db).toMatchObject({
        adopted: true,
        markerValue: workloadMarker(ownerOf(stack), "adopted", "max"),
        rollout: { image: "mariadb:11.4.5" },
      });
    }),
  );

  it.effect("looks a database up without any secret", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "ma1",
        databaseRow("mariadb", {
          mariadbId: "ma1",
          appName: "db-x1y2z3",
          databasePassword: PASSWORD,
          databaseRootPassword: ROOT_PASSWORD,
        }),
      );
      const found = yield* databaseProvider(MARIADB)
        .lookup({ mariadbId: "ma1" })
        .pipe(provide(fake));
      expect(found).toMatchObject({ mariadbId: "ma1", claimed: false });
      secretFree(JSON.stringify(State.encodeState(found)));
    }),
  );
});
