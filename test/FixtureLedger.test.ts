import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { MARKER_LABEL, serviceMarker, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { pgRow } from "./fakePostgres.ts";
import { blankRow } from "./fakeService.ts";
import {
  cleanLedgerFor,
  cleanLedgersIn,
  createLedger,
  DRAIN_TIMEOUT,
  type LedgerApplication,
  type LedgerDatabase,
  removeApplication,
} from "./live/ledger.ts";
import { ok, recordingDokploy } from "./recordingDokploy.ts";

// The fixture ledgers of the live tests and the cleanup that removes what
// they list, against a fake Dokploy that holds applications, projects, the
// deploy queue, Swarm services and Docker images.

const target = { origin: "https://dokploy.test", organizationId: "org-1", marker: "m-1" };
const owner = { stack: "service-test", stage: "test", logicalId: "Api" };
const MARKER = serviceMarker(owner, "app1");
const APP_NAME = "alchemy-test-api-k2m9xq";
const BUNDLE = "b".repeat(64);

const listed: LedgerApplication = {
  applicationId: "app1",
  appName: APP_NAME,
  projectId: "p1",
  environmentId: "e1",
  marker: MARKER,
};

const DB_NAME = "alchemy-test-db-w1theu";
const DB_MARKER = workloadMarker({ ...owner, logicalId: "Db" }, "created", "pg1");

const database: LedgerDatabase = {
  engine: "postgres",
  databaseId: "pg1",
  appName: DB_NAME,
  environmentId: "e1",
  volume: `${DB_NAME}-data`,
};

interface Image {
  readonly Repository: string;
  readonly Tag: string;
  readonly ID: string;
  readonly bundle?: string;
}

/** A Swarm service named `name` that another workload owns. */
const foreignService = (name: string): Reply => {
  const reply = fixtureReply("service/docker.getConfig.docker-by-name");
  const body = structuredClone(reply.body) as any;
  body.Spec.Name = name;
  return { ...reply, body };
};

const fakeInstance = () => {
  const state = {
    rows: new Map<string, Record<string, unknown>>([
      [
        "app1",
        blankRow({
          applicationId: "app1",
          name: "api",
          appName: APP_NAME,
          environmentId: "e1",
          labelsSwarm: { [MARKER_LABEL]: MARKER },
        }),
      ],
    ]),
    projectName: "alchemy-test-service-1",
    databases: new Map<string, Record<string, unknown>>([
      [
        "pg1",
        pgRow({
          postgresId: "pg1",
          appName: DB_NAME,
          environmentId: "e1",
          labelsSwarm: { [MARKER_LABEL]: DB_MARKER },
          environment: {
            environmentId: "e1",
            projectId: "p1",
            project: { projectId: "p1", organizationId: "org-1" },
          },
        }),
      ],
    ]),
    volumes: [{ Name: `${DB_NAME}-data` }, { Name: "dokploy-postgres" }] as Array<{
      Name: string;
    }>,
    queue: (): Reply | Effect.Effect<Reply> => ok([]),
    remove: (postgresId: string): Reply => {
      const row = state.databases.get(postgresId)!;
      state.databases.delete(postgresId);
      return ok(row);
    },
    services: new Map<string, Reply>(),
    /** The service listing of each remote server, by server id. */
    serverServices: new Map<string, ReadonlyArray<{ ID: string; Name: string }>>(),
    /** The `serverId` of each Docker read, `null` for the Dokploy host. */
    readServers: [] as Array<string | null>,
    images: [
      { Repository: APP_NAME, Tag: "latest", ID: "sha256:aaa", bundle: BUNDLE },
      // Another repository's tag of the same image.
      { Repository: "registry.invalid/copy", Tag: "keep", ID: "sha256:aaa", bundle: BUNDLE },
      { Repository: "<none>", Tag: "<none>", ID: "sha256:bbb", bundle: BUNDLE },
      { Repository: "<none>", Tag: "<none>", ID: "sha256:ccc", bundle: "c".repeat(64) },
      { Repository: "dokploy/dokploy", Tag: "latest", ID: "sha256:ddd" },
    ] as Array<Image>,
  };
  const http = recordingDokploy({
    "application.one": (_body, url) => {
      const row = state.rows.get(url.searchParams.get("applicationId") ?? "");
      return row === undefined
        ? refusal("application.one", 404, "Service not found")
        : ok({ ...structuredClone(row), domains: [] });
    },
    "application.delete": (body) => {
      state.rows.delete(body.applicationId);
      return ok({ applicationId: body.applicationId, name: "api" });
    },
    "project.all": () =>
      ok([
        {
          projectId: "p1",
          name: state.projectName,
          description: null,
          organizationId: "org-1",
          env: "",
          projectTags: [],
          environments: [
            {
              environmentId: "e1",
              name: "production",
              isDefault: true,
              ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
            },
          ],
        },
      ]),
    "postgres.one": (_body, url) => {
      const row = state.databases.get(url.searchParams.get("postgresId") ?? "");
      return row === undefined
        ? refusal("postgres.one", 404, "Postgres not found")
        : ok(structuredClone(row));
    },
    "postgres.remove": (body) => state.remove(body.postgresId),
    "dockerVolume.getVolumes": (_body, url) => {
      state.readServers.push(url.searchParams.get("serverId"));
      return ok(state.volumes);
    },
    "dockerVolume.removeVolume": (body) => {
      state.volumes = state.volumes.filter((volume) => volume.Name !== body.volumeName);
      return ok(null);
    },
    "deployment.queueList": () => state.queue(),
    "docker.getConfig": (_body, url) => {
      state.readServers.push(url.searchParams.get("serverId"));
      return state.services.get(url.searchParams.get("containerId") ?? "") ?? ok({});
    },
    "docker.getServiceContainersByAppName": (_body, url) => {
      state.readServers.push(url.searchParams.get("serverId"));
      return ok([]);
    },
    "swarm.getNodeApps": (_body, url) => {
      const serverId = url.searchParams.get("serverId");
      state.readServers.push(serverId);
      return ok(
        serverId === null
          ? [{ ID: "dokploy00000", Name: "dokploy" }]
          : (state.serverServices.get(serverId) ?? []),
      );
    },
    "dockerImage.getImages": () =>
      ok(state.images.map(({ Repository, Tag, ID }) => ({ Repository, Tag, ID }))),
    "dockerImage.getImageConfig": (_body, url) => {
      const image = state.images.find((item) => item.ID === url.searchParams.get("imageRef"));
      return ok({
        Config: {
          Labels:
            image?.bundle === undefined ? null : { "run.alchemy.service.bundle": image.bundle },
        },
      });
    },
    "dockerImage.removeImage": (body) => {
      const tagged = body.repository !== "<none>";
      state.images = state.images.filter((item) =>
        tagged
          ? !(item.Repository === body.repository && item.Tag === body.tag)
          : item.ID !== body.id,
      );
      return ok(null);
    },
  });
  return { ...http, state };
};

/** A ledger in a fresh folder that lists `app1`, by default `pg1`, and one upload of `BUNDLE`. */
const ledgerOf = (
  name = "service-1",
  ledgerTarget = target,
  databases: ReadonlyArray<LedgerDatabase> = [database],
  application: LedgerApplication = listed,
) => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const ledger = createLedger(dir, name, ledgerTarget);
  ledger.add({ applications: [application], databases, bundles: [BUNDLE] });
  return { dir, ...ledger };
};

