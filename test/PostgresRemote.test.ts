import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Dokploy from "@distilled.cloud/dokploy";
import { describe, expect, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Drift from "alchemy/Drift";
import * as Nuke from "alchemy/Nuke";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Context, Effect, Fiber, Layer, Redacted } from "effect";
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
import {
  appliedThenLost,
  connectionEnded,
  databaseTest,
  lostBefore,
  timed,
} from "./databaseProvider.ts";
import { refusal } from "./fakeDokploy.ts";
import { pgRow } from "./fakePostgres.ts";
import { inPlan, noteTaker, provide, providerOf, stamp } from "./providerHarness.ts";

// Postgres on a remote server, against a fake Dokploy that answers each
// Docker read from the Docker of the server it names, answers every CLI
// read empty and `cluster.getNodes` with a 500 while the server cannot be
// reached, and leaves the service on the server when a remove cannot reach
// it, as Dokploy v0.31.4 does (`probes/fixtures/remote/main/`).

const { fake, test, recorded, once } = databaseTest(
  "postgres",
  Postgres as never,
  PostgresProvider() as never,
);

const SERVER = "srv-1";
const NODE = "node-remote";
const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";

const props = (change: Partial<PostgresProps> = {}): PostgresProps => ({
  environmentId: "e1",
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  settle: "10 millis",
  serverId: SERVER,
  ...change,
});

const declare = (change: Partial<PostgresProps> = {}) => Postgres("Db", props(change));

/** A fresh fake with {@link SERVER} reachable on {@link NODE}. */
const fresh = () => {
  fake.reset();
  return fake.addServer(SERVER);
};

/** The Docker reads that went anywhere but {@link SERVER}. */
const elsewhere = () => fake.asked.filter((call) => call.serverId !== SERVER);

const writesSince = (count: number) => fake.writes().slice(count);

/** The Alchemy owner label on a fake row. */
const markerOf = (row: any): string | undefined => row.labelsSwarm?.["run.alchemy.owner"];

/** The error the delete of `Db` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(timed(stack.destroy())),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

/** Write the state row of `Db` with `change` applied. */
const rewriteRow = (stack: ScratchStack, change: (row: any) => any) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const row = yield* recorded(stack);
    yield* state.set({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Db",
      value: change(row) as never,
    });
  });

