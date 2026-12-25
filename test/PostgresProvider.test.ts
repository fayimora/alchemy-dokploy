import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import { Cause, Config, ConfigProvider, Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import {
  Postgres,
  PostgresProvider,
  type PostgresAttributes,
  type PostgresProps,
} from "../src/Postgres.ts";
import { Providers } from "../src/Providers.ts";
import { fakePostgres, lost, pgRow, type Intercept, type PgRow } from "./fakePostgres.ts";
import { noteTaker, provide, providerOf, stamp } from "./providerHarness.ts";

// The Postgres provider driven by the Alchemy engine, against a fake
// Dokploy that keeps rows and services in memory. Each deploy waits one
// poll of the waiter, about a second.

const fake = fakePostgres();

const { test } = Test.make({
  providers: Layer.effect(Providers, Provider.collection([Postgres])).pipe(
    Layer.provide(PostgresProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  ) as never,
});

const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";
const ENV_CANARY = "envcanary-5d1c";

const props = (change: Partial<PostgresProps> = {}): PostgresProps => ({
  environmentId: "e1",
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  settle: "10 millis",
  ...change,
});

const declare = (change: Partial<PostgresProps> = {}) => Postgres("Db", props(change));

/** What `run` fails with, or dies with when the declaration itself is refused. */
const refusal = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(Effect.sandbox(run)), (cause) => Cause.squash(cause) as Error);

type Row = { readonly status: string; readonly attr: PostgresAttributes; readonly props: unknown };

/** The state row of `Db`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Db" })) as unknown as
      | Row
      | undefined;
  });

const ownerOf = (stack: ScratchStack) => ({
  stack: stack.name,
  stage: stack.stage,
  logicalId: "Db",
});

/** Answer the next request to `procedure` that `when` accepts with `answer`. */
const once = (procedure: string, answer: Intercept, when: (body: any) => boolean = () => true) => {
  fake.intercepts[procedure] = (body, url, real) => {
    if (!when(body)) return real();
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The request was lost before Dokploy saw it. */
const lostBefore: Intercept = () => lost;

const labelWrite = (body: any) => body.labelsSwarm !== undefined;
const configWrite = (body: any) => body.labelsSwarm === undefined;

/** A database made in the dashboard, with a sibling label and an env, and its running service. */
const seed = (change: Partial<PgRow> = {}, deployed = true) => {
  const row = pgRow({
    postgresId: "pgx",
    appName: "legacy-db-abc123",
    name: "legacy",
    databasePassword: PASSWORD,
    labelsSwarm: { team: "data" },
    env: `TZ=${ENV_CANARY}`,
    ...change,
  });
  fake.rows.set(row.postgresId, row);
  if (deployed) fake.deploy(row);
  return row;
};

const adopting = (change: Partial<PostgresProps> = {}) =>
  declare({ postgresId: "pgx", env: { TZ: ENV_CANARY }, ...change }).pipe(adopt(true));

/** The error the delete of `Db` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const serviceOf = (row: { readonly appName: string }) => fake.services.get(row.appName)!.inspect;

describe("Postgres create, update and destroy", () => {
  test.provider("creates, labels, writes the rollback order and deploys once", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual([
        "postgres.create",
        "postgres.update",
        "postgres.update",
        "postgres.deploy",
      ]);
      const [create] = fake.bodies("postgres.create");
      expect(create).not.toHaveProperty("serverId");
      expect(create).toMatchObject({ databaseName: "app", databaseUser: "app" });
      const [label, config] = fake.bodies("postgres.update");
      const marker = workloadMarker(ownerOf(stack), "created", "pg1");
      expect(label).toEqual({ postgresId: "pg1", labelsSwarm: { "run.alchemy.owner": marker } });
      expect(config).toEqual({
        postgresId: "pg1",
        rollbackConfigSwarm: { Parallelism: 1, Order: "stop-first" },
      });
      expect(serviceOf(db).Spec.RollbackConfig).toEqual({ Parallelism: 1, Order: "stop-first" });
      expect(db).toMatchObject({
        postgresId: "pg1",
        host: db.appName,
        port: 5432,
        dataVolume: `${db.appName}-data`,
        markerValue: marker,
        adopted: false,
        claimed: true,
        rollout: { image: "postgres:17.5-alpine", env: "unmanaged", externalPort: null },
      });
      expect(db.rolloutPending).toBeUndefined();
      expect(db.neverDeployed).toBeUndefined();

      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(4);
    }),
  );

  test.provider("keeps the data volume on destroy and removes the service", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = yield* stack.deploy(declare());
      yield* stack.destroy();
      expect(fake.writes().at(-1)).toBe("postgres.remove");
      expect(fake.rows.size).toBe(0);
      expect(fake.services.has(db.appName)).toBe(false);
      // No Dokploy call removes a volume: only the row and its service go.
      expect(
        fake.sent.some(
          (call) => call.procedure !== "volumeBackups.list" && /volume/i.test(call.procedure),
        ),
      ).toBe(false);
    }),
  );

  test.provider("changes a description without a deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      yield* stack.deploy(declare({ description: "orders" }));
      expect(fake.writes().slice(before)).toEqual(["postgres.update"]);
      expect(fake.bodies("postgres.update").at(-1)).toEqual({
        postgresId: "pg1",
        description: "orders",
      });
    }),
  );

  test.provider("upgrades the minor version with one write and one deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      const db = yield* stack.deploy(declare({ image: "postgres:17.6-alpine" }));
      expect(fake.writes().slice(before)).toEqual(["postgres.update", "postgres.deploy"]);
      expect(fake.bodies("postgres.update").at(-1)).toEqual({
        postgresId: "pg1",
        dockerImage: "postgres:17.6-alpine",
      });
      expect(db.rollout?.image).toBe("postgres:17.6-alpine");
    }),
  );

  test.provider("writes the env, deploys it, and records only a revision", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = yield* stack.deploy(declare({ env: { TZ: Redacted.make(ENV_CANARY) } }));
      expect(fake.rows.get("pg1")!.env).toContain(ENV_CANARY);
      expect(Redacted.isRedacted(fake.bodies("postgres.update").at(-1).env)).toBe(false);
      expect(db.envRevision).toEqual(expect.any(String));
      expect(db.rollout?.env).toBe(db.envRevision);
      const row = yield* recorded(stack);
      expect(JSON.stringify(row!.attr)).not.toContain(ENV_CANARY);
      expect(JSON.stringify(row!.attr)).not.toContain(PASSWORD);
    }),
  );

  test.provider(
    "opens, keeps and closes the external port through saveExternalPort",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare({ externalPort: 30080 }));
        expect(fake.writes()).not.toContain("postgres.deploy");
        expect(fake.bodies("postgres.saveExternalPort")).toEqual([
          { postgresId: "pg1", externalPort: 30080 },
        ]);
        const before = fake.writes().length;
        // The port the database already publishes is never sent again.
        yield* stack.deploy(declare({ externalPort: 30080, image: "postgres:17.6-alpine" }));
        expect(fake.writes().slice(before)).toEqual(["postgres.update", "postgres.deploy"]);
        const db = yield* stack.deploy(
          declare({ externalPort: null, image: "postgres:17.6-alpine" }),
        );
        expect(fake.bodies("postgres.saveExternalPort").at(-1)).toEqual({
          postgresId: "pg1",
          externalPort: null,
        });
        expect(db.externalPort).toBeNull();
        expect(serviceOf(db).Spec.EndpointSpec.Ports).toEqual([]);
      }),
    { timeout: 15_000 },
  );

  test.provider(
    "waits out a port deploy that answers before its new task starts",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const db = yield* stack.deploy(declare());
        // As probed: the answer is the row read before the port was written,
        // and the service is still updating, with the old task stopping and
        // the new one not yet started.
        let answered: { readonly externalPort: unknown; readonly newest: string } | undefined;
        once("postgres.saveExternalPort", (_body, _url, real) => {
          const reply = real();
          answered = {
            externalPort: (reply.body as PgRow).externalPort,
            newest: fake.services.get(db.appName)!.tasks.at(-1)!.state,
          };
          return reply;
        });
        const opened = yield* stack.deploy(declare({ externalPort: 30080 }));
        expect(answered).toEqual({ externalPort: null, newest: "preparing" });
        expect(fake.services.get(db.appName)!.tasks.at(-1)!.state).toBe("running");
        expect(opened).toMatchObject({
          externalPort: 30080,
          rollout: { externalPort: 30080 },
          serviceId: serviceOf(db).ID,
        });
        expect(fake.writes().filter((write) => write.endsWith("Port"))).toHaveLength(1);
      }),
    { timeout: 15_000 },
  );

  test.provider(
    "clears the pending deploy when a port refused before any write was all that changed",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.usedPorts.add(30081);
        const error = yield* Effect.flip(stack.deploy(declare({ externalPort: 30081 })));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseExternalPortInUse", port: 30081 });
        expect((yield* recorded(stack))!.attr.rolloutPending).toBeUndefined();
        const before = fake.writes().length;
        yield* stack.deploy(declare());
        expect(fake.writes().slice(before)).toEqual([]);
      }),
  );

  test.provider("deploys no port stored after this run's writes", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const deploys = () =>
        fake.writes().filter((write) => write === "postgres.deploy" || write.endsWith("Port"));
      const sent = deploys().length;
      // The upgrade plans a plain deploy; the row then gains a port.
      once(
        "postgres.update",
        (_body, _url, real) => {
          const reply = real();
          fake.rows.get("pg1")!.externalPort = 30080;
          return reply;
        },
        configWrite,
      );
      const stored = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(stored).toMatchObject({ _tag: "Dokploy.DatabaseConfigChanged" });
      expect(deploys()).toHaveLength(sent);
    }),
  );

  test.provider("deploys no port the service stops publishing before the send", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const deploys = () =>
        fake.writes().filter((write) => write === "postgres.deploy" || write.endsWith("Port"));
      const db = yield* stack.deploy(declare({ externalPort: 30080 }));
      const published = deploys().length;
      once(
        "postgres.update",
        (_body, _url, real) => {
          const reply = real();
          serviceOf(db).Spec.EndpointSpec.Ports = [];
          return reply;
        },
        configWrite,
      );
      const dropped = yield* Effect.flip(
        stack.deploy(declare({ externalPort: 30080, image: "postgres:17.6-alpine" })),
      );
      expect(dropped).toMatchObject({ _tag: "Dokploy.DatabasePortUnpublished", port: 30080 });
      expect(deploys()).toHaveLength(published);
    }),
  );

  test.provider("refuses a deploy while the stored port is not published", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("pg1")!.externalPort = 30080;
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabasePortUnpublished", port: 30080 });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );
});

describe("Postgres refusals", () => {
  for (const [title, change, expected] of [
    ["a new major version", { image: "postgres:18.1-alpine" }, { reason: "series" }],
    ["another variant", { image: "postgres:17.6" }, { reason: "variant" }],
    ["a lower version", { image: "postgres:17.4-alpine" }, { reason: "downgrade" }],
  ] as const) {
    test.provider(`refuses ${title} before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare(change)));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseImageChangeRefused", ...expected });
        expect(fake.writes().slice(before)).toEqual([]);
      }),
    );
  }

  test.provider("refuses any but an upward image change before the first deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("postgres.deploy", lostBefore);
      yield* Effect.flip(stack.deploy(declare({ timeout: "1 second" })));
      const attr = (yield* recorded(stack))!.attr;
      expect(attr.rollout).toBeUndefined();
      const before = fake.writes().length;
      // A deploy was sent, so the database may hold data: its service is
      // made only on a volume Docker lists.
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.DatabaseVolumeMissing",
        dataVolume: attr.dataVolume,
      });
      fake.volumesAt(null).add(attr.dataVolume);
      for (const [image, reason] of [
        ["postgres:18.1-alpine", "series"],
        ["postgres:17.4-alpine", "downgrade"],
        ["postgres:17.5", "variant"],
      ] as const) {
        const error = yield* Effect.flip(stack.deploy(declare({ image })));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseImageChangeRefused", reason });
      }
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  for (const [field, change] of [
    ["databaseName", { databaseName: "other" }],
    ["databaseUser", { databaseUser: "other" }],
    ["environment", { environmentId: "e2" }],
  ] as const) {
    test.provider(`refuses a change of ${field} and keeps the database`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare(change)));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseReplacementRefused",
          databaseId: "pg1",
          reason: field,
        });
        expect(fake.writes().slice(before)).toEqual([]);
        expect(fake.rows.has("pg1")).toBe(true);
      }),
    );
  }

  for (const [title, change, field] of [
    ["a floating tag", { image: "postgres:17" }, "image"],
    ["a version before Postgres 10", { image: "postgres:9.6" }, "image"],
    ["another repository", { image: "docker.io/library/postgres:17.5" }, "image"],
    ["a short password", { password: Redacted.make("short") }, "password"],
    ["a password with a quote", { password: Redacted.make(`a"${PASSWORD}`) }, "password"],
    ["an uppercase database name", { databaseName: "App" }, "databaseName"],
    ["a port out of range", { externalPort: 70000 }, "externalPort"],
    ["PGDATA in the env", { env: { PGDATA: "/tmp" } }, "env.PGDATA"],
    [
      "an auth override in the env",
      { env: { POSTGRES_HOST_AUTH_METHOD: "trust" } },
      "env.POSTGRES_HOST_AUTH_METHOD",
    ],
    ["a reference in the env", { env: { URL: "${{project.URL}}" } }, "env.URL"],
  ] as const) {
    test.provider(`refuses ${title} before any request`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* refusal(stack.deploy(declare(change as Partial<PostgresProps>)));
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
        expect(String(error.message)).not.toContain(PASSWORD);
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  // The image's entrypoint is a bash script: with any of these it can
  // trace the passwords it assigns to the container log.
  for (const key of ["SHELLOPTS", "BASHOPTS", "BASH_ENV", "ENV"]) {
    test.provider(`refuses ${key} declared, stored or running, before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const declared = yield* Effect.flip(stack.deploy(declare({ env: { [key]: "xtrace" } })));
        expect(declared).toMatchObject({
          _tag: "Dokploy.DatabaseInvalidProps",
          field: `env.${key}`,
        });

        seed({ env: `${key}=xtrace` });
        const stored = yield* Effect.flip(
          stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true))),
        );
        expect(stored).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "env" });

        // Cleared in the dashboard without a deploy: the service still runs it.
        fake.reset();
        const row = seed();
        serviceOf(row).Spec.TaskTemplate.ContainerSpec.Env.push(`${key}=xtrace`);
        const running = yield* Effect.flip(stack.deploy(adopting()));
        expect(running).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: key });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("creates nothing unless Swarm lists exactly one node", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.state.nodes = 2;
      const two = yield* Effect.flip(stack.deploy(declare()));
      expect(two).toMatchObject({ _tag: "Dokploy.DatabaseSingleNodeRequired", nodes: 2 });
      fake.state.nodes = undefined;
      const unread = yield* Effect.flip(stack.deploy(declare()));
      expect(unread).toMatchObject({
        _tag: "Dokploy.DatabaseSingleNodeRequired",
        nodes: undefined,
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a database whose data mount is gone, with nothing deployed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("postgres.create", (_body, _url, real) => {
        const reply = real();
        fake.rows.get("pg1")!.mounts = [];
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseIncomplete", databaseId: "pg1" });
      expect(fake.writes()).toEqual(["postgres.create"]);
    }),
  );

  test.provider("refuses a service mounted or placed otherwise than Dokploy will apply", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = yield* stack.deploy(declare());
      const service = serviceOf(db);
      service.Spec.TaskTemplate.ContainerSpec.Mounts[0].Target = "/var/lib/postgresql/17/docker";
      const before = fake.writes().length;
      const mounts = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(mounts).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "mounts" });
      // The path comes from the image, so a row that agrees with the service proves nothing.
      fake.rows.get("pg1")!.mounts[0].mountPath = "/var/lib/postgresql/17/docker";
      const agreed = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(agreed).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "mounts" });
      fake.rows.get("pg1")!.mounts[0].mountPath = "/var/lib/postgresql/data";
      service.Spec.TaskTemplate.ContainerSpec.Mounts[0].Target = "/var/lib/postgresql/data";
      service.Spec.TaskTemplate.Placement = { Constraints: ["node.labels.db==true"] };
      const placed = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(placed).toMatchObject({
        _tag: "Dokploy.DatabaseUnsupported",
        field: "placementSwarm",
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  test.provider("deploys over no service whose data directory may be outside the volume", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const db = yield* stack.deploy(declare());
      const spec = serviceOf(db).Spec.TaskTemplate.ContainerSpec;
      const upgrade = declare({ image: "postgres:17.6-alpine" });
      const before = fake.writes().length;
      spec.Env.push("PGDATA=/var/lib/postgresql/elsewhere");
      const planned = yield* Effect.flip(stack.deploy(upgrade));
      expect(planned).toMatchObject({ _tag: "Dokploy.DatabaseDataOutsideVolume", field: "PGDATA" });
      expect(fake.writes().slice(before)).toEqual([]);

      // Also when the service changes after this run's writes.
      spec.Env.pop();
      once(
        "postgres.update",
        (_body, _url, real) => {
          const reply = real();
          spec.Env.push("PGDATA=/var/lib/postgresql/elsewhere");
          return reply;
        },
        configWrite,
      );
      const late = yield* Effect.flip(stack.deploy(upgrade));
      expect(late).toMatchObject({ _tag: "Dokploy.DatabaseDataOutsideVolume", field: "PGDATA" });
      expect(fake.writes().slice(before)).toEqual(["postgres.update"]);
    }),
  );

  test.provider(
    "refuses a start-first rollback column, and a deploy whose row lost the stop-first one",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.rows.get("pg1")!.rollbackConfigSwarm = { Parallelism: 1, Order: "start-first" };
        const before = fake.writes().length;
        const refused = yield* Effect.flip(
          stack.deploy(declare({ image: "postgres:17.6-alpine" })),
        );
        expect(refused).toMatchObject({
          _tag: "Dokploy.DatabaseUnsupported",
          field: "rollbackConfigSwarm",
        });
        expect(fake.writes().slice(before)).toEqual([]);

        // Dokploy writes start-first for a null column, so a row that drops
        // the stop-first one after this run wrote it is not deployed.
        fake.rows.get("pg1")!.rollbackConfigSwarm = null;
        once(
          "postgres.update",
          (body, _url, real) => {
            real();
            fake.rows.get("pg1")!.rollbackConfigSwarm = null;
            return { status: 200, body: true };
          },
          (body) => body.rollbackConfigSwarm !== undefined,
        );
        const changed = yield* Effect.flip(
          stack.deploy(declare({ image: "postgres:17.6-alpine" })),
        );
        expect(changed).toMatchObject({ _tag: "Dokploy.DatabaseConfigChanged" });
        expect(fake.writes().filter((write) => write === "postgres.deploy")).toHaveLength(1);
      }),
  );
});

describe("Postgres extension images", () => {
  const DIGEST = `@sha256:${"a1".repeat(32)}`;
  const PG18 = "pgvector/pgvector:0.8.7-pg18";
  const PG18_PATH = "/var/lib/postgresql/18/docker";
  const NEEDS = "Creating pgvector, PostGIS or TimescaleDB on Postgres 18 or later";
  /** A fresh fake on `version`. */
  const on = (version: string) => {
    fake.reset();
    fake.state.version = version;
  };
  const creates = () => fake.count("postgres.create");
  const deploys = () => fake.count("postgres.deploy") + fake.count("postgres.saveExternalPort");

  for (const [version, image] of [
    ["v0.31.13", `${PG18}${DIGEST}`],
    ["v0.32.0", "pgvector/pgvector:pg18-trixie"],
    ["v0.31.13", "postgis/postgis:18-3.6-alpine"],
    ["v0.32.0", `timescale/timescaledb:latest-pg18${DIGEST}`],
    ["v0.31.4", `pgvector/pgvector:0.8.7-pg17${DIGEST}`],
    ["v0.31.4", "postgis/postgis:17-3.5"],
    ["v0.31.4", "postgres:18.1-alpine"],
  ] as const) {
    test.provider(`creates ${image.replace(DIGEST, " with a digest")} on ${version}`, (stack) =>
      Effect.gen(function* () {
        on(version);
        const db = yield* stack.deploy(declare({ image }));
        expect(fake.bodies("postgres.create")).toEqual([
          expect.objectContaining({ dockerImage: image }),
        ]);
        expect(db).toMatchObject({ image, rollout: { image } });
        const { Image, Mounts } = serviceOf(db).Spec.TaskTemplate.ContainerSpec;
        expect(Image).toBe(image);
        expect(Mounts[0].Target).toBe(
          image.includes("18") ? PG18_PATH : "/var/lib/postgresql/data",
        );

        const before = fake.writes().length;
        yield* stack.deploy(declare({ image }));
        expect(fake.writes()).toHaveLength(before);
      }),
    );
  }

  for (const image of [
    `pgvector/pgvector${DIGEST}`,
    "pgvector/pgvector:latest",
    "my-org/postgres:17",
    // As an env variable that is not set gives it.
    undefined as unknown as string,
    18 as unknown as string,
  ]) {
    const title = String(image).replace(DIGEST, " by digest only");
    test.provider(`refuses ${title} with no request`, (stack) =>
      Effect.gen(function* () {
        on("v0.32.0");
        const waiting = Effect.flatMap(Postgres("Up", props()), (up) =>
          declare({ image, environmentId: Output.map(up.environmentId, (id) => id) as never }),
        );
        // `Up` is not created either: the declaration is refused before the plan.
        for (const declaration of [declare({ image }), waiting]) {
          const error = yield* refusal(stack.deploy(declaration));
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field: "image" });
          expect(fake.sent).toEqual([]);
        }
      }),
    );
  }

  test.provider("deploys the image a scoped Config gave the check", (stack) =>
    Effect.gen(function* () {
      on("v0.32.0");
      process.env.ALCHEMY_TEST_PLAN_IMAGE = "my-org/postgres:17";
      // The accepted image under the declaration's provider, the other under the plan's.
      const image = Config.String("ALCHEMY_TEST_DECLARED_IMAGE").pipe(
        Config.orElse(() => Config.String("ALCHEMY_TEST_PLAN_IMAGE")),
      );
      const scoped = ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ALCHEMY_TEST_DECLARED_IMAGE: PG18 }),
      );
      const db = yield* stack
        .deploy(declare({ image: image as never }).pipe(Effect.provide(scoped)))
        .pipe(Effect.ensuring(Effect.sync(() => delete process.env.ALCHEMY_TEST_PLAN_IMAGE)));
      expect(db.image).toBe(PG18);
    }),
  );

  for (const version of ["v0.31.4", "v0.31.12", "v0.31.13-rc.1"]) {
    test.provider(`plans no create of a Postgres 18 one on ${version}`, (stack) =>
      Effect.gen(function* () {
        on(version);
        const error = yield* Effect.flip(stack.deploy(declare({ image: PG18 })));
        expect(error).toMatchObject({
          _tag: "Dokploy.DokployReleaseRequired",
          feature: NEEDS,
          required: "v0.31.13",
          version,
        });
        expect(fake.writes()).toEqual([]);
        // The plan refused it, so nothing was recorded.
        expect(yield* recorded(stack)).toBeUndefined();
      }),
    );
  }

  test.provider("sends no create on an old release for an attempt the plan resumes", (stack) =>
    Effect.gen(function* () {
      on("v0.31.12");
      fake.state.nodes = 2;
      yield* Effect.flip(stack.deploy(declare({ image: "pgvector/pgvector:pg17" })));
      expect((yield* recorded(stack))?.status).toBe("creating");
      fake.state.nodes = 1;
      const error = yield* Effect.flip(stack.deploy(declare({ image: PG18 })));
      expect(error).toMatchObject({ _tag: "Dokploy.DokployReleaseRequired", version: "v0.31.12" });
      expect(fake.writes()).toEqual([]);
      // The refused attempt still destroys.
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("recovers a create whose answer was lost, whatever the release is now", (stack) =>
    Effect.gen(function* () {
      on("v0.31.12");
      once("postgres.create", (_body, _url, real) => {
        real();
        // As v0.31.13 would have created it, before a downgrade of the panel.
        const row = fake.rows.get("pg1")!;
        row.dockerImage = PG18;
        row.mounts[0].mountPath = PG18_PATH;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare({ image: "pgvector/pgvector:pg17" })));
      const db = yield* stack.deploy(declare({ image: PG18 }));
      expect(db).toMatchObject({ postgresId: "pg1", rollout: { image: PG18 } });
      expect(creates()).toBe(1);
      expect(deploys()).toBe(1);
    }),
  );

  test.provider("deploys nothing when the create mounts the volume on the old path", (stack) =>
    Effect.gen(function* () {
      on("v0.31.13");
      once("postgres.create", (_body, _url, real) => {
        const reply = real();
        fake.rows.get("pg1")!.mounts[0].mountPath = "/var/lib/postgresql/data";
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ image: PG18 })));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "mounts" });
      expect(creates()).toBe(1);
      expect(deploys()).toBe(0);
      yield* Effect.flip(stack.deploy(declare({ image: PG18 })));
      expect(deploys()).toBe(0);
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );

  test.provider(
    "changes the digest and the extension version with one deploy each",
    (stack) =>
      Effect.gen(function* () {
        on("v0.31.13");
        yield* stack.deploy(declare({ image: "pgvector/pgvector:pg18" }));
        for (const image of [
          `pgvector/pgvector:pg18${DIGEST}`,
          `pgvector/pgvector:pg18@sha256:${"b2".repeat(32)}`,
          "pgvector/pgvector:0.8.9-pg18",
          "pgvector/pgvector:0.8.10-pg18",
        ]) {
          const before = fake.writes().length;
          const db = yield* stack.deploy(declare({ image }));
          expect(fake.writes().slice(before)).toEqual(["postgres.update", "postgres.deploy"]);
          expect(fake.bodies("postgres.update").at(-1)).toEqual({
            postgresId: "pg1",
            dockerImage: image,
          });
          expect(db.rollout?.image).toBe(image);
          expect(serviceOf(db).Spec.TaskTemplate.ContainerSpec.Image).toBe(image);
        }
        const before = fake.writes().length;
        for (const [image, reason] of [
          ["pgvector/pgvector:0.8.9-pg18", "downgrade"],
          ["pgvector/pgvector:0.8.10-pg17", "series"],
          ["pgvector/pgvector:0.8.10-pg18-trixie", "variant"],
          ["postgres:18.1", "repository"],
          ["postgis/postgis:18-3.6", "repository"],
        ] as const) {
          const error = yield* Effect.flip(stack.deploy(declare({ image })));
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseImageChangeRefused", reason });
        }
        expect(fake.writes()).toHaveLength(before);
      }),
    { timeout: 15_000 },
  );

  test.provider("switches no official Postgres to an extension image", (stack) =>
    Effect.gen(function* () {
      on("v0.31.13");
      yield* stack.deploy(declare({ image: "postgres:17.5" }));
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ image: "pgvector/pgvector:pg17" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseImageChangeRefused",
        reason: "repository",
      });
      expect(fake.writes()).toHaveLength(before);
    }),
  );

  for (const [created, adopted] of [
    ["v0.31.13", true],
    ["v0.31.12", false],
  ] as const) {
    test.provider(
      `${adopted ? "adopts" : "refuses to adopt"} a Postgres 18 one that ${created} created`,
      (stack) =>
        Effect.gen(function* () {
          // The release connected now does not matter, only the row's mount.
          on(adopted ? "v0.31.12" : "v0.31.13");
          const image = `${PG18}${DIGEST}`;
          const { mounts } = pgRow(
            { postgresId: "pgx", appName: "legacy-db-abc123", dockerImage: image },
            created,
          );
          seed({ dockerImage: image, mounts });
          if (adopted) {
            const db = yield* stack.deploy(adopting({ image }));
            expect(db).toMatchObject({ claimed: true, adopted: true, rollout: { image } });
            expect(fake.writes()).toEqual(["postgres.update"]);
            const updated = yield* stack.deploy(adopting({ image: PG18 }));
            expect(updated.rollout?.image).toBe(PG18);
          } else {
            const error = yield* Effect.flip(stack.deploy(adopting({ image })));
            expect(error).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "mounts" });
            expect(fake.writes()).toEqual([]);
          }
        }),
    );
  }
});