const run = <A, E>(fake: ReturnType<typeof fakeInstance>, effect: Effect.Effect<A, E, any>) =>
  effect.pipe(Effect.provide(fake.layer)) as Effect.Effect<A, E>;

describe("a fixture ledger", () => {
  it("is written whole, mode 0600, and only when it changes", () => {
    const { dir, path, add } = ledgerOf();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      target,
      applications: [listed],
      databases: [database],
      bundles: [BUNDLE],
    });
    // A change replaces the file rather than rewriting it in place.
    const before = statSync(path).ino;
    add({ bundles: ["d".repeat(64)] });
    expect(statSync(path).ino).not.toBe(before);
    expect(readdirSync(dir)).toEqual(["service-1.json"]);
    // Nothing new: no write at all.
    writeFileSync(path, "untouched");
    add({ applications: [listed], databases: [database], bundles: [BUNDLE] });
    expect(readFileSync(path, "utf8")).toBe("untouched");
  });
});

describe("the cleanup of a fixture ledger", () => {
  it.live("removes the application, its own tags and its untagged images, then the file", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { path, dir } = ledgerOf();
      expect(yield* run(fake, cleanLedgerFor(path, target))).toBe(2);
      expect(fake.state.rows.size).toBe(0);
      // The database goes with its recorded volume, and no other volume.
      expect(fake.state.databases.size).toBe(0);
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      expect(fake.state.images.map((image) => `${image.Repository}:${image.ID}`)).toEqual([
        "registry.invalid/copy:sha256:aaa",
        "<none>:sha256:ccc",
        "dokploy/dokploy:sha256:ddd",
      ]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("keeps the ledger when the image list is empty, as on a Docker error", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.images = [];
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path, cause: "ImageListEmpty" });
      expect(readFileSync(path, "utf8")).toContain(BUNDLE);
    }),
  );

  it.live("refuses an application no longer the fixture's, deleting and waiting on nothing", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<(fake: ReturnType<typeof fakeInstance>) => void> = [
        (fake) => void (fake.state.projectName = "production"),
        (fake) => void (fake.state.rows.get("app1")!.environmentId = "e2"),
        (fake) => void (fake.state.rows.get("app1")!.labelsSwarm = null),
        (fake) => void fake.state.services.set(APP_NAME, foreignService(APP_NAME)),
      ];
      for (const change of cases) {
        const fake = fakeInstance();
        change(fake);
        const { path } = ledgerOf("service-1", target, []);
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
        expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path, applicationId: "app1" });
        expect(error.message).toContain(path);
        expect(fake.count("deployment.queueList")).toBe(0);
        expect(fake.count("application.delete")).toBe(0);
        expect(fake.count("dockerImage.removeImage")).toBe(0);
        expect(readFileSync(path, "utf8")).toContain("app1");
      }
    }),
  );

  it.live("removes the volume of a database already gone", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.databases.clear();
      const { path, dir } = ledgerOf();
      yield* run(fake, cleanLedgerFor(path, target));
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      expect(fake.count("postgres.remove")).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("keeps the volume and the ledger when a delete answered but left the row", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      // Dokploy answers the row after any step of its remove fails.
      fake.state.remove = (postgresId) => ok(structuredClone(fake.state.databases.get(postgresId)));
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path, cause: "DatabaseLeft" });
      expect(fake.count("postgres.remove")).toBe(1);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(fake.state.volumes).toContainEqual({ Name: `${DB_NAME}-data` });
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("keeps the ledger when the volume list is empty, as on a Docker error", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.volumes = [];
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path, cause: "VolumeListEmpty" });
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("refuses a database no longer the fixture's, deleting nothing of it", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        (row: Record<string, any>, fake: ReturnType<typeof fakeInstance>) => void
      > = [
        (_row, fake) => void (fake.state.projectName = "production"),
        (row) => void (row.environmentId = "e2"),
        (row) => void (row.appName = "alchemy-test-db-other"),
        (row) => void (row.labelsSwarm = { [MARKER_LABEL]: MARKER }),
      ];
      for (const change of cases) {
        const fake = fakeInstance();
        // The application goes, so only the database is refused.
        change(fake.state.databases.get("pg1")!, fake);
        const { path } = ledgerOf();
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
        if (fake.state.projectName === "production") {
          expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path });
          expect(error.message).toContain("database pg1");
        } else {
          expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path, databaseId: "pg1" });
        }
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
        expect(fake.count("dockerImage.removeImage")).toBe(0);
        expect(readFileSync(path, "utf8")).toContain("pg1");
      }
    }),
  );

  it.live("removes the database when its application cannot go, and keeps the ledger", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.get("app1")!.environmentId = "e2";
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", applicationId: "app1" });
      expect(fake.state.databases.size).toBe(0);
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      // Images go only once every application has gone.
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("app1");
    }),
  );

  it.live("refuses a ledger of another target", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { path } = ledgerOf("service-1", { ...target, marker: "m-2" });
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", cause: "AnotherTarget" });
      expect(fake.count("application.delete")).toBe(0);
    }),
  );

  it.live("cleans every other ledger past an unreadable one, and names it", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { dir, path } = ledgerOf("b-good");
      const broken = join(dir, "a-broken.json");
      writeFileSync(broken, '{"target": {"origin"');
      createLedger(dir, "c-elsewhere", { ...target, origin: "https://other.invalid" });
      const error = yield* Effect.flip(run(fake, cleanLedgersIn(dir, target)));
      expect(error._tag).toBe("LedgersNotCleaned");
      expect(error.message).toContain(broken);
      expect(error.message).not.toContain(path);
      expect(readdirSync(dir).toSorted()).toEqual(["a-broken.json", "c-elsewhere.json"]);
      expect(fake.state.rows.size).toBe(0);
    }),
  );
});