describe("Postgres on a remote server", () => {
  // Dokploy removes the service the row names, so a row renamed since the
  // deploy, by an edit outside Dokploy's update, which keeps the stored
  // name, is not the recorded database.
  test.provider("removes nothing and keeps state for a row renamed before destroy", (stack) =>
    Effect.gen(function* () {
      for (const serverId of [SERVER, undefined]) {
        fresh();
        const db = yield* stack.deploy(declare({ serverId }));
        const row = fake.rows.get(db.postgresId)!;
        row.appName = "now-unused-name";
        const count = fake.writes().length;
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.DatabaseAppNameChanged",
          appName: db.appName,
          live: "now-unused-name",
          withheld: "remove",
        });
        expect(writesSince(count)).toEqual([]);
        expect(fake.rows.has(db.postgresId)).toBe(true);
        expect(fake.services.has(db.appName)).toBe(true);
        expect((yield* recorded(stack))?.attr.appName).toBe(db.appName);
        row.appName = db.appName;
        yield* stack.destroy();
      }
    }),
  );

  test.provider("records no name the row read after a metadata write holds", (stack) =>
    Effect.gen(function* () {
      for (const serverId of [SERVER, undefined]) {
        fresh();
        const db = yield* stack.deploy(declare({ serverId }));
        const row = fake.rows.get(db.postgresId)!;
        once("postgres.update", (_body, _url, real) => {
          const answer = real();
          row.appName = "renamed-after-description";
          return answer;
        });
        const error = yield* Effect.flip(
          stack.deploy(declare({ serverId, description: "metadata only" })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseAppNameChanged",
          appName: db.appName,
          live: "renamed-after-description",
          withheld: "record",
        });
        expect(error.message).toContain("Recreate the database, or adopt the row");
        expect(error.message).toContain(`${db.appName}-data`);
        expect((yield* recorded(stack))?.attr.appName).toBe(db.appName);
        // The next deploy refuses the row before it writes anything.
        const count = fake.writes().length;
        expect(yield* Effect.flip(stack.deploy(declare({ serverId })))).toMatchObject({
          _tag: "Dokploy.DatabaseAppNameChanged",
          withheld: "read",
        });
        expect(writesSince(count)).toEqual([]);
        // Nor does destroy remove the renamed row's service as the recorded one.
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.DatabaseAppNameChanged",
          withheld: "remove",
        });
        expect(fake.rows.has(db.postgresId)).toBe(true);
        row.appName = db.appName;
        yield* stack.destroy();
      }
    }),
  );

  // Dokploy's transfer removes the source service and volume before its
  // last write, and a failure there puts the row back on the source
  // (`services/transfer.ts:499-518,545-581`, v0.31.4). Docker would create
  // the missing volume empty for a new service.
  test.provider(
    "deploys nothing for a database whose service and data volume are gone",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const spec = declare({ serverId });
          const db = yield* stack.deploy(spec);
          fake.services.delete(db.appName);
          fake.volumesAt(serverId ?? null).delete(db.dataVolume);
          fake.rows.get(db.postgresId)!.applicationStatus = "error";
          const count = fake.writes().length;
          const missing = {
            _tag: "Dokploy.DatabaseVolumeMissing",
            engine: "postgres",
            databaseId: db.postgresId,
            appName: db.appName,
            dataVolume: db.dataVolume,
            ...(serverId === undefined ? {} : { serverId, nodeId: NODE }),
          };
          const planned = yield* Effect.flip(stack.plan(spec));
          expect(planned).toMatchObject(missing);
          expect(planned.message).toContain(`data volume ${db.dataVolume} could not be found`);
          expect(planned.message).toContain("nothing was deployed");
          expect(yield* Effect.flip(stack.deploy(spec))).toMatchObject(missing);
          // A declared change plans an update without reading Docker, and
          // the deploy refuses before its first write.
          expect(
            yield* Effect.flip(stack.deploy(declare({ serverId, description: "changed" }))),
          ).toMatchObject(missing);
          expect(writesSince(count)).toEqual([]);
          expect(fake.volumesAt(serverId ?? null).has(db.dataVolume)).toBe(false);
          expect(fake.services.has(db.appName)).toBe(false);
          // With the volume back, the row is deployed again on it.
          fake.volumesAt(serverId ?? null).add(db.dataVolume);
          const again = yield* stack.deploy(spec);
          expect(again.postgresId).toBe(db.postgresId);
          expect(again.dataVolume).toBe(db.dataVolume);
          expect((yield* stack.plan(spec)).resources.Db?.action).toBe("noop");
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  // A plain deploy would publish the stored port unchecked.
  test.provider(
    "makes a gone service again with its stored port through Dokploy's port check",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const spec = declare({ serverId, externalPort: 33082 });
          const db = yield* stack.deploy(spec);
          fake.services.delete(db.appName);
          // Another container took the port meanwhile.
          fake.usedPorts.add(33082);
          const deploys = fake.count("postgres.deploy");
          expect((yield* stack.plan(spec)).resources.Db?.action).toBe("update");
          expect(yield* Effect.flip(timed(stack.deploy(spec)))).toMatchObject({
            _tag: "Dokploy.DatabaseExternalPortInUse",
          });
          expect(fake.services.has(db.appName)).toBe(false);
          // Free again, the service is made with it.
          fake.usedPorts.delete(33082);
          const again = yield* timed(stack.deploy(spec));
          expect(again.externalPort).toBe(33082);
          expect(fake.bodies("postgres.saveExternalPort").at(-1)).toMatchObject({
            postgresId: db.postgresId,
            externalPort: 33082,
          });
          expect(fake.count("postgres.deploy")).toBe(deploys);
          expect(
            fake.services.get(db.appName)!.inspect.Spec.EndpointSpec.Ports[0].PublishedPort,
          ).toBe(33082);
          expect((yield* stack.plan(spec)).resources.Db?.action).toBe("noop");
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider("deploys nothing once the data volume is gone right before the send", (stack) =>
    Effect.gen(function* () {
      for (const serverId of [SERVER, undefined]) {
        fresh();
        const spec = declare({ serverId });
        const db = yield* stack.deploy(spec);
        fake.services.delete(db.appName);
        // The plan and the reconcile see the volume; the read right before
        // the send does not.
        let listings = 0;
        fake.intercepts["dockerVolume.getVolumes"] = (_body, _url, real) => {
          const answer = real();
          if (++listings === 2) fake.volumesAt(serverId ?? null).delete(db.dataVolume);
          return answer;
        };
        const count = fake.writes().length;
        expect(yield* Effect.flip(timed(stack.deploy(spec)))).toMatchObject({
          _tag: "Dokploy.DatabaseVolumeMissing",
          dataVolume: db.dataVolume,
        });
        expect(listings).toBe(3);
        expect(writesSince(count)).toEqual([]);
        delete fake.intercepts["dockerVolume.getVolumes"];
        fake.volumesAt(serverId ?? null).add(db.dataVolume);
        yield* stack.deploy(spec);
        yield* stack.destroy();
      }
    }),
  );

  test.provider("counts no empty volume listing of a server as showing the volume", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      const spec = declare();
      const db = yield* stack.deploy(spec);
      fake.services.delete(db.appName);
      const missing = { _tag: "Dokploy.DatabaseVolumeMissing", serverId: SERVER, nodeId: NODE };
      const count = fake.writes().length;
      // Dokploy answers `[]` when `docker volume ls` fails.
      fake.intercepts["dockerVolume.getVolumes"] = () => ({ status: 200, body: [] });
      expect(yield* Effect.flip(stack.plan(spec))).toMatchObject(missing);
      // A listing between reads that show another node shows nothing.
      delete fake.intercepts["dockerVolume.getVolumes"];
      once("dockerVolume.getVolumes", (_body, _url, real) => {
        server.nodes = ["node-replacement"];
        return real();
      });
      expect(yield* Effect.flip(stack.plan(spec))).toMatchObject(missing);
      server.nodes = [NODE];
      expect(writesSince(count)).toEqual([]);
      yield* stack.deploy(spec);
      yield* stack.destroy();
    }),
  );

  test.provider("plans and reads nothing for a row renamed since the deploy", (stack) =>
    Effect.gen(function* () {
      for (const serverId of [SERVER, undefined]) {
        fresh();
        const db = yield* stack.deploy(declare({ serverId }));
        const row = fake.rows.get(db.postgresId)!;
        row.appName = "now-unused-name";
        const renamed = {
          _tag: "Dokploy.DatabaseAppNameChanged",
          appName: db.appName,
          live: "now-unused-name",
          withheld: "read",
        };
        expect(yield* Effect.flip(stack.plan(declare({ serverId })))).toMatchObject(renamed);
        const read = Effect.flatMap(hooks, (provider) =>
          provider.read!({
            id: "Db",
            fqn: "Db",
            instanceId: "i",
            olds: props(),
            output: db,
          } as never),
        ).pipe(provide(fake));
        expect(yield* Effect.flip(read)).toMatchObject(renamed);
        row.appName = db.appName;
        yield* stack.destroy();
      }
    }),
  );

  // A client reaches the database over TCP only.
  test.provider("counts only a TCP publication of the database's port as published", (stack) =>
    Effect.gen(function* () {
      fresh();
      const spec = declare({ externalPort: 33082 });
      const db = yield* stack.deploy(spec);
      const ports = fake.services.get(db.appName)!.inspect.Spec.EndpointSpec.Ports;
      ports[0].Protocol = "udp";
      expect((yield* stack.plan(spec)).resources.Db?.action).toBe("update");
      const count = fake.writes().length;
      expect(yield* Effect.flip(timed(stack.deploy(spec)))).toMatchObject({
        _tag: "Dokploy.DatabasePortUnpublished",
        port: 33082,
      });
      expect(writesSince(count)).toEqual([]);
      ports[0].Protocol = "tcp";
      yield* stack.destroy();
    }),
  );

  // The diff reads the row and the service, not the number state recorded.
  test.provider(
    "plans an update for a port the dashboard closed while the declaration leaves it alone",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          yield* stack.deploy(declare({ serverId, externalPort: 33082 }));
          const db = yield* stack.deploy(declare({ serverId }));
          const row = fake.rows.get(db.postgresId)!;
          expect(row.externalPort).toBe(33082);
          row.externalPort = null;
          fake.deploy(row);
          expect((yield* stack.plan(declare({ serverId }))).resources.Db?.action).toBe("update");
          // The port is recorded as the service publishes it, and not opened
          // again, with no rollout: the service runs what the row asks for.
          const count = fake.writes().length;
          const after = yield* stack.deploy(declare({ serverId }));
          expect(after.externalPort).toBeNull();
          expect(after.rollout).toMatchObject({ externalPort: null });
          expect(writesSince(count)).toEqual([]);
          expect(fake.services.get(db.appName)!.inspect.Spec.EndpointSpec.Ports).toHaveLength(0);
          expect((yield* stack.plan(declare({ serverId }))).resources.Db?.action).toBe("noop");
          // A port opened in the dashboard is recorded the same way.
          row.externalPort = 33083;
          fake.deploy(row);
          expect((yield* stack.deploy(declare({ serverId }))).externalPort).toBe(33083);
          expect(writesSince(count)).toEqual([]);
          expect((yield* stack.plan(declare({ serverId }))).resources.Db?.action).toBe("noop");
          // One the service still rolls out is deployed and verified instead.
          row.externalPort = null;
          fake.deploy(row);
          fake.startLater(db.appName);
          expect((yield* timed(stack.deploy(declare({ serverId })))).externalPort).toBeNull();
          expect(writesSince(count)).toEqual(["postgres.deploy"]);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider("gives the same answer to two diffs of one plan", (stack) =>
    Effect.gen(function* () {
      fresh();
      const news = props({ externalPort: 33082 });
      const db = yield* stack.deploy(declare({ externalPort: 33082 }));
      const two = yield* Effect.flatMap(hooks, (provider) =>
        Effect.gen(function* () {
          const diff = () =>
            provider.diff!({
              id: "Db",
              fqn: "Db",
              instanceId: "i",
              news,
              olds: news,
              output: db,
              bindings: [],
            } as never);
          return [yield* diff(), yield* diff()];
        }),
      ).pipe(provide(fake));
      expect(two).toEqual([undefined, undefined]);
      yield* stack.destroy();
    }),
  );

  // Dokploy builds the service from the row it reads when the deploy starts.
  test.provider(
    "deploys nothing when the row read right before the send names another image",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId }));
          const row = fake.rows.get(db.postgresId)!;
          once("postgres.update", (_body, _url, real) => {
            once("docker.getServiceContainersByAppName", (_task, _u, tasks) => {
              row.dockerImage = "postgres:18-alpine";
              return tasks();
            });
            return real();
          });
          const count = fake.count("postgres.deploy");
          const error = yield* Effect.flip(
            timed(stack.deploy(declare({ serverId, image: "postgres:17.6-alpine" }))),
          );
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseConfigChanged" });
          expect(fake.count("postgres.deploy")).toBe(count);
          expect(
            fake.services.get(db.appName)!.inspect.Spec.TaskTemplate.ContainerSpec.Image,
          ).toContain("postgres:17.5-alpine");
          yield* stack.destroy();
        }
      }),
  );

  test.provider(
    "deploys nothing when the row read right before the send names another service",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const db = yield* stack.deploy(declare());
        const row = fake.rows.get(db.postgresId)!;
        once("postgres.update", (_body, _url, real) => {
          once("docker.getServiceContainersByAppName", (_task, _u, tasks) => {
            row.appName = "unrelated-service";
            return tasks();
          });
          return real();
        });
        const count = fake.count("postgres.deploy");
        const error = yield* Effect.flip(
          timed(stack.deploy(declare({ image: "postgres:17.6-alpine" }))),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseAppNameChanged",
          appName: db.appName,
          live: "unrelated-service",
          withheld: "deploy",
        });
        expect(fake.count("postgres.deploy")).toBe(count);
        row.appName = db.appName;
        yield* stack.destroy();
      }),
  );

  test.provider(
    "creates on the server, records its server and node, and reads its Docker only",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const db = yield* stack.deploy(declare());
        expect(fake.bodies("postgres.create")).toEqual([
          expect.objectContaining({ serverId: SERVER }),
        ]);
        expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
        expect(db.rollout).toMatchObject({ image: "postgres:17.5-alpine" });
        expect(fake.services.get(db.appName)!.serverId).toBe(SERVER);
        expect(fake.asked.length).toBeGreaterThan(0);
        expect(elsewhere()).toEqual([]);
        // Nothing changed, nothing written, still on the server only.
        const count = fake.writes().length;
        yield* stack.deploy(declare());
        expect(writesSince(count)).toEqual([]);
        expect(elsewhere()).toEqual([]);
      }),
  );

  test.provider("records the server and node in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      fresh();
      once("postgres.create", lostBefore);
      yield* Effect.flip(stack.deploy(declare()));
      const row = (yield* recorded(stack)) as any;
      expect(row.createIntent).toEqual({ serverId: SERVER, nodeId: NODE });
      // That create made nothing, so the next one goes ahead.
      const db = yield* stack.deploy(declare());
      expect(fake.rows.size).toBe(1);
      expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE });
    }),
  );

  test.provider("recovers a create whose answer was lost on the server it was sent to", (stack) =>
    Effect.gen(function* () {
      fresh();
      once("postgres.create", appliedThenLost);
      const db = yield* stack.deploy(declare());
      expect(fake.count("postgres.create")).toBe(1);
      expect(fake.rows.size).toBe(1);
      expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
    }),
  );

  /** A create that lands while its answer is a refusal, so this run does not look for it. */
  const createRefused = () =>
    once("postgres.create", (_body, _url, real) => {
      real();
      return refusal("postgres.create", 400, "Bad Request");
    });

  test.provider(
    "recovers an interrupted create only with the node state recorded for it",
    (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        createRefused();
        yield* Effect.flip(stack.deploy(declare()));
        expect(fake.rows.size).toBe(1);
        server.nodes = ["node-other"];
        const count = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          serverId: SERVER,
          reason: "node-changed",
        });
        expect(writesSince(count)).toEqual([]);
        expect(fake.rows.size).toBe(1);
        // On the node it was sent to, the create is recovered, not repeated.
        server.nodes = [NODE];
        const db = yield* stack.deploy(declare());
        expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
        expect(fake.count("postgres.create")).toBe(1);
      }),
  );

  test.provider(
    "manages no interrupted create on the server that state records no intent for",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        createRefused();
        yield* Effect.flip(stack.deploy(declare()));
        // Without the intent, no node tells the machine apart, so the row
        // found is neither managed nor created again.
        yield* rewriteRow(stack, ({ createIntent: _, ...row }) => row);
        const count = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseCreateUnrecorded",
          serverId: SERVER,
        });
        expect(writesSince(count)).toEqual([]);
        expect(fake.rows.size).toBe(1);
      }),
  );

  test.provider("records no database whose create made it on another server", (stack) =>
    Effect.gen(function* () {
      fresh();
      fake.addServer("srv-2");
      once("postgres.create", (_body, _url, real) => {
        const answer = real();
        for (const row of fake.rows.values()) row.serverId = "srv-2";
        return answer;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotOnServer", live: "srv-2" });
      expect((yield* recorded(stack))?.attr).toBeUndefined();
      for (const row of fake.rows.values()) row.serverId = SERVER;
    }),
  );

  test.provider("refuses a changed serverId as a replacement, writing nothing", (stack) =>
    Effect.gen(function* () {
      fresh();
      fake.addServer("srv-2");
      const db = yield* stack.deploy(declare());
      const count = fake.writes().length;
      const unknown = Effect.flatMap(Postgres("Up", props()), (up) =>
        Postgres("Db", {
          ...props(),
          serverId: Output.map(up.environmentId, () => SERVER) as never,
        }),
      );
      for (const declaration of [
        declare({ serverId: "srv-2" }),
        declare({ serverId: undefined }),
        unknown,
      ]) {
        for (const run of [stack.plan(declaration), stack.deploy(declaration)]) {
          const error = yield* Effect.flip(run as Effect.Effect<unknown, any>);
          expect(error).toMatchObject({
            _tag: "Dokploy.DatabaseReplacementRefused",
            databaseId: db.postgresId,
            reason: "server",
          });
          expect(error.message).toContain("would start empty");
        }
      }
      expect(writesSince(count)).toEqual([]);
      expect(fake.rows.size).toBe(1);
    }),
  );

  test.provider("refuses a database that runs on another server since, writing nothing", (stack) =>
    Effect.gen(function* () {
      fresh();
      fake.addServer("srv-2");
      const db = yield* stack.deploy(declare());
      fake.rows.get(db.postgresId)!.serverId = "srv-2";
      const count = fake.writes().length;
      const error = yield* Effect.flip(
        stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseNotOnServer",
        serverId: SERVER,
        live: "srv-2",
      });
      expect(writesSince(count)).toEqual([]);
      const destroyed = yield* destroyFailure(stack);
      expect(destroyed).toMatchObject({ _tag: "Dokploy.DatabaseNotOnServer" });
      expect(fake.rows.size).toBe(1);
    }),
  );

  test.provider(
    "refuses an unchanged declaration of a database transferred to another place",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        fake.addServer("srv-2");
        // A transfer in the dashboard keeps the row's id and moves its
        // service: off the server, to another one, or from the Dokploy host
        // to the server.
        const moves = [
          [SERVER, "srv-2"],
          [SERVER, null],
          [undefined, SERVER],
        ] as const;
        for (const [declared, moved] of moves) {
          const declaration = () => declare({ serverId: declared });
          const db = yield* stack.deploy(declaration());
          const row = fake.rows.get(db.postgresId)!;
          row.serverId = moved;
          fake.deploy(row);
          const count = fake.writes().length;
          for (const run of [stack.plan(declaration()), stack.deploy(declaration())]) {
            const error = yield* Effect.flip(run as Effect.Effect<unknown, any>);
            expect(error).toMatchObject({
              _tag: "Dokploy.DatabaseNotOnServer",
              databaseId: db.postgresId,
              serverId: declared ?? null,
              live: moved,
            });
          }
          expect(writesSince(count)).toEqual([]);
          row.serverId = declared ?? null;
          fake.deploy(row);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "releases a database moved to another environment or organization on destroy, sending nothing",
    (stack) =>
      Effect.gen(function* () {
        const moves: ReadonlyArray<(row: any) => void> = [
          (row) => void (row.environmentId = "other-environment"),
          (row) => void (row.environment.project.organizationId = "org-2"),
        ];
        for (const serverId of [SERVER, undefined]) {
          for (const move of moves) {
            fresh();
            const db = yield* stack.deploy(declare({ serverId }));
            move(fake.rows.get(db.postgresId)!);
            const count = fake.writes().length;
            yield* stack.destroy();
            expect(writesSince(count)).toEqual([]);
            expect(fake.rows.has(db.postgresId)).toBe(true);
            expect(fake.services.has(db.appName)).toBe(true);
            expect(yield* recorded(stack)).toBeUndefined();
          }
        }
      }),
    30_000,
  );

  test.provider(
    "sends no deploy to a database moved to another environment since its write",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId }));
          const row = fake.rows.get(db.postgresId)!;
          once("postgres.update", (_body, _url, real) => {
            const answer = real();
            row.environmentId = "other-environment";
            return answer;
          });
          const error = yield* Effect.flip(
            stack.deploy(declare({ serverId, image: "postgres:17.6-alpine" })),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.DatabaseNotInEnvironment",
            databaseId: db.postgresId,
          });
          expect(fake.count("postgres.deploy")).toBe(1);
          row.environmentId = "e1";
          yield* stack.destroy();
        }
      }),
  );

  // Dokploy marks the row running, then builds the service from its own copy
  // of the row (`services/postgres.ts:151-174`, v0.31.4).
  test.provider(
    "waits for a deploy still building from its copy of the row before removing the database",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          let finishPull: (() => void) | undefined;
          once("postgres.deploy", (body, url, real) => {
            const row = [...fake.rows.values()][0]!;
            row.applicationStatus = "running";
            const snapshot = structuredClone(row);
            finishPull = () => {
              fake.deploy(snapshot);
              row.applicationStatus = "done";
            };
            // The call ends, and Dokploy has not built the service yet.
            return connectionEnded(body, url, real);
          });
          yield* Effect.flip(timed(stack.deploy(declare({ serverId }))));
          const count = fake.writes().length;
          const error = yield* destroyFailure(stack);
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseStillDeploying" });
          expect(writesSince(count)).toEqual([]);
          expect(fake.rows.size).toBe(1);
          expect(yield* recorded(stack)).toBeDefined();

          finishPull!();
          expect(fake.services.size).toBe(1);
          yield* timed(stack.destroy());
          expect(fake.rows.size).toBe(0);
          expect(fake.services.size).toBe(0);
          expect(yield* recorded(stack)).toBeUndefined();
        }
      }),
    30_000,
  );

  test.provider("removes the database once the deploy it waited for has ended", (stack) =>
    Effect.gen(function* () {
      fresh();
      const db = yield* stack.deploy(declare());
      const row = fake.rows.get(db.postgresId)!;
      row.applicationStatus = "running";
      // The deploy ends after the third read of the row has answered.
      let reads = 0;
      fake.intercepts["postgres.one"] = (_body, _url, real) => {
        const answer = real();
        if (++reads === 3) {
          delete fake.intercepts["postgres.one"];
          fake.deploy(row);
          row.applicationStatus = "done";
        }
        return answer;
      };
      yield* timed(stack.destroy());
      expect(reads).toBe(3);
      expect(fake.rows.size).toBe(0);
      expect(fake.services.size).toBe(0);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  // Dokploy keeps one status per row, so a retry's deploy that ends first
  // would hide the earlier one from destroy.
  test.provider(
    "waits for a deploy whose answer was lost before it writes or deploys again",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        let finishPull: () => void;
        once("postgres.deploy", (body, url, real) => {
          const row = [...fake.rows.values()][0]!;
          row.applicationStatus = "running";
          const snapshot = structuredClone(row);
          finishPull = () => {
            fake.deploy(snapshot);
            row.applicationStatus = "done";
          };
          return connectionEnded(body, url, real);
        });
        yield* Effect.flip(timed(stack.deploy(declare())));
        const row = [...fake.rows.values()][0]!;
        expect(row.applicationStatus).toBe("running");
        const count = fake.writes().length;
        const error = yield* Effect.flip(
          timed(stack.deploy(declare({ image: "postgres:17.6-alpine" }))),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseStillDeploying" });
        expect(writesSince(count)).toEqual([]);
        expect(fake.count("postgres.deploy")).toBe(1);
        finishPull!();
        yield* timed(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
        expect(fake.count("postgres.deploy")).toBe(2);
        yield* timed(stack.destroy());
        expect(fake.rows.size).toBe(0);
        expect(fake.services.size).toBe(0);
      }),
    30_000,
  );

  test.provider("deploys nothing when a deploy starts right before the send", (stack) =>
    Effect.gen(function* () {
      fresh();
      const db = yield* stack.deploy(declare());
      const row = fake.rows.get(db.postgresId)!;
      once("postgres.update", (_body, _url, real) => {
        once("docker.getServiceContainersByAppName", (_task, _u, tasks) => {
          row.applicationStatus = "running";
          return tasks();
        });
        return real();
      });
      const count = fake.count("postgres.deploy");
      const error = yield* Effect.flip(
        timed(stack.deploy(declare({ image: "postgres:17.6-alpine" }))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseStillDeploying" });
      expect(fake.count("postgres.deploy")).toBe(count);
      row.applicationStatus = "done";
      yield* stack.destroy();
    }),
  );

  test.provider("removes nothing when a deploy starts right before the remove", (stack) =>
    Effect.gen(function* () {
      fresh();
      const db = yield* stack.deploy(declare());
      const row = fake.rows.get(db.postgresId)!;
      // A deploy starts once the service was read, so the read of the row
      // right before the remove shows it running.
      once("docker.getConfig", (_body, _url, real) => {
        row.applicationStatus = "running";
        return real();
      });
      const count = fake.writes().length;
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseStillDeploying" });
      expect(writesSince(count)).toEqual([]);
      row.applicationStatus = "done";
      yield* stack.destroy();
      expect(fake.rows.size).toBe(0);
    }),
  );

  // A row renamed outside Dokploy's `update`, which keeps the stored name,
  // has its remove go to the service it names then.
  test.provider(
    "removes nothing when the row names another service right before the remove",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const db = yield* stack.deploy(declare());
        const row = fake.rows.get(db.postgresId)!;
        const other = structuredClone(row);
        other.appName = "unrelated-service";
        other.postgresId = "other-owner";
        fake.deploy(other);
        once("docker.getConfig", (_body, _url, real) => {
          const answer = real();
          row.appName = other.appName;
          return answer;
        });
        const count = fake.writes().length;
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseAppNameChanged",
          appName: db.appName,
          live: other.appName,
          withheld: "remove",
        });
        expect(writesSince(count)).toEqual([]);
        expect(fake.services.has(other.appName)).toBe(true);
        expect(fake.services.has(db.appName)).toBe(true);
        expect(yield* recorded(stack)).toBeDefined();
        row.appName = db.appName;
        fake.services.delete(other.appName);
        yield* stack.destroy();
        expect(fake.rows.has(db.postgresId)).toBe(false);
      }),
  );

  // Dokploy deletes the row even when it could not remove the service
  // (probe G4), so a replacement would start empty beside the old one.
  test.provider(
    "makes a database whose row is gone again only once its service is gone",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId }));
          fake.rows.delete(db.postgresId);
          const count = fake.writes().length;
          for (const run of [
            stack.plan(declare({ serverId })),
            stack.deploy(declare({ serverId })),
          ]) {
            const error = yield* Effect.flip(run as Effect.Effect<unknown, any>);
            expect(error).toMatchObject({
              _tag: "Dokploy.DatabaseServiceRemains",
              databaseId: db.postgresId,
              appName: db.appName,
              dataVolume: db.dataVolume,
              serviceId: db.serviceId,
              reason: "found",
              ...(serverId === undefined ? {} : { serverId, nodeId: NODE }),
            });
            expect(error.message).toContain(db.dataVolume);
          }
          expect(writesSince(count)).toEqual([]);
          expect(fake.services.size).toBe(1);

          // Removed by hand, it is made again, under Dokploy's next random
          // suffix and on a volume of its own.
          fake.services.delete(db.appName);
          fake.state.suffix = "a7b8c9";
          const again = yield* stack.deploy(declare({ serverId }));
          expect(again.postgresId).not.toBe(db.postgresId);
          expect(again.dataVolume).not.toBe(db.dataVolume);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider("makes no database again once the node changed or cannot be read", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      const db = yield* stack.deploy(declare());
      fake.rows.delete(db.postgresId);
      fake.services.delete(db.appName);
      const count = fake.writes().length;
      server.nodes = ["node-replacement"];
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.DatabaseServiceRemains",
        dataVolume: db.dataVolume,
        nodeId: NODE,
        reason: "node-changed",
      });
      server.nodes = [NODE];
      server.up = false;
      expect(yield* Effect.flip(stack.deploy(declare()).pipe(Dokploy.Retry.none))).toMatchObject({
        _tag: "Dokploy.DatabaseServiceRemains",
        reason: "unverifiable",
      });
      expect(writesSince(count)).toEqual([]);
      server.up = true;
    }),
  );

  test.provider("writes nothing once the server reports another node than recorded", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      yield* stack.deploy(declare());
      server.nodes = ["node-other"];
      const count = fake.writes().length;
      const error = yield* Effect.flip(
        stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD), externalPort: 33082 })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        serverId: SERVER,
        reason: "node-changed",
      });
      expect(writesSince(count)).toEqual([]);
      const destroyed = yield* destroyFailure(stack);
      expect(destroyed).toMatchObject({ reason: "node-changed" });
      expect(fake.rows.size).toBe(1);
      server.nodes = [NODE];
    }),
  );

  test.provider("writes and deletes nothing while the server cannot be reached", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      const db = yield* stack.deploy(declare());
      server.up = false;
      const count = fake.writes().length;
      // Dokploy answers a 500 for the server's nodes while it cannot reach it.
      const error = yield* Effect.flip(
        stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })).pipe(Dokploy.Retry.none),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      const destroyed = yield* destroyFailure(stack).pipe(Dokploy.Retry.none);
      expect(destroyed).toMatchObject({
        _tag: "Dokploy.DatabaseNodeUnverified",
        databaseId: db.postgresId,
        appName: db.appName,
        serverId: SERVER,
        nodeId: NODE,
        serviceId: db.serviceId,
        phase: "remove-not-sent",
        reason: "unread",
      });
      expect(destroyed.message).toContain("The remove was not sent");
      expect(writesSince(count)).toEqual([]);
      expect(fake.rows.has(db.postgresId)).toBe(true);
      expect((yield* recorded(stack))?.attr).toMatchObject({ postgresId: db.postgresId });
      server.up = true;
    }),
  );

  test.provider(
    "publishes and closes a port on the server",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* stack.deploy(declare());
        const published = yield* stack.deploy(declare({ externalPort: 33082 }));
        expect(fake.bodies("postgres.saveExternalPort")).toEqual([
          expect.objectContaining({ externalPort: 33082 }),
        ]);
        expect(published).toMatchObject({ externalPort: 33082, rollout: { externalPort: 33082 } });
        const ports = fake.services.get(published.appName)!.inspect.Spec.EndpointSpec.Ports;
        expect(ports).toEqual([
          expect.objectContaining({ PublishedPort: 33082, TargetPort: 5432 }),
        ]);
        const closed = yield* stack.deploy(declare({ externalPort: null }));
        expect(closed).toMatchObject({ externalPort: null, rollout: { externalPort: null } });
        expect(elsewhere()).toEqual([]);
      }),
    30_000,
  );

  test.provider("changes the password on the server", (stack) =>
    Effect.gen(function* () {
      fresh();
      const db = yield* stack.deploy(declare());
      const count = fake.writes().length;
      yield* stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) }));
      expect(writesSince(count)).toEqual(["postgres.changePassword"]);
      expect(fake.rows.get(db.postgresId)!.databasePassword).toBe(NEW_PASSWORD);
      expect(elsewhere()).toEqual([]);
    }),
  );

  // The node is read again right before each write that reaches the
  // server, so a machine that took the server's address after the first
  // read gets nothing.
  test.provider("sends no password change once the node changed since the first read", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      yield* stack.deploy(declare());
      once("docker.getConfig", (_body, _url, real) => {
        server.nodes = ["node-other"];
        return real();
      });
      const error = yield* Effect.flip(
        stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })),
      );
      expect(error).toMatchObject({ reason: "node-changed" });
      expect(fake.count("postgres.changePassword")).toBe(0);
      server.nodes = [NODE];
    }),
  );

  test.provider("sends no deploy once the node changed since the config write", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      yield* stack.deploy(declare());
      once("postgres.update", (_body, _url, real) => {
        server.nodes = ["node-other"];
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(error).toMatchObject({ reason: "node-changed" });
      expect(fake.count("postgres.deploy")).toBe(1);
      expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
      server.nodes = [NODE];
    }),
  );

  test.provider("sends no deploy once the node changed during the last reads before it", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      const db = yield* stack.deploy(declare());
      once("postgres.update", (_body, _url, real) => {
        // The last task list before the send answers from an empty machine
        // that took the server's address.
        once("docker.getServiceContainersByAppName", (_body, _url, tasks) => {
          server.nodes = ["node-replacement"];
          fake.services.delete(db.appName);
          return tasks();
        });
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.count("postgres.deploy")).toBe(1);
      expect(fake.services.has(db.appName)).toBe(false);
      server.nodes = [NODE];
    }),
  );

  test.provider(
    "checks the service read last before the deploy, which the rollout is judged against",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId }));
          const mounts = () =>
            fake.services.get(db.appName)!.inspect.Spec.TaskTemplate.ContainerSpec.Mounts;
          // Count the service's reads between the config write and the send.
          let reads = 0;
          let counting = false;
          let change = (_read: number) => {};
          fake.intercepts["docker.getConfig"] = (_body, url, real) => {
            if (counting && url.searchParams.get("containerId") === db.serviceId) change(++reads);
            return real();
          };
          const window = () => {
            once("postgres.update", (_body, _url, real) => {
              counting = true;
              return real();
            });
            once("postgres.deploy", (_body, _url, real) => {
              counting = false;
              return real();
            });
          };
          window();
          yield* stack.deploy(declare({ serverId, image: "postgres:17.6-alpine" }));
          const last = reads;
          expect(last).toBeGreaterThan(0);

          // The last of them now shows the service on another volume.
          reads = 0;
          change = (read) => {
            if (read === last) mounts()[0].Source = "volume-with-the-data";
          };
          window();
          const count = fake.count("postgres.deploy");
          const error = yield* Effect.flip(
            stack.deploy(declare({ serverId, image: "postgres:17.7-alpine" })),
          );
          expect(error).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "mounts" });
          expect(fake.count("postgres.deploy")).toBe(count);
          expect(mounts()[0].Source).toBe("volume-with-the-data");

          delete fake.intercepts["docker.getConfig"];
          delete fake.intercepts["postgres.deploy"];
          mounts()[0].Source = db.dataVolume;
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider("counts a deploy only while the node still runs the server after it", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      yield* stack.deploy(declare());
      once("postgres.deploy", (_body, _url, real) => {
        const answer = real();
        server.nodes = ["node-other"];
        return answer;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(error).toMatchObject({ reason: "node-changed" });
      expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
      server.nodes = [NODE];
    }),
  );

  test.provider(
    "destroys on the server once its service is shown gone there, keeping the volume",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const db = yield* stack.deploy(declare());
        yield* stack.destroy();
        expect(fake.count("postgres.remove")).toBe(1);
        expect(fake.rows.size).toBe(0);
        expect(fake.services.has(db.appName)).toBe(false);
        expect(yield* recorded(stack)).toBeUndefined();
        expect(elsewhere()).toEqual([]);
      }),
  );

  test.provider("removes nothing once the node changed since the service was found", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      yield* stack.deploy(declare());
      once("docker.getConfig", (_body, _url, real) => {
        server.nodes = ["node-other"];
        return real();
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ reason: "node-changed" });
      expect(fake.count("postgres.remove")).toBe(0);
      expect(fake.rows.size).toBe(1);
      server.nodes = [NODE];
    }),
  );

  test.provider(
    "names the service when the server cannot be read right before the remove",
    (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        const db = yield* stack.deploy(declare());
        once("docker.getConfig", (_body, _url, real) => {
          const answer = real();
          server.up = false;
          return answer;
        });
        const count = fake.writes().length;
        const error = yield* destroyFailure(stack).pipe(Dokploy.Retry.none);
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseNodeUnverified",
          appName: db.appName,
          serverId: SERVER,
          nodeId: NODE,
          serviceId: db.serviceId,
          phase: "remove-not-sent",
          reason: "unread",
        });
        expect(writesSince(count)).toEqual([]);
        expect(fake.rows.has(db.postgresId)).toBe(true);
        server.up = true;
      }),
  );

  test.provider("tells a deploy sent from one whose node could not be read after it", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      yield* stack.deploy(declare());
      once("postgres.deploy", (_body, _url, real) => {
        const answer = real();
        server.nodes = ["node-other"];
        return answer;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ image: "postgres:17.6-alpine" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseNodeUnverified",
        serverId: SERVER,
        nodeId: NODE,
        phase: "deploy-sent",
        reason: "node-changed",
      });
      expect(error.message).toContain("was sent and verified");
      expect(error.message).not.toContain("Nothing was written");
      server.nodes = [NODE];
    }),
  );

  test.provider("records no row that moved to another server during the reconcile", (stack) =>
    Effect.gen(function* () {
      fresh();
      fake.addServer("srv-2");
      const db = yield* stack.deploy(declare());
      once("postgres.changePassword", (_body, _url, real) => {
        const answer = real();
        fake.rows.get(db.postgresId)!.serverId = "srv-2";
        return answer;
      });
      const error = yield* Effect.flip(
        stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotOnServer", live: "srv-2" });
      fake.rows.get(db.postgresId)!.serverId = SERVER;
    }),
  );

  /** A database made in the dashboard on {@link SERVER}, deployed. */
  const seedOnServer = () => {
    const row = pgRow({
      postgresId: "pgx",
      appName: "legacy-db-abc123",
      databasePassword: PASSWORD,
      serverId: SERVER,
    });
    fake.rows.set("pgx", row);
    fake.deploy(row);
    return row;
  };

  test.provider(
    "labels no adopted database moved to another environment since the first read",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const row = seedOnServer();
        once("docker.getConfig", (_body, _url, real) => {
          row.environmentId = "other-environment";
          return real();
        });
        const error = yield* Effect.flip(
          stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true))),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseNotInEnvironment",
          databaseId: "pgx",
        });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider(
    "records the verified node before the adoption label, so a retry needs it",
    (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        const row = seedOnServer();
        const declaration = () => declare({ postgresId: "pgx" }).pipe(adopt(true));
        once("postgres.update", (_body, _url, real) => {
          real();
          return refusal("postgres.update", 400, "Interrupted");
        });
        yield* Effect.flip(stack.deploy(declaration()));
        expect((yield* recorded(stack))?.attr).toMatchObject({ nodeId: NODE, claimed: false });
        // The server's address now reaches another, empty machine.
        server.nodes = ["node-replacement"];
        fake.services.clear();
        const count = fake.writes().length;
        const error = yield* Effect.flip(stack.deploy(declaration()));
        expect(error).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          reason: "node-changed",
        });
        expect(writesSince(count)).toEqual([]);
        expect(fake.count("postgres.deploy")).toBe(0);

        // Abandoning the claim needs the recorded node too.
        const destroyed = yield* destroyFailure(stack);
        expect(destroyed).toMatchObject({ reason: "node-changed" });
        expect(writesSince(count)).toEqual([]);
        expect(markerOf(row)).toBeDefined();

        server.nodes = [NODE];
        yield* stack.destroy();
        expect(writesSince(count)).toEqual(["postgres.update"]);
        expect(markerOf(row)).toBeUndefined();
        expect(yield* recorded(stack)).toBeUndefined();
      }),
  );

  test.provider("removes the label of an adopted database only on the recorded node", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      const row = seedOnServer();
      yield* stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true)));
      server.nodes = ["node-replacement"];
      const count = fake.writes().length;
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(writesSince(count)).toEqual([]);
      expect((yield* recorded(stack))?.attr).toMatchObject({ postgresId: "pgx" });
      server.nodes = [NODE];
      yield* stack.destroy();
      expect(writesSince(count)).toEqual(["postgres.update"]);
      expect(markerOf(row)).toBeUndefined();
    }),
  );

  test.provider("labels no adopted database once the node changed since the first read", (stack) =>
    Effect.gen(function* () {
      const server = fresh();
      seedOnServer();
      once("docker.getConfig", (_body, _url, real) => {
        server.nodes = ["node-other"];
        return real();
      });
      const error = yield* Effect.flip(
        stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true))),
      );
      expect(error).toMatchObject({ reason: "node-changed" });
      expect(fake.writes()).toEqual([]);
      server.nodes = [NODE];
    }),
  );

  test.provider(
    "keeps the label of an adopted database that runs on another server since",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        fake.addServer("srv-2");
        seedOnServer();
        yield* stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true)));
        fake.rows.get("pgx")!.serverId = "srv-2";
        const count = fake.writes().length;
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotOnServer", live: "srv-2" });
        expect(writesSince(count)).toEqual([]);
        fake.rows.get("pgx")!.serverId = SERVER;
      }),
  );

  test.provider(
    "reports the port an adopted service publishes, not the one its row stores",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const row = seedOnServer();
        row.externalPort = 33082;
        const db = yield* stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true)));
        expect(db.externalPort).toBeNull();
        expect(fake.services.get(row.appName)!.inspect.Spec.EndpointSpec.Ports).toHaveLength(0);
        yield* stack.destroy();
      }),
  );

  // Dokploy answers a dashboard change once the service is updated, while
  // a task of the version before may still publish the old port.
  test.provider("adopts nothing while the service still rolls out", (stack) =>
    Effect.gen(function* () {
      for (const serverId of [SERVER, undefined]) {
        fresh();
        const row = pgRow({
          postgresId: "pgx",
          appName: "lagging-db",
          databasePassword: PASSWORD,
          serverId: serverId ?? null,
          externalPort: 33082,
        });
        fake.rows.set("pgx", row);
        fake.deploy(row);
        row.externalPort = null;
        fake.deploy(row);
        const updating = fake.services.get(row.appName)!;
        updating.inspect.UpdateStatus = { State: "updating" };
        updating.tasks[0]!.state = "stopping";
        updating.tasks[1]!.state = "preparing";
        const spec = declare({ postgresId: "pgx", serverId, externalPort: null }).pipe(adopt(true));
        const error = yield* Effect.flip(stack.deploy(spec));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseServiceRollingOut",
          databaseId: "pgx",
          appName: "lagging-db",
          ...(serverId === undefined ? {} : { serverId }),
        });
        expect(error.message).toContain("Run again once the service settles");
        expect(fake.writes()).toEqual([]);
        expect(markerOf(row)).toBeUndefined();
        // Settled, it is adopted with the port the spec publishes.
        updating.inspect.UpdateStatus = { State: "completed" };
        updating.tasks[0]!.state = "shutdown";
        updating.tasks[1]!.state = "running";
        const db = yield* stack.deploy(spec);
        expect(db.externalPort).toBeNull();
        expect(db.rollout).toMatchObject({ externalPort: null });
        yield* stack.destroy();
      }
    }),
  );

  test.provider("adopts a database on the server it is declared on", (stack) =>
    Effect.gen(function* () {
      fresh();
      seedOnServer();
      const db = yield* stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true)));
      expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
      expect(elsewhere()).toEqual([]);
      const count = fake.writes().length;
      yield* stack.destroy();
      // Only the label goes.
      expect(writesSince(count)).toEqual(["postgres.update"]);
      expect(fake.rows.has("pgx")).toBe(true);
    }),
  );
});

