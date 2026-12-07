import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Cause, Effect, Layer } from "effect";
import { Compose, ComposeProvider, type ComposeProps } from "../src/Compose.ts";
import { parseComposeFile } from "../src/internal/ComposeFile.ts";
import { externalNetworks, NetworkOnOtherServer } from "../src/internal/NetworkPlacement.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fakeCompose } from "./fakeCompose.ts";
import { ok } from "./recordingDokploy.ts";

// A workload joins a Dokploy network only on its own server. The Compose
// provider against a fake Dokploy that keeps Compose rows in memory, with
// network rows on each server: `network.all` lists the rows of one server
// at a time, the Dokploy server's when no `serverId` is sent, and
// `server.all` lists the servers (`routers/network.ts`, `routers/server.ts`).

const SERVER = "srv-1";
const OTHER = "srv-2";
const NAME = "alchemy-test-shared";

/** The network rows Dokploy keeps, with the server each is on. */
const networks: Array<{ networkId: string; name: string; serverId: string | null }> = [];

const fake = fakeCompose({
  "network.all": (_body, url) => {
    const serverId = url.searchParams.get("serverId") || null;
    return ok(
      networks
        .filter((row) => row.serverId === serverId)
        .map((row) => ({ ...row, dockerId: null })),
    );
  },
  "server.all": () =>
    ok([...fake.servers.keys()].map((serverId) => ({ serverId, sshKeyId: "k1" }))),
});

const { test } = Test.make({
  providers: Layer.effect(Providers, Provider.collection([Compose])).pipe(
    Layer.provide(ComposeProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  ) as never,
});

/** A file whose service joins the external network `name`. */
const file = (name: string) =>
  [
    "services:",
    "  web:",
    "    image: traefik/whoami:v1.11",
    "    networks: [shared]",
    "networks:",
    "  shared:",
    "    external: true",
    `    name: ${name}`,
    "",
  ].join("\n");

const PLAIN = ["services:", "  web:", "    image: traefik/whoami:v1.11", ""].join("\n");

const declare = (change: Partial<ComposeProps> = {}) =>
  Compose("Web", {
    environmentId: "e1",
    composeFile: file(NAME),
    rollout: { settle: "10 millis" },
    ...change,
  });

const reset = () => {
  fake.reset();
  networks.length = 0;
  fake.addServer(SERVER);
  fake.addServer(OTHER);
};

const network = (serverId: string | null, name = NAME) =>
  networks.push({ networkId: `net${networks.length + 1}`, name, serverId });

/** The deploy's own error, out of the engine's wrapping. */
const deployFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error: any) =>
    error?.failures === undefined ? error : (Cause.squash(error.failures[0].cause) as any),
  );

const at = (serverId: string | null) => (serverId === null ? {} : { serverId });

describe("A Compose joins networks on its own server only", () => {
  const refused: ReadonlyArray<readonly [string, string | null, string | null]> = [
    ["on a server, a network on the Dokploy server", SERVER, null],
    ["on the Dokploy server, a network on a server", null, SERVER],
    ["on a server, a network on another server", SERVER, OTHER],
  ];
  for (const [what, composeServer, networkServer] of refused) {
    test.provider(`refuses ${what} before any write`, (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        network(networkServer);
        const error = yield* deployFailure(stack.deploy(declare(at(composeServer))));
        expect(error).toBeInstanceOf(NetworkOnOtherServer);
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkOnOtherServer",
          workload: "Compose Web",
          networkName: NAME,
          serverId: composeServer,
          networkServerId: networkServer,
        });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  const allowed: ReadonlyArray<readonly [string, string | null, ReadonlyArray<string | null>]> = [
    ["on a server, the network on the same server", SERVER, [SERVER]],
    ["on the Dokploy server, the network there", null, [null]],
    ["on a server, its own network of a name the Dokploy server has too", SERVER, [null, SERVER]],
    ["on the Dokploy server, its own of a name a server has too", null, [SERVER, null]],
  ];
  for (const [what, composeServer, networkServers] of allowed) {
    test.provider(`deploys ${what}`, (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        for (const server of networkServers) network(server);
        const web = yield* stack.deploy(declare(at(composeServer)));
        expect(web.composeId).toBe("cmp1");
        expect(fake.writes()).toContain("compose.create");
        yield* stack.destroy();
      }),
    );
  }

  test.provider("leaves names Dokploy keeps no network by to Docker", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      network(null, "alchemy-test-other");
      yield* stack.deploy(declare({ serverId: SERVER }));
      expect(fake.writes()).toContain("compose.create");
      yield* stack.destroy();
    }),
  );

  test.provider("refuses an update that joins a network on another server", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      network(null);
      yield* stack.deploy(declare({ serverId: SERVER, composeFile: PLAIN }));
      const writes = fake.writes();
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkOnOtherServer",
        serverId: SERVER,
        networkServerId: null,
      });
      expect(fake.writes()).toEqual(writes);
      yield* stack.destroy();
    }),
  );

  test.provider("reads no network for a file that joins none", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ serverId: SERVER, composeFile: PLAIN }));
      expect(fake.sent.filter((call) => call.procedure.startsWith("network."))).toEqual([]);
      yield* stack.destroy();
    }),
  );
});

describe("externalNetworks", () => {
  it.effect("names the external networks a file joins by their Docker names", () =>
    Effect.gen(function* () {
      const model = yield* parseComposeFile(
        [
          "services:",
          "  web:",
          "    image: traefik/whoami:v1.11",
          "networks:",
          "  named:",
          "    external: true",
          "    name: alchemy-test-named",
          "  bykey:",
          "    external: true",
          "  legacy:",
          "    external:",
          "      name: alchemy-test-legacy",
          "  own:",
          "    name: alchemy-test-own",
          "  interpolated:",
          "    external: true",
          "    name: ${NETWORK}",
          "  dokploy:",
          "    external: true",
          "    name: dokploy-network",
          "",
        ].join("\n"),
      );
      expect(externalNetworks(model)).toEqual([
        "alchemy-test-named",
        "bykey",
        "alchemy-test-legacy",
      ]);
    }),
  );
});
