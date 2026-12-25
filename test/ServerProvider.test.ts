import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import {
  Cause,
  Config,
  ConfigProvider,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  References,
} from "effect";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import { Server, ServerInstallWaits, ServerProvider, type ServerProps } from "../src/Server.ts";
import { SshKey, SshKeyProvider } from "../src/SshKey.ts";
import { refusal } from "./fakeDokploy.ts";
import {
  bareHost,
  fakeServer,
  lost,
  node,
  readyHost,
  SERVER_CANARY,
  traefik,
  type Intercept,
} from "./fakeServer.ts";
import { diffArgs, inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exported, recordingLogger, recordingTracer, telemetryDebug } from "./telemetry.ts";

// The Server provider driven by the Alchemy engine, against a fake Dokploy
// that keeps servers and SSH keys in memory and answers Dokploy's host
// check and Swarm nodes from a host a test sets up.

const fake = fakeServer();

const layer = () =>
  Layer.effect(Providers, Provider.collection([SshKey, Server])).pipe(
    Layer.provide(Layer.mergeAll(SshKeyProvider(), ServerProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
    // The install's waits, in milliseconds.
    Layer.provideMerge(
      Layer.succeed(ServerInstallWaits, {
        ssh: Duration.millis(30),
        setup: Duration.millis(200),
        interval: Duration.millis(5),
      }),
    ),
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

/** What `run` failed or died with. */
const failureOf = (run: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.exit(run), (exit): any => {
    expect(Exit.isFailure(exit)).toBe(true);
    return Cause.squash((exit as Exit.Failure<unknown, unknown>).cause);
  });

/** Every state row of the stack, as JSON. */
const stateText = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const fqns = yield* state.list({ stack: stack.name, stage: stack.stage });
    const rows = yield* Effect.forEach(fqns, (fqn) =>
      state.get({ stack: stack.name, stage: stack.stage, fqn }),
    );
    return JSON.stringify(rows);
  });

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

// The provider never turns nightly cleanup on: every create and update any
// test makes sends it off.
afterEach(() => {
  const sent = [...fake.bodies("server.create"), ...fake.bodies("server.update")];
  expect(sent.filter((body) => body.enableDockerCleanup !== false)).toEqual([]);
});

describe("Server create, update and destroy", () => {
  test.provider(
    "registers with a token, writes the name and the marker, then verifies the host",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = yield* stack.deploy(declare());
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
        const [create] = fake.bodies("server.create");
        expect(create).toEqual({
          name: create.description,
          description: expect.stringMatching(TOKEN),
          ipAddress: ADDRESS,
          port: 22,
          username: "root",
          sshKeyId: "key1",
          serverType: "deploy",
          enableDockerCleanup: false,
        });
        // The write sends every field back, the cleanup flag as Dokploy holds it.
        expect(fake.bodies("server.update")).toEqual([
          {
            ...create,
            serverId: "server1",
            name: "alchemy-test-edge",
            description: markerOf(stack),
          },
        ]);
        const order = fake.sent.map((call) => call.procedure);
        expect(order.indexOf("server.update")).toBeLessThan(order.indexOf("server.validate"));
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
          tokenInName: true,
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

  test.provider("renames in place, sending the cleanup flag back as Dokploy holds it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const renamed = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect(renamed).toMatchObject({
        serverId: "server1",
        name: "alchemy-test-renamed",
        dockerCleanup: false,
      });
      expect(fake.bodies("server.update").at(-1)).toMatchObject({
        name: "alchemy-test-renamed",
        enableDockerCleanup: false,
      });
      expect(fake.servers.get("server1")).toMatchObject({
        name: "alchemy-test-renamed",
        enableDockerCleanup: false,
      });
    }),
  );

  it("keeps a cleanup job running that a second schedule replaced, as Dokploy's scheduler does", () => {
    reset();
    fake.addServer("s1");
    fake.switchCleanup("s1", true);
    fake.switchCleanup("s1", true);
    fake.switchCleanup("s1", false);
    expect(fake.servers.get("s1")!.enableDockerCleanup).toBe(false);
    expect(fake.cleanupJobs("s1")).toBe(1);
  });

  test.provider("leaves cleanup switched on in the dashboard alone, and sends nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.switchCleanup("server1", true);
      yield* stack.deploy(declare());
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect(fake.servers.get("server1")).toMatchObject({ enableDockerCleanup: true });
      expect(fake.cleanupJobs("server1")).toBe(1);
    }),
  );

  test.provider("renames with cleanup on only in the dashboard, sending nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.switchCleanup("server1", true);
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerRenameBlocked",
        serverId: "server1",
        declaredName: "alchemy-test-renamed",
      });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect(fake.cleanupJobs("server1")).toBe(1);
      // What the error asks: renamed with cleanup off, then on again.
      fake.switchCleanup("server1", false);
      fake.servers.get("server1")!.name = "alchemy-test-renamed";
      fake.switchCleanup("server1", true);
      const renamed = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect(renamed).toMatchObject({ name: "alchemy-test-renamed", dockerCleanup: true });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect(fake.cleanupJobs("server1")).toBe(1);
    }),
  );

  test.provider(
    "writes no marker while cleanup switched on before it is on, and sends it off after",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // Dokploy refuses the write before it changes anything.
        once("server.update", () => refusal("server.update", 400, "Input validation failed"));
        yield* Effect.flip(stack.deploy(declare()));
        fake.switchCleanup("server1", true);
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerMarkerBlocked", serverId: "server1" });
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
        expect(fake.servers.get("server1")!.description).toMatch(TOKEN);
        expect(fake.cleanupJobs("server1")).toBe(1);
        // What the error asks: off, deploy, then on again.
        fake.switchCleanup("server1", false);
        const server = yield* stack.deploy(declare());
        expect(server).toMatchObject({ markerValue: markerOf(stack), dockerCleanup: false });
        expect(fake.bodies("server.update").at(-1)).toMatchObject({
          description: markerOf(stack),
          enableDockerCleanup: false,
        });
        fake.switchCleanup("server1", true);
        yield* stack.deploy(declare());
        expect(fake.serverWrites()).toEqual(["server.create", "server.update", "server.update"]);
        expect(fake.cleanupJobs("server1")).toBe(1);
      }),
  );

  for (const [field, value] of [
    ["ipAddress", "192.0.2.11"],
    ["port", 2222],
    ["username", "deploy"],
    ["sshKeyId", "key2"],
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

  for (const [title, change, expected] of [
    [
      "an address changed",
      { ipAddress: "198.51.100.7" },
      { _tag: "Dokploy.ServerRegistrationChanged", fields: ["ipAddress"] },
    ],
    [
      "a key changed",
      { sshKeyId: "key2" },
      { _tag: "Dokploy.ServerRegistrationChanged", fields: ["sshKeyId"] },
    ],
    ["an inactive status", { serverStatus: "inactive" }, { _tag: "Dokploy.ServerUnusable" }],
  ] as const) {
    test.provider(`refuses ${title} outside the stack with unchanged props`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addKey("key2");
        fake.hosts.set("198.51.100.7", readyHost());
        yield* stack.deploy(declare());
        Object.assign(fake.servers.get("server1")!, change);
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ ...expected, serverId: "server1" });
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      }),
    );
  }

  for (const [title, change, expected] of [
    ["the cleanup flag", { enableDockerCleanup: true }, { _tag: "Dokploy.ServerRenameBlocked" }],
    [
      "the address",
      { ipAddress: "198.51.100.7" },
      { _tag: "Dokploy.ServerRegistrationChanged", fields: ["ipAddress"] },
    ],
    ["the description", { description: "theirs" }, { _tag: "Dokploy.ServerOwnershipChanged" }],
  ] as const) {
    test.provider(`reads ${title} again after the host checks, before the write`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set("198.51.100.7", readyHost());
        yield* stack.deploy(declare());
        // A dashboard edit while the host is checked.
        once("cluster.getNodes", (_body, _url, real) => {
          const reply = real();
          Object.assign(fake.servers.get("server1")!, change);
          return reply;
        });
        const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
        expect(error).toMatchObject(expected);
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      }),
    );
  }

  test.provider("fails when the row read back after the write is inactive", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("server.update", (_body, _url, real) => {
        const reply = real();
        fake.servers.get("server1")!.serverStatus = "inactive";
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerUnusable",
        serverId: "server1",
        reason: "inactive",
      });
    }),
  );

  test.provider("fails when the write does not hold a field it sent back", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("server.update", (_body, _url, real) => {
        const reply = real();
        fake.servers.get("server1")!.enableDockerCleanup = true;
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerWriteNotApplied",
        fields: ["enableDockerCleanup"],
      });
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

  test.provider("sends no second create while a lost one may still land", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const { attempt } = (yield* recorded(stack))!.attr;
      const description = `alchemy-create-attempt/v1/${attempt}`;
      // The first create lands right after the retry searched for its token.
      once("server.all", (_body, _url, real) => {
        const reply = real();
        fake.addServer("late", { description });
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerCreateUnconfirmed", description });
      expect(error.message).toContain(description);
      expect(fake.count("server.create")).toBe(1);
      const server = yield* stack.deploy(declare());
      expect(server.serverId).toBe("late");
      expect([...fake.servers.keys()]).toEqual(["late"]);
    }),
  );

  for (const [title, status, message, expected] of [
    [
      "the server limit",
      400,
      "You cannot create more servers",
      { _tag: "Dokploy.ServerCreateRefused", reason: "limit" },
    ],
    [
      "a missing key",
      404,
      "SSH Key not found",
      { _tag: "Dokploy.ServerCreateRefused", reason: "sshKey" },
    ],
    ["its fields", 400, "Input validation failed", { _tag: "Dokploy.ServerInputRefused" }],
  ] as const) {
    test.provider(
      `sends the create again after Dokploy refused ${title} before the insert`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          once("server.create", () => refusal("server.create", status, message));
          const error = yield* Effect.flip(stack.deploy(declare()));
          expect(error).toMatchObject(expected);
          const server = yield* stack.deploy(declare());
          expect(server.serverId).toBe("server1");
          const [first, second] = fake.bodies("server.create");
          expect(second.description).toBe(first.description);
          expect([...fake.servers.keys()]).toEqual(["server1"]);
        }),
    );
  }

  test.provider("records a refusal before the search for the token, which may fail", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", () => {
        // The listing after it answers something that is not a list.
        once("server.all", () => ok("down"));
        return refusal("server.create", 400, "You cannot create more servers");
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.UnexpectedResponse", operation: "server.all" });
      expect((yield* recorded(stack))!.attr).toMatchObject({ refused: true });
      const server = yield* stack.deploy(declare());
      expect(server.serverId).toBe("server1");
      expect(fake.count("server.create")).toBe(2);
    }),
  );

  const unauthorized = (message: string) => {
    const data = { code: "UNAUTHORIZED", httpStatus: 401, path: "server.create" };
    return { status: 401, body: { message, code: "UNAUTHORIZED", data } };
  };
  for (const [title, reply] of [
    ["an error the router wraps", refusal("server.create", 400, "Error creating the server")],
    [
      "a refusal of the key's organization",
      unauthorized("You are not authorized to use this SSH key"),
    ],
  ] as const) {
    test.provider(`sends no second create after ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        once("server.create", () => reply);
        for (let deploy = 0; deploy < 2; deploy++) {
          const error = yield* Effect.flip(stack.deploy(declare()));
          expect(error).toMatchObject({ _tag: "Dokploy.ServerCreateUnconfirmed" });
        }
        expect(fake.count("server.create")).toBe(1);
      }),
    );
  }

  test.provider("refuses a late row holding its token after it registered one", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const { attempt } = (yield* recorded(stack))!.attr;
      fake.addServer("late", { description: `alchemy-create-attempt/v1/${attempt}` });
      for (const props of [{}, { name: "alchemy-test-renamed" }]) {
        const error = yield* Effect.flip(stack.deploy(declare(props)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerOwnershipAmbiguous",
          serverIds: ["server1", "late"],
        });
      }
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect([...fake.servers.keys()]).toEqual(["server1", "late"]);
    }),
  );

  test.provider("plans no change only with an API key that can list every server", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const { attempt } = (yield* recorded(stack))!.attr;
      // A row a lost create left, which a member's key is not shown.
      fake.addServer("late", { description: `alchemy-create-attempt/v1/${attempt}` });
      fake.hidden.add("late");
      fake.serviceState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ReferenceInventoryIncomplete" });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
    }),
  );

  test.provider("neither replaces nor creates while another row holds its token", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const { attempt } = (yield* recorded(stack))!.attr;
      fake.addServer("late", { description: `alchemy-create-attempt/v1/${attempt}` });
      fake.servers.delete("server1");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerOwnershipAmbiguous",
        serverIds: ["server1", "late"],
      });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect([...fake.servers.keys()]).toEqual(["late"]);
    }),
  );

  test.provider(
    "registers a removed unverified row again only while no other holds its token",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, bareHost());
        yield* Effect.flip(stack.deploy(declare()));
        const { attempt } = (yield* recorded(stack))!.attr;
        fake.servers.delete("server1");
        fake.addServer("late", { description: `alchemy-create-attempt/v1/${attempt}` });
        fake.hosts.set(ADDRESS, readyHost());
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerOwnershipAmbiguous" });
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      }),
  );

  test.provider("refuses to create with an API key that cannot list every server", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.serviceState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ReferenceInventoryIncomplete" });
      expect(fake.serverWrites()).toEqual([]);
    }),
  );

  test.provider("records the id a create answers, even when the row is hidden", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", (_body, _url, real) => {
        const reply = real();
        fake.hidden.add("server1");
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerAccessDenied", serverId: "server1" });
      expect((yield* recorded(stack))!.attr).toMatchObject({ serverId: "server1" });
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.count("server.create")).toBe(1);
    }),
  );

  test.provider(
    "neither replaces nor creates a verified server the key can no longer see",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.hidden.add("server1");
        for (const props of [{}, { name: "alchemy-test-renamed" }]) {
          const error = yield* Effect.flip(stack.deploy(declare(props)));
          expect(error).toMatchObject({ _tag: "Dokploy.ServerAccessDenied", serverId: "server1" });
        }
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      }),
  );

  test.provider("checks the recorded node after a write whose answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ name: "alchemy-test-first" }));
      once("server.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.servers.get("server1")).toMatchObject({ name: "alchemy-test-edge" });
      fake.hosts.set(ADDRESS, readyHost("node-2"));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerNodeChanged",
        recorded: "node-1",
        live: "node-2",
      });
    }),
  );
});

describe("Server on Dokploy v0.32.0, whose rows have no description", () => {
  const ATTEMPT = "3f0c9a6e-4b1d-4b57-9a53-0d2c1f6d7e88";
  const TOKEN_TEXT = `alchemy-create-attempt/v1/${ATTEMPT}`;

  /** Rewrite the state row of `Edge` as an interrupted create of an older provider version. */
  const olderAttempt = (stack: ScratchStack, attr: object = {}) =>
    Effect.gen(function* () {
      const state = yield* yield* State.State;
      const at = { stack: stack.name, stage: stack.stage, fqn: "Edge" };
      const row = (yield* state.get(at)) as any;
      const fields = { ipAddress: ADDRESS, port: 22, username: "root", sshKeyId: "key1" };
      yield* state.set({
        ...at,
        value: {
          ...row,
          status: "creating",
          attr: { attempt: ATTEMPT, target: stamp, ...fields, ...attr },
        },
      });
    });

  test.provider("creates, renames and destroys", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.upgrade();
      const server = yield* stack.deploy(declare());
      expect(server).toMatchObject({ name: "alchemy-test-edge", markerValue: markerOf(stack) });
      expect(fake.servers.get("server1")).toMatchObject({ name: "alchemy-test-edge" });
      expect(fake.servers.get("server1")).not.toHaveProperty("description");
      yield* stack.deploy(declare());
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect(yield* stack.deploy(declare({ name: "alchemy-test-renamed" }))).toMatchObject({
        serverId: "server1",
        name: "alchemy-test-renamed",
      });
      expect(JSON.stringify(yield* recorded(stack))).not.toContain(SERVER_CANARY);
      yield* stack.destroy();
      expect([...fake.servers.keys()]).toEqual(["server1"]);
    }),
  );

  test.provider("keeps a server an older release registered, with no change", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(declare());
      fake.upgrade();
      expect(yield* stack.deploy(declare())).toEqual(before);
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      const renamed = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect(renamed).toEqual({ ...before, name: "alchemy-test-renamed" });
      // The checks that do not need the marker stay.
      fake.servers.get("server1")!.port = 2222;
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.ServerRegistrationChanged",
        fields: ["port"],
      });
    }),
  );

  test.provider("refuses a description that is null where the field exists", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.servers.get("server1")!.description = null;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerOwnershipChanged", serverId: "server1" });
    }),
  );

  test.provider("claims the row of a create whose answer was lost by its name", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.upgrade();
      once("server.create", () => lost);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerCreateUnconfirmed" });
      const { attempt } = (yield* recorded(stack))!.attr;
      fake.addServer("late", { name: `alchemy-create-attempt/v1/${attempt}` });
      const server = yield* stack.deploy(declare());
      expect(server).toMatchObject({ serverId: "late", name: "alchemy-test-edge" });
      expect(fake.servers.get("late")!.name).toBe("alchemy-test-edge");
      expect(fake.count("server.create")).toBe(1);
    }),
  );

  test.provider("finds the token in the name after an upgrade between two deploys", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", appliedThenLost);
      fake.serverIntercepts["server.all"] = () => ok([]);
      yield* Effect.flip(stack.deploy(declare()));
      delete fake.serverIntercepts["server.all"];
      fake.upgrade();
      const server = yield* stack.deploy(declare());
      expect(server).toMatchObject({ serverId: "server1", name: "alchemy-test-edge" });
      expect(fake.count("server.create")).toBe(1);
    }),
  );

  test.provider(
    "keeps one server when a create's and then the next write's answer is lost",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.upgrade();
        once("server.create", appliedThenLost);
        fake.serverIntercepts["server.all"] = () => ok([]);
        yield* Effect.flip(stack.deploy(declare()));
        delete fake.serverIntercepts["server.all"];
        once("server.update", appliedThenLost);
        yield* Effect.flip(stack.deploy(declare()));
        expect((yield* stack.deploy(declare())).serverId).toBe("server1");
        expect([...fake.servers.keys()]).toEqual(["server1"]);
        expect(fake.count("server.create")).toBe(1);
      }),
  );

  test.provider("matches a token by name only when its create sent it there", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* olderAttempt(stack);
      fake.addServer("named", { name: TOKEN_TEXT });
      fake.upgrade();
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.ServerAttemptUnidentifiable",
      });
      expect(fake.servers.get("named")!.name).toBe(TOKEN_TEXT);
    }),
  );

  test.provider(
    "refuses a late row holding its token in the name after it registered one",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.upgrade();
        const { attempt } = yield* stack.deploy(declare());
        fake.addServer("late", { name: `alchemy-create-attempt/v1/${attempt}` });
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
          _tag: "Dokploy.ServerOwnershipAmbiguous",
          serverIds: ["server1", "late"],
        });
      }),
  );

  test.provider("never records the token as the name when the second write fails", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.upgrade();
      once("server.update", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.servers.get("server1")!.name).toMatch(TOKEN);
      expect((yield* recorded(stack))!.attr).toMatchObject({
        serverId: "server1",
        name: "alchemy-test-edge",
      });
      const server = yield* stack.deploy(declare());
      expect(server.name).toBe("alchemy-test-edge");
      expect(fake.servers.get("server1")!.name).toBe("alchemy-test-edge");
      expect(fake.count("server.create")).toBe(1);
    }),
  );

  test.provider("finishes a create an older version recorded with its id", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* olderAttempt(stack, { serverId: "server1", name: "alchemy-test-edge" });
      fake.upgrade();
      const server = yield* stack.deploy(declare());
      expect(server).toMatchObject({ serverId: "server1", markerValue: markerOf(stack) });
      expect(fake.count("server.create")).toBe(1);
    }),
  );

  test.provider("sends nothing for a create an older version recorded without its id", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* olderAttempt(stack);
      const writes = fake.serverWrites();
      fake.upgrade();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerAttemptUnidentifiable",
        ipAddress: ADDRESS,
      });
      expect(error.message).toContain("remove the declaration and deploy");
      expect(fake.serverWrites()).toEqual(writes);
      // What the error asks: remove the row, forget the attempt, declare again.
      fake.servers.delete("server1");
      fake.addServer("other", { ipAddress: "198.51.100.7" });
      yield* stack.destroy();
      expect((yield* stack.deploy(declare())).serverId).toBe("server2");
    }),
  );

  test.provider("claims that create by its description while the release keeps it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* olderAttempt(stack);
      fake.servers.get("server1")!.description = TOKEN_TEXT;
      const server = yield* stack.deploy(declare());
      expect(server).toMatchObject({ serverId: "server1", markerValue: markerOf(stack) });
      expect(fake.servers.get("server1")!.description).toBe(markerOf(stack));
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
        });
        expect(error.message).toContain("Docker, an active Docker Swarm");
        expect(error.message).toContain("The registration was kept");
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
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
    test.provider(`keeps the registration on SSH ${reason}, and checks it again`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, { ...readyHost(), ssh: reason });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerNotVerified",
          serverId: "server1",
          reason,
          missing: [],
        });
        expect(error.message).not.toContain("ENOTFOUND");
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
        // Reachable again, the same registration passes.
        fake.hosts.set(ADDRESS, readyHost());
        const server = yield* stack.deploy(declare());
        expect(server.serverId).toBe("server1");
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      }),
    );
  }

  test.provider("never removes a kept registration that holds a certificate", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      yield* Effect.flip(stack.deploy(declare()));
      // Dokploy deletes a server's certificates and schedules with it.
      fake.dependents.set("server1", ["certificate", "schedule"]);
      fake.hosts.set(ADDRESS, { ...readyHost(), ssh: "connection" });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified", reason: "connection" });
      expect(fake.count("server.remove")).toBe(0);
      expect(fake.dependents.get("server1")).toEqual(["certificate", "schedule"]);
    }),
  );

  for (const [title, containers] of [
    ["a stopped Traefik", [traefik("exited")]],
    ["no Traefik container", []],
    ["only a container of another name", [{ name: "dokploy-traefik-old", state: "running" }]],
  ] as const) {
    test.provider(`refuses a host with ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, { ...readyHost(), containers: [...containers] });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerNotVerified",
          reason: "requirements",
          missing: ["traefik"],
        });
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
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
      expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified", reason: "connection" });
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
    ["setup", "bootstrap"],
    ["serverId", "s1"],
    ["ipAddress", "203.0.113.1 "],
    ["port", 0],
    ["username", ""],
    ["sshKeyId", "key 1"],
    ["sshKeyId", "k".repeat(65)],
  ] as const) {
    test.provider(`refuses ${field} ${JSON.stringify(value)} before any request`, (stack) =>
      Effect.gen(function* () {
        reset();
        // A malformed sshKeyId dies in the declaration, the others fail the deploy.
        const error = yield* failureOf(stack.deploy(declare({ [field]: value } as never)));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerInvalidProps", field });
        expect(fake.sent.filter((call) => /^(server|cluster)\./.test(call.procedure))).toEqual([]);
      }),
    );
  }

  test.provider("refuses an SSH key the organization does not have, without its value", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(stack.deploy(declare({ sshKeyId: "nope" })));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSshKeyNotFound" });
      expect(JSON.stringify(error)).not.toContain("nope");
      expect(error.message).not.toContain("nope");
      expect(fake.serverWrites()).toEqual([]);
    }),
  );

  test.provider(
    "keeps key material passed as sshKeyId out of errors, state, logs and spans",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const canary = "alchemy-test-server-key-canary-91c4";
        const material = `-----BEGIN OPENSSH PRIVATE KEY-----\n${canary}\n-----END OPENSSH PRIVATE KEY-----\n`;
        const { logger, logged } = recordingLogger();
        const traced = recordingTracer();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const error = yield* failureOf(stack.deploy(declare({ sshKeyId: material }))).pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(debug),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ServerInvalidProps", field: "sshKeyId" });
        const row = yield* recorded(stack);
        for (const text of [
          JSON.stringify(error),
          String(error.message),
          JSON.stringify(row ?? null),
          ...logged,
          ...traced.spans.map(exported),
        ]) {
          expect(text).not.toContain(canary);
        }
        expect(fake.sent.filter((call) => /^(server|cluster)\./.test(call.procedure))).toEqual([]);
      }),
  );
});