// Hooks called directly, for drift repair, which hands reconcile no output,
// and for the minute-long wait of a destroy.

const hooks = providerOf<Postgres>("Dokploy.Postgres");

const attributes = (change: Partial<PostgresAttributes> = {}): PostgresAttributes => ({
  postgresId: "pg1",
  appName: "db-x1y2z3",
  name: "db",
  description: null,
  environmentId: "e1",
  projectId: "p1",
  serverId: SERVER,
  nodeId: NODE,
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

/** The engine's state row of `Res` recording `attr`, as drift repair leaves it. */
const settled = (attr: PostgresAttributes) => ({
  Res: {
    status: "created",
    fqn: "Res",
    logicalId: "Res",
    instanceId: "instance",
    namespace: undefined,
    resourceType: "Dokploy.Postgres",
    props: props(),
    attr,
    providerVersion: 0,
    bindings: [],
    downstream: [],
  },
});

const reconcile = (rows: Record<string, unknown>) =>
  Effect.flatMap(hooks, (provider) =>
    provider.reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      news: props(),
      olds: props(),
      output: undefined,
      session: noteTaker().session,
      bindings: [],
    } as never),
  ).pipe(provide(fake, rows));

const destroy = (output: PostgresAttributes) =>
  Effect.flatMap(hooks, (provider) =>
    provider.delete({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      output,
      session: noteTaker().session,
      bindings: [],
    } as never),
  ).pipe(provide(fake));

