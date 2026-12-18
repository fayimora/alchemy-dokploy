import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted, References } from "effect";
import * as DestinationApi from "../src/api/destination.ts";
import { against, failAgainst, fakeDokploy, fixtureReply, type Reply } from "./fakeDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// Fixtures are under `probes/fixtures/backups/destination/`. Every answer of
// the destination router carries both keys; the fixtures replace them, so
// each test plants made-up canaries in the keys, the extra rclone flags and
// the endpoint's user info.

const CANARY = "alchemy-test-dest-canary-41c7";

const fixture = (name: string) => fixtureReply(`backups/destination/${name}`);

/** A destination answer with a canary wherever Dokploy can put a secret. */
const withSecrets = (reply: Reply): Reply => {
  const plant = (row: any) => ({
    ...row,
    accessKey: CANARY,
    secretAccessKey: CANARY,
    encryptionEnabled: true,
    encryptionKey: CANARY,
    additionalFlags: [`--s3-session-token=${CANARY}`],
    endpoint: `http://user:${CANARY}@Alchemy-Test-Minio.invalid:9000/?token=${CANARY}#${CANARY}`,
  });
  const body = Array.isArray(reply.body) ? reply.body.map(plant) : plant(reply.body);
  return { ...reply, body };
};

describe("destination reads", () => {
  it.effect("decodes a destination without its keys or flag values", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "destination.one",
        withSecrets(fixture("destination.one")),
        DestinationApi.one("H3KlFuffL9As8zyyOcVMX"),
      );
      expect(read).toEqual({
        destinationId: "H3KlFuffL9As8zyyOcVMX",
        name: "alchemy-test-backup-dest-8ec1c13d",
        provider: "Minio",
        bucket: "alchemy-test-backup-bucket",
        region: "us-east-1",
        endpoint: "http://alchemy-test-minio.invalid:9000",
        hasUnsafeEndpoint: true,
        hasAdditionalFlags: true,
        organizationId: "Q0rhyolKxNbedLPQkai8I",
      });
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );

  it.effect("lists the organization's destinations, flags only as set or not", () =>
    Effect.gen(function* () {
      const rows = yield* against(
        "destination.all",
        fixture("destination.all"),
        DestinationApi.all(),
      );
      expect(rows.map((row) => [row.destinationId, row.hasAdditionalFlags])).toEqual([
        ["WWObIlXbzItwVEAscrhx2", false],
      ]);
      const planted = yield* against(
        "destination.all",
        withSecrets(fixture("destination.all")),
        DestinationApi.all(),
      );
      expect(JSON.stringify(planted)).not.toContain("canary");
    }),
  );

  it.effect.each([
    ["user info", "http://user:secret@minio.invalid:9000", true],
    ["a user alone", "http://user@minio.invalid:9000", true],
    ["a query", "http://minio.invalid:9000/?token=x", true],
    ["a fragment", "http://minio.invalid:9000#x", true],
    ["a bare question mark", "http://minio.invalid:9000/?", true],
    ["only scheme, host, port and path", "http://minio.invalid:9000/base/", false],
  ])("decodes an endpoint with %s, %s, as unsafe: %s", ([, endpoint, unsafe]) =>
    Effect.gen(function* () {
      const reply = fixture("destination.one");
      const read = yield* against(
        "destination.one",
        { ...reply, body: { ...(reply.body as object), endpoint } },
        DestinationApi.one("H3KlFuffL9As8zyyOcVMX"),
      );
      expect(read.hasUnsafeEndpoint).toBe(unsafe);
      expect(read.endpoint).not.toMatch(/[@?#]/);
    }),
  );

  it.effect("reads a missing destination as DestinationNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "destination.one",
        fixture("destination.one.not-found"),
        DestinationApi.one("gone"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DestinationNotFound", destinationId: "gone" });
    }),
  );
});