describe("Server drift detection", () => {
  const detect = (stack: ScratchStack) =>
    Drift.detect({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  for (const [title, change, expected] of [
    [
      "an address",
      { ipAddress: "198.51.100.7" },
      { _tag: "Dokploy.ServerRegistrationChanged", fields: ["ipAddress"] },
    ],
    ["a port", { port: 2222 }, { _tag: "Dokploy.ServerRegistrationChanged", fields: ["port"] }],
    ["an inactive status", { serverStatus: "inactive" }, { _tag: "Dokploy.ServerUnusable" }],
    ["a description", { description: "theirs" }, { _tag: "Dokploy.ServerOwnershipChanged" }],
    ["a null description", { description: null }, { _tag: "Dokploy.ServerOwnershipChanged" }],
  ] as const) {
    test.provider(`fails drift detection on ${title} changed in the dashboard`, (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        expect((yield* detect(stack)).resources.Edge?.action).toBe("unchanged");
        Object.assign(fake.servers.get("server1")!, change);
        const error: any = yield* Effect.flip(detect(stack));
        expect(error._tag).toBe("DriftResourceError");
        expect(error.cause).toMatchObject({ ...expected, serverId: "server1" });
        expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      }),
    );
  }

  test.provider("sees no drift in an upgrade to Dokploy v0.32.0", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.upgrade();
      expect((yield* detect(stack)).resources.Edge?.action).toBe("unchanged");
      fake.servers.get("server1")!.name = "changed-in-dashboard";
      expect((yield* detect(stack)).resources.Edge?.action).toBe("drifted");
    }),
  );

  test.provider("sees no drift in cleanup switched in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.switchCleanup("server1", true);
      expect((yield* detect(stack)).resources.Edge?.action).toBe("unchanged");
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
    }),
  );
});

