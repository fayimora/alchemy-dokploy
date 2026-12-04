import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { ConfigProvider, Effect, Layer } from "effect";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import { Server, ServerProvider, type ServerProps } from "../src/Server.ts";
import { SshKey, SshKeyProvider } from "../src/SshKey.ts";
import {
  bareHost,
  fakeServer,
  lost,
  node,
  readyHost,
  SERVER_CANARY,
  type Intercept,
} from "./fakeServer.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";

// The Server provider driven by the Alchemy engine, against a fake Dokploy
// that keeps servers and SSH keys in memory and answers Dokploy's host
// check and Swarm nodes from a host a test sets up.

const fake = fakeServer();

const layer = () =>
  Layer.effect(Providers, Provider.collection([SshKey, Server])).pipe(
    Layer.provide(Layer.mergeAll(SshKeyProvider(), ServerProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const ADDRESS = "192.0.2.10";

/** A fresh instance with SSH key `key1` and a set-up host at {@link ADDRESS}. */
const reset = () => {
  fake.reset();
  fake.addKey("key1");
  fake.hosts.set(ADDRESS, readyHost());
};

const declare = (props: Partial<ServerProps> = {}) =>
  Server("Edge", { name: "alchemy-test-edge", ipAddress: ADDRESS, sshKeyId: "key1", ...props });

const markerOf = (stack: ScratchStack, serverId = "server1") =>
  workloadMarker({ stack: stack.name, stage: stack.stage, logicalId: "Edge" }, "created", serverId);

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.serverIntercepts[procedure] = (body, url, real) => {
    delete fake.serverIntercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The state row of `Edge`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Edge" })) as unknown as
      | { readonly status: string; readonly attr: any }
      | undefined;
  });

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

describe("Server create, update and destroy", () => {
  test.provider("registers with a token, verifies the host, then writes the marker", (stack) =>
    Effect.gen(function* () {
      reset();
      const server = yield* stack.deploy(declare());
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      const [create] = fake.bodies("server.create");
      expect(create).toEqual({
        name: "alchemy-test-edge",
        description: expect.stringMatching(TOKEN),
        ipAddress: ADDRESS,
        port: 22,
        username: "root",
        sshKeyId: "key1",
        serverType: "deploy",
        enableDockerCleanup: false,
      });
      // The marker write sends every field back, the cleanup flag as Dokploy holds it.
      expect(fake.bodies("server.update")).toEqual([
        { ...create, serverId: "server1", description: markerOf(stack) },
      ]);
      expect(server).toEqual({
        serverId: "server1",
        name: "alchemy-test-edge",
        ipAddress: ADDRESS,
        port: 22,
        username: "root",
        sshKeyId: "key1",
        nodeId: "node-1",
        dockerCleanup: false,
        target: stamp,
        markerValue: markerOf(stack),
        attempt: create.description.split("/").at(-1),
      });
      const row = yield* recorded(stack);
      for (const text of [JSON.stringify(server), JSON.stringify(row)]) {
        expect(text).not.toContain(SERVER_CANARY);
      }
      expect(fake.servers.get("server1")).toMatchObject({
        description: markerOf(stack),
        enableDockerCleanup: false,
      });
    }),
  );

  test.provider("sends nothing on a second deploy, and destroy forgets the row", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const sent = fake.sent.length;
      yield* stack.deploy(declare());
      // Reads of the row only: no write, no host check.
      const calls = fake.sent.slice(sent).map((call) => call.procedure);
      expect(new Set(calls.filter((procedure) => /^(server|cluster)\./.test(procedure)))).toEqual(
        new Set(["server.all"]),
      );
      yield* stack.destroy();
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect([...fake.servers.keys()]).toEqual(["server1"]);
    }),
  );

  test.provider("turns nightly cleanup on only when declared", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ dockerCleanup: true }));
      expect(fake.bodies("server.create")[0]).toMatchObject({ enableDockerCleanup: true });
      expect(fake.servers.get("server1")).toMatchObject({ enableDockerCleanup: true });
    }),
  );

  for (const live of [false, true]) {
    test.provider(
      `renames in place and keeps the cleanup flag ${live ? "on" : "off"} as Dokploy holds it`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          yield* stack.deploy(declare());
          fake.servers.get("server1")!.enableDockerCleanup = live;
          const renamed = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
          expect(renamed).toMatchObject({
            serverId: "server1",
            name: "alchemy-test-renamed",
            dockerCleanup: false,
          });
          expect(fake.bodies("server.update").at(-1)).toMatchObject({
            name: "alchemy-test-renamed",
            enableDockerCleanup: live,
          });
          expect(fake.servers.get("server1")).toMatchObject({
            name: "alchemy-test-renamed",
            enableDockerCleanup: live,
          });
        }),
    );
  }

  for (const [field, value] of [
    ["ipAddress", "192.0.2.11"],
    ["port", 2222],
    ["username", "deploy"],
    ["sshKeyId", "key2"],
    ["dockerCleanup", true],
  ] as const) {
    test.provider(`refuses a changed ${field} and writes nothing`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addKey("key2");
        yield* stack.deploy(declare());
        const error = yield* Effect.flip(stack.deploy(declare({ [field]: value })));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerChangeRefused",
          serverId: "server1",
          fields: [field],
        });
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
        expect(fake.servers.get("server1")).toMatchObject({ ipAddress: ADDRESS, port: 22 });
      }),
    );
  }

  test.provider("refuses a row whose address was changed outside the stack", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.servers.get("server1")!.ipAddress = "198.51.100.7";
      fake.hosts.set("198.51.100.7", readyHost());
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerRegistrationChanged",
        fields: ["ipAddress"],
      });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
    }),
  );

  test.provider("refuses an inactive server and writes nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.servers.get("server1")!.serverStatus = "inactive";
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerUnusable", reason: "inactive" });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
    }),
  );

  test.provider("writes nothing to a server whose description is not this resource's", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.servers.get("server1")!.description = "theirs";
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerOwnershipChanged", serverId: "server1" });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
    }),
  );

  test.provider("claims the row of a create whose answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", appliedThenLost);
      const server = yield* stack.deploy(declare());
      expect(server.serverId).toBe("server1");
      expect(fake.count("server.create")).toBe(1);
      expect([...fake.servers.keys()]).toEqual(["server1"]);
    }),
  );

  test.provider("finds a row that a lost create made late, without a second create", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", () => lost);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerCreateUnconfirmed" });
      const { attempt } = (yield* recorded(stack))!.attr;
      expect(attempt).toEqual(expect.any(String));
      fake.addServer("late", { description: `alchemy-create-attempt/v1/${attempt}` });
      const server = yield* stack.deploy(declare());
      expect(server.serverId).toBe("late");
      expect(fake.count("server.create")).toBe(1);
      expect([...fake.servers.keys()]).toEqual(["late"]);
      expect(fake.servers.get("late")).toMatchObject({ description: markerOf(stack, "late") });
    }),
  );

  test.provider("refuses two rows holding its token, and claims neither", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const { attempt } = (yield* recorded(stack))!.attr;
      const description = `alchemy-create-attempt/v1/${attempt}`;
      fake.addServer("a", { description });
      fake.addServer("b", { description });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerOwnershipAmbiguous" });
      expect(fake.serverWrites()).toEqual(["server.create"]);
    }),
  );
});

