import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { databaseProvider } from "../src/internal/Database.ts";
import {
  checkImage,
  DatabaseImageChangeRefused,
  DatabasePasswordUnconfirmed,
  imageChange,
  parseImage,
} from "../src/internal/DatabaseChecks.ts";
import { MYSQL } from "../src/MySQL.ts";
import { POSTGRES, type PostgresProps } from "../src/Postgres.ts";
import { postgresMountPath } from "./fakePostgres.ts";

describe("password change messages", () => {
  it("never tells Mongo to run a password change again blindly", () => {
    const unconfirmed = (engine: "postgres" | "mongo") =>
      new DatabasePasswordUnconfirmed({ engine, databaseId: "db1", row: "unchanged" }).message;
    expect(unconfirmed("postgres")).toContain("Run again to change it.");
    expect(unconfirmed("mongo")).not.toContain("Run again to change it.");
    expect(unconfirmed("mongo")).toContain("check which password the database accepts");
  });
});

// Checked by the type checker, never run: a descriptor's rotation and
// create credentials must be those of its API engine.
export const mismatchedDescriptors = () => [
  databaseProvider({
    ...POSTGRES,
    // @ts-expect-error Postgres creates its database with a name and a user.
    credentials: (props: PostgresProps) => ({ databaseUser: props.databaseUser }),
  }),
  databaseProvider({
    ...POSTGRES,
    engine: "redis",
    idField: "redisId",
    credentials: () => ({}),
    // @ts-expect-error Redis has no lasting `changePassword`.
    rotation: "changePassword",
  }),
];

describe("Postgres's write-ahead log settings", () => {
  const outside = POSTGRES.dataEnvOutside!;
  it("refuses a directory chosen by env or by initdb arguments", () => {
    for (const entry of [
      "POSTGRES_INITDB_WALDIR=/srv/wal",
      "POSTGRES_INITDB_ARGS=--waldir=/srv/wal",
      "POSTGRES_INITDB_ARGS=--data-checksums -X /srv/wal",
      "POSTGRES_INITDB_ARGS=-X/srv/wal",
    ]) {
      expect(outside.test(entry)).toBe(true);
    }
  });
  it("accepts other initdb arguments", () => {
    for (const entry of [
      "POSTGRES_INITDB_ARGS=--data-checksums",
      "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --locale-provider=icu",
      "POSTGRES_DB=app",
    ]) {
      expect(outside.test(entry)).toBe(false);
    }
  });
});

const DIGEST = `@sha256:${"a1".repeat(32)}`;
const OTHER_DIGEST = `@sha256:${"b2".repeat(32)}`;

describe("Postgres images", () => {
  it.each([
    ["postgres:17.5", "17"],
    ["postgres:18.1-alpine", "18"],
    ["postgres:17.5-alpine3.21", "17"],
    ["pgvector/pgvector:pg17", "17"],
    ["pgvector/pgvector:pg18", "18"],
    ["pgvector/pgvector:pg18-trixie", "18"],
    ["pgvector/pgvector:0.8.7-pg18", "18"],
    ["pgvector/pgvector:0.8.7-pg18-trixie", "18"],
    ["postgis/postgis:17-3.5", "17"],
    ["postgis/postgis:18-3.6", "18"],
    ["postgis/postgis:18-3.6-alpine", "18"],
    ["timescale/timescaledb:latest-pg18", "18"],
    ["timescale/timescaledb:latest-pg18-oss", "18"],
    ["timescale/timescaledb:2.20.0-pg17", "17"],
    ["timescale/timescaledb:2.20.0-pg18", "18"],
    ["timescale/timescaledb:2.32.3-pg18-oss", "18"],
  ])("reads %s as Postgres %s and expects its data where Dokploy mounts it", (tagged, series) => {
    const images = tagged.startsWith("postgres:") ? [tagged] : [tagged, `${tagged}${DIGEST}`];
    for (const image of images) {
      const parsed = parseImage(POSTGRES, image);
      expect(parsed?.series).toBe(series);
      expect(POSTGRES.dataTarget(parsed!)).toBe(postgresMountPath(image, "v0.31.13"));
    }
  });

  const refusal = (image: unknown) => Effect.runSync(Effect.flip(checkImage(POSTGRES, image)));

  it.each([
    ["pgvector/pgvector", "pgvector/pgvector:0.8.7-pg18"],
    ["pgvector/pgvector:latest", "pgvector/pgvector:0.8.7-pg18"],
    ["pgvector/pgvector:0.8.7", "pgvector/pgvector:0.8.7-pg18"],
    ["pgvector/pgvector:pg018", "pgvector/pgvector:0.8.7-pg18"],
    [`pgvector/pgvector${DIGEST}`, "pgvector/pgvector:0.8.7-pg18"],
    [`pgvector/pgvector:pg18${DIGEST.slice(0, -1)}`, "pgvector/pgvector:0.8.7-pg18"],
    [`pgvector/pgvector:pg18${DIGEST.toUpperCase()}`, "pgvector/pgvector:0.8.7-pg18"],
    [`postgis/postgis${DIGEST}`, "postgis/postgis:18-3.6"],
    ["postgis/postgis:latest", "postgis/postgis:18-3.6"],
    ["postgis/postgis:18-master", "postgis/postgis:18-3.6"],
    ["postgis/postgis:18-3.6-pg17", "postgis/postgis:18-3.6"],
    ["timescale/timescaledb:latest", "timescale/timescaledb:2.32.3-pg18"],
    ["timescale/timescaledb:latest-pg17-bitnami", "timescale/timescaledb:2.32.3-pg18"],
    [`timescale/timescaledb${DIGEST}`, "timescale/timescaledb:2.32.3-pg18"],
  ])("refuses %s, asking for a tag that names the major version", (image, example) => {
    const error = refusal(image);
    expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field: "image" });
    expect(error.message).toContain("must have a tag that names the postgres major version");
    expect(error.message).toContain(example);
  });

  it.each([
    "postgres:17",
    `postgres:17.5${DIGEST}`,
    `postgres${DIGEST}`,
    "supabase/postgres:17.5",
    "my-org/postgres:17",
    "docker.io/pgvector/pgvector:pg18",
    "timescale/timescaledb-ha:pg18",
    "pgvector/pgvector-extra:pg18",
    "",
    undefined,
  ])("refuses %s, naming the images it accepts", (image) => {
    const error = refusal(image);
    expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field: "image" });
    expect(error.message).toContain("must be postgres:<major.minor>");
    expect(error.message).toContain("pgvector/pgvector, postgis/postgis, timescale/timescaledb");
  });

  it.each([
    "postgres:9.6",
    "pgvector/pgvector:pg9",
    "postgis/postgis:9-3.6",
    "timescale/timescaledb:latest-pg9",
  ])("refuses %s, older than Postgres 10", (image) => {
    expect(refusal(image).reason).toContain("version this provider does not support");
  });

  it("names no other image for an engine that has none", () => {
    const error = Effect.runSync(Effect.flip(checkImage(MYSQL, "pgvector/pgvector:pg18")));
    expect(error.reason).toBe(
      "must be mysql:<major.minor.patch>, optionally with a -<variant> suffix, such as mysql:8.4.3",
    );
  });
});

