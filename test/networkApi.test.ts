import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as NetworkApi from "../src/api/network.ts";
import { against, failAgainst, fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";

// `network.*` against the probe's answers (`probes/fixtures/compose/docker/`).

const fixture = (name: string) => fixtureReply(`compose/docker/${name}`);

const NETWORK_ID = "o02WodVUwZt3vVrAXNqSJ";

const INPUT = {
  name: "alchemy-test-compose-net-a094c5dc",
  driver: "bridge",
  internal: false,
  attachable: true,
  enableIPv6: false,
} as const;

/** The probe kept the types of `EnableIPv6` and `Containers`, not their values. */
const inspectReply = (): Reply => {
  const reply = fixture("network.inspect.bridge");
  return { ...reply, body: { ...(reply.body as object), EnableIPv6: false, Containers: {} } };
};

/** The probe kept the type of each row's `serverId`, `null`, not its value. */
const allReply = (): Reply => {
  const reply = fixture("network.all");
  return {
    ...reply,
    body: (reply.body as Array<object>).map((row) => ({ ...row, serverId: null })),
  };
};

describe("network rows", () => {
  it.effect("decodes a created row, whose dockerId is still null", () =>
    Effect.gen(function* () {
      const row = yield* against(
        "network.create",
        fixture("network.create.bridge"),
        NetworkApi.create(INPUT),
      );
      expect(row).toEqual({
        networkId: NETWORK_ID,
        name: INPUT.name,
        dockerId: null,
        serverId: null,
      });
    }),
  );

  it.effect("decodes network.one and network.all", () =>
    Effect.gen(function* () {
      const row = yield* against(
        "network.one",
        fixture("network.one.bridge"),
        NetworkApi.one(NETWORK_ID),
      );
      expect(row.name).toBe(INPUT.name);
      const rows = yield* against("network.all", allReply(), NetworkApi.all());
      expect(rows.map((entry) => entry.networkId)).toEqual([NETWORK_ID]);
    }),
  );

  it.effect("decodes the Docker network network.inspect answers", () =>
    Effect.gen(function* () {
      const docker = yield* against(
        "network.inspect",
        inspectReply(),
        NetworkApi.inspect(NETWORK_ID),
      );
      expect(docker).toEqual({
        Id: "b19ab602d843b81f7ff893f4afe5c7d57729bb0e090c32cb673b3e153f2decef",
        Name: INPUT.name,
        Driver: "bridge",
        Internal: false,
        Attachable: true,
        EnableIPv6: false,
        Containers: {},
      });
    }),
  );

  it.effect("decodes an overlay network no container uses, whose Containers is null", () =>
    Effect.gen(function* () {
      const reply = fixture("network.inspect.overlay");
      const docker = yield* against(
        "network.inspect",
        { ...reply, body: { ...(reply.body as object), EnableIPv6: false } },
        NetworkApi.inspect(NETWORK_ID),
      );
      expect(docker).toMatchObject({ Driver: "overlay", Containers: null });
    }),
  );

  it.effect("decodes an overlay network's containers with Docker's load balancer", () =>
    Effect.gen(function* () {
      const reply = fixture("network.inspect.overlay-compose");
      const docker = yield* against(
        "network.inspect",
        { ...reply, body: { ...(reply.body as object), EnableIPv6: false } },
        NetworkApi.inspect(NETWORK_ID),
      );
      const name = docker.Name;
      expect(docker.Containers).toEqual({
        e760e3c94fcd53d1a6823e83ff835779335eabc7d8672b2ac5b96e26cb5ce465: {
          Name: expect.stringMatching(/-pong-1$/),
        },
        [`lb-${name}`]: { Name: `${name}-endpoint` },
      });
    }),
  );

  it.effect("decodes the row network.remove answers", () =>
    Effect.gen(function* () {
      const removed = yield* against(
        "network.remove",
        fixture("network.remove.unused"),
        NetworkApi.remove(NETWORK_ID),
      );
      expect(removed).toEqual({ networkId: NETWORK_ID });
    }),
  );
});

describe("network refusals", () => {
  it.effect.each(["network.create.duplicate", "network.create.reserved"])(
    "reads %s as a name Docker already has, without Docker's text",
    (name) =>
      Effect.gen(function* () {
        const error = yield* failAgainst("network.create", fixture(name), NetworkApi.create(INPUT));
        expect(error).toEqual(new NetworkApi.NetworkNameTaken({ networkName: INPUT.name }));
      }),
  );

  it.effect("reads the 404 of network.one as not found", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "network.one",
        fixture("network.one.after-remove"),
        NetworkApi.one(NETWORK_ID),
      );
      expect(error).toEqual(new NetworkApi.NetworkNotFound({ networkId: NETWORK_ID }));
    }),
  );

  it.effect("reads active endpoints on network.remove as in use, without container names", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "network.remove",
        fixture("network.remove.in-use"),
        NetworkApi.remove(NETWORK_ID),
      );
      expect(error).toEqual(new NetworkApi.NetworkInUse({ networkId: NETWORK_ID }));
      expect(error.message).not.toContain("box-1");
    }),
  );

  it.effect("reads Docker's 404 on network.inspect as a missing Docker network", () =>
    Effect.gen(function* () {
      const missing = refusal(
        "network.inspect",
        400,
        `(HTTP code 404) no such network - network ${INPUT.name} not found `,
      );
      const error = yield* failAgainst("network.inspect", missing, NetworkApi.inspect(NETWORK_ID));
      expect(error).toEqual(new NetworkApi.DockerNetworkMissing({ networkId: NETWORK_ID }));
      // Any other refusal is not read as missing.
      const other = refusal("network.inspect", 400, "(HTTP code 500) server error - boom ");
      const failed = yield* failAgainst("network.inspect", other, NetworkApi.inspect(NETWORK_ID));
      expect(failed).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
    }),
  );
});
