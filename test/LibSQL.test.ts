import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import type * as DockerApi from "../src/api/docker.ts";
import * as LibSQLApi from "../src/api/libsql.ts";
import { LIBSQL_IMAGE } from "../src/api/libsql.ts";
import { swarmEnv } from "../src/internal/Env.ts";
import {
  checkDeclared,
  checkProps,
  checkRow,
  checkService,
  fixedChange,
  type LibSQLProps,
} from "../src/internal/LibSQLChecks.ts";
import { fixtureReply, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy } from "./recordingDokploy.ts";

// Fixtures are under `probes/fixtures/databases/libsql.*`. They keep no
// secret, so each test plants a made-up canary where Dokploy sends the
// password and env.

const CANARY = "alchemyLibsqlCanary7f3a";
const ENV_CANARY = "alchemy-libsql-env-canary-0b9d";

const fixture = (name: string) => fixtureReply(`databases/${name}`);

// The `sqld` line Dokploy v0.31.4 runs (`docker.getConfig.libsql.json`),
// written out here rather than taken from the provider.
const SQLD =
  "sqld --db-path iku.db --http-listen-addr 0.0.0.0:8080 --grpc-listen-addr 0.0.0.0:5001 --admin-listen-addr 0.0.0.0:5000";

/** `libsql.one` as Dokploy answers it, with every column and a secret in every place. */
const detail = (change: (body: any) => void = () => {}): Reply => {
  const reply = fixture("libsql.one.libsql-before-deploy");
  const body = structuredClone(reply.body) as any;
  Object.assign(body, {
    databasePassword: CANARY,
    placementSwarm: null,
    updateConfigSwarm: null,
    rollbackConfigSwarm: null,
    modeSwarm: null,
    networkSwarm: null,
    stopGracePeriodSwarm: null,
    endpointSpecSwarm: null,
    networkIds: [],
    detachDokployNetwork: false,
    environment: {
      environmentId: body.environmentId,
      projectId: "p1",
      env: ENV_CANARY,
      project: { projectId: "p1", organizationId: "org-1", env: ENV_CANARY },
    },
  });
  change(body);
  return { ...reply, body };
};

const props = (overrides: Partial<LibSQLProps> = {}): LibSQLProps => ({
  environmentId: "e1",
  name: "app-db",
  databaseUser: "alchemy_test",
  password: Redacted.make(CANARY),
  ...overrides,
});

const read = (reply: Reply) => {
  const fake = recordingDokploy({ "libsql.one": reply });
  return LibSQLApi.one("jF0AgCEu6ex2Sl44YYBQe").pipe(Effect.provide(fake.layer));
};

/** The service `docker.getConfig.libsql.json` records, decoded. */
const service = (change: Partial<DockerApi.Service> = {}): DockerApi.Service => ({
  id: "y6gqy39vagis3xlgbhg86p6ea",
  forceUpdate: 0,
  image: LIBSQL_IMAGE,
  replicas: 1,
  updateState: undefined,
  command: "/bin/sh",
  args: Redacted.make(["-c", SQLD]),
  resources: {} as DockerApi.Service["resources"],
  env: Redacted.make([]),
  ports: [],
  networks: ["l90df3wk1vt2jsiz2pdvcx1ii"],
  labels: {},
  mounts: [
    { type: "volume", source: "alchemy-test-db-libsql-qkztug-data", target: "/var/lib/sqld" },
  ] as DockerApi.Service["mounts"],
  settings: {
    updateConfig: { Parallelism: 1, Order: "stop-first" },
    // Dokploy pins a service with mounts to a manager.
    placement: { Constraints: ["node.role==manager"] },
  } as unknown as DockerApi.Service["settings"],
  ...change,
});