describe("Server install", () => {
  const install = (props: Partial<ServerProps> = {}) => declare({ setup: "install", ...props });

  /** Requests to the install script, in order. */
  const setups = () => fake.count("server.setup");

  test.provider("sets up a bare host once, then verifies it", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      const server = yield* stack.deploy(install());
      expect(fake.serverWrites()).toEqual(["server.create", "server.update", "server.setup"]);
      expect(server).toMatchObject({ serverId: "server1", nodeId: "node-1" });
      // A verified registration is never set up again.
      fake.hosts.set(ADDRESS, bareHost());
      yield* Effect.flip(stack.deploy(install({ name: "alchemy-test-renamed" })));
      expect(setups()).toBe(1);
    }),
  );

  test.provider("sends no setup to a host that is already set up", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(install());
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
      expect((yield* recorded(stack))!.attr.setupSent).toBeUndefined();
    }),
  );

  test.provider("sends no setup when setup is verify, the default", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      for (const props of [{}, { setup: "verify" as const }]) {
        const error = yield* Effect.flip(stack.deploy(declare(props)));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified", reason: "requirements" });
        expect(error).not.toHaveProperty("setup");
      }
      expect(setups()).toBe(0);
    }),
  );

  test.provider("never sends the script again after a run that left the host unset", (stack) =>
    Effect.gen(function* () {
      reset();
      // As for a user without passwordless sudo: the row still ends `done`.
      fake.hosts.set(ADDRESS, { ...bareHost(), install: "stops" });
      for (let run = 0; run < 2; run++) {
        const error = yield* Effect.flip(stack.deploy(install()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerSetupFailed",
          reason: "requirements",
          setupStatus: "done",
        });
        expect(error.message).toContain("run Setup Server there");
      }
      expect(setups()).toBe(1);
      expect(fake.setupRows.get("server1")?.map((row) => row.status)).toEqual(["done"]);
      // Set up by hand, the host verifies with no second run.
      fake.hosts.set(ADDRESS, readyHost());
      yield* stack.deploy(install());
      expect(setups()).toBe(1);
    }),
  );

  test.provider("waits for the setup row to end when the answer to the setup is lost", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      // The answer is lost while the script still runs; it ends two reads later.
      once("server.setup", () => {
        fake.setupRows.set("server1", [{ deploymentId: "ours", status: "running" }]);
        let reads = 0;
        fake.serverIntercepts["deployment.allByServer"] = (_body, _url, real) => {
          if (++reads === 2) {
            fake.setupRows.set("server1", [{ deploymentId: "ours", status: "done" }]);
            fake.hosts.set(ADDRESS, readyHost());
          }
          return real();
        };
        return lost;
      });
      yield* stack.deploy(install());
      expect(setups()).toBe(1);
      expect((yield* recorded(stack))!.attr).toMatchObject({ nodeId: "node-1" });
    }),
  );

  test.provider("never sends the script again after a refusal Dokploy answered", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      once("server.setup", () => refusal("server.setup", 400, "Server not ready"));
      for (let run = 0; run < 2; run++) {
        const error = yield* Effect.flip(stack.deploy(install()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupFailed", reason: "requirements" });
        expect(error).not.toHaveProperty("setupStatus");
      }
      expect(setups()).toBe(1);
      expect((yield* recorded(stack))!.attr.setupSent).toBe(true);
    }),
  );

  test.provider("never sends the script again after a denial that came after it ran", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, { ...bareHost(), install: "stops" });
      // Something between the provider and Dokploy answers a denial of its
      // own once Dokploy ran the script.
      once("server.setup", (_body, _url, real) => {
        real();
        return { status: 403, body: { message: "access denied" } };
      });
      for (let run = 0; run < 2; run++) {
        const error = yield* Effect.flip(stack.deploy(install()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupFailed", setupStatus: "done" });
      }
      expect(setups()).toBe(1);
      expect(fake.setupRows.get("server1")).toHaveLength(1);
    }),
  );

  test.provider("fails while its own setup still runs, though the host's check passes", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      // The script set the host up, its answer was lost, and its row still
      // reads running past the wait.
      once("server.setup", (_body, _url, real) => {
        real();
        fake.setupRows.set("server1", [{ deploymentId: "ours", status: "running" }]);
        return lost;
      });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRunning", deploymentId: "ours" });
      expect((yield* recorded(stack))!.attr).toMatchObject({ setupSent: true });
      expect((yield* recorded(stack))!.attr.nodeId).toBeUndefined();
      // Once it ends, the next deploy checks the host and sends nothing.
      fake.setupRows.set("server1", [{ deploymentId: "ours", status: "done" }]);
      yield* stack.deploy(install());
      expect(setups()).toBe(1);
    }),
  );

  test.provider("waits on a running setup row even when the host's check passes", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", (_body, _url, real) => {
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "running" }]);
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRunning", deploymentId: "theirs" });
      expect(setups()).toBe(0);
      expect((yield* recorded(stack))!.attr.nodeId).toBeUndefined();
    }),
  );

  test.provider("checks the host again once a setup it waited on has ended", (stack) =>
    Effect.gen(function* () {
      reset();
      // The first check passes while the setup runs; the setup then breaks
      // the host.
      once("server.create", (_body, _url, real) => {
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "running" }]);
        return reply;
      });
      let reads = 0;
      fake.serverIntercepts["deployment.allByServer"] = (_body, _url, real) => {
        if (++reads === 2) {
          fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "done" }]);
          fake.hosts.set(ADDRESS, { ...readyHost(), traefik: false, containers: [] });
        }
        return real();
      };
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerSetupFailed",
        missing: ["traefik"],
        setupStatus: "done",
      });
      expect(setups()).toBe(0);
    }),
  );

  test.provider("sends none after another writer's setup ended and left the host unset", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, { ...bareHost(), install: "stops" });
      once("deployment.allByServer", (_body, _url, real) => {
        fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "running" }]);
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "done" }]);
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupFailed", setupStatus: "done" });
      expect(setups()).toBe(0);
    }),
  );

  for (const status of ["done", "error"] as const) {
    test.provider(`sends none when a setup row that reads ${status} is already listed`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, bareHost());
        once("server.create", (_body, _url, real) => {
          const reply = real();
          fake.setupRows.set("server1", [{ deploymentId: "theirs", status }]);
          return reply;
        });
        const error = yield* Effect.flip(stack.deploy(install()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupFailed", setupStatus: status });
        expect(setups()).toBe(0);
        expect((yield* recorded(stack))!.attr.setupSent).toBe(true);
      }),
    );
  }

  test.provider("sends none to the row made again under the same create token", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, { ...bareHost(), install: "stops" });
      yield* Effect.flip(stack.deploy(install()));
      expect(setups()).toBe(1);
      // Deleted in the dashboard before it ever passed verification.
      fake.servers.delete("server1");
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupFailed", serverId: "server2" });
      expect(error).not.toHaveProperty("setupStatus");
      expect(setups()).toBe(1);
      expect(fake.serverWrites()).toEqual([
        "server.create",
        "server.update",
        "server.setup",
        "server.create",
        "server.update",
      ]);
    }),
  );

  test.provider("sends none to an address another server is registered at", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      fake.addServer("other", { ipAddress: ADDRESS.toUpperCase(), port: 2222 });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerSetupRefused",
        reason: "shared",
        serverIds: ["other"],
      });
      expect(setups()).toBe(0);
      expect((yield* recorded(stack))!.attr.setupSent).toBeUndefined();
    }),
  );

  test.provider("sends none to a Swarm that is not one ready, active manager", (stack) =>
    Effect.gen(function* () {
      reset();
      const nodes = [
        [node("node-1"), node("node-2")],
        [node("node-1", { Spec: { Role: "worker", Availability: "active" } })],
        [node("node-1", { Status: { State: "down" } })],
      ];
      for (const swarm of nodes) {
        fake.hosts.set(ADDRESS, { ...readyHost(), network: false, nodes: swarm });
        const error = yield* Effect.flip(stack.deploy(install()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRefused", reason: "swarm" });
      }
      // Nor while its nodes cannot be read.
      fake.hosts.set(ADDRESS, { ...readyHost(), network: false });
      once("cluster.getNodes", () => refusal("cluster.getNodes", 400, "connect failed"));
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRefused", reason: "swarm-unknown" });
      expect(setups()).toBe(0);
      // One ready, active manager missing only the network is set up.
      yield* stack.deploy(install());
      expect(setups()).toBe(1);
    }),
  );

  test.provider(
    "sends none to Docker whose Swarm Dokploy's check misses, when it has nodes",
    (stack) =>
      Effect.gen(function* () {
        reset();
        // Dokploy's check reports no Swarm, while the script would find a
        // Swarm of two.
        fake.hosts.set(ADDRESS, { ...bareHost(), docker: true, nodes: [node("a"), node("b")] });
        const error = yield* Effect.flip(stack.deploy(install()));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRefused", reason: "swarm" });
        expect(setups()).toBe(0);
      }),
  );

  test.provider("sends none to a host with Docker unless the user is root", (stack) =>
    Effect.gen(function* () {
      reset();
      // One ready manager, as the node read sees it, missing the network.
      // The read runs as the user without sudo, the script with sudo, so
      // the two may reach different daemons.
      fake.hosts.set(ADDRESS, { ...readyHost(), network: false });
      const error = yield* Effect.flip(stack.deploy(install({ username: "deploy" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerSetupRefused",
        reason: "docker-non-root",
      });
      expect(error.message).toContain('deploy with setup: "verify"');
      expect(setups()).toBe(0);
      expect((yield* recorded(stack))!.attr.setupSent).toBeUndefined();
    }),
  );

  test.provider("sets up a host with Docker and one ready manager as root", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, { ...readyHost(), network: false });
      expect(yield* stack.deploy(install({ username: "root" }))).toMatchObject({
        nodeId: "node-1",
      });
      expect(setups()).toBe(1);
    }),
  );

  test.provider("sets up a host without Docker for a user other than root", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      expect(yield* stack.deploy(install({ username: "deploy" }))).toMatchObject({
        nodeId: "node-1",
      });
      expect(setups()).toBe(1);
    }),
  );

  for (const swarm of [false, true]) {
    test.provider(
      `sends none to Docker whose nodes cannot be read, with a Swarm reported ${swarm ? "active" : "absent"}`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          // Docker with no Swarm, or an inactive one, which Dokploy's check
          // reports active since it matches `active` in `inactive`.
          fake.hosts.set(ADDRESS, { ...bareHost(), docker: true, swarm });
          once("cluster.getNodes", () =>
            refusal("cluster.getNodes", 400, "This node is not a swarm manager."),
          );
          const error = yield* Effect.flip(stack.deploy(install()));
          expect(error).toMatchObject({
            _tag: "Dokploy.ServerSetupRefused",
            reason: "swarm-unknown",
          });
          expect(error.message).toContain("Docker is installed");
          expect(error.message).toContain('deploy with setup: "verify"');
          expect(setups()).toBe(0);
          expect((yield* recorded(stack))!.attr.setupSent).toBeUndefined();
        }),
    );
  }

  test.provider("waits on its own running setup in a retry with setup verify", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      once("server.setup", (_body, _url, real) => {
        real();
        fake.setupRows.set("server1", [{ deploymentId: "ours", status: "running" }]);
        return lost;
      });
      for (const props of [{ setup: "install" as const }, {}]) {
        const error = yield* Effect.flip(stack.deploy(declare(props)));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRunning", deploymentId: "ours" });
        expect((yield* recorded(stack))!.attr.nodeId).toBeUndefined();
      }
      fake.setupRows.set("server1", [{ deploymentId: "ours", status: "done" }]);
      expect(yield* stack.deploy(declare())).toMatchObject({ nodeId: "node-1" });
      expect(setups()).toBe(1);
    }),
  );

  for (const mode of ["install", "verify"] as const) {
    test.provider(`lists the setup rows before a host read that can fail, with ${mode}`, (stack) =>
      Effect.gen(function* () {
        reset();
        once("server.create", (_body, _url, real) => {
          const reply = real();
          fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "running" }]);
          return reply;
        });
        once("cluster.getNodes", () => refusal("cluster.getNodes", 400, "node unavailable"));
        const error = yield* Effect.flip(stack.deploy(declare({ setup: mode })));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRunning", deploymentId: "theirs" });
        expect((yield* recorded(stack))!.attr.setupSent).toBe(true);
        expect(fake.count("cluster.getNodes")).toBe(0);
        expect(setups()).toBe(0);
      }),
    );
  }

  for (const status of ["error", "cancelled"] as const) {
    test.provider(`fails when its own setup ends ${status}, though the host passes`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.hosts.set(ADDRESS, bareHost());
        once("server.setup", (_body, _url, real) => {
          const reply = real();
          fake.setupRows.set("server1", [{ deploymentId: "ours", status }]);
          return reply;
        });
        for (const props of [{ setup: "install" as const }, {}]) {
          const error = yield* Effect.flip(stack.deploy(declare(props)));
          expect(error).toMatchObject({
            _tag: "Dokploy.ServerSetupFailed",
            deploymentId: "ours",
            setupStatus: status,
          });
          expect(error).not.toHaveProperty("reason");
          expect(error).toMatchObject({ own: true });
          expect(error.message).toContain("deployment ours, the setup this resource sent,");
          expect((yield* recorded(stack))!.attr).toMatchObject({
            setupSent: true,
            setupRow: { deploymentId: "ours", status },
          });
        }
        expect(setups()).toBe(1);
        expect(fake.count("server.setupLog")).toBe(0);
        // A later setup run in the dashboard that ends done lets the host be checked.
        fake.setupRows.get("server1")!.unshift({ deploymentId: "theirs", status: "done" });
        expect(yield* stack.deploy(install())).toMatchObject({ nodeId: "node-1" });
        expect(setups()).toBe(1);
      }),
    );
  }

  test.provider("keeps failing after its own failed setup row is deleted", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      // The install set the host up, then a later step failed.
      once("server.setup", (_body, _url, real) => {
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "ours", status: "error" }]);
        return reply;
      });
      const expected = {
        _tag: "Dokploy.ServerSetupFailed",
        deploymentId: "ours",
        setupStatus: "error",
        own: true,
      };
      expect(yield* Effect.flip(stack.deploy(install()))).toMatchObject(expected);
      // Deleted between deploys, with nothing on the host repaired.
      fake.setupRows.set("server1", []);
      for (const props of [{ setup: "install" as const }, {}]) {
        const error = yield* Effect.flip(stack.deploy(declare(props)));
        expect(error).toMatchObject(expected);
        expect(error).not.toHaveProperty("reason");
      }
      expect((yield* recorded(stack))!.attr.nodeId).toBeUndefined();
      // A later setup that ends done, and a host that passes, end it.
      fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "done" }]);
      expect(yield* stack.deploy(install())).toMatchObject({ nodeId: "node-1" });
      expect(setups()).toBe(1);
    }),
  );

  test.provider("counts no setup row made before its own failed one as a repair", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      const made = Date.parse("2026-12-05T12:00:00.000Z");
      once("server.setup", (_body, _url, real) => {
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "ours", status: "error", createdAt: made }]);
        return reply;
      });
      yield* Effect.flip(stack.deploy(install()));
      // Its row deleted, an older one that ended done is the newest listed.
      fake.setupRows.set("server1", [
        { deploymentId: "older", status: "done", createdAt: made - 5000 },
      ]);
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerSetupFailed",
        deploymentId: "ours",
        setupStatus: "error",
        own: true,
      });
      expect(setups()).toBe(1);
    }),
  );

  test.provider("checks the host after a later setup ends done, past its own failed one", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, { ...bareHost(), install: "stops" });
      once("server.setup", (_body, _url, real) => {
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "ours", status: "error" }]);
        return reply;
      });
      yield* Effect.flip(stack.deploy(install()));
      fake.setupRows.get("server1")!.unshift({ deploymentId: "theirs", status: "done" });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerSetupFailed",
        reason: "requirements",
        deploymentId: "theirs",
        setupStatus: "done",
      });
      expect(setups()).toBe(1);
    }),
  );

  test.provider("names a later failed setup without saying this resource sent it", (stack) =>
    Effect.gen(function* () {
      reset();
      // Its own setup ends done and leaves the host unset; a later one in
      // the dashboard ends error.
      fake.hosts.set(ADDRESS, { ...bareHost(), install: "stops" });
      const first = yield* Effect.flip(stack.deploy(install()));
      expect(first).toMatchObject({ _tag: "Dokploy.ServerSetupFailed", setupStatus: "done" });
      fake.setupRows.get("server1")!.unshift({ deploymentId: "manual", status: "error" });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServerSetupFailed",
        deploymentId: "manual",
        setupStatus: "error",
      });
      expect(error).not.toHaveProperty("own");
      expect(error.message).toContain(
        "A setup of Dokploy server server1 failed: deployment manual ended error",
      );
      expect(error.message).not.toContain("this resource sent");
      expect(setups()).toBe(1);
    }),
  );

  test.provider("lists the setup rows again before the send, after the host's reads", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, { ...readyHost(), network: false });
      // Another writer's setup ends while the provider reads the Swarm.
      once("cluster.getNodes", (_body, _url, real) => {
        fake.hosts.set(ADDRESS, readyHost());
        fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "done" }]);
        return real();
      });
      expect(yield* stack.deploy(install())).toMatchObject({ nodeId: "node-1" });
      expect(setups()).toBe(0);
      expect(fake.setupRows.get("server1")).toHaveLength(1);
    }),
  );

  test.provider("sends none when the last list of servers leaves the server out", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      once("deployment.allByServer", (_body, _url, real) => {
        once("server.all", () => ok([]));
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRefused", reason: "unlisted" });
      expect(setups()).toBe(0);
    }),
  );

  test.provider("sends none once the API key no longer sees every server", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      fake.addServer("shared", { ipAddress: ADDRESS });
      once("deployment.allByServer", (_body, _url, real) => {
        fake.serviceState.role = "member";
        fake.hidden.add("shared");
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ReferenceInventoryIncomplete" });
      expect(setups()).toBe(0);
    }),
  );

  test.provider("waits on a setup another writer started, and starts none", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      once("server.create", (_body, _url, real) => {
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "running" }]);
        return reply;
      });
      let reads = 0;
      fake.serverIntercepts["deployment.allByServer"] = (_body, _url, real) => {
        if (++reads === 3) {
          fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "done" }]);
          fake.hosts.set(ADDRESS, readyHost());
        }
        return real();
      };
      yield* stack.deploy(install());
      expect(setups()).toBe(0);
      expect((yield* recorded(stack))!.attr.setupSent).toBeUndefined();
    }),
  );

  test.provider("fails without a second setup while one stays running", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      once("server.create", (_body, _url, real) => {
        const reply = real();
        fake.setupRows.set("server1", [{ deploymentId: "theirs", status: "running" }]);
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerSetupRunning", deploymentId: "theirs" });
      expect(setups()).toBe(0);
      expect((yield* recorded(stack))!.attr.setupSent).toBe(true);
    }),
  );

  // Each edit lands after the host's check and before the setup would be sent.
  const edits: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, unknown>]> =
    [
      [
        "a new address",
        { ipAddress: "192.0.2.20" },
        { _tag: "Dokploy.ServerRegistrationChanged", fields: ["ipAddress"] },
      ],
      [
        "a new port",
        { port: 2222 },
        { _tag: "Dokploy.ServerRegistrationChanged", fields: ["port"] },
      ],
      [
        "a new user",
        { username: "admin" },
        { _tag: "Dokploy.ServerRegistrationChanged", fields: ["username"] },
      ],
      [
        "another key",
        { sshKeyId: "key2" },
        { _tag: "Dokploy.ServerRegistrationChanged", fields: ["sshKeyId"] },
      ],
      [
        "the build type",
        { serverType: "build" },
        { _tag: "Dokploy.ServerRegistrationChanged", fields: ["serverType"] },
      ],
      [
        "another description",
        { description: "theirs" },
        { _tag: "Dokploy.ServerOwnershipChanged" },
      ],
      [
        "an inactive status",
        { serverStatus: "inactive" },
        { _tag: "Dokploy.ServerUnusable", reason: "inactive" },
      ],
      [
        "a custom setup command",
        { command: SERVER_CANARY },
        { _tag: "Dokploy.ServerSetupRefused", reason: "command" },
      ],
    ];
  for (const [what, edit, expected] of edits) {
    test.provider(`reads the row again and sends no setup to one with ${what}`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addKey("key2");
        fake.hosts.set(ADDRESS, bareHost());
        fake.hosts.set("192.0.2.20", bareHost());
        once("deployment.allByServer", (_body, _url, real) => {
          Object.assign(fake.servers.get("server1")!, edit);
          return real();
        });
        const error = yield* Effect.flip(stack.deploy(install()));
        expect(error).toMatchObject(expected);
        expect(setups()).toBe(0);
        expect((yield* recorded(stack))!.attr.setupSent).toBeUndefined();
        expect(fake.hosts.get("192.0.2.20")).toEqual(bareHost());
        // The command's text is kept nowhere.
        for (const text of [error.message, JSON.stringify(error), yield* stateText(stack)]) {
          expect(text).not.toContain(SERVER_CANARY);
        }
      }),
    );
  }

  test.provider("waits for the host to answer SSH before it checks it", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      once("server.validate", () =>
        refusal("server.validate", 400, "SSH connection error: connect ECONNREFUSED"),
      );
      yield* stack.deploy(install());
      expect(setups()).toBe(1);
      expect(fake.count("server.validate")).toBe(3);
    }),
  );

  test.provider("sends no setup to a host that never answers SSH", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, { ...bareHost(), ssh: "connection" });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified", reason: "connection" });
      expect(setups()).toBe(0);
    }),
  );

  test.provider("sends no setup to a host Dokploy's check passes", (stack) =>
    Effect.gen(function* () {
      reset();
      // Set up, and in a Swarm of two: the script cannot change that.
      fake.hosts.set(ADDRESS, { ...readyHost(), nodes: [node("node-1"), node("node-2")] });
      const error = yield* Effect.flip(stack.deploy(install()));
      expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified" });
      expect(setups()).toBe(0);
    }),
  );

  test.provider("sends no setup to a server that once verified", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(install());
      fake.hosts.set(ADDRESS, bareHost());
      yield* Effect.flip(stack.deploy(install({ name: "alchemy-test-renamed" })));
      expect(setups()).toBe(0);
    }),
  );
});