describe("Postgres password", () => {
  test.provider("changes the password in the running database, after any deploy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const before = fake.writes().length;
      const db = yield* stack.deploy(
        declare({ password: Redacted.make(NEW_PASSWORD), image: "postgres:17.6-alpine" }),
      );
      expect(fake.writes().slice(before)).toEqual([
        "postgres.update",
        "postgres.deploy",
        "postgres.changePassword",
      ]);
      expect(fake.rows.get("pg1")!.databasePassword).toBe(NEW_PASSWORD);
      expect(db.passwordRevision).toEqual(expect.any(String));
      const row = yield* recorded(stack);
      expect(JSON.stringify(row!.attr)).not.toContain(NEW_PASSWORD);
    }),
  );

  test.provider("decides a lost password change from the row", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const rotated = declare({ password: Redacted.make(NEW_PASSWORD) });

      once("postgres.changePassword", lostBefore);
      const unchanged = yield* Effect.flip(stack.deploy(rotated));
      expect(unchanged).toMatchObject({
        _tag: "Dokploy.DatabasePasswordUnconfirmed",
        row: "unchanged",
      });
      expect(String(unchanged.message)).not.toContain(NEW_PASSWORD);

      once("postgres.changePassword", (_body, _url, real) => {
        real();
        fake.rows.get("pg1")!.databasePassword = "somebodyelse0123456789";
        return lost;
      });
      const other = yield* Effect.flip(stack.deploy(rotated));
      expect(other).toMatchObject({ _tag: "Dokploy.DatabasePasswordUnconfirmed", row: "other" });

      once("postgres.changePassword", appliedThenLost);
      const db = yield* stack.deploy(rotated);
      expect(fake.rows.get("pg1")!.databasePassword).toBe(NEW_PASSWORD);
      expect(db.passwordRevision).toEqual(expect.any(String));
      const before = fake.writes().length;
      yield* stack.deploy(rotated);
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  test.provider("changes no password once the row names another user", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("pg1")!.databaseUser = "intruder";
      const error = yield* Effect.flip(
        stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseIdentityMismatch",
        field: "databaseUser",
      });
      expect(fake.writes()).not.toContain("postgres.changePassword");

      // Also when the row changes while the deploy before the change runs.
      fake.rows.get("pg1")!.databaseUser = "app";
      once("postgres.deploy", (_body, _url, real) => {
        const reply = real();
        fake.rows.get("pg1")!.databaseUser = "intruder";
        return reply;
      });
      const late = yield* Effect.flip(
        stack.deploy(
          declare({ image: "postgres:17.6-alpine", password: Redacted.make(NEW_PASSWORD) }),
        ),
      );
      expect(late).toMatchObject({
        _tag: "Dokploy.DatabaseIdentityMismatch",
        field: "databaseUser",
      });
      expect(fake.writes()).toContain("postgres.deploy");
      expect(fake.writes()).not.toContain("postgres.changePassword");
    }),
  );
});