describe("LibSQL API", () => {
  it.effect("creates on the Dokploy host with the fixed image, sent once", () =>
    Effect.gen(function* () {
      const fake = recordingDokploy({ "libsql.create": ok(true) });
      yield* LibSQLApi.create({
        name: "app-db",
        appName: "app-db-base",
        environmentId: "e1",
        description: null,
        databaseUser: "alchemy_test",
        password: Redacted.make(CANARY),
        enableNamespaces: false,
      }).pipe(Effect.provide(fake.layer));
      expect(fake.bodies("libsql.create")).toEqual([
        {
          name: "app-db",
          appName: "app-db-base",
          environmentId: "e1",
          dockerImage: LIBSQL_IMAGE,
          description: null,
          databaseUser: "alchemy_test",
          databasePassword: CANARY,
          sqldNode: "primary",
          sqldPrimaryUrl: null,
          enableNamespaces: false,
          serverId: null,
        },
      ]);
    }),
  );

  it.effect("drops Dokploy's message of a failed insert, which quotes the password", () =>
    Effect.gen(function* () {
      const failed = fixture("libsql.create.libsql-empty-server");
      const fake = recordingDokploy({
        "libsql.create": {
          ...failed,
          body: JSON.parse(JSON.stringify(failed.body).replaceAll("alchemy", CANARY)),
        },
      });
      const error = yield* Effect.flip(
        LibSQLApi.create({
          name: "app-db",
          appName: "app-db-base",
          environmentId: "e1",
          description: null,
          databaseUser: "alchemy_test",
          password: Redacted.make(CANARY),
          enableNamespaces: false,
        }).pipe(Effect.provide(fake.layer)),
      );
      expect(JSON.stringify(error)).not.toContain(CANARY);
      expect(String(error)).not.toContain(CANARY);
      expect(fake.count("libsql.create")).toBe(1);
    }),
  );

  it.effect("keeps the image and namespaces on every update", () =>
    Effect.gen(function* () {
      const fake = recordingDokploy({ "libsql.update": fixture("libsql.update.libsql-omit") });
      yield* LibSQLApi.update("db1", {
        dockerImage: LIBSQL_IMAGE,
        enableNamespaces: true,
        description: "x",
      }).pipe(Effect.provide(fake.layer));
      expect(fake.bodies("libsql.update")).toEqual([
        { libsqlId: "db1", dockerImage: LIBSQL_IMAGE, enableNamespaces: true, description: "x" },
      ]);
    }),
  );

  it.effect("reads the row with its password redacted and no nested env", () =>
    Effect.gen(function* () {
      const live = yield* read(detail());
      expect(live.databaseId).toBe("jF0AgCEu6ex2Sl44YYBQe");
      expect(live.environment.project.organizationId).toBe("org-1");
      expect(Redacted.value(live.databasePassword)).toBe(CANARY);
      expect(JSON.stringify(live)).not.toContain(CANARY);
      expect(JSON.stringify(live)).not.toContain(ENV_CANARY);
      expect(live.mounts.map((mount) => mount.mountPath)).toEqual(["/var/lib/sqld"]);
    }),
  );

  it.effect("reads a missing row as DatabaseNotFound", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(read(fixture("libsql.one.libsql-after-remove")));
      expect(error._tag).toBe("Dokploy.DatabaseNotFound");
    }),
  );

  it.effect("drops the password of the deploy and remove answers", () =>
    Effect.gen(function* () {
      const plant = (reply: Reply) => ({
        ...reply,
        body: { ...(reply.body as object), databasePassword: CANARY },
      });
      const fake = recordingDokploy({
        "libsql.deploy": plant(fixture("libsql.deploy.libsql-deploy")),
        "libsql.remove": plant(fixture("libsql.remove.libsql-remove")),
      });
      yield* LibSQLApi.deploy("db1").pipe(Effect.provide(fake.layer));
      const removed = yield* LibSQLApi.remove("db1").pipe(Effect.provide(fake.layer));
      expect(JSON.stringify(removed)).not.toContain(CANARY);
      expect(removed.appName).toBe("alchemy-test-db-libsql-qkztug");
    }),
  );

  it("builds the arguments and env Dokploy gives the container", () => {
    expect(LibSQLApi.libsqlArgs(false)).toEqual(["-c", SQLD]);
    expect(LibSQLApi.libsqlArgs(true)).toEqual(["-c", `${SQLD} --enable-namespaces`]);
    const env = LibSQLApi.libsqlEnv("alchemy_test", Redacted.make(CANARY));
    // base64 of `alchemy_test:alchemyLibsqlCanary7f3a`.
    expect(Redacted.value(swarmEnv(env))).toEqual([
      "SQLD_HTTP_AUTH=basic:YWxjaGVteV90ZXN0OmFsY2hlbXlMaWJzcWxDYW5hcnk3ZjNh",
      "SQLD_NODE=primary",
    ]);
    expect(String(env)).not.toContain(CANARY);
    expect(JSON.stringify(env)).not.toContain("YWxjaGVteV90ZXN0");
  });

  it.effect("finds the created row in its environment", () =>
    Effect.gen(function* () {
      const fake = recordingDokploy({
        "environment.one": ok({
          environmentId: "e1",
          name: "production",
          description: "",
          createdAt: "2026-01-01T00:00:00.000Z",
          env: "",
          projectId: "p1",
          isDefault: true,
        }),
        "project.one": ok({
          environments: [
            {
              environmentId: "e1",
              libsql: [{ libsqlId: "db1", appName: "app-db-base-qkztug", name: "app-db" }],
            },
          ],
        }),
      });
      const entries = yield* LibSQLApi.inEnvironment("e1").pipe(Effect.provide(fake.layer));
      expect(entries).toEqual([
        { databaseId: "db1", appName: "app-db-base-qkztug", name: "app-db" },
      ]);
    }),
  );
});

