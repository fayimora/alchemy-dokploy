import { randomBytes } from "node:crypto";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as DokployDeployment from "@distilled.cloud/dokploy/deployment";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import postgres from "postgres";
import * as DatabaseApi from "../../src/api/database.ts";
import * as ScheduleApi from "../../src/api/schedule.ts";
import { Postgres } from "../../src/Postgres.ts";
import { Project } from "../../src/Project.ts";
import { Schedule } from "../../src/Schedule.ts";
import { failure, guardResolvedCredentials, openLedger, TEST_PREFIX } from "./helpers.ts";
import { awaitNewRun, awaitRunFinal, type Run } from "./remote/scheduleRuns.ts";
import { cleanUp, recording, recordingLiveTest, tracked } from "./serviceFixtures.ts";

// Dokploy.Schedule in a Postgres on the Dokploy server. Its command writes
// a row with the container's own `psql`, which the test reads through the
// port it publishes. The ledger records the database and each schedule as
// it is created, so a stopped test's schedules go before their database.

const { test } = recordingLiveTest();

/** Published on the Dokploy server and tunnelled to this host. */
const PORT = 30081;

const POLLING = { tries: 45, every: "2 seconds" } as const;

const TICK =
  'psql -v ON_ERROR_STOP=1 -U alchemy_test -d alchemy_test -c "create table if not exists ticks (body text)" -c "insert into ticks values (\'ran\')"';

/** Destroy the stack on its own five minutes. */
const destroyWithin = (stack: ScratchStack) =>
  stack.destroy().pipe(Effect.timeout("5 minutes"), Effect.orDie);

/** The schedule `Tick` in the Postgres `Db`. */
const ticking = (password: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const project = yield* Project("DbProject", {
      name: `${TEST_PREFIX}database-schedule-project`,
    });
    const db = yield* Postgres("Db", {
      name: `${TEST_PREFIX}schedule-db`,
      environmentId: project.defaultEnvironmentId,
      image: "postgres:17.5-alpine",
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      password,
      externalPort: PORT,
      settle: "5 seconds",
    });
    const tick = yield* Schedule("Tick", {
      workload: { postgresId: db.postgresId },
      cron: "* * * * *",
      command: TICK,
      name: `${TEST_PREFIX}database-schedule`,
    });
    return { db, tick };
  });

const runsOf = (scheduleId: string) =>
  Effect.map(
    DokployDeployment.listDeploymentsByType({ id: scheduleId, type: "schedule" }),
    (rows) => rows as unknown as ReadonlyArray<Run>,
  );

/** The rows the schedule's runs wrote. */
const ticks = (password: Redacted.Redacted<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      postgres({
        host: "127.0.0.1",
        port: PORT,
        database: "alchemy_test",
        username: "alchemy_test",
        password: Redacted.value(password),
        max: 1,
        connect_timeout: 5,
      }),
    ),
    (sql) => Effect.tryPromise(() => sql`select body from ticks`),
    (sql) => Effect.promise(() => sql.end({ timeout: 1 })),
  );

test.provider(
  "runs in the database, whose destroy is refused while an undeclared schedule is there",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const password = Redacted.make(randomBytes(16).toString("hex"));
      const opened = yield* openLedger(`database-schedule-${randomBytes(4).toString("hex")}`);
      recording.ledger = opened;
      yield* Effect.gen(function* () {
        const { db, tick } = (yield* tracked(stack.deploy(ticking(password)))).result;
        expect(yield* ScheduleApi.one(tick.scheduleId)).toMatchObject({
          scheduleType: "postgres",
          postgresId: db.postgresId,
          enabled: true,
        });
        const run = yield* awaitNewRun(runsOf(tick.scheduleId), new Set(), POLLING);
        expect(yield* awaitRunFinal(runsOf(tick.scheduleId), run, POLLING)).toBe("done");
        expect((yield* ticks(password))[0]).toEqual({ body: "ran" });
        // A second deploy changes nothing.
        expect((yield* tracked(stack.deploy(ticking(password)))).mutations).toEqual([]);

        // A disabled schedule the stack does not declare, as one made in the dashboard.
        const other = (yield* tracked(
          ScheduleApi.create({
            name: `${TEST_PREFIX}undeclared-schedule`,
            cronExpression: "0 0 1 1 *",
            command: "true",
            shellType: "sh",
            scheduleType: "postgres",
            workloadId: db.postgresId,
            timezone: null,
            enabled: false,
          }),
        )).result;
        const refused = yield* tracked(failure(stack.destroy()));
        expect(refused.result).toMatchObject({
          _tag: "Dokploy.DatabaseHasDependents",
          scheduleIds: [other.scheduleId],
        });
        // The stack's own schedule went; the other kept the database.
        expect(refused.mutations).not.toContain("postgres.remove");
        expect(yield* ScheduleApi.idsOf("postgres", db.postgresId)).toEqual([other.scheduleId]);
        yield* DatabaseApi.one("postgres", db.postgresId);
        yield* ScheduleApi.remove(other.scheduleId);

        // Declared together again, both go in one destroy.
        const again = (yield* tracked(stack.deploy(ticking(password)))).result;
        expect(again.db.postgresId).toBe(db.postgresId);
        yield* tracked(stack.destroy());
        expect(yield* failure(ScheduleApi.one(again.tick.scheduleId))).toMatchObject({
          _tag: "Dokploy.ScheduleNotFound",
        });
        expect(yield* failure(DatabaseApi.one("postgres", db.postgresId))).toMatchObject({
          _tag: "Dokploy.DatabaseNotFound",
        });
      }).pipe(Effect.ensuring(cleanUp(destroyWithin(stack), opened.path)));
    }),
  { timeout: 900_000 },
);
