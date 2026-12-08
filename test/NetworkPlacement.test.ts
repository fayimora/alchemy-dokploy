import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Cause, Effect, Layer, Redacted } from "effect";
import { Compose, ComposeProvider, type ComposeProps } from "../src/Compose.ts";
import { parseComposeFile } from "../src/internal/ComposeFile.ts";
import { NetworkOnOtherServer, networkReferences } from "../src/internal/NetworkPlacement.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fakeCompose, lost } from "./fakeCompose.ts";
import type { Reply } from "./fakeDokploy.ts";
import { ok } from "./recordingDokploy.ts";

// A workload joins a Dokploy network only on its own server. The Compose
// provider against a fake Dokploy that keeps Compose rows in memory, with
// network rows and Docker networks on each server: `network.all` lists the
// rows of one server at a time, the Dokploy server's when no `serverId` is
// sent, `network.networksToSync` sets that server's Docker networks against
// its rows, and `server.all` lists the servers (`routers/network.ts`,
// `services/network.ts`, `routers/server.ts`).

const SERVER = "srv-1";
const OTHER = "srv-2";
const NAME = "alchemy-test-shared";

/** The network rows Dokploy keeps, with the server each is on. */
const rows: Array<{ networkId: string; name: string; serverId: string | null }> = [];
/** The Docker networks of each server by name, the Dokploy server's under `null`. */
const docker = new Map<string | null, Set<string>>();
/** Answers to the next request to a procedure, in place of the fake's when not `undefined`. */
const intercepts: Record<string, () => Reply | undefined> = {};

const dockerOf = (serverId: string | null) => {
  const networks = docker.get(serverId) ?? new Set<string>();
  docker.set(serverId, networks);
  return networks;
};

const intercepted = (procedure: string) => {
  const intercept = intercepts[procedure];
  delete intercepts[procedure];
  return intercept?.();
};

const fake = fakeCompose({
  "network.all": (_body, url) => {
    const serverId = url.searchParams.get("serverId") || null;
    return ok(
      rows.filter((row) => row.serverId === serverId).map((row) => ({ ...row, dockerId: null })),
    );
  },
  "network.networksToSync": (_body, url) => {
    const answer = intercepted("network.networksToSync");
    if (answer !== undefined) return answer;
    const serverId = url.searchParams.get("serverId") || null;
    const networks = dockerOf(serverId);
    const own = rows.filter((row) => row.serverId === serverId);
    const named = new Set(own.map((row) => row.name));
    return ok({
      importable: [...networks]
        .filter((name) => !named.has(name))
        .map((name) => ({
          name,
          driver: "bridge",
          internal: false,
          attachable: true,
          subnets: [],
        })),
      missing: own
        .filter((row) => !networks.has(row.name))
        .map((row) => ({ networkId: row.networkId, name: row.name })),
      changed: [],
    });
  },
  "server.all": () =>
    intercepted("server.all") ??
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

/** A file whose service runs in the network mode `mode`. */
const withMode = (mode: string) =>
  ["services:", "  web:", "    image: traefik/whoami:v1.11", `    network_mode: ${mode}`, ""].join(
    "\n",
  );

const declare = (change: Partial<ComposeProps> = {}) =>
  Compose("Web", {
    environmentId: "e1",
    composeFile: file(NAME),
    rollout: { settle: "10 millis" },
    ...change,
  });

const reset = () => {
  fake.reset();
  rows.length = 0;
  docker.clear();
  for (const key of Object.keys(intercepts)) delete intercepts[key];
  fake.addServer(SERVER);
  fake.addServer(OTHER);
};

/** A Dokploy network on `serverId`: its row, and Docker's network unless `stale`. */
const network = (serverId: string | null, name = NAME, stale = false) => {
  rows.push({ networkId: `net${rows.length + 1}`, name, serverId });
  if (!stale) dockerOf(serverId).add(name);
};

/**
 * A row of the name on `serverId` whose Docker network is gone, which
 * Dokploy lists missing: the only listing that shows Docker there lacks it.
 */
const lacking = (serverId: string | null, name = NAME) => network(serverId, name, true);

/** The deploy's own error, out of the engine's wrapping. */
const deployFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error: any) =>
    error?.failures === undefined ? error : (Cause.squash(error.failures[0].cause) as any),
  );

const at = (serverId: string | null) => (serverId === null ? {} : { serverId });

const sentTo = (procedure: string) =>
  fake.sent.filter((call) => call.procedure === procedure).length;