describe("LibSQL props", () => {
  it.effect("accepts the supported props, namespaces off by default", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(props());
      expect(desired.enableNamespaces).toBe(false);
      expect(desired.databaseUser).toBe("alchemy_test");
    }),
  );

  it.effect.each([
    ["password", { password: CANARY }],
    ["image", { image: "ghcr.io/tursodatabase/libsql-server:latest" }],
    ["serverId", { serverId: "s1" }],
    ["externalPort", { externalPort: 30081 }],
    ["env", { env: "A=1" }],
    ["libsqlId", { libsqlId: "db1" }],
    ["sqldNode", { sqldNode: "replica" }],
    ["databaseUser", { databaseUser: "App" }],
    ["password", { password: Redacted.make("short") }],
  ] as const)("refuses %s", ([field, change]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps({ ...props(), ...change } as LibSQLProps));
      expect(error._tag).toBe("Dokploy.DatabaseInvalidProps");
      expect((error as { field: string }).field).toBe(field);
      expect(String(error)).not.toContain(CANARY);
    }),
  );

  it.effect("checks a declaration whose props are not all known", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        checkDeclared({ environmentId: undefined, password: CANARY }),
      );
      expect((error as { field: string }).field).toBe("password");
      yield* checkDeclared({ environmentId: undefined, password: Redacted.make(CANARY) });
    }),
  );

  it.effect("finds a change of a column fixed at create", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(props());
      const recorded = { databaseUser: "alchemy_test", enableNamespaces: false };
      expect(fixedChange(desired, recorded, props())).toBeUndefined();
      expect(fixedChange(desired, { ...recorded, databaseUser: "other" }, props())).toBe(
        "databaseUser",
      );
      expect(fixedChange(desired, { ...recorded, enableNamespaces: true }, props())).toBe(
        "enableNamespaces",
      );
      expect(
        fixedChange(desired, recorded, props({ password: Redacted.make("another-password-123") })),
      ).toBe("password");
    }),
  );
});

describe("LibSQL rows and services", () => {
  it.effect("accepts the created row whatever image it names", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(props());
      yield* checkRow(yield* read(detail()), desired);
    }),
  );

  it.effect.each([
    [
      "externalPort",
      (body: any): void => {
        body.externalPort = 30081;
      },
    ],
    [
      "env",
      (body: any): void => {
        body.env = "A=1";
      },
    ],
    [
      "sqldNode",
      (body: any): void => {
        body.sqldNode = "replica";
      },
    ],
    [
      "replicas",
      (body: any): void => {
        body.replicas = 2;
      },
    ],
    [
      "mounts",
      (body: any): void => {
        body.mounts[0].mountPath = "/data";
      },
    ],
    [
      "command",
      (body: any): void => {
        body.command = "sqld";
      },
    ],
  ] as const)("refuses a row with %s changed", ([field, change]) =>
    Effect.gen(function* () {
      const desired = yield* checkProps(props());
      const error = yield* Effect.flip(checkRow(yield* read(detail(change)), desired));
      expect(error._tag).toBe("Dokploy.DatabaseUnsupported");
      expect((error as { field: string }).field).toBe(field);
    }),
  );

  it.effect("refuses another password, a missing mount or a remote server", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(props());
      const password = yield* Effect.flip(
        checkRow(yield* read(detail((body) => (body.databasePassword = "x"))), desired),
      );
      expect(password._tag).toBe("Dokploy.LibSQLChangeUnsupported");
      expect(String(password)).not.toContain(CANARY);
      const mountless = yield* Effect.flip(
        checkRow(yield* read(detail((body) => (body.mounts = []))), desired),
      );
      expect(mountless._tag).toBe("Dokploy.DatabaseIncomplete");
      const remote = yield* Effect.flip(
        checkRow(yield* read(detail((body) => (body.serverId = "s1"))), desired),
      );
      expect(remote._tag).toBe("Dokploy.DatabaseNotOnServer");
    }),
  );

  it.effect("accepts the service Dokploy deploys, with or without namespaces", () =>
    Effect.gen(function* () {
      yield* checkService(yield* read(detail()), service());
      yield* checkService(
        yield* read(detail()),
        service({ args: Redacted.make(["-c", `${SQLD} --enable-namespaces`]) }),
      );
    }),
  );

  it.effect.each([
    [
      "Dokploy.DatabaseImageChangeRefused",
      { image: "ghcr.io/tursodatabase/libsql-server:v0.24.31" },
    ],
    ["Dokploy.DatabaseDataOutsideVolume", { workingDir: "/tmp" }],
    ["Dokploy.DatabaseDataOutsideVolume", { args: Redacted.make(["-c", "sqld --db-path /tmp/x"]) }],
    [
      "Dokploy.DatabaseDataOutsideVolume",
      { args: Redacted.make(["-c", `${SQLD} --enable-namespaces --extra`]) },
    ],
    ["Dokploy.DatabaseDataOutsideVolume", { args: Redacted.make([`${SQLD}`]) }],
    ["Dokploy.DatabaseServiceUnsupported", { replicas: 0 }],
    [
      "Dokploy.DatabaseUnsupported",
      {
        ports: [{ published: 30081, target: 8080, protocol: "tcp", publishMode: "host" }],
      } as Partial<DockerApi.Service>,
    ],
    [
      "Dokploy.DatabaseUnsupported",
      {
        mounts: [
          { type: "volume", source: "other-data", target: "/var/lib/sqld" },
        ] as DockerApi.Service["mounts"],
      },
    ],
  ] as const)("refuses a service with %s", ([tag, change]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkService(yield* read(detail()), service(change)));
      expect(error._tag).toBe(tag);
    }),
  );
});