describe("Server destroy", () => {
  const registrations = [
    ["a verified", (stack: ScratchStack) => stack.deploy(declare())],
    [
      "an unverified",
      (stack: ScratchStack) => {
        fake.hosts.set(ADDRESS, bareHost());
        return Effect.flip(stack.deploy(declare()));
      },
    ],
    [
      "an installed",
      (stack: ScratchStack) => {
        fake.hosts.set(ADDRESS, bareHost());
        return stack.deploy(declare({ setup: "install" }));
      },
    ],
  ] as const;

  for (const [title, register] of registrations) {
    test.provider(
      `sends no write for ${title} registration, keeps it and names it in a log`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          yield* register(stack);
          const sent = fake.sent.length;
          const { logger, logged } = recordingLogger();
          yield* stack.destroy().pipe(Effect.provide(Logger.layer([logger])));
          // A request with a JSON body is a write; a read has none.
          expect(fake.sent.slice(sent).filter((call) => call.body !== undefined)).toEqual([]);
          expect([...fake.servers.keys()]).toEqual(["server1"]);
          expect(yield* recorded(stack)).toBeUndefined();
          expect(
            logged.filter((line) => line.includes("server1") && line.includes("dashboard")),
          ).not.toEqual([]);
        }),
    );
  }

  test.provider("names the create token of a registration whose id it never learned", (stack) =>
    Effect.gen(function* () {
      reset();
      once("server.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const { attempt } = (yield* recorded(stack))!.attr;
      // The lost create's row appears after the search for it.
      fake.addServer("late", { description: `alchemy-create-attempt/v1/${attempt}` });
      const { logger, logged } = recordingLogger();
      yield* stack.destroy().pipe(Effect.provide(Logger.layer([logger])));
      expect(fake.servers.has("late")).toBe(true);
      expect(yield* recorded(stack)).toBeUndefined();
      expect(
        logged.filter(
          (line) => line.includes("Edge") && line.includes(`alchemy-create-attempt/v1/${attempt}`),
        ),
      ).not.toEqual([]);
    }),
  );
});