/** Dokploy's own refusal of a permission the API key lacks, as `path` answers it. */
const denial = (path: string): Reply => ({
  status: 401,
  body: {
    message: "Permission denied",
    code: "UNAUTHORIZED",
    data: { code: "UNAUTHORIZED", httpStatus: 401, path },
  },
});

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
        lacking(composeServer);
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
      lacking(SERVER);
      network(null, "alchemy-test-other");
      yield* stack.deploy(declare({ serverId: SERVER }));
      expect(fake.writes()).toContain("compose.create");
      yield* stack.destroy();
    }),
  );

  test.provider(
    "leaves to Docker a name its server's listing does not show absent",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        network(null);
        yield* stack.deploy(declare({ serverId: SERVER }));
        expect(sentTo("network.networksToSync")).toBe(1);
        expect(fake.writes()).toContain("compose.create");
        yield* stack.destroy();
      }),
  );

  test.provider("refuses an update that joins a network on another server", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      lacking(SERVER);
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

describe("A Compose's networks, read in its server's Docker", () => {
  test.provider(
    "deploys a network its Docker has with no row while another server has a row of the name",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        dockerOf(null).add(NAME);
        network(SERVER);
        yield* stack.deploy(declare());
        expect(fake.writes()).toContain("compose.create");
        yield* stack.destroy();
      }),
  );

  test.provider(
    "deploys an existing macvlan network the listing leaves out while another server has a row of the name",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        // Dokploy lists only bridge and overlay networks as importable.
        dockerOf(null).add(NAME);
        network(SERVER);
        intercepts["network.networksToSync"] = () =>
          ok({ importable: [], missing: [], changed: [] });
        yield* stack.deploy(declare());
        expect(sentTo("network.networksToSync")).toBe(1);
        expect(fake.writes()).toContain("compose.create");
        yield* stack.destroy();
      }),
  );

  test.provider("refuses a network whose stale row is all its server has", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      // Docker lost the network under its row on the Compose's server.
      network(SERVER, NAME, true);
      network(null);
      const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkOnOtherServer",
        serverId: SERVER,
        networkServerId: null,
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "reads a server's networks only between two reads of its node",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        network(SERVER);
        // The listing answers, but the server's address then reaches another machine.
        intercepts["network.networksToSync"] = () => {
          fake.servers.get(SERVER)!.nodes = ["node-2"];
          return undefined;
        };
        const error = yield* deployFailure(stack.deploy(declare({ serverId: SERVER })));
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkReadUnframed",
          networkName: NAME,
          serverId: SERVER,
          nodeId: "node-remote",
        });
        expect(fake.writes()).toEqual([]);
      }),
  );
});

describe("A Compose on the Dokploy server and the server list", () => {
  test.provider(
    "reads no server list for a network the Dokploy server's Docker has",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        dockerOf(null).add(NAME);
        yield* stack.deploy(declare());
        expect(sentTo("server.all")).toBe(0);
        yield* stack.destroy();
      }),
  );

  test.provider("deploys when Dokploy refuses the API key the server list", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      lacking(null);
      network(SERVER);
      intercepts["server.all"] = () => denial("server.all");
      yield* stack.deploy(declare());
      expect(sentTo("server.all")).toBe(1);
      expect(fake.writes()).toContain("compose.create");
      yield* stack.destroy();
    }),
  );

  test.provider("fails on a server list refused by anything but Dokploy", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      lacking(null);
      network(SERVER);
      // A refusal that is not Dokploy's JSON error of this procedure.
      intercepts["server.all"] = () => denial("server.one");
      yield* deployFailure(stack.deploy(declare()));
      expect(fake.writes()).toEqual([]);
    }),
  );
});