describe("Postgres on a remote server, reconcile", () => {
  it.effect("adopts nothing when state cannot record the node first", () =>
    Effect.gen(function* () {
      fresh();
      const row = pgRow({
        postgresId: "pgx",
        appName: "legacy-db-abc123",
        databasePassword: PASSWORD,
        serverId: SERVER,
      });
      fake.rows.set("pgx", row);
      fake.deploy(row);
      const candidate = attributes({
        postgresId: "pgx",
        appName: "legacy-db-abc123",
        host: "legacy-db-abc123",
        dataVolume: "legacy-db-abc123-data",
        nodeId: undefined,
        markerValue: undefined,
        adopted: true,
        claimed: false,
      });
      // Drift repair's row is not in flight, so no checkpoint can be written.
      const error = yield* Effect.flip(
        Effect.flatMap(hooks, (provider) =>
          provider.reconcile({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            news: props({ postgresId: "pgx" }),
            olds: props({ postgresId: "pgx" }),
            output: candidate,
            session: noteTaker().session,
            bindings: [],
          } as never),
        ).pipe(provide(fake, settled(candidate))),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseRepairNeedsDeploy",
        action: "adopt",
        serverId: SERVER,
        databaseId: "pgx",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect("refuses a changed serverId before anything is read or written", () =>
    Effect.gen(function* () {
      fresh();
      fake.addServer("srv-2");
      for (const serverId of ["srv-2", undefined]) {
        const error = yield* Effect.flip(
          Effect.flatMap(hooks, (provider) =>
            provider.reconcile({
              id: "Res",
              fqn: "Res",
              instanceId: "instance",
              news: props({ serverId }),
              olds: props(),
              output: attributes(),
              session: noteTaker().session,
              bindings: [],
            } as never),
          ).pipe(provide(fake, settled(attributes()))),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseReplacementRefused",
          reason: "server",
        });
      }
      expect(fake.writes()).toEqual([]);
    }),
  );
});

describe("Postgres on a remote server, read", () => {
  const read = (output: PostgresAttributes) =>
    Effect.flatMap(hooks, (provider) =>
      provider.read!({
        id: "Res",
        fqn: "Res",
        instanceId: "instance",
        olds: props(),
        output,
      } as never),
    ).pipe(provide(fake), Dokploy.Retry.none);

  test.provider(
    "reports the port the service publishes, and none when the service cannot be read",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId, externalPort: 33082 }));
          expect(((yield* read(db)) as PostgresAttributes).externalPort).toBe(33082);
          // A save of the port cut short: stored, but not published.
          const row = fake.rows.get(db.postgresId)!;
          row.externalPort = null;
          fake.deploy(row);
          row.externalPort = 33082;
          expect(((yield* read(db)) as PostgresAttributes).externalPort).toBeNull();
          fake.intercepts["docker.getConfig"] = () => ({
            status: 500,
            body: { message: "docker unavailable", code: "INTERNAL_SERVER_ERROR" },
          });
          expect(yield* Effect.flip(read(db))).toMatchObject({
            _tag: "Dokploy.DatabasePortUnknown",
            appName: db.appName,
            ...(serverId === undefined ? {} : { serverId }),
          });
          delete fake.intercepts["docker.getConfig"];
          fake.deploy(row);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "reports no service id for a service shown absent",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId }));
          expect(db.serviceId).toBeDefined();
          fake.services.delete(db.appName);
          const live = (yield* read(db)) as PostgresAttributes;
          expect(live.serviceId).toBeUndefined();
          expect(live.externalPort).toBeNull();
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  // Dokploy answers once the service is updated, not once its tasks are.
  test.provider(
    "keeps the last verified port while the service still rolls out a dashboard change",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId, externalPort: 33082 }));
          const row = fake.rows.get(db.postgresId)!;
          row.externalPort = null;
          fake.deploy(row);
          fake.startLater(db.appName);
          expect(((yield* read(db)) as PostgresAttributes).externalPort).toBe(33082);
          // Settled, the spec shows what runs.
          fake.deploy(row);
          expect(((yield* read(db)) as PostgresAttributes).externalPort).toBeNull();
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  // Docker gives a service made again a new id.
  test.provider(
    "reports the id of the service a deploy made again after its answer was lost",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const spec = declare({ serverId });
          const db = yield* stack.deploy(spec);
          fake.services.delete(db.appName);
          once("postgres.deploy", appliedThenLost);
          const failed = yield* Effect.flip(timed(stack.deploy(spec)));
          expect(failed._tag).toBe("Dokploy.DatabaseDeployAmbiguous");
          const made = fake.services.get(db.appName)!.inspect.ID;
          expect(made).not.toBe(db.serviceId);
          const saved = (yield* recorded(stack))!.attr as unknown as PostgresAttributes;
          expect(saved.serviceId).toBe(db.serviceId);
          expect(saved.rolloutPending).toBe(true);
          const live = (yield* read(saved)) as PostgresAttributes;
          expect(live.serviceId).toBe(made);
          expect(live.rolloutPending).toBe(true);
          yield* stack.deploy(spec);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  it.effect("refuses to read a database transferred to another server as the recorded one", () =>
    Effect.gen(function* () {
      fresh();
      fake.addServer("srv-2");
      const output = attributes();
      fake.rows.set(
        "pg1",
        pgRow({
          postgresId: "pg1",
          appName: output.appName,
          databasePassword: PASSWORD,
          serverId: "srv-2",
        }),
      );
      const error = yield* Effect.flip(
        Effect.flatMap(hooks, (provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: props(),
            output,
          } as never),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseNotOnServer",
        serverId: SERVER,
        live: "srv-2",
      });
    }),
  );
});

