import { describe, expect, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import { ResourceContext } from "alchemy/ResourceContext";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import { databaseProvider } from "../src/internal/Database.ts";
import type { DatabaseEngine } from "../src/internal/DatabaseChecks.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import type { MariaDB, MariaDBProps } from "../src/MariaDB.ts";
import type { MySQL, MySQLProps } from "../src/MySQL.ts";
import type { Providers } from "../src/Providers.ts";
import type { databaseTest } from "./databaseProvider.ts";
import { databaseRow } from "./fakeDatabase.ts";
import { noteTaker, provide, stamp } from "./providerHarness.ts";

type Props = MySQLProps & MariaDBProps;

const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";
const ROOT_PASSWORD = "rootcanary0123456789abc";

/** No password reaches `text`. */
const secretFree = (text: string) => {
  for (const secret of [PASSWORD, NEW_PASSWORD, ROOT_PASSWORD]) {
    expect(text).not.toContain(secret);
  }
};

/** The two engines share a lifecycle, but accept different images, users and env keys. */
export function mysqlProviderTests<Id extends "mysqlId" | "mariadbId">(
  definition: DatabaseEngine<"mysql" | "mariadb", Id, Props>,
  suite: ReturnType<typeof databaseTest>,
  options: {
    resource: (name: string, props: Props) => Effect.Effect<MySQL | MariaDB, never, Providers>;
    id: (value: string) => Record<Id, string>;
    createdId: string;
    image: string;
    upgrade: string;
    rejectedUpgrades: ReadonlyArray<readonly [title: string, image: string, reason: string]>;
    invalidProps: ReadonlyArray<readonly [title: string, change: Partial<Props>, field: string]>;
    optionKeys: readonly string[];
  },
) {
  const { engine } = definition;
  const { fake, test, recorded, serviceOf, ownerOf } = suite;
  const { resource, id, createdId, image, upgrade } = options;
  const provider = databaseProvider(definition);
  const props = (change: Partial<Props> = {}): Props => ({
    environmentId: "e1",
    image,
    databaseName: "app",
    databaseUser: "app",
    password: Redacted.make(PASSWORD),
    rootPassword: Redacted.make(ROOT_PASSWORD),
    settle: "10 millis",
    ...change,
  });
  const declare = (change: Partial<Props> = {}) => resource("Db", props(change));

  const seed = (key: string, rootPassword = ROOT_PASSWORD) => {
    const row = databaseRow(engine, {
      ...id(key),
      appName: key === createdId ? "db-x1y2z3" : "legacy-db-abc123",
      databasePassword: PASSWORD,
      databaseRootPassword: rootPassword,
    });
    fake.rows.set(key, row);
    return row;
  };

  // ScratchStack.deploy, plan and destroy expose `any` errors in @alchemy.run/test.
  /* oxlint-disable effecttsgo/any-unknown-in-error-context */
  describe(definition.type, () => {
    test.provider(
      "creates with the root password, deploys the env once, and keeps the volume",
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const db = yield* stack.deploy(declare());
          expect(fake.writes()).toEqual([
            `${engine}.create`,
            `${engine}.update`,
            `${engine}.update`,
            `${engine}.deploy`,
          ]);
          expect(fake.bodies(`${engine}.create`)[0]).toMatchObject({
            dockerImage: image,
            databaseName: "app",
            databaseUser: "app",
            databaseRootPassword: ROOT_PASSWORD,
          });
          expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Mounts[0].Target).toBe(
            "/var/lib/mysql",
          );
          expect(db).toMatchObject({
            ...id(createdId),
            port: 3306,
            databaseName: "app",
            databaseUser: "app",
            rollout: { image },
          });
          secretFree(JSON.stringify((yield* recorded(stack))!.attr));

          yield* stack.destroy();
          expect(fake.writes().at(-1)).toBe(`${engine}.remove`);
          expect(
            fake.sent.some(
              (call) => call.procedure !== "volumeBackups.list" && /volume/i.test(call.procedure),
            ),
          ).toBe(false);
        }),
    );

    test.provider(
      "changes the user's password as the user, never root, after any deploy",
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          yield* stack.deploy(declare());
          const before = fake.writes().length;
          const db = yield* stack.deploy(
            declare({ image: upgrade, password: Redacted.make(NEW_PASSWORD) }),
          );
          expect(fake.writes().slice(before)).toEqual([
            `${engine}.update`,
            `${engine}.deploy`,
            `${engine}.changePassword`,
          ]);
          expect(fake.bodies(`${engine}.changePassword`)).toEqual([
            { ...id(createdId), password: NEW_PASSWORD, type: "user" },
          ]);
          expect(fake.rows.get(createdId)!.databaseRootPassword).toBe(ROOT_PASSWORD);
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
            databaseId: createdId,
            reason: field,
          });
          secretFree(String(error.message));
          expect(fake.writes().slice(before)).toEqual([]);
        }),
      );
    }

    it.effect(
      "refuses a root password change in the reconcile, against the last props applied",
      () =>
        Effect.gen(function* () {
          fake.reset();
          seed(createdId);
          const error = yield* Effect.flip(
            provider
              .reconcile({
                id: "Res",
                fqn: "Res",
                instanceId: "instance",
                session: noteTaker().session,
                news: props({ rootPassword: Redacted.make("otherrootcanary0123456") }),
                olds: props(),
                output: {
                  ...id(createdId),
                  appName: "db-x1y2z3",
                  name: "db",
                  description: null,
                  environmentId: "e1",
                  projectId: "p1",
                  image,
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
                  type: definition.type,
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

    for (const [title, image, reason] of options.rejectedUpgrades) {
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
      ...options.invalidProps,
      ["root as the user", { databaseUser: "root" }, "databaseUser"],
      ["a short root password", { rootPassword: Redacted.make("short") }, "rootPassword"],
      [
        "a root password with a quote",
        { rootPassword: Redacted.make(`a'${ROOT_PASSWORD}`) },
        "rootPassword",
      ],
      ["shell options in the env", { env: { SHELLOPTS: "xtrace" } }, "env.SHELLOPTS"],
    ] as const) {
      test.provider(`refuses ${title} before any request`, (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const error = yield* Effect.flip(stack.deploy(declare(change)));
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
          secretFree(String(error.message));
          expect(fake.writes()).toEqual([]);
        }),
      );
    }

    for (const key of options.optionKeys) {
      test.provider(
        `refuses to adopt a clean row whose service runs with ${key}, before any write`,
        (stack) =>
          Effect.gen(function* () {
            fake.reset();
            const row = seed("legacy");
            fake.deploy(row);
            serviceOf(row).Spec.TaskTemplate.ContainerSpec.Env.push(`${key}=/etc/alt`);
            const error = yield* Effect.flip(stack.deploy(declare(id("legacy")).pipe(adopt(true))));
            expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDataOutsideVolume", field: key });
            secretFree(String(error.message));
            expect(fake.writes()).toEqual([]);
          }),
      );
    }

    test.provider("adopts only a database whose root password is the declared one", (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed("legacy", "dashboardroot0123456789");
        fake.deploy(row);
        const adopting = declare(id("legacy")).pipe(adopt(true));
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
        expect(fake.writes()).toEqual([`${engine}.update`]);
        expect(db).toMatchObject({
          adopted: true,
          markerValue: workloadMarker(ownerOf(stack), "adopted", "legacy"),
          rollout: { image },
        });
      }),
    );

    it.effect("looks a database up without any secret", () =>
      Effect.gen(function* () {
        fake.reset();
        seed(createdId);
        const found = yield* provider.lookup(id(createdId)).pipe(provide(fake));
        expect(found).toMatchObject({ ...id(createdId), claimed: false });
        secretFree(JSON.stringify(State.encodeState(found)));
      }),
    );
  });
  /* oxlint-enable effecttsgo/any-unknown-in-error-context */
}
