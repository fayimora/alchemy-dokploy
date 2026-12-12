import { describe, expect, it } from "@effect/vitest";
import { databaseProvider } from "../src/internal/Database.ts";
import { DatabasePasswordUnconfirmed } from "../src/internal/DatabaseChecks.ts";
import { POSTGRES, type PostgresProps } from "../src/Postgres.ts";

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