describe("A Compose's network modes and interpolated names", () => {
  const unused: ReadonlyArray<readonly [string, string]> = [
    ["literal", PLAIN + `networks:\n  spare: { external: true, name: ${NAME} }\n`],
    [
      "beside a service whose networks interpolate",
      file(NAME)
        .replace("networks: [shared]", 'networks: ["${KEY}"]')
        .replace("  shared:", "  internal: {}\n  shared:"),
    ],
  ];
  for (const [what, composeFile] of unused) {
    test.provider(
      `deploys an external network no service is shown to join, ${what}`,
      (stack: ScratchStack) =>
        Effect.gen(function* () {
          reset();
          lacking(null);
          network(SERVER);
          yield* stack.deploy(declare({ composeFile, env: { KEY: "internal" } }));
          expect(fake.writes()).toContain("compose.deploy");
          yield* stack.destroy();
        }),
    );
  }

  const unknownExternal: ReadonlyArray<readonly [string, string]> = [
    ["name", '  lan: { external: true, name: "${EXT_NAME}" }'],
    ["legacy name", '  lan: { external: { name: "${EXT_NAME}" } }'],
  ];
  for (const [what, declaration] of unknownExternal) {
    test.provider(
      `deploys any mode while a joined external network's ${what} interpolates`,
      (stack: ScratchStack) =>
        Effect.gen(function* () {
          reset();
          lacking(null);
          network(SERVER);
          dockerOf(null).add("local-lan");
          const composeFile =
            withMode(NAME) +
            [
              "  producer:",
              "    image: traefik/whoami:v1.11",
              "    networks: [lan]",
              "networks:",
              declaration,
              "",
            ].join("\n");
          yield* stack.deploy(declare({ composeFile, env: { EXT_NAME: "local-lan" } }));
          expect(fake.writes()).toContain("compose.deploy");
          yield* stack.destroy();
        }),
    );
  }

  test.provider(
    "deploys a mode naming the default network Dokploy adds to a service a domain routes",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        lacking(null);
        network(SERVER);
        const domains = { main: { service: "web", host: "web.example.invalid", port: 80 } };
        const composeFile =
          withMode(NAME).replace("  web:", "  worker:") +
          [
            "  web:",
            "    image: traefik/whoami:v1.11",
            "    networks: [front]",
            "networks:",
            "  front: {}",
            `  default: { name: ${NAME} }`,
            "",
          ].join("\n");
        yield* stack.deploy(declare({ composeFile, domains }));
        expect(fake.writes()).toContain("compose.deploy");
        yield* stack.destroy();
        // Without the domain, no service joins the default network.
        reset();
        lacking(null);
        network(SERVER);
        const error = yield* deployFailure(stack.deploy(declare({ composeFile })));
        expect(error).toMatchObject({ _tag: "Dokploy.NetworkOnOtherServer", networkName: NAME });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider("refuses a mode while another service's mode is empty", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      lacking(null);
      network(SERVER);
      const composeFile =
        withMode(NAME) + '  peer:\n    image: traefik/whoami:v1.11\n    network_mode: ""\n';
      const error = yield* deployFailure(stack.deploy(declare({ composeFile })));
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkOnOtherServer", networkName: NAME });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "deploys any mode while a joined network's aliases interpolate",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        lacking(null);
        network(SERVER);
        const composeFile =
          withMode(NAME) +
          [
            "  producer:",
            "    image: traefik/whoami:v1.11",
            "    networks:",
            "      lan:",
            '        aliases: ["${ALIAS}"]',
            "networks:",
            "  lan: { name: local-lan }",
            "",
          ].join("\n");
        yield* stack.deploy(declare({ composeFile, env: { ALIAS: "local-alias" } }));
        expect(fake.writes()).toContain("compose.deploy");
        yield* stack.destroy();
      }),
  );

  test.provider(
    "refuses a literal name with a dollar that starts no interpolation",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        lacking(null, "lan-$5");
        network(SERVER, "lan-$5");
        const error = yield* deployFailure(stack.deploy(declare({ composeFile: file("lan-$5") })));
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkOnOtherServer",
          networkName: "lan-$5",
        });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider(
    "refuses a service's network mode that names a network elsewhere",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        lacking(SERVER);
        network(null);
        const error = yield* deployFailure(
          stack.deploy(declare({ serverId: SERVER, composeFile: withMode(NAME) })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.NetworkOnOtherServer",
          networkName: NAME,
          networkServerId: null,
        });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider("refuses such a network mode on an update", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      lacking(SERVER);
      network(null);
      yield* stack.deploy(declare({ serverId: SERVER, composeFile: PLAIN }));
      const writes = fake.writes();
      const error = yield* deployFailure(
        stack.deploy(declare({ serverId: SERVER, composeFile: withMode(NAME) })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.NetworkOnOtherServer" });
      expect(fake.writes()).toEqual(writes);
      yield* stack.destroy();
    }),
  );

  for (const mode of ["host", "none", "bridge", "service:db", "container:box"]) {
    test.provider(`reads no network for the mode ${mode}`, (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare({ serverId: SERVER, composeFile: withMode(mode) }));
        expect(fake.sent.filter((call) => call.procedure.startsWith("network."))).toEqual([]);
        yield* stack.destroy();
      }),
    );
  }

  /** A file whose `web` makes the network `made` and whose `worker` runs in the mode `mode`. */
  const making = (made: string, mode: string) =>
    [
      "services:",
      "  web:",
      "    image: traefik/whoami:v1.11",
      "    networks: [shared]",
      "  worker:",
      "    image: traefik/whoami:v1.11",
      `    network_mode: ${mode}`,
      "networks:",
      "  shared:",
      `    name: ${made}`,
      "",
    ].join("\n");

  test.provider(
    "deploys a network mode that names a network the file makes",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        lacking(null);
        network(SERVER);
        yield* stack.deploy(declare({ composeFile: making(NAME, NAME) }));
        expect(fake.writes()).toContain("compose.create");
        yield* stack.destroy();
      }),
  );

  test.provider("still refuses a network mode the file does not make", (stack: ScratchStack) =>
    Effect.gen(function* () {
      reset();
      lacking(null);
      network(SERVER);
      const error = yield* deployFailure(
        stack.deploy(declare({ composeFile: making("alchemy-test-own", NAME) })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.NetworkOnOtherServer",
        networkName: NAME,
        networkServerId: SERVER,
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  /** A file whose `consumer` runs in the mode `mode` and whose `producer` joins the default network. */
  const besideDefault = (mode: string) =>
    [
      "services:",
      "  consumer:",
      "    image: traefik/whoami:v1.11",
      `    network_mode: ${mode}`,
      "  producer:",
      "    image: traefik/whoami:v1.11",
      "",
    ].join("\n");

  /** A row of `mode` on SERVER whose Docker network the Dokploy server lacks. */
  const elsewhere = (mode: string) => {
    lacking(null, mode);
    network(SERVER, mode);
  };

  test.provider(
    "takes on an update only the recorded project's default network as the file's",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* stack.deploy(declare({ composeFile: PLAIN }));
        const sibling = `${first.appName.slice(0, -7)}-zzzzzz_default`;
        for (const mode of ["accounts-prod_default", sibling]) {
          elsewhere(mode);
          const writes = fake.writes();
          const error = yield* deployFailure(
            stack.deploy(declare({ composeFile: besideDefault(mode) })),
          );
          expect(error).toMatchObject({ _tag: "Dokploy.NetworkOnOtherServer", networkName: mode });
          expect(fake.writes()).toEqual(writes);
        }
        const own = `${first.appName}_default`;
        elsewhere(own);
        const count = fake.writes().length;
        yield* stack.deploy(declare({ composeFile: besideDefault(own) }));
        expect(fake.writes().slice(count)).toEqual(
          expect.arrayContaining(["compose.update", "compose.deploy"]),
        );
        yield* stack.destroy();
      }),
  );

  test.provider(
    "takes on an update only the recorded project's unnamed network as the file's",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* stack.deploy(declare({ composeFile: PLAIN }));
        const joining = (mode: string) =>
          withMode(mode) +
          [
            "  producer:",
            "    image: traefik/whoami:v1.11",
            "    networks: [team_lan]",
            "networks:",
            "  team_lan: {}",
            "",
          ].join("\n");
        const own = `${first.appName}_team_lan`;
        const other = `${first.appName}-peer_team_lan`;
        for (const mode of [own, other]) elsewhere(mode);
        yield* stack.deploy(declare({ composeFile: joining(own) }));
        const writes = fake.writes();
        const error = yield* deployFailure(stack.deploy(declare({ composeFile: joining(other) })));
        expect(error).toMatchObject({ _tag: "Dokploy.NetworkOnOtherServer", networkName: other });
        expect(fake.writes()).toEqual(writes);
        yield* stack.destroy();
      }),
  );

  test.provider(
    "takes on a create only a default network of the generated project name as the file's",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        elsewhere("accounts-prod_default");
        const error = yield* deployFailure(
          stack.deploy(declare({ composeFile: besideDefault("accounts-prod_default") })),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.NetworkOnOtherServer" });
        expect(fake.writes()).toEqual([]);
        // A create whose answer is lost leaves the generated name in a row.
        fake.intercepts["compose.create"] = (_body, _url, real) => {
          delete fake.intercepts["compose.create"];
          real();
          return lost;
        };
        yield* deployFailure(stack.deploy(declare({ composeFile: PLAIN })));
        const own = `${fake.rows.get("cmp1")!.appName}_default`;
        elsewhere(own);
        yield* stack.deploy(declare({ composeFile: besideDefault(own) }));
        expect(fake.writes()).toContain("compose.deploy");
        yield* stack.destroy();
      }),
  );

  // Compose fills in an interpolation at deploy, so no value of one is
  // known before it, and none makes a refusal.
  const unknownMade: ReadonlyArray<readonly [string, string, ComposeProps["env"]]> = [
    ["a variable the deploy sets", making("private${HOME:+-app}", NAME), {}],
    ["a variable it uses twice", making("lan-${STAGE}-${STAGE}", "lan-prod-dev"), {}],
    ["a nested default", making("private-${STAGE:-${REGION}}", "accounts-prod"), {}],
    [
      "a flag the env sets",
      making(NAME, NAME).replace("    name:", "    external: ${IS_EXTERNAL}\n    name:"),
      { IS_EXTERNAL: "true" },
    ],
    [
      "a nested flag the env sets false",
      making(NAME, NAME).replace("    name:", "    external: ${OVERRIDE:-${BASE}}\n    name:"),
      { OVERRIDE: "", BASE: "false" },
    ],
    [
      "a list entry the env sets",
      making(NAME, NAME).replace("networks: [shared]", 'networks: ["${NET_KEY}"]'),
      { NET_KEY: "shared" },
    ],
  ];
  for (const [what, composeFile, env] of unknownMade) {
    test.provider(
      `deploys any mode while a network the file makes interpolates ${what}`,
      (stack: ScratchStack) =>
        Effect.gen(function* () {
          reset();
          const mode = composeFile.match(/network_mode: (.*)/)![1]!;
          lacking(null, mode);
          network(SERVER, mode);
          yield* stack.deploy(declare({ composeFile, env }));
          expect(fake.writes()).toContain("compose.deploy");
          yield* stack.destroy();
        }),
    );
  }

  test.provider(
    "refuses a mode that only a network no service joins names",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        lacking(null);
        network(SERVER);
        const composeFile = [
          withMode(NAME),
          "networks:",
          "  unused:",
          `    name: ${NAME}`,
          "",
        ].join("\n");
        const error = yield* deployFailure(stack.deploy(declare({ composeFile, env: {} })));
        expect(error).toMatchObject({ _tag: "Dokploy.NetworkOnOtherServer", networkName: NAME });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider(
    "deploys on the Dokploy server a name that HOME, which the deploy sets, changes",
    (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        // Docker resolves the name to the one the Dokploy server has.
        dockerOf(null).add(`${NAME}-panel`);
        lacking(null);
        network(SERVER);
        yield* stack.deploy(declare({ composeFile: file(`${NAME}\${HOME:+-panel}`), env: {} }));
        expect(fake.writes()).toContain("compose.create");
        yield* stack.destroy();
      }),
  );

  const unknown: ReadonlyArray<readonly [string, string, ComposeProps["env"]]> = [
    ["a variable the env sets", "${NET}", { NET: NAME }],
    ["a redacted variable the env sets", "${NET}", { NET: Redacted.make(NAME) }],
    ["the default of a variable the env sets empty", `\${NET:-${NAME}}`, { NET: "" }],
    ["a bare variable the env sets", "$NET", { NET: NAME }],
    ["with no env declared, which leaves the live one", `\${NET:-${NAME}}`, undefined],
    ["a variable Dokploy sets at deploy", "${APP_NAME}", {}],
    ["a variable that must be set", `\${NET:?${NAME}}`, {}],
    ["a variable the env leaves out, which the deploy may set", `\${NET:-${NAME}}`, {}],
    ["HOME, which the deploy sets", `${NAME}\${HOME:+-panel}`, {}],
    ["PATH, which the deploy sets over the env", "${PATH}", { PATH: NAME }],
  ];
  for (const [what, written, env] of unknown) {
    test.provider(`leaves a name that interpolates to Docker: ${what}`, (stack: ScratchStack) =>
      Effect.gen(function* () {
        reset();
        lacking(SERVER);
        network(null);
        for (const composeFile of [file(written), withMode(written)]) {
          yield* stack.deploy(
            declare({ serverId: SERVER, composeFile, ...(env === undefined ? {} : { env }) }),
          );
        }
        expect(fake.writes()).toEqual(expect.arrayContaining(["compose.create", "compose.update"]));
        yield* stack.destroy();
      }),
    );
  }
});