describe("Server verification", () => {
  test.provider(
    "names what a bare host lacks, keeps the registration, and checks it again",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, bareHost());
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerNotVerified",
          serverId: "server1",
          reason: "requirements",
          missing: ["docker", "swarm", "network", "directory", "traefik"],
          registration: "kept",
        });
        expect(error.message).toContain("Docker, an active Docker Swarm");
        // Dokploy reaches the host, and its removal would remove services from it.
        expect(fake.serverWrites()).toEqual(["server.create"]);
        expect(fake.count("cluster.getNodes")).toBe(0);
        // Set up, the host passes on the same row.
        fake.hosts.set(ADDRESS, readyHost());
        const server = yield* stack.deploy(declare());
        expect(server.serverId).toBe("server1");
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      }),
  );

  test.provider("checks again a kept registration that was removed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      yield* Effect.flip(stack.deploy(declare()));
      fake.servers.delete("server1");
      fake.hosts.set(ADDRESS, readyHost());
      const server = yield* stack.deploy(declare());
      expect(server.serverId).toBe("server2");
      const [first, second] = fake.bodies("server.create");
      expect(second.description).toBe(first.description);
    }),
  );

  for (const reason of ["connection", "authentication"] as const) {
    test.provider(`fails on SSH ${reason} and removes the registration`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, { ...readyHost(), ssh: reason });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerNotVerified",
          reason,
          missing: [],
          registration: "removed",
        });
        expect(error.message).not.toContain("ENOTFOUND");
        expect(fake.serverWrites()).toEqual(["server.create", "server.remove"]);
        expect(fake.servers.size).toBe(0);
        // Reachable again, the host passes under the same token.
        fake.hosts.set(ADDRESS, readyHost());
        const server = yield* stack.deploy(declare());
        expect(server.serverId).toBe("server2");
        const [first, second] = fake.bodies("server.create");
        expect(second.description).toBe(first.description);
      }),
    );
  }

  for (const [title, nodes] of [
    ["no node", []],
    [
      "two nodes",
      [node("node-1"), node("node-2", { Spec: { Role: "worker", Availability: "active" } })],
    ],
    ["a worker", [node("node-1", { Spec: { Role: "worker", Availability: "active" } })]],
    ["a drained manager", [node("node-1", { Spec: { Role: "manager", Availability: "drain" } })]],
    ["a manager that is down", [node("node-1", { Status: { State: "down" } })]],
  ] as const) {
    test.provider(`refuses a Swarm of ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, { ...readyHost(), nodes: [...nodes] });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerNotVerified",
          reason: "requirements",
          missing: ["node"],
        });
      }),
    );
  }

  test.provider("keeps a verified registration whose host stops answering", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.hosts.set(ADDRESS, { ...readyHost(), ssh: "connection" });
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerNotVerified",
        reason: "connection",
        registration: "kept",
      });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect(fake.servers.get("server1")).toMatchObject({ name: "alchemy-test-edge" });
    }),
  );

  test.provider("refuses a host whose Swarm node changed, and writes nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.hosts.set(ADDRESS, readyHost("node-2"));
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerNodeChanged",
        recorded: "node-1",
        live: "node-2",
      });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
    }),
  );
});

describe("Server props", () => {
  for (const [field, value] of [
    ["setup", "install"],
    ["serverId", "s1"],
    ["ipAddress", "203.0.113.1 "],
    ["port", 0],
    ["username", ""],
    ["dockerCleanup", "yes"],
  ] as const) {
    test.provider(`refuses ${field} ${JSON.stringify(value)} before any request`, (stack) =>
      Effect.gen(function* () {
        reset();
        const error = yield* Effect.flip(stack.deploy(declare({ [field]: value } as never)));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerInvalidProps", field });
        expect(fake.sent.filter((call) => /^(server|cluster)\./.test(call.procedure))).toEqual([]);
      }),
    );
  }

  test.provider("refuses an SSH key the organization does not have before any write", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(stack.deploy(declare({ sshKeyId: "nope" })));
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyNotFound", sshKeyId: "nope" });
      expect(fake.serverWrites()).toEqual([]);
    }),
  );
});

const hooks = providerOf<Server>("Dokploy.Server");

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "lookup", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

const lookup = (serverId: string) =>
  run(Effect.flatMap(hooks, (provider) => provider.lookup!({ serverId })));

describe("Server lookup", () => {
  it.effect("reads a deploy server with its node id, and no secret", () =>
    Effect.gen(function* () {
      reset();
      fake.addServer("s1", { enableDockerCleanup: true });
      const found = yield* lookup("s1");
      expect(found).toEqual({
        serverId: "s1",
        name: "alchemy-test-s1",
        ipAddress: ADDRESS,
        port: 22,
        username: "root",
        sshKeyId: "key1",
        nodeId: "node-1",
        dockerCleanup: true,
        target: stamp,
      });
      expect(JSON.stringify(found)).not.toContain(SERVER_CANARY);
      expect(fake.serverWrites()).toEqual([]);
    }),
  );

  it.effect("finds no server of another organization, and no unknown id", () =>
    Effect.gen(function* () {
      reset();
      fake.addServer("foreign", { organizationId: "org-2" });
      expect(yield* lookup("foreign")).toBeUndefined();
      expect(yield* lookup("none")).toBeUndefined();
      expect(fake.count("cluster.getNodes")).toBe(0);
    }),
  );

  for (const [reason, change] of [
    ["inactive", { serverStatus: "inactive" }],
    ["build", { serverType: "build" }],
    ["keyless", { sshKeyId: null }],
  ] as const) {
    it.effect(`refuses a ${reason} server`, () =>
      Effect.gen(function* () {
        reset();
        fake.addServer("s1", change);
        const error = yield* Effect.flip(lookup("s1"));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerUnusable", serverId: "s1", reason });
      }),
    );
  }

  it.effect("refuses a server whose Swarm is not one ready manager", () =>
    Effect.gen(function* () {
      reset();
      fake.addServer("s1");
      fake.hosts.set(ADDRESS, { ...readyHost(), nodes: [] });
      const error = yield* Effect.flip(lookup("s1"));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified", missing: ["node"] });
    }),
  );
});
