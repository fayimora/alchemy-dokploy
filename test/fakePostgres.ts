import {
  databaseRow,
  fakeDatabase,
  type DbRow,
  type DbService,
  type TaskState,
} from "./fakeDatabase.ts";

// The fake Dokploy of `fakeDatabase.ts`, keeping Postgres rows.

export {
  ENVIRONMENT_ID,
  lost,
  postgresMountPath,
  PROJECT_ID,
  type Intercept,
} from "./fakeDatabase.ts";

/** A Postgres row as `postgres.one` answers it. */
export type PgRow = DbRow & { postgresId: string };
export type PgTaskState = TaskState;
export type PgService = DbService;

/** A row as Dokploy `version` creates it; `change` overrides any column. */
export const pgRow = (
  change: Partial<PgRow> & { postgresId: string; appName: string },
  version?: string,
): PgRow => databaseRow("postgres", change, version) as PgRow;

export const fakePostgres = (routes: Parameters<typeof fakeDatabase>[1] = {}) =>
  fakeDatabase("postgres", routes);

export type FakePostgres = ReturnType<typeof fakePostgres>;