describe("networkReferences", () => {
  /** The project of a Compose whose appName is `alchemy-test`. */
  const isProject = (name: string) => name === "alchemy-test";

  it.effect("reads a dollar as Compose does", () =>
    Effect.gen(function* () {
      const names = (name: string) =>
        Effect.map(parseComposeFile(file(name)), (model) =>
          networkReferences(model, isProject, []).map((reference) => reference.name),
        );
      // A dollar before neither a brace, a letter, `_` nor another dollar is itself.
      expect(yield* names("lan-$5")).toEqual(["lan-$5"]);
      expect(yield* names("lan-$-x$")).toEqual(["lan-$-x$"]);
      expect(yield* names("lan-$$5")).toEqual(["lan-$5"]);
      expect(yield* names("lan-$$NET")).toEqual(["lan-$NET"]);
      for (const name of ["lan-$NET", "lan-$_net", "lan-${NET}", "lan-${"]) {
        expect(yield* names(name)).toEqual([]);
      }
    }),
  );

  it.effect("names the networks a file joins by their Docker names", () =>
    Effect.gen(function* () {
      const model = yield* parseComposeFile(
        [
          "services:",
          "  web:",
          "    image: traefik/whoami:v1.11",
          "    networks: [named, bykey, legacy, escaped, dokploy]",
          "  api:",
          "    image: traefik/whoami:v1.11",
          '    networks: ["${NET}", own]',
          "  box:",
          "    image: traefik/whoami:v1.11",
          "    network_mode: alchemy-test-mode",
          "  side:",
          "    image: traefik/whoami:v1.11",
          "    network_mode: service:web",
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
          "  escaped:",
          "    external: true",
          "    name: alchemy-test-$${NETWORK}-x",
          "  interpolated:",
          "    external: true",
          "    name: ${NETWORK}",
          "  dokploy:",
          "    external: true",
          "    name: dokploy-network",
          "  unused:",
          "    external: true",
          "    name: alchemy-test-unused",
          "",
        ].join("\n"),
      );
      // `api`'s networks interpolate, so the file shows no service joins
      // `interpolated` or `unused`, and `box`'s mode may name a network it makes.
      expect(networkReferences(model, isProject, [])).toEqual([
        { name: "alchemy-test-named", written: "alchemy-test-named" },
        { name: "bykey", written: "bykey" },
        { name: "alchemy-test-legacy", written: "alchemy-test-legacy" },
        { name: "alchemy-test-${NETWORK}-x", written: "alchemy-test-$${NETWORK}-x" },
      ]);
    }),
  );

  it.effect("counts the default network Dokploy adds to a service a domain routes", () =>
    Effect.gen(function* () {
      const model = yield* parseComposeFile(
        [
          "services:",
          "  web:",
          "    image: traefik/whoami:v1.11",
          "    networks: [front]",
          "  box:",
          "    image: traefik/whoami:v1.11",
          "    network_mode: alchemy-test-own",
          "networks:",
          "  front: {}",
          "  default:",
          "    name: alchemy-test-own",
          "",
        ].join("\n"),
      );
      const names = (routed: ReadonlyArray<string> | undefined) =>
        networkReferences(model, isProject, routed).map((reference) => reference.name);
      expect(names([])).toEqual(["alchemy-test-own"]);
      expect(names(["web"])).toEqual([]);
      // Routed services that are not known may join it too.
      expect(names(undefined)).toEqual([]);
    }),
  );

  it.effect("checks only the external networks a service is shown to join", () =>
    Effect.gen(function* () {
      const names = (lines: ReadonlyArray<string>) =>
        Effect.map(
          parseComposeFile(
            [
              "services:",
              "  web:",
              "    image: traefik/whoami:v1.11",
              ...lines,
              "networks:",
              "  default:",
              "    external: true",
              "    name: alchemy-test-default",
              "  lan:",
              "    external: true",
              "    name: alchemy-test-lan",
              "  spare:",
              "    external: true",
              "    name: alchemy-test-spare",
              "",
            ].join("\n"),
          ),
          (model) => networkReferences(model, isProject, []).map((reference) => reference.name),
        );
      expect(yield* names([])).toEqual(["alchemy-test-default"]);
      expect(yield* names(["    networks: [lan]"])).toEqual(["alchemy-test-lan"]);
      expect(yield* names(["    networks:", "      lan: { aliases: [web] }"])).toEqual([
        "alchemy-test-lan",
      ]);
      expect(yield* names(['    networks: [lan, "${KEY}"]'])).toEqual(["alchemy-test-lan"]);
      expect(yield* names(['    networks: ["${KEY}"]'])).toEqual([]);
      expect(yield* names(["    network_mode: host"])).toEqual([]);
      expect(yield* names(["    network_mode: ${MODE}", "    networks: [lan]"])).toEqual([]);
    }),
  );

  it.effect("checks no network mode that may name a network the file makes", () =>
    Effect.gen(function* () {
      const names = (own: string) =>
        Effect.map(
          parseComposeFile(
            [
              "services:",
              "  own:",
              "    image: traefik/whoami:v1.11",
              "    network_mode: alchemy-test-own",
              "  other:",
              "    image: traefik/whoami:v1.11",
              "    network_mode: alchemy-test-other",
              "  web:",
              "    image: traefik/whoami:v1.11",
              "    networks: [own]",
              "networks:",
              "  own:",
              `    name: ${own}`,
              "  unnamed: {}",
              "",
            ].join("\n"),
          ),
          (model) => networkReferences(model, isProject, []).map((reference) => reference.name),
        );
      expect(yield* names("alchemy-test-own")).toEqual(["alchemy-test-other"]);
      // While the name it makes interpolates, either mode may name it.
      expect(yield* names("${OWN}")).toEqual([]);
      expect(yield* names("alchemy-test-${OWN}")).toEqual([]);
    }),
  );

  // What a service joins, as a file may write it: a mode is checked only
  // while every network a service may join is known.
  const joins: ReadonlyArray<readonly [string, ReadonlyArray<string>, ReadonlyArray<string>]> = [
    ["a literal list", ["    networks: [lan]"], ["alchemy-test-other"]],
    [
      "a literal mapping",
      ["    networks:", "      lan: { aliases: [web] }"],
      ["alchemy-test-other"],
    ],
    ["a list entry that interpolates", ['    networks: ["${KEY}"]'], []],
    ["a mapping value that interpolates", ["    networks:", "      lan: ${LAN}"], []],
    [
      "a nested list entry that interpolates",
      ["    networks:", '      lan: { aliases: ["${ALIAS}"] }'],
      [],
    ],
    [
      "a nested mapping value that interpolates",
      ["    networks:", '      lan: { driver_opts: { mtu: "${MTU}" } }'],
      [],
    ],
    [
      "a nested mapping key that looks like one",
      ["    networks:", "      lan: { driver_opts: { $KEY: x } }"],
      ["alchemy-test-other"],
    ],
    ["a mode that interpolates", ["    network_mode: ${MODE}"], []],
    // An empty mode is none: the service joins the default network.
    ["an empty mode", ['    network_mode: ""'], ["alchemy-test-lan", "alchemy-test-other"]],
  ];
  for (const [what, lines, expected] of joins) {
    it.effect(`reads the networks of a service with ${what}`, () =>
      Effect.gen(function* () {
        const model = yield* parseComposeFile(
          [
            "services:",
            "  web:",
            "    image: traefik/whoami:v1.11",
            ...lines,
            "  box:",
            "    image: traefik/whoami:v1.11",
            "    network_mode: alchemy-test-lan",
            "  other:",
            "    image: traefik/whoami:v1.11",
            "    network_mode: alchemy-test-other",
            "networks:",
            "  lan:",
            "    name: alchemy-test-lan",
            "",
          ].join("\n"),
        );
        expect(networkReferences(model, isProject, []).map((reference) => reference.name)).toEqual(
          expected,
        );
      }),
    );
  }

  // What the file names with a service in the network mode of its network
  // \`lan\`, and with none: an external network is named, one Compose makes
  // supplies the mode, and one whose flag is not known does neither.
  const external: ReadonlyArray<readonly [string, ReadonlyArray<string>, ReadonlyArray<string>]> = [
    ["true", ["alchemy-test-lan"], ["alchemy-test-lan"]],
    ["YES", ["alchemy-test-lan"], ["alchemy-test-lan"]],
    ['"on"', ["alchemy-test-lan"], ["alchemy-test-lan"]],
    ["false", [], []],
    ["Off", [], []],
    // Compose fails on such a flag, and one that interpolates is not known.
    ["maybe", [], []],
    ["${FLAG}", [], []],
    ["${FLAG:-true}", [], []],
  ];
  for (const [flag, withMode, without] of external) {
    it.effect(`reads external: ${flag} as Compose does`, () =>
      Effect.gen(function* () {
        const names = (box: ReadonlyArray<string>) =>
          Effect.map(
            parseComposeFile(
              [
                "services:",
                "  web:",
                "    image: traefik/whoami:v1.11",
                "    networks: [lan]",
                ...box,
                "networks:",
                "  lan:",
                `    external: ${flag}`,
                "    name: alchemy-test-lan",
                "",
              ].join("\n"),
            ),
            (model) => networkReferences(model, isProject, []).map((reference) => reference.name),
          );
        const box = [
          "  box:",
          "    image: traefik/whoami:v1.11",
          "    network_mode: alchemy-test-lan",
        ];
        expect(yield* names(box)).toEqual(withMode);
        expect(yield* names([])).toEqual(without);
      }),
    );
  }

  it.effect("takes the project's networks a service joins, the default included", () =>
    Effect.gen(function* () {
      const parse = (lines: ReadonlyArray<string>) =>
        parseComposeFile(
          [
            "services:",
            "  box:",
            "    image: traefik/whoami:v1.11",
            "    network_mode: alchemy-test_default",
            "  other:",
            "    image: traefik/whoami:v1.11",
            "    network_mode: alchemy-test-other_default",
            ...lines,
            "",
          ].join("\n"),
        );
      const names = (model: Parameters<typeof networkReferences>[0]) =>
        networkReferences(model, isProject, []).map((reference) => reference.name);
      // No service joins a network, so the project makes none.
      expect(names(yield* parse([]))).toEqual([
        "alchemy-test_default",
        "alchemy-test-other_default",
      ]);
      // A service with no networks joins <project>_default, the project being the
      // appName, and another project's default stays another network.
      const joined = ["  web:", "    image: traefik/whoami:v1.11"];
      expect(names(yield* parse(joined))).toEqual(["alchemy-test-other_default"]);
      // A name set for the default replaces <project>_default.
      const named = [...joined, "networks:", "  default:", "    name: alchemy-test-own"];
      expect(names(yield* parse(named))).toEqual([
        "alchemy-test_default",
        "alchemy-test-other_default",
      ]);
      // A network no service joins is not made, the key's name included.
      const unused = ["networks:", "  extra: {}"];
      expect(names(yield* parse(unused))).toEqual([
        "alchemy-test_default",
        "alchemy-test-other_default",
      ]);
    }),
  );
});