describe("Postgres image changes", () => {
  const vector = "pgvector/pgvector";
  it.each([
    ["postgres:17.9", "postgres:17.10", undefined],
    ["postgres:17.10", "postgres:17.9", "downgrade"],
    ["postgres:17.5", "postgres:17.05", "downgrade"],
    ["postgres:17.5", "postgres:18.1", "series"],
    ["postgres:17.5", "postgres:17.5-alpine", "variant"],
    // A digest added, changed and removed.
    [`${vector}:pg18`, `${vector}:pg18${DIGEST}`, undefined],
    [`${vector}:pg18${DIGEST}`, `${vector}:pg18${OTHER_DIGEST}`, undefined],
    [`${vector}:0.8.7-pg18${DIGEST}`, `${vector}:0.8.7-pg18${OTHER_DIGEST}`, undefined],
    [`${vector}:0.8.7-pg18${DIGEST}`, `${vector}:0.8.7-pg18`, undefined],
    // Floating to versioned and back.
    [`${vector}:pg18`, `${vector}:0.8.7-pg18`, undefined],
    [`${vector}:0.8.7-pg18`, `${vector}:pg18`, undefined],
    ["timescale/timescaledb:latest-pg18", "timescale/timescaledb:2.32.3-pg18", undefined],
    // Versions compare as numbers.
    [`${vector}:0.8.9-pg18`, `${vector}:0.8.10-pg18`, undefined],
    [`${vector}:0.8.10-pg18`, `${vector}:0.8.9-pg18`, "downgrade"],
    [`${vector}:0.8.10-pg18${DIGEST}`, `${vector}:0.8.9-pg18${OTHER_DIGEST}`, "downgrade"],
    ["postgis/postgis:18-3.9", "postgis/postgis:18-3.10", undefined],
    ["postgis/postgis:18-3.6", "postgis/postgis:18-3.5", "downgrade"],
    ["timescale/timescaledb:2.9.3-pg17", "timescale/timescaledb:2.10.0-pg17", undefined],
    // Another major version, variant or repository.
    [`${vector}:0.8.7-pg17`, `${vector}:0.8.7-pg18`, "series"],
    ["postgis/postgis:17-3.6", "postgis/postgis:18-3.6", "series"],
    [`${vector}:pg18`, `${vector}:pg18-trixie`, "variant"],
    [`${vector}:pg18-bookworm`, `${vector}:pg18-trixie`, "variant"],
    ["postgis/postgis:18-3.6-alpine", "postgis/postgis:18-3.6", "variant"],
    ["timescale/timescaledb:latest-pg18-oss", "timescale/timescaledb:latest-pg18", "variant"],
    ["postgres:18.1", `${vector}:pg18`, "repository"],
    [`${vector}:pg18`, "postgres:18.1", "repository"],
    [`${vector}:pg18`, "timescale/timescaledb:latest-pg18", "repository"],
    // What a dashboard may run that no declaration can name.
    [`${vector}${DIGEST}`, `${vector}:pg18${DIGEST}`, "unparsed"],
  ])("from %s to %s: %s", (from, to, reason) => {
    expect(imageChange(POSTGRES, from, to)).toBe(reason);
  });

  it("moves another engine's image only up", () => {
    expect(imageChange(MYSQL, "mysql:8.4.3", "mysql:8.4.4")).toBeUndefined();
    expect(imageChange(MYSQL, "mysql:8.4.3", "mysql:8.4.03")).toBe("downgrade");
  });

  it("says that the repository changes", () => {
    const { message } = new DatabaseImageChangeRefused({
      engine: "postgres",
      databaseId: "pg1",
      reason: "repository",
    });
    expect(message).toContain("an image of another repository");
  });
});