describe("storageEndpoint", () => {
  it.each([
    ["http://minio:9000", "http://minio:9000"],
    ["HTTPS://S3.Example.invalid:443/", "https://s3.example.invalid"],
    ["s3.example.invalid", "https://s3.example.invalid"],
    ["https://s3.example.invalid/base//", "https://s3.example.invalid/base"],
    ["https://key:secret@s3.example.invalid?x=1#y", "https://s3.example.invalid"],
    ["  http://minio:9000  ", "http://minio:9000"],
  ])("writes %s as %s", (endpoint, expected) => {
    expect(DestinationApi.storageEndpoint(endpoint)).toBe(expected);
  });

  it("is undefined for what is not a URL", () => {
    expect(DestinationApi.storageEndpoint("http://")).toBeUndefined();
    expect(DestinationApi.storageEndpoint("")).toBeUndefined();
  });
});

describe("destination writes", () => {
  const input = {
    name: "alchemy-test-dest",
    provider: "Minio",
    accessKey: Redacted.make(`access-${CANARY}`),
    secretAccessKey: Redacted.make(`secret-${CANARY}`),
    bucket: "alchemy-test-bucket",
    region: "us-east-1",
    endpoint: "http://minio.invalid:9000",
  };

  it.effect("creates with no extra flags, sending the keys only in the request", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "destination.create": withSecrets(fixture("destination.create")),
      });
      const created = yield* DestinationApi.create(input).pipe(Effect.provide(fake.layer));
      expect(fake.bodies["destination.create"]).toEqual([
        {
          ...input,
          accessKey: `access-${CANARY}`,
          secretAccessKey: `secret-${CANARY}`,
          additionalFlags: [],
        },
      ]);
      expect(created.destinationId).toBe("H3KlFuffL9As8zyyOcVMX");
      expect(JSON.stringify(created)).not.toContain("canary");
    }),
  );

  it.effect.each(["destination.create.bad-flag", "destination.create.missing-fields"])(
    "reads %s as DestinationInputRefused",
    (name) =>
      Effect.gen(function* () {
        const error = yield* failAgainst(
          "destination.create",
          fixture(name),
          DestinationApi.create(input),
        );
        expect(error._tag).toBe("Dokploy.DestinationInputRefused");
        expect(JSON.stringify(error)).not.toContain("canary");
      }),
  );

  it.effect("removes a destination and answers its id; a missing one is DestinationNotFound", () =>
    Effect.gen(function* () {
      const removed = yield* against(
        "destination.remove",
        withSecrets(fixture("destination.remove")),
        DestinationApi.remove("H3KlFuffL9As8zyyOcVMX"),
      );
      expect(removed).toBe("H3KlFuffL9As8zyyOcVMX");
      const error = yield* failAgainst(
        "destination.remove",
        fixture("destination.remove.not-found"),
        DestinationApi.remove("gone"),
      );
      expect(error._tag).toBe("Dokploy.DestinationNotFound");
    }),
  );
});

describe("secrets in logs and spans", () => {
  it.effect("neither logs nor traces a key, a flag or the endpoint's user info", () =>
    Effect.gen(function* () {
      const { logger, logged } = recordingLogger();
      const debug = Layer.mergeAll(
        fakeDokploy({
          "destination.one": withSecrets(fixture("destination.one")),
          "destination.create": fixture("destination.create.bad-flag"),
        }).layer,
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const traced = recordingTracer();
      const run = <A, E>(call: Effect.Effect<A, E, any>) =>
        Effect.exit(call.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug)));
      const read = yield* run(DestinationApi.one("H3KlFuffL9As8zyyOcVMX"));
      const created = yield* run(
        DestinationApi.create({
          name: "n",
          provider: "Minio",
          accessKey: Redacted.make(CANARY),
          secretAccessKey: Redacted.make(CANARY),
          bucket: "b",
          region: "r",
          endpoint: "http://minio.invalid",
        }),
      );
      expect(read._tag).toBe("Success");
      expect(created._tag).toBe("Failure");
      expect(JSON.stringify([read, created])).not.toContain("canary");
      expect(logged.some((line) => line.includes(CANARY))).toBe(false);
      expect(traced.spans.some((span) => exportedWithValue(span).includes(CANARY))).toBe(false);
      expect(traced.spans.map((span) => span.name)).toEqual(
        expect.arrayContaining(["Dokploy.destination.one", "Dokploy.destination.create"]),
      );
    }),
  );
});