describe("the networks Dokploy and Compose make a Compose join", () => {
  for (const destination of [null, SERVER]) {
    const where = at(destination);
    const other = destination === null ? SERVER : null;
    const place = destination === null ? "panel" : "remote";
    const domains = { main: { service: "web", host: "web.example.invalid", port: 80 } };
    const shared = `{ external: true, name: ${NAME} }`;

    test.provider(
      `checks not the name a file gives dokploy-network, which Dokploy replaces, on the ${place}`,
      (stack: ScratchStack) =>
        Effect.gen(function* () {
          reset();
          lacking(destination);
          network(other);
          dockerOf(destination).add("dokploy-network");
          const composeFile =
            PLAIN +
            "    networks: [dokploy-network]\nnetworks:\n" +
            `  dokploy-network: ${shared}\n`;
          yield* stack.deploy(declare({ ...where, composeFile, domains }));
          expect(fake.writes()).toContain("compose.deploy");
          yield* stack.destroy();
        }),
    );

    test.provider(
      `counts no default join for an empty mode, so an unused external default is not checked, on the ${place}`,
      (stack: ScratchStack) =>
        Effect.gen(function* () {
          reset();
          lacking(destination);
          network(other);
          const composeFile = withMode('""') + `networks:\n  default: ${shared}\n`;
          yield* stack.deploy(declare({ ...where, composeFile }));
          expect(fake.writes()).toContain("compose.deploy");
          yield* stack.destroy();
        }),
    );

    test.provider(
      `passes local external, routed mapping, empty and special modes on the ${place}`,
      (stack: ScratchStack) =>
        Effect.gen(function* () {
          reset();
          lacking(destination);
          network(other);
          dockerOf(destination).add("local-edge");
          const composeFile = [
            "services:",
            "  web:",
            "    image: traefik/whoami:v1.11",
            "    networks: { edge: { aliases: [site] } }",
            "  worker:",
            "    image: traefik/whoami:v1.11",
            `    network_mode: ${NAME}`,
            ...["host", "none", "service:web", "container:existing-box", '""'].flatMap(
              (mode, i) => [
                `  svc${i}:`,
                "    image: traefik/whoami:v1.11",
                `    network_mode: ${mode}`,
                ...(mode === '""' ? ["    networks: [edge]"] : []),
              ],
            ),
            "networks:",
            "  edge: { external: true, name: local-edge }",
            `  default: { name: ${NAME} }`,
            "",
          ].join("\n");
          yield* stack.deploy(declare({ ...where, composeFile, domains }));
          expect(fake.writes()).toContain("compose.deploy");
          yield* stack.destroy();
        }),
    );
  }
});