describe("Server drift repair", () => {
  const repair = (stack: ScratchStack) =>
    Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  test.provider("writes back no name while another row holds its token", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const { attempt } = (yield* recorded(stack))!.attr;
      fake.servers.get("server1")!.name = "alchemy-test-dashboard";
      fake.addServer("late", { description: `alchemy-create-attempt/v1/${attempt}` });
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({ _tag: "Dokploy.ServerOwnershipAmbiguous" });
      expect(fake.serverWrites()).toEqual(["server.create", "server.update"]);
    }),
  );
});

describe("Server declaration", () => {
  const canary = "alchemy-test-server-key-canary-7d02";
  const material = `-----BEGIN OPENSSH PRIVATE KEY-----\n${canary}\n-----END OPENSSH PRIVATE KEY-----\n`;

  /** A server whose name is an output of a key this plan creates too. */
  const deferred = (sshKeyId: unknown, form: "object" | "effect" | "yielded" = "object") =>
    Effect.gen(function* () {
      const upstream = yield* SshKey("Upstream", { name: "alchemy-test-upstream" });
      const props = { name: upstream.name, ipAddress: ADDRESS, sshKeyId: sshKeyId as string };
      if (form === "effect") return yield* Server("Edge", Effect.succeed(props) as never);
      if (form === "yielded") return yield* (yield* Server)("Edge", props);
      return yield* Server("Edge", props);
    });

  for (const [title, program] of [
    ["a literal", deferred(material)],
    ["a Config", deferred(Config.succeed(material))],
    ["props given as an Effect", deferred(material, "effect")],
    ["the constructor yielding Server gives", deferred(material, "yielded")],
  ] as const) {
    test.provider(
      `refuses a malformed sshKeyId given as ${title} while the name waits on another resource`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const runs: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
            stack.plan(program),
            stack.deploy(program),
          ];
          for (const run of runs) {
            const exit: Exit.Exit<unknown, unknown> = yield* Effect.exit(run);
            expect(Exit.isFailure(exit)).toBe(true);
            const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
            expect(error).toMatchObject({ _tag: "Dokploy.ServerInvalidProps", field: "sshKeyId" });
            // Checked without printing what might hold the material.
            expect((JSON.stringify(error) + String(error.message)).includes(canary)).toBe(false);
          }
          expect((yield* stateText(stack)).includes(canary)).toBe(false);
          expect(
            fake.sent.filter((call) => /^(server|cluster|sshKey)\./.test(call.procedure)),
          ).toEqual([]);
        }),
    );
  }

  test.provider(
    "refuses a malformed sshKeyId with every prop known, after a failed deploy left a state row",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* failureOf(stack.deploy(declare({ sshKeyId: "nope" })));
        expect(first).toMatchObject({ _tag: "Dokploy.ServerSshKeyNotFound" });
        expect(yield* recorded(stack)).toBeDefined();
        const sent = fake.sent.length;
        const program = declare({ sshKeyId: material });
        for (const run of [stack.plan(program), stack.deploy(program)]) {
          const error = yield* failureOf(run as Effect.Effect<unknown, unknown>);
          expect(error).toMatchObject({ _tag: "Dokploy.ServerInvalidProps", field: "sshKeyId" });
          // Checked without printing what might hold the material.
          expect((JSON.stringify(error) + String(error.message)).includes(canary)).toBe(false);
        }
        expect((yield* stateText(stack)).includes(canary)).toBe(false);
        expect(fake.sent.slice(sent)).toEqual([]);
      }),
  );

  test.provider(
    "declares the sshKeyId a scoped Config gave the check, whatever provider the plan reads with",
    (stack) =>
      Effect.gen(function* () {
        reset();
        process.env.ALCHEMY_TEST_PLAN_SSH_KEY_ID = material;
        // "key1" under the declaration's provider, the material under the plan's.
        const sshKeyId = Config.String("ALCHEMY_TEST_DECLARED_SSH_KEY_ID").pipe(
          Config.orElse(() => Config.String("ALCHEMY_TEST_PLAN_SSH_KEY_ID")),
        );
        const scoped = ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ALCHEMY_TEST_DECLARED_SSH_KEY_ID: "key1" }),
        );
        const program = Effect.gen(function* () {
          const upstream = yield* SshKey("Upstream", { name: "alchemy-test-upstream" });
          return yield* Server("Edge", {
            name: upstream.name,
            ipAddress: ADDRESS,
            sshKeyId: sshKeyId as never,
          }).pipe(Effect.provide(scoped));
        });
        const [plan, server] = yield* Effect.all([stack.plan(program), stack.deploy(program)]).pipe(
          Effect.ensuring(Effect.sync(() => delete process.env.ALCHEMY_TEST_PLAN_SSH_KEY_ID)),
        );
        expect(server.sshKeyId).toBe("key1");
        expect(fake.bodies("server.create").map((body) => body.sshKeyId)).toEqual(["key1"]);
        // Checked without printing what might hold the material.
        expect(JSON.stringify(plan).includes(canary)).toBe(false);
        expect((yield* stateText(stack)).includes(canary)).toBe(false);
      }),
  );

  test.provider("plans a well-formed sshKeyId while the name waits on another resource", (stack) =>
    Effect.gen(function* () {
      reset();
      const planned = yield* stack.plan(deferred("key1"));
      expect(JSON.stringify(planned).includes("Edge")).toBe(true);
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

  it.effect("finds no unknown id, and is refused a server it may not see", () =>
    Effect.gen(function* () {
      reset();
      expect(yield* lookup("none")).toBeUndefined();
      fake.addServer("foreign", { organizationId: "org-2" });
      fake.addServer("hidden");
      fake.hidden.add("hidden");
      for (const serverId of ["foreign", "hidden"]) {
        const error = yield* Effect.flip(lookup(serverId));
        expect(error).toMatchObject({ _tag: "Dokploy.ServerAccessDenied", serverId });
      }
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

describe("Server install where state cannot record it", () => {
  it.effect("sends no setup, and fails asking for a deploy", () =>
    Effect.gen(function* () {
      reset();
      fake.hosts.set(ADDRESS, bareHost());
      const attempt = "00000000-0000-4000-8000-000000000001";
      fake.addServer("s1", { description: `alchemy-create-attempt/v1/${attempt}` });
      const props = { name: "alchemy-test-s1", ipAddress: ADDRESS, sshKeyId: "key1" };
      const output = {
        ...props,
        attempt,
        serverId: "s1",
        port: 22,
        username: "root",
        target: stamp,
      };
      // No state row: nothing can record the setup before it is sent.
      const error = yield* run(
        Effect.flatMap(hooks, (provider) =>
          provider.reconcile({
            ...diffArgs(output, { ...props, setup: "install" }),
            bindings: [],
            session: undefined as never,
          }),
        ),
      ).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "Dokploy.ServerRepairNeedsDeploy", step: "setup" });
      expect(fake.count("server.setup")).toBe(0);
    }),
  );
});