describe("the cleanup of a fixture ledger's rows on a server", () => {
  const SERVER = "srv-1";
  const remote = Effect.succeed({ serverId: SERVER, nodeId: "node-1" });
  const onServer = (fake: ReturnType<typeof fakeInstance>) => {
    fake.state.rows.get("app1")!.serverId = SERVER;
    fake.state.databases.get("pg1")!.serverId = SERVER;
    // Another service on the server shows that its listing was read.
    fake.state.serverServices.set(SERVER, [{ ID: "mdkuso4hooxv", Name: "alchemy-test-other" }]);
    fake.state.services.set("mdkuso4hooxv", foreignService("alchemy-test-other"));
  };
  const ledgerOn = (serverId: string | undefined) =>
    ledgerOf("service-1", target, [{ ...database, ...(serverId && { serverId }) }], {
      ...listed,
      ...(serverId && { serverId }),
    });

  it.live("reads and removes a row on the remote test server there", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      const { path, dir } = ledgerOn(SERVER);
      expect(yield* run(fake, cleanLedgerFor(path, target, remote))).toBe(1);
      expect(fake.state.rows.size).toBe(0);
      expect(fake.state.databases.size).toBe(0);
      expect(fake.state.readServers.length).toBeGreaterThan(0);
      expect(new Set(fake.state.readServers)).toEqual(new Set([SERVER]));
      expect(fake.bodies("dockerVolume.removeVolume")).toEqual([
        { volumeName: `${DB_NAME}-data`, serverId: SERVER },
      ]);
      // Bundles are built on the Dokploy host, so only the bundle's untagged
      // image goes there; the application's repository is not the host's.
      expect(fake.state.images.map((image) => `${image.Repository}:${image.ID}`)).toEqual([
        `${APP_NAME}:sha256:aaa`,
        "registry.invalid/copy:sha256:aaa",
        "<none>:sha256:ccc",
        "dokploy/dokploy:sha256:ddd",
      ]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("refuses a row on another server, or with no remote server checked, by name", () =>
    Effect.gen(function* () {
      const cases = [
        { lookup: Effect.succeed({ serverId: "srv-2", nodeId: "node-2" }), reason: "srv-2" },
        { lookup: undefined, reason: "No remote test server was checked" },
      ];
      for (const { lookup, reason } of cases) {
        const fake = fakeInstance();
        onServer(fake);
        const { path } = ledgerOn(SERVER);
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, lookup)));
        expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path });
        expect(error.message).toContain("test row app1 is on server srv-1");
        expect(error.message).toContain("test row pg1 is on server srv-1");
        if (lookup === undefined) expect(error.message).toContain(reason);
        expect(fake.state.readServers).toEqual([]);
        expect(fake.count("deployment.queueList")).toBe(0);
        expect(fake.count("application.delete")).toBe(0);
        expect(fake.count("postgres.remove")).toBe(0);
        expect(readFileSync(path, "utf8")).toContain("app1");
      }
    }),
  );

  it.live("refuses a row whose server is not the one recorded", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      const { path } = ledgerOn(undefined);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error.message).toContain("is no longer on the server it was recorded on");
      expect(fake.state.readServers).toEqual([]);
      expect(fake.count("application.delete")).toBe(0);
      expect(fake.count("postgres.remove")).toBe(0);
    }),
  );
});

describe("the drain of an application", () => {
  it.effect("ends at its wall-clock bound while the queue does not answer", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.queue = () => Effect.never;
      const fiber = yield* Effect.forkChild(Effect.exit(run(fake, removeApplication(listed))));
      while (fake.count("deployment.queueList") === 0) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      yield* TestClock.adjust(DRAIN_TIMEOUT);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(fake.count("application.delete")).toBe(0);
    }),
  );

  it.live("fails at once on a Swarm service another workload owns", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.services.set(APP_NAME, foreignService(APP_NAME));
      const error = yield* Effect.flip(
        run(fake, removeApplication(listed)).pipe(Effect.timeout("1 second")),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceOwnershipUnclear" });
    }),
  );
});