describe("Postgres interruptions", () => {
  test.provider(
    "makes no new database for a resumed destroy whose database is gone, until the destroy ends",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare());
        once("postgres.remove", () => ({
          status: 400,
          body: {
            message: "refused",
            code: "BAD_REQUEST",
            data: { code: "BAD_REQUEST", httpStatus: 400, path: "postgres.remove" },
          },
        }));
        yield* destroyFailure(stack);
        // The database and its service go anyway, as when a remove that
        // went through fails its service check.
        fake.rows.delete("pg1");
        fake.services.delete(first.appName);
        const error = yield* Effect.flip(stack.deploy(declare({ name: "orders" })));
        expect(error).toMatchObject({
          _tag: "Dokploy.DestroyUnfinished",
          object: "postgres",
          id: "pg1",
        });
        expect(fake.writes().filter((write) => write === "postgres.create")).toHaveLength(1);
        expect((yield* recorded(stack))!.status).toBe("deleting");
        yield* stack.destroy();
        const db = yield* stack.deploy(declare({ name: "orders" }));
        expect(db.postgresId).not.toBe("pg1");
      }),
  );

  test.provider("deploys nothing that did not change when resuming a refused destroy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const env = { TZ: Redacted.make(ENV_CANARY) };
      const first = yield* stack.deploy(declare({ env }));
      once("postgres.remove", () => ({
        status: 400,
        body: {
          message: "refused",
          code: "BAD_REQUEST",
          data: { code: "BAD_REQUEST", httpStatus: 400, path: "postgres.remove" },
        },
      }));
      yield* Effect.flip(stack.destroy());
      expect((yield* recorded(stack))!.status).toBe("deleting");
      const before = fake.writes().length;
      const resumed = yield* stack.deploy(declare({ env, name: "orders" }));
      expect(fake.writes().slice(before)).toEqual(["postgres.update"]);
      expect(fake.bodies("postgres.update").at(-1)).toEqual({ postgresId: "pg1", name: "orders" });
      expect(resumed.envRevision).toBe(first.envRevision);
      expect(resumed.passwordRevision).toBe(first.passwordRevision);
    }),
  );

  // A refused destroy keeps the props the deploy before it had written into
  // state, applied or not, and the next deploy resumes the database.
  const refuseRemove = () =>
    once("postgres.remove", () => ({
      status: 400,
      body: {
        message: "refused",
        code: "BAD_REQUEST",
        data: { code: "BAD_REQUEST", httpStatus: 400, path: "postgres.remove" },
      },
    }));

  test.provider(
    "changes a password whose change failed before any write, with a new revision, when resuming a refused destroy",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare());
        const rotated = declare({ password: Redacted.make(NEW_PASSWORD) });
        // The row names another user, so the change fails before anything is written.
        fake.rows.get("pg1")!.databaseUser = "intruder";
        yield* Effect.flip(stack.deploy(rotated));
        fake.rows.get("pg1")!.databaseUser = "app";
        expect((yield* recorded(stack))!.status).toBe("updating");
        refuseRemove();
        yield* Effect.flip(stack.destroy());
        expect((yield* recorded(stack))!.status).toBe("deleting");
        const before = fake.writes().length;
        const resumed = yield* stack.deploy(rotated);
        expect(fake.writes().slice(before)).toContain("postgres.changePassword");
        expect(fake.rows.get("pg1")!.databasePassword).toBe(NEW_PASSWORD);
        expect(resumed.passwordRevision).toEqual(expect.any(String));
        expect(resumed.passwordRevision).not.toBe(first.passwordRevision);
      }),
  );

  test.provider(
    "changes a password whose change failed after the deploy wrote state, with a new revision, when resuming a refused destroy",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare());
        const rotated = declare({ password: Redacted.make(NEW_PASSWORD) });
        once("postgres.changePassword", lostBefore);
        yield* Effect.flip(stack.deploy(rotated));
        expect(fake.rows.get("pg1")!.databasePassword).toBe(PASSWORD);
        refuseRemove();
        yield* Effect.flip(stack.destroy());
        expect((yield* recorded(stack))!.status).toBe("deleting");
        const resumed = yield* stack.deploy(rotated);
        expect(fake.rows.get("pg1")!.databasePassword).toBe(NEW_PASSWORD);
        expect(resumed.passwordRevision).toEqual(expect.any(String));
        expect(resumed.passwordRevision).not.toBe(first.passwordRevision);
      }),
  );

  test.provider("finds a database whose create answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("postgres.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* recorded(stack))?.attr).toBeUndefined();
      const db = yield* stack.deploy(declare());
      expect(db.postgresId).toBe("pg1");
      expect(fake.writes().filter((write) => write === "postgres.create")).toHaveLength(1);
      expect(fake.rows.size).toBe(1);
    }),
  );

  test.provider("does not claim a row with the same name and another app name base", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("postgres.create", (body, url, real) => {
        real();
        const row = fake.rows.get("pg1")!;
        row.appName = `other-base-${fake.state.suffix}`;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const db = yield* stack.deploy(declare());
      expect(db.postgresId).toBe("pg2");
    }),
  );

  for (const applied of [true, false]) {
    test.provider(
      `recovers a label write ${applied ? "applied" : "not applied"} before its answer was lost`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          once("postgres.update", applied ? appliedThenLost : lostBefore, labelWrite);
          yield* Effect.flip(stack.deploy(declare()));
          const checkpoint = (yield* recorded(stack))!.attr;
          // The checkpoint keeps the witness observed before the write.
          expect(checkpoint).toMatchObject({ postgresId: "pg1", rolloutPending: true });
          expect(checkpoint.markerValue).toBeUndefined();
          const db = yield* stack.deploy(declare());
          const marker = workloadMarker(ownerOf(stack), "created", "pg1");
          expect(db.markerValue).toBe(marker);
          expect(fake.rows.get("pg1")!.labelsSwarm).toEqual({ "run.alchemy.owner": marker });
          expect(fake.writes().filter((write) => write === "postgres.deploy")).toHaveLength(1);
        }),
    );

    test.provider(
      `destroys after a label write ${applied ? "applied" : "not applied"} before its answer was lost`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          once("postgres.update", applied ? appliedThenLost : lostBefore, labelWrite);
          yield* Effect.flip(stack.deploy(declare()));
          yield* stack.destroy();
          expect(fake.writes().at(-1)).toBe("postgres.remove");
          expect(fake.rows.size).toBe(0);
        }),
    );
  }

  test.provider("deploys again after a lost config write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("postgres.update", appliedThenLost, configWrite);
      yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
      const before = fake.writes().length;
      const db = yield* stack.deploy(declare({ image: "postgres:17.6-alpine" }));
      expect(fake.writes().slice(before)).toEqual(["postgres.deploy"]);
      expect(db.rollout?.image).toBe("postgres:17.6-alpine");
      expect(db.rolloutPending).toBeUndefined();
    }),
  );

  test.provider("deploys again after a deploy whose answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("postgres.deploy", appliedThenLost);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseDeployAmbiguous",
        cause: "outcome-unknown",
      });
      const checkpoint = (yield* recorded(stack))!.attr;
      expect(checkpoint).toMatchObject({ rolloutPending: true, serviceId: undefined });
      expect(checkpoint.neverDeployed).toBeUndefined();
      const before = fake.writes().length;
      const db = yield* stack.deploy(declare());
      expect(fake.writes().slice(before)).toEqual(["postgres.deploy"]);
      expect(db.serviceId).toBe(serviceOf(db).ID);
    }),
  );

  test.provider("sends nothing more once the label changes after the first write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once(
        "postgres.update",
        (_body, _url, real) => {
          real();
          fake.rows.get("pg1")!.labelsSwarm = { "run.alchemy.owner": "someone-else" };
          return { status: 200, body: true };
        },
        labelWrite,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseOwnershipChanged", databaseId: "pg1" });
      expect(fake.writes()).toEqual(["postgres.create", "postgres.update"]);
    }),
  );
});