describe("Postgres on a remote server, nuke", () => {
  const nukeEnabled = Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
  );
  /** The database of {@link attributes} on {@link SERVER}, created by a stack and deployed. */
  const seed = () => {
    const server = fresh();
    const output = attributes();
    const row = pgRow({
      postgresId: output.postgresId,
      appName: output.appName,
      databasePassword: PASSWORD,
      serverId: SERVER,
      labelsSwarm: { "run.alchemy.owner": output.markerValue! },
    });
    fake.rows.set(output.postgresId, row);
    fake.deploy(row);
    return { server, output };
  };
  const forceDelete = (output: PostgresAttributes) =>
    Effect.flatMap(hooks, (provider) =>
      provider.delete({
        id: "Res",
        fqn: "Res",
        instanceId: "",
        output,
        session: noteTaker().session,
        bindings: [],
        force: true,
      } as never),
    ).pipe(provide(fake));

  it.effect("lists a database on a server, then leaves it, also once the node changed", () =>
    Effect.gen(function* () {
      const { server, output } = seed();
      const listed = yield* Effect.flatMap(hooks, (provider) => provider.list!()).pipe(
        nukeEnabled,
        provide(fake),
      );
      expect(listed).toHaveLength(1);
      expect(listed[0]!.nodeId).toBeUndefined();
      for (const nodes of [[NODE], ["node-replacement"]]) {
        server.nodes = nodes;
        const error = yield* Effect.flip(forceDelete(listed[0]!));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseNukeRefused",
          databaseId: output.postgresId,
          appName: output.appName,
          serverId: SERVER,
          reason: "node-unrecorded",
        });
        expect(error.message).toContain(output.appName);
      }
      expect(fake.writes()).toEqual([]);
      expect(fake.rows.size).toBe(1);
      expect(fake.services.has(output.appName)).toBe(true);
    }),
  );

  it.effect("leaves a database on a server that moved to another environment since the list", () =>
    Effect.gen(function* () {
      const { output } = seed();
      const listed = yield* Effect.flatMap(hooks, (provider) => provider.list!()).pipe(
        nukeEnabled,
        provide(fake),
      );
      fake.rows.get(output.postgresId)!.environmentId = "e2";
      expect(yield* Effect.flip(forceDelete(listed[0]!))).toMatchObject({
        _tag: "Dokploy.DatabaseNukeRefused",
        databaseId: output.postgresId,
        serverId: SERVER,
        reason: "node-unrecorded",
      });
      expect(fake.rows.has(output.postgresId)).toBe(true);
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect(
    "leaves a database listed on the Dokploy server that moved to a server and environment since",
    () =>
      Effect.gen(function* () {
        const { output } = seed();
        const row = fake.rows.get(output.postgresId)!;
        row.serverId = null;
        const listed = yield* Effect.flatMap(hooks, (provider) => provider.list!()).pipe(
          nukeEnabled,
          provide(fake),
        );
        expect(listed[0]!.serverId).toBeUndefined();
        row.serverId = SERVER;
        row.environmentId = "e2";
        expect(yield* Effect.flip(forceDelete(listed[0]!))).toMatchObject({
          _tag: "Dokploy.DatabaseNukeRefused",
          serverId: SERVER,
        });
        expect(fake.rows.has(output.postgresId)).toBe(true);
        expect(fake.writes()).toEqual([]);
      }),
  );

  it.effect("holds back the environment and project of a database it left", () =>
    Effect.gen(function* () {
      const { output } = seed();
      const nuke = yield* Effect.map(hooks, (provider: any) => provider.nuke).pipe(provide(fake));
      const parents: Array<string> = [];
      const target = (providerId: string, provider: object) => ({
        key: providerId,
        providerId,
        displayName: providerId,
        attributes: output as never,
        provider: provider as never,
      });
      const result = yield* Nuke.destroy({
        targets: [
          target("Dokploy.Postgres", {
            nuke,
            delete: (input: { readonly output: PostgresAttributes }) => forceDelete(input.output),
          }),
          ...["Dokploy.Environment", "Dokploy.Project"].map((type) =>
            target(type, { delete: () => Effect.sync(() => void parents.push(type)) }),
          ),
        ],
        context: Context.empty() as Context.Context<never>,
        strategy: { type: "coordinated" },
      });
      expect(result.failed.map(({ resource }) => resource.providerId)).toEqual([
        "Dokploy.Postgres",
      ]);
      expect(result.held).toHaveLength(2);
      expect(parents).toEqual([]);
      expect(fake.rows.size).toBe(1);
    }),
  );
});

describe("Postgres on a remote server, drift repair by the engine", () => {
  /** The engine's drift repair of `stack`, with the providers its deploys use. */
  const repair = (stack: ScratchStack) =>
    Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(
        Layer.effect(Providers, Provider.collection([Postgres as never])).pipe(
          Layer.provide(PostgresProvider() as never),
          Layer.provideMerge(Target.layer),
          Layer.provideMerge(fake.layer),
        ) as never,
      ),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    ) as Effect.Effect<unknown, any>;

  test.provider(
    "reports the TCP port Docker publishes, and refuses to report a declared close while one is",
    (stack) =>
      Effect.gen(function* () {
        for (const externalPort of [null, undefined]) {
          fresh();
          const spec = declare({ serverId: undefined, externalPort });
          const db = yield* stack.deploy(spec);
          const ports = fake.services.get(db.appName)!.inspect.Spec.EndpointSpec.Ports;
          ports.push({
            Protocol: "tcp",
            TargetPort: 5432,
            PublishedPort: 33082,
            PublishMode: "host",
          });
          expect((yield* stack.plan(spec)).resources.Db?.action).toBe("update");
          const count = fake.writes().length;
          if (externalPort === null) {
            const closed = {
              _tag: "Dokploy.DatabasePortStillPublished",
              appName: db.appName,
              port: 33082,
            };
            const error = yield* Effect.flip(repair(stack));
            expect(error.cause).toMatchObject(closed);
            expect(yield* Effect.flip(stack.deploy(spec))).toMatchObject(closed);
            expect((yield* recorded(stack))?.attr.externalPort).toBeNull();
          } else {
            // Left out, the port is refreshed from the service, with no rollout.
            expect((yield* stack.deploy(spec)).externalPort).toBe(33082);
            expect((yield* stack.plan(spec)).resources.Db?.action).toBe("noop");
            yield* repair(stack);
            expect((yield* recorded(stack))?.attr.externalPort).toBe(33082);
          }
          expect(writesSince(count)).toEqual([]);
          expect(ports[0].PublishedPort).toBe(33082);
          expect(fake.count("postgres.deploy")).toBe(1);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "records the last verified port while the service rolls out another, with no rollout",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const spec = declare({ serverId });
          const db = yield* stack.deploy(spec);
          const service = fake.services.get(db.appName)!.inspect;
          service.Spec.EndpointSpec.Ports.push({
            Protocol: "tcp",
            TargetPort: 5432,
            PublishedPort: 33082,
            PublishMode: "host",
          });
          service.UpdateStatus = { State: "updating" };
          const count = fake.writes().length;
          expect((yield* stack.deploy(spec)).externalPort).toBeNull();
          yield* repair(stack);
          expect((yield* recorded(stack))?.attr.externalPort).toBeNull();
          // Settled, the port is refreshed from the service.
          service.UpdateStatus = { State: "completed" };
          expect((yield* stack.deploy(spec)).externalPort).toBe(33082);
          expect(writesSince(count)).toEqual([]);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "deploys the row of a database whose service is gone again, on the same volume",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const spec = declare({ serverId });
          const db = yield* stack.deploy(spec);
          fake.services.delete(db.appName);
          expect((yield* stack.plan(spec)).resources.Db?.action).toBe("update");
          const again = yield* stack.deploy(spec);
          expect(again.postgresId).toBe(db.postgresId);
          expect(again.dataVolume).toBe(db.dataVolume);
          expect(fake.count("postgres.deploy")).toBe(2);
          expect(fake.services.has(db.appName)).toBe(true);
          // Drift repair deploys it again too, and records the service it made.
          fake.services.delete(db.appName);
          yield* repair(stack);
          expect(fake.count("postgres.deploy")).toBe(3);
          expect((yield* recorded(stack))?.attr.serviceId).toBe(
            fake.services.get(db.appName)!.inspect.ID,
          );
          expect(fake.rows.size).toBe(1);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "names the kept service and volume of a database declared by id whose row is gone",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const row = pgRow({
          postgresId: "pgx",
          appName: "legacy-db-abc123",
          databasePassword: PASSWORD,
          serverId: SERVER,
        });
        fake.rows.set("pgx", row);
        fake.deploy(row);
        const db = yield* stack.deploy(declare({ postgresId: "pgx" }).pipe(adopt(true)));
        fake.rows.delete(db.postgresId);
        const count = fake.writes().length;
        const error = yield* Effect.flip(repair(stack));
        expect(error.cause).toMatchObject({
          _tag: "Dokploy.DatabaseRepairNeedsDeploy",
          action: "create",
          databaseId: "pgx",
          appName: "legacy-db-abc123",
          dataVolume: db.dataVolume,
          serverId: SERVER,
          byId: { adopted: true },
        });
        expect(error.cause.message).toContain(db.dataVolume);
        expect(error.cause.message).toContain("ordinary deploy will not create it again");
        expect(writesSince(count)).toEqual([]);
        yield* stack.destroy();
      }),
  );

  // Dokploy deletes the row even when it could not remove the service
  // (probe G4), and drift repair hands reconcile no output.
  test.provider(
    "creates nothing for a database whose row is gone, and a deploy checks the old service",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId }));
          fake.rows.delete(db.postgresId);
          fake.state.suffix = "b5c6d7";
          const count = fake.writes().length;
          const error = yield* Effect.flip(repair(stack));
          expect(error._tag).toBe("DriftResourceError");
          expect(error.cause).toMatchObject({
            _tag: "Dokploy.DatabaseRepairNeedsDeploy",
            action: "create",
            databaseId: db.postgresId,
            appName: db.appName,
            dataVolume: db.dataVolume,
            ...(serverId === undefined ? {} : { serverId }),
          });
          expect(error.cause.message).toContain(db.dataVolume);
          expect(writesSince(count)).toEqual([]);
          expect(fake.services.size).toBe(1);
          expect((yield* recorded(stack))?.attr.dataVolume).toBe(db.dataVolume);
          // An ordinary deploy still refuses while the old service runs.
          expect(yield* Effect.flip(stack.plan(declare({ serverId })))).toMatchObject({
            _tag: "Dokploy.DatabaseServiceRemains",
            appName: db.appName,
          });
          fake.services.delete(db.appName);
          const made = yield* stack.deploy(declare({ serverId }));
          expect(made.dataVolume).not.toBe(db.dataVolume);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "refuses to repair a port stored but not published, and reports no change",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId, externalPort: 33082 }));
          const row = fake.rows.get(db.postgresId)!;
          row.externalPort = null;
          fake.deploy(row);
          row.externalPort = 33082;
          const count = fake.writes().length;
          const error = yield* Effect.flip(repair(stack));
          expect(error._tag).toBe("DriftResourceError");
          expect(error.cause).toMatchObject({
            _tag: "Dokploy.DatabasePortUnpublished",
            port: 33082,
          });
          expect(writesSince(count)).toEqual([]);
          expect(fake.services.get(db.appName)!.inspect.Spec.EndpointSpec.Ports).toHaveLength(0);
          fake.deploy(row);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "plans an update for an image the dashboard changed, which a deploy repairs",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const db = yield* stack.deploy(declare({ serverId }));
          const row = fake.rows.get(db.postgresId)!;
          row.dockerImage = "postgres:17.4-alpine";
          fake.deploy(row);
          const error = yield* Effect.flip(repair(stack));
          expect(error.cause).toMatchObject({ _tag: "Dokploy.DatabaseRepairNeedsDeploy" });
          expect((yield* stack.plan(declare({ serverId }))).resources.Db?.action).toBe("update");
          const deployed = yield* stack.deploy(declare({ serverId }));
          expect(deployed.image).toBe(db.image);
          expect(row.dockerImage).toBe(db.image);
          expect(
            fake.services.get(db.appName)!.inspect.Spec.TaskTemplate.ContainerSpec.Image,
          ).toContain(db.image);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  // Dokploy stores the port before it deploys it (`routers/postgres.ts:210-215`,
  // v0.31.4), and drift repair cannot record first that a deploy is due.
  test.provider(
    "repairs no port the dashboard closed, and a deploy publishes it again",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const published = declare({ serverId, externalPort: 33082 });
          const db = yield* stack.deploy(published);
          const row = fake.rows.get(db.postgresId)!;
          const ports = () => fake.services.get(db.appName)!.inspect.Spec.EndpointSpec.Ports;
          // The dashboard closed the port, in the row and the service.
          row.externalPort = null;
          fake.deploy(row);
          expect(ports()).toHaveLength(0);
          const count = fake.writes().length;
          const error = yield* Effect.flip(repair(stack));
          expect(error._tag).toBe("DriftResourceError");
          expect(error.cause).toMatchObject({
            _tag: "Dokploy.DatabaseRepairNeedsDeploy",
            action: "repair",
            databaseId: db.postgresId,
            ...(serverId === undefined ? {} : { serverId }),
          });
          expect(writesSince(count)).toEqual([]);
          expect(row.externalPort).toBeNull();

          expect((yield* stack.plan(published)).resources.Db?.action).toBe("update");
          const deployed = yield* stack.deploy(published);
          expect(deployed.externalPort).toBe(33082);
          expect(ports()).toEqual([expect.objectContaining({ PublishedPort: 33082 })]);
          yield* stack.destroy();
        }
      }),
    30_000,
  );

  test.provider(
    "reports no port published that the service does not publish",
    (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const published = declare({ serverId, externalPort: 33082 });
          const db = yield* stack.deploy(published);
          // A save of the port cut short after Dokploy stored it.
          const row = fake.rows.get(db.postgresId)!;
          row.externalPort = null;
          fake.deploy(row);
          row.externalPort = 33082;
          expect((yield* stack.plan(published)).resources.Db?.action).toBe("update");
          const count = fake.writes().length;
          expect(yield* Effect.flip(stack.deploy(published))).toMatchObject({
            _tag: "Dokploy.DatabasePortUnpublished",
            port: 33082,
          });
          expect(writesSince(count)).toEqual([]);
          fake.deploy(row);
          yield* stack.destroy();
        }
      }),
    30_000,
  );
});

describe("Postgres on a remote server, drift repair", () => {
  it.effect("creates nothing once the server reports another node than state records", () =>
    Effect.gen(function* () {
      const server = fresh();
      server.nodes = ["node-other"];
      const error = yield* Effect.flip(reconcile(settled(attributes())));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseNodeChanged",
        databaseId: "pg1",
        serverId: SERVER,
        recordedNodeId: NODE,
        nodeId: "node-other",
      });
      expect(error.message).toContain("ordinary deploy");
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect("creates nothing on the same node, where state cannot record the create first", () =>
    Effect.gen(function* () {
      for (const rows of [settled(attributes()), {}]) {
        fresh();
        const error = yield* Effect.flip(reconcile(rows));
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseRepairNeedsDeploy",
          serverId: SERVER,
        });
        expect(fake.writes()).toEqual([]);
      }
    }),
  );
});

describe("Postgres on a remote server, destroy", () => {
  /** `output`'s row on the server, deployed, and a remove that cuts SSH first, as G4 saw. */
  const seeded = (output: PostgresAttributes) => {
    const server = fresh();
    const row = pgRow({
      postgresId: "pg1",
      appName: output.appName,
      databasePassword: PASSWORD,
      serverId: SERVER,
      labelsSwarm: { "run.alchemy.owner": output.markerValue! },
    });
    fake.rows.set("pg1", row);
    fake.deploy(row);
    once("postgres.remove", (_body, _url, real) => {
      server.up = false;
      return real();
    });
    return { server, row };
  };

  it.effect("keeps state until the service is shown gone from the recorded node", () =>
    Effect.gen(function* () {
      const output = attributes();
      const { server, row } = seeded(output);
      const fiber = yield* destroy(output).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("61 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseServiceRemovalUnconfirmed",
        databaseId: "pg1",
        appName: output.appName,
        serverId: SERVER,
        nodeId: NODE,
      });
      expect(error.message).toContain(`keep the data volume ${output.appName}-data`);
      expect(fake.rows.size).toBe(0);
      expect(fake.services.has(row.appName)).toBe(true);

      // With SSH back, the service Dokploy could not remove still runs, so
      // the next destroy fails again, sending nothing.
      server.up = true;
      const count = fake.writes().length;
      const again = yield* destroy(output).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("61 seconds");
      expect(yield* Fiber.join(again)).toMatchObject({
        _tag: "Dokploy.DatabaseServiceRemovalUnconfirmed",
        nodeId: NODE,
      });
      expect(writesSince(count)).toEqual([]);

      // Removed by hand, it is shown gone, and state lets it go.
      fake.services.delete(row.appName);
      yield* destroy(output);
      expect(writesSince(count)).toEqual([]);
    }),
  );

  it.effect("keeps the label of an unfinished adoption that runs on another server since", () =>
    Effect.gen(function* () {
      const output = attributes({ postgresId: "pgx", adopted: true, claimed: false });
      fresh();
      fake.addServer("srv-2");
      const label = workloadMarker(
        { stack: "test-stack", stage: "test", logicalId: "Res" },
        "adopted",
        "pgx",
      );
      fake.rows.set(
        "pgx",
        pgRow({
          postgresId: "pgx",
          appName: output.appName,
          databasePassword: PASSWORD,
          serverId: "srv-2",
          labelsSwarm: { "run.alchemy.owner": label },
        }),
      );
      const error = yield* Effect.flip(destroy(output));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotOnServer", live: "srv-2" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect("names a service on the server with the name that is not the database's", () =>
    Effect.gen(function* () {
      const output = attributes();
      const { server, row } = seeded(output);
      server.up = true;
      fake.intercepts["postgres.remove"] = (_body, _url, real) => {
        delete fake.intercepts["postgres.remove"];
        const answer = real();
        // Dokploy left the service, and something relabelled it.
        fake.deploy({ ...row, postgresId: "other" } as never);
        return answer;
      };
      const error = yield* Effect.flip(destroy(output));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseServiceRemovalUnconfirmed",
        foreignServiceId: expect.any(String),
      });
      expect(error.message).toContain("does not carry the database's id");
    }),
  );
});