describe("Postgres adoption", () => {
  test.provider("adopts by id with only the marker, and keeps the database on destroy", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = seed({ args: [] });
      const forceUpdate = serviceOf(row).Spec.TaskTemplate.ForceUpdate;
      const db = yield* stack.deploy(adopting());
      const marker = workloadMarker(ownerOf(stack), "adopted", "pgx");
      expect(fake.writes()).toEqual(["postgres.update"]);
      expect(fake.bodies("postgres.update")).toEqual([
        { postgresId: "pgx", labelsSwarm: { team: "data", "run.alchemy.owner": marker } },
      ]);
      expect(serviceOf(row).Spec.TaskTemplate.ForceUpdate).toBe(forceUpdate);
      expect(db).toMatchObject({ adopted: true, claimed: true, markerValue: marker });
      // The service runs what a deploy of the row would, so it is the baseline.
      expect(db.rollout).toMatchObject({ image: "postgres:17.5-alpine", env: db.envRevision });
      expect(JSON.stringify((yield* recorded(stack))!.attr)).not.toContain(ENV_CANARY);

      yield* stack.deploy(adopting());
      expect(fake.writes()).toHaveLength(1);

      yield* stack.destroy();
      expect(fake.rows.get("pgx")!.labelsSwarm).toEqual({ team: "data" });
      expect(fake.writes()).not.toContain("postgres.remove");
    }),
  );

  test.provider("never makes an adopted database again once it is gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed();
      yield* stack.deploy(adopting());
      fake.rows.delete("pgx");
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(adopting()));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseReplacementRefused",
        databaseId: "pgx",
        reason: "gone",
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );

  test.provider("allows only the /dev/shm tmpfs generated from the database row", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = seed({ shmSize: "67108864" });
      const mounts = serviceOf(row).Spec.TaskTemplate.ContainerSpec.Mounts;
      const shm = {
        Type: "tmpfs",
        Target: "/dev/shm",
        TmpfsOptions: { SizeBytes: 67108864, Mode: 0o1777 },
      };
      mounts.unshift(shm);
      const db = yield* stack.deploy(adopting());
      expect(db.claimed).toBe(true);
      expect(fake.writes()).toEqual(["postgres.update"]);
    }),
  );

  test.provider("refuses an extra tmpfs the row does not explain before adoption", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = seed({ shmSize: "67108864" });
      serviceOf(row).Spec.TaskTemplate.ContainerSpec.Mounts.push({
        Type: "tmpfs",
        Target: "/dev/shm",
        TmpfsOptions: { SizeBytes: 33554432 },
      });
      const error = yield* Effect.flip(stack.deploy(adopting()));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "mounts" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("adopts a service whose PGDATA is the volume's own path", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = seed();
      serviceOf(row).Spec.TaskTemplate.ContainerSpec.Env.push("PGDATA=/var/lib/postgresql/data");
      const db = yield* stack.deploy(adopting());
      expect(db.claimed).toBe(true);
      expect(fake.writes()).toEqual(["postgres.update"]);
    }),
  );

  test.provider("records no baseline for a service that runs something else", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = seed();
      serviceOf(row).Spec.TaskTemplate.ContainerSpec.Env.push("EXTRA=1");
      const db = yield* stack.deploy(adopting());
      expect(db.rollout).toBeUndefined();
      // The next run deploys the row, writing the stop-first rollback first.
      const before = fake.writes().length;
      yield* stack.deploy(adopting());
      expect(fake.writes().slice(before)).toEqual(["postgres.update", "postgres.deploy"]);
    }),
  );

  // A task of the version before a paused update may still publish
  // another port than the spec.
  test.provider("adopts nothing while an update of the service is paused", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const row = seed();
      const service = fake.services.get(row.appName)!;
      service.inspect.UpdateStatus = { State: "paused" };
      expect(yield* Effect.flip(stack.deploy(adopting()))).toMatchObject({
        _tag: "Dokploy.DatabaseServiceRollingOut",
        databaseId: "pgx",
      });
      expect(fake.writes()).toEqual([]);
      // Rolled back, the spec is what runs again.
      service.inspect.UpdateStatus = { State: "rollback_completed" };
      const db = yield* stack.deploy(adopting());
      expect(db.claimed).toBe(true);
      expect(db.rollout).toBeUndefined();
    }),
  );

  for (const [title, unsettle] of [
    [
      "no running task",
      (service: { tasks: Array<{ state: string }> }) => {
        for (const task of service.tasks) task.state = "shutdown";
      },
    ],
  ] as const) {
    test.provider(`records no baseline for a matching spec with ${title}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed();
        unsettle(fake.services.get(row.appName)!);
        const db = yield* stack.deploy(adopting());
        expect(db.rollout).toBeUndefined();
        expect(fake.writes()).toEqual(["postgres.update"]);
        const before = fake.writes().length;
        const repaired = yield* stack.deploy(adopting());
        expect(fake.writes().slice(before)).toEqual(["postgres.update", "postgres.deploy"]);
        expect(repaired.rollout).toMatchObject({ image: "postgres:17.5-alpine" });
      }),
    );
  }

  for (const [title, change, service, expected] of [
    [
      "another user",
      { databaseUser: "other" },
      undefined,
      { _tag: "Dokploy.DatabaseIdentityMismatch", field: "databaseUser" },
    ],
    [
      "a foreign marker",
      { labelsSwarm: { "run.alchemy.owner": "alchemy-owner/v1/created/other/prod/Db/pgx" } },
      undefined,
      { _tag: "Dokploy.DatabaseOwnedElsewhere", owner: "other/prod/Db" },
    ],
    [
      "an env key the props lack",
      { env: `TZ=${ENV_CANARY}\nLANG=C` },
      undefined,
      { _tag: "Dokploy.DatabaseAdoptionWouldDropEnvKeys", keys: ["LANG"] },
    ],
    [
      "a row on another server",
      { serverId: "remote" },
      undefined,
      { _tag: "Dokploy.DatabaseNotOnServer", serverId: null, live: "remote" },
    ],
    [
      "a data directory the image does not use",
      {
        mounts: [
          { mountId: "m", type: "volume", volumeName: "legacy-db-abc123-data", mountPath: "/data" },
        ],
      },
      undefined,
      { _tag: "Dokploy.DatabaseUnsupported", field: "mounts" },
    ],
    [
      "a stopped service",
      {},
      (inspect: any) => (inspect.Spec.Mode.Replicated.Replicas = 0),
      { _tag: "Dokploy.DatabaseServiceUnsupported", reason: "stopped" },
    ],
    [
      "a service whose PGDATA is outside the volume",
      {},
      (inspect: any) =>
        inspect.Spec.TaskTemplate.ContainerSpec.Env.push("PGDATA=/var/lib/postgresql/elsewhere"),
      { _tag: "Dokploy.DatabaseDataOutsideVolume", field: "PGDATA" },
    ],
    [
      "a service whose write-ahead log directory may be outside the volume",
      {},
      (inspect: any) =>
        inspect.Spec.TaskTemplate.ContainerSpec.Env.push("POSTGRES_INITDB_WALDIR=/srv/wal"),
      { _tag: "Dokploy.DatabaseDataOutsideVolume", field: "POSTGRES_INITDB_WALDIR" },
    ],
    [
      "a service whose initdb arguments choose the write-ahead log directory",
      {},
      (inspect: any) =>
        inspect.Spec.TaskTemplate.ContainerSpec.Env.push(
          "POSTGRES_INITDB_ARGS=--data-checksums --waldir=/srv/wal",
        ),
      { _tag: "Dokploy.DatabaseDataOutsideVolume", field: "POSTGRES_INITDB_ARGS" },
    ],
    [
      "a service with another entrypoint",
      {},
      (inspect: any) => (inspect.Spec.TaskTemplate.ContainerSpec.Command = ["postgres"]),
      { _tag: "Dokploy.DatabaseDataOutsideVolume", field: "command" },
    ],
    [
      "a service with arguments",
      {},
      (inspect: any) => (inspect.Spec.TaskTemplate.ContainerSpec.Args = ["-D", "/srv"]),
      { _tag: "Dokploy.DatabaseDataOutsideVolume", field: "args" },
    ],
    [
      "a service mounted elsewhere",
      {},
      (inspect: any) => (inspect.Spec.TaskTemplate.ContainerSpec.Mounts[0].Target = "/srv"),
      { _tag: "Dokploy.DatabaseUnsupported", field: "mounts" },
    ],
  ] as const) {
    test.provider(`refuses to adopt ${title} before any write`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed(change as Partial<PgRow>);
        if (service !== undefined) service(serviceOf(row));
        const error = yield* Effect.flip(stack.deploy(adopting()));
        expect(error).toMatchObject(expected);
        expect(String(error.message)).not.toContain(ENV_CANARY);
        expect(String(error.message)).not.toContain(PASSWORD);
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider(
    "refuses to adopt a newer image than the service runs, and one Swarm of two nodes",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed();
        serviceOf(row).Spec.TaskTemplate.ContainerSpec.Image = "postgres:17.7-alpine";
        const image = yield* Effect.flip(stack.deploy(adopting()));
        expect(image).toMatchObject({
          _tag: "Dokploy.DatabaseImageChangeRefused",
          reason: "downgrade",
        });
        fake.state.nodes = 2;
        const nodes = yield* Effect.flip(stack.deploy(adopting({ image: "postgres:17.7-alpine" })));
        expect(nodes).toMatchObject({
          _tag: "Dokploy.DatabaseSingleNodeRequired",
          databaseId: "pgx",
        });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider(
    "keeps a key added in the dashboard after the claim when the env is written",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        seed();
        yield* stack.deploy(adopting());
        fake.rows.get("pgx")!.env = `TZ=${ENV_CANARY}\nLANG=C`;
        const before = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(adopting({ env: { TZ: "UTC" } })));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseAdoptionWouldDropEnvKeys",
          keys: ["LANG"],
        });
        expect(fake.writes().slice(before)).toEqual([]);
      }),
  );

  test.provider(
    "repairs a row naming an image that never ran with the image the service runs",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const row = seed();
        // A dashboard deploy of a missing tag fails its pull and leaves the
        // row naming it while the service keeps running the old image.
        fake.rows.get(row.postgresId)!.dockerImage = "postgres:alchemy-test-no-such-tag";
        const claimed = yield* stack.deploy(adopting());
        expect(claimed.rollout).toBeUndefined();
        const before = fake.writes().length;
        const db = yield* stack.deploy(adopting());
        expect(fake.writes().slice(before)).toEqual(["postgres.update", "postgres.deploy"]);
        expect(fake.bodies("postgres.update").at(-1)).toMatchObject({
          dockerImage: "postgres:17.5-alpine",
        });
        expect(db.rollout?.image).toBe("postgres:17.5-alpine");
      }),
  );

  test.provider("keeps a key added in the dashboard while the run plans its env write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed();
      yield* stack.deploy(adopting());
      // The node list is read after the first row read and before the guard.
      once("swarm.getNodes", (_body, _url, real) => {
        fake.rows.get("pgx")!.env = `TZ=${ENV_CANARY}\nLANG=C`;
        return real();
      });
      const before = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(adopting({ env: { TZ: "UTC" } })));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseAdoptionWouldDropEnvKeys",
        keys: ["LANG"],
      });
      expect(fake.writes().slice(before)).toEqual([]);
      expect(fake.rows.get("pgx")!.env).toBe(`TZ=${ENV_CANARY}\nLANG=C`);
    }),
  );

  test.provider("records no password revision until the row holds the declared password", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed({ databasePassword: "dashboardpassword012345" });
      const db = yield* stack.deploy(adopting());
      expect(db.passwordRevision).toBeUndefined();
      expect(fake.writes()).toEqual(["postgres.update"]);
      const rotated = yield* stack.deploy(adopting());
      expect(fake.writes()).toEqual(["postgres.update", "postgres.changePassword"]);
      expect(fake.rows.get("pgx")!.databasePassword).toBe(PASSWORD);
      expect(rotated.passwordRevision).toEqual(expect.any(String));
    }),
  );

  test.provider("completes no claim whose marker a read does not show", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed();
      once("postgres.update", (_body, _url, real) => {
        const reply = real();
        const foreign = workloadMarker({ ...ownerOf(stack), stage: "other" }, "adopted", "pgx");
        fake.rows.get("pgx")!.labelsSwarm = { team: "data", "run.alchemy.owner": foreign };
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(adopting()));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseOwnershipChanged", databaseId: "pgx" });
      expect((yield* recorded(stack))?.attr.claimed).not.toBe(true);
      expect(fake.writes()).toEqual(["postgres.update"]);
    }),
  );

  test.provider("removes only the exact marker an interrupted claim left", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed();
      once("postgres.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(adopting()));
      expect((yield* recorded(stack))!.attr.claimed).toBe(false);
      yield* stack.destroy();
      expect(fake.rows.get("pgx")!.labelsSwarm).toEqual({ team: "data" });
      expect(fake.writes()).not.toContain("postgres.remove");
    }),
  );

  test.provider("keeps any other marker on a database whose claim was interrupted", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      seed();
      once("postgres.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(adopting()));
      const foreign = workloadMarker({ ...ownerOf(stack), stage: "other" }, "adopted", "pgx");
      fake.rows.get("pgx")!.labelsSwarm = { team: "data", "run.alchemy.owner": foreign };
      const before = fake.writes().length;
      yield* stack.destroy();
      expect(fake.rows.get("pgx")!.labelsSwarm).toEqual({
        team: "data",
        "run.alchemy.owner": foreign,
      });
      expect(fake.writes().slice(before)).toEqual([]);
    }),
  );
});

describe("Postgres destroy", () => {
  test.provider("decides a lost remove from a fresh read", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("postgres.remove", lostBefore);
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDeleteUnconfirmed", databaseId: "pg1" });
      expect((yield* recorded(stack))?.attr.postgresId).toBe("pg1");
      once("postgres.remove", appliedThenLost);
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("reports a remove Dokploy refused", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("postgres.remove", () => ({
        status: 400,
        body: {
          message: "refused",
          code: "BAD_REQUEST",
          data: { code: "BAD_REQUEST", httpStatus: 400, path: "postgres.remove" },
        },
      }));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.rows.has("pg1")).toBe(true);
    }),
  );

  test.provider(
    "sends no remove while the service can be neither found nor shown absent",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        fake.intercepts["docker.getConfig"] = () => ({ status: 200, body: {} });
        fake.intercepts["docker.getServiceContainersByAppName"] = () => ({ status: 200, body: [] });
        fake.intercepts["swarm.getNodeApps"] = () => ({ status: 200, body: [] });
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceUnverifiable", withheld: "delete" });
        expect(fake.writes()).not.toContain("postgres.remove");
      }),
  );

  test.provider("deletes nothing whose label no longer names this resource", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.rows.get("pg1")!.labelsSwarm = { "run.alchemy.owner": "someone-else" };
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseOwnershipChanged" });
      expect(fake.rows.has("pg1")).toBe(true);
    }),
  );

  test.provider("deletes nothing whose recorded label is another resource's", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      // State copied from another stage records that stage's label.
      const state = yield* yield* State.State;
      const key = { stack: stack.name, stage: stack.stage, fqn: "Db" };
      const row = (yield* recorded(stack))!;
      const other = workloadMarker({ ...ownerOf(stack), stage: "other" }, "created", "pg1");
      yield* state.set({
        ...key,
        value: { ...row, attr: { ...row.attr, markerValue: other } } as any,
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseOwnershipChanged" });
      expect(fake.rows.has("pg1")).toBe(true);
    }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing, lookup and a minute-long wait.

const attributes = (change: Partial<PostgresAttributes> = {}): PostgresAttributes => ({
  postgresId: "pg1",
  appName: "db-x1y2z3",
  name: "db",
  description: null,
  environmentId: "e1",
  projectId: "p1",
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  externalPort: null,
  host: "db-x1y2z3",
  port: 5432,
  dataVolume: "db-x1y2z3-data",
  markerValue: workloadMarker(
    { stack: "test-stack", stage: "test", logicalId: "Res" },
    "created",
    "pg1",
  ),
  target: stamp,
  adopted: false,
  claimed: true,
  ...change,
});

const hooks = providerOf<Postgres>("Dokploy.Postgres");

describe("Postgres hooks", () => {
  it.effect("lists only databases a stack created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = attributes();
      fake.rows.set(
        "pg1",
        pgRow({
          postgresId: "pg1",
          appName: "db-x1y2z3",
          databasePassword: PASSWORD,
          labelsSwarm: { "run.alchemy.owner": created.markerValue! },
        }),
      );
      fake.rows.set(
        "pg2",
        pgRow({
          postgresId: "pg2",
          appName: "kept-x1y2z3",
          databasePassword: PASSWORD,
          labelsSwarm: {
            "run.alchemy.owner": workloadMarker(
              { stack: "s", stage: "t", logicalId: "Db" },
              "adopted",
              "pg2",
            ),
          },
        }),
      );
      fake.rows.set(
        "pg3",
        pgRow({
          postgresId: "pg3",
          appName: "copy-x1y2z3",
          databasePassword: PASSWORD,
          labelsSwarm: { "run.alchemy.owner": created.markerValue! },
        }),
      );
      const refused = yield* Effect.flip(
        Effect.flatMap(hooks, (provider) => provider.list!()).pipe(provide(fake)),
      );
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* Effect.flatMap(hooks, (provider) => provider.list!()).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide(fake),
      );
      expect(listed.map((item) => item.postgresId)).toEqual(["pg1"]);
      expect(JSON.stringify(State.encodeState(listed))).not.toContain(PASSWORD);
    }),
  );

  it.effect("deletes a listed database under nuke only while its label is the listed one", () =>
    Effect.gen(function* () {
      fake.reset();
      const output = attributes();
      fake.rows.set(
        "pg1",
        pgRow({
          postgresId: "pg1",
          appName: output.appName,
          databasePassword: PASSWORD,
          labelsSwarm: { "run.alchemy.owner": "changed" },
        }),
      );
      const destroy = (attr: PostgresAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            output: attr,
            session: noteTaker().session,
            force: true,
            bindings: [],
          } as never),
        ).pipe(provide(fake));
      const error = yield* Effect.flip(destroy(output));
      expect(error._tag).toBe("Dokploy.DatabaseOwnershipChanged");
      fake.rows.get("pg1")!.labelsSwarm = { "run.alchemy.owner": output.markerValue! };
      yield* destroy(output);
      expect(fake.rows.size).toBe(0);
    }),
  );

  it.effect("looks a database up without any secret", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "pg1",
        pgRow({
          postgresId: "pg1",
          appName: "db-x1y2z3",
          databasePassword: PASSWORD,
          env: `SECRET=${ENV_CANARY}`,
        }),
      );
      const found = yield* Effect.flatMap(hooks, (provider) =>
        provider.lookup!({ postgresId: "pg1" }),
      ).pipe(provide(fake));
      expect(found).toMatchObject({ postgresId: "pg1", adopted: false, claimed: false });
      const text = JSON.stringify(State.encodeState(found));
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(ENV_CANARY);
      const gone = yield* Effect.flatMap(hooks, (provider) =>
        provider.lookup!({ postgresId: "nope" }),
      ).pipe(provide(fake));
      expect(gone).toBeUndefined();
    }),
  );

  it.effect("names a service the remove left behind, by id and name", () =>
    Effect.gen(function* () {
      fake.reset();
      const output = attributes();
      const row = pgRow({
        postgresId: "pg1",
        appName: output.appName,
        databasePassword: PASSWORD,
        labelsSwarm: { "run.alchemy.owner": output.markerValue! },
      });
      fake.rows.set("pg1", row);
      fake.deploy(row);
      // Dokploy swallows a failed service removal and removes the row anyway.
      once("postgres.remove", () => {
        fake.rows.delete("pg1");
        return { status: 200, body: { ...row } };
      });
      const fiber = yield* Effect.flatMap(hooks, (provider) =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          output,
          session: noteTaker().session,
          bindings: [],
        } as never),
      ).pipe(provide(fake), Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("61 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseServiceLeft",
        appName: output.appName,
        serviceId: serviceOf(row).ID,
      });
      expect(String(error.message)).toContain(`docker service rm ${output.appName}`);

      // The row is gone, so the next destroy finds the service by its stored name and id.
      const again = yield* Effect.flatMap(hooks, (provider) =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          output: { ...output, serviceId: serviceOf(row).ID },
          session: noteTaker().session,
          bindings: [],
        } as never),
      ).pipe(provide(fake), Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("61 seconds");
      expect((yield* Fiber.join(again))._tag).toBe("Dokploy.DatabaseServiceLeft");
      fake.services.clear();
      yield* Effect.flatMap(hooks, (provider) =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          output,
          session: noteTaker().session,
          bindings: [],
        } as never),
      ).pipe(provide(fake));
    }),
  );
});
