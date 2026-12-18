import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployCompose from "@distilled.cloud/dokploy/compose";
import * as DokployEnvironment from "@distilled.cloud/dokploy/environment";
import * as DokployLibsql from "@distilled.cloud/dokploy/libsql";
import * as DokployMariadb from "@distilled.cloud/dokploy/mariadb";
import * as DokployMongo from "@distilled.cloud/dokploy/mongo";
import * as DokployMysql from "@distilled.cloud/dokploy/mysql";
import * as DokployPostgres from "@distilled.cloud/dokploy/postgres";
import * as DokployProject from "@distilled.cloud/dokploy/project";
import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import * as DokployRedis from "@distilled.cloud/dokploy/redis";
import { Data, Effect, Schema, SchemaGetter } from "effect";
import { missingApplication } from "../api/application.ts";
import { missingCompose } from "../api/compose.ts";
import { ENGINES, missingDatabase, type Engine } from "../api/database.ts";
import { EnvironmentNotFound } from "../api/environment.ts";
import { IdsOf, query, whenNotFound, type SdkFailure } from "../api/operation.ts";
import * as UserApi from "../api/user.ts";

// Where an organization's env text names a vault provider. Dokploy finds a
// provider by name (`${{vault.<name>.<ref>}}`) when it deploys, in the
// service's env, its build args and build secrets, the preview variants of
// those, and the env of its environment and project. It deletes a provider
// or narrows its assignments without looking, so this reads every place
// first. Each env text is decoded straight into the vault names it holds
// and dropped; only the ids of the rows that name the provider are kept.

/**
 * What names vault providers could not be read, so nothing was written.
 * `role`: the API key is not an owner's or an admin's, and Dokploy shows a
 * member only what it was given. `rollback`: these applications keep
 * saved rollback contexts, which hold the env of an earlier deploy and
 * which no Dokploy read returns.
 */
export class VaultInventoryIncomplete extends Data.TaggedError("Dokploy.VaultInventoryIncomplete")<{
  readonly reason: "role" | "rollback";
  readonly applicationIds: ReadonlyArray<string>;
}> {
  override get message() {
    return this.reason === "role"
      ? "Reading which env names a vault provider needs an owner's or an admin's API key; Dokploy shows a member only what it was given. Nothing was written."
      : `Applications ${this.applicationIds.join(", ")} keep saved rollback contexts, whose env no Dokploy read returns, so whether they name the vault provider is not known. Nothing was written. Delete their rollbacks in the dashboard, then run again.`;
  }
}

/** A row whose env text names a vault provider. */
export interface VaultUser {
  readonly kind: "application" | "compose" | Engine | "libsql" | "environment" | "project";
  readonly id: string;
}

/**
 * Which projects and environments to read, as Dokploy decides whether a
 * provider applies: `environmentId` absent asks about the project itself.
 */
export type Within = (projectId: string, environmentId?: string) => boolean;

/** Every project and environment of the organization. */
export const everywhere: Within = () => true;

// Dokploy's `VAULT_REF_REGEX` (`utils/vault/index.ts`).
const REFERENCE = /\$\{\{vault\.([a-zA-Z0-9_-]+)\.([^}]+)\}\}/g;

/** The vault provider names an env text refers to. */
export const vaultNames = (text: string | null): ReadonlyArray<string> =>
  text === null ? [] : [...new Set(Array.from(text.matchAll(REFERENCE), (match) => match[1]!))];

// An env text decoded to the vault names it holds; the text is not kept.
const Names = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(Schema.Array(Schema.String), {
    decode: SchemaGetter.transform(vaultNames),
    encode: SchemaGetter.transform(() => null),
  }),
);

const DATABASE_IDS = {
  postgres: "postgresId",
  mysql: "mysqlId",
  mariadb: "mariadbId",
  mongo: "mongoId",
  redis: "redisId",
  libsql: "libsqlId",
} as const;

type DatabaseKind = keyof typeof DATABASE_IDS;

const DATABASE_KINDS = [...ENGINES, "libsql"] as const satisfies ReadonlyArray<DatabaseKind>;

// `project.all` with an owner's or an admin's key: every project's env and
// the ids of every environment's services.
const Projects = Schema.Array(
  Schema.Struct({
    projectId: Schema.String,
    env: Names,
    environments: Schema.Array(
      Schema.Struct({
        environmentId: Schema.String,
        applications: IdsOf("applicationId"),
        compose: IdsOf("composeId"),
        ...(Object.fromEntries(
          DATABASE_KINDS.map((kind) => [kind, IdsOf(DATABASE_IDS[kind])]),
        ) as Record<DatabaseKind, ReturnType<typeof IdsOf>>),
      }),
    ),
  }),
);

const EnvOnly = Schema.Struct({ env: Names });

// The deployments' rollback ids say whether saved rollback contexts exist.
const ApplicationEnv = Schema.Struct({
  env: Names,
  buildArgs: Names,
  buildSecrets: Names,
  previewEnv: Names,
  previewBuildArgs: Names,
  previewBuildSecrets: Names,
  deployments: Schema.Array(Schema.Struct({ rollbackId: Schema.NullOr(Schema.String) })),
});

const DATABASE_READS: {
  readonly [K in DatabaseKind]: (
    id: string,
  ) => Effect.Effect<unknown, SdkFailure, DokployOpContext>;
} = {
  postgres: (postgresId) => DokployPostgres.getPostgres({ postgresId }),
  mysql: (mysqlId) => DokployMysql.getMysql({ mysqlId }),
  mariadb: (mariadbId) => DokployMariadb.getMariadb({ mariadbId }),
  mongo: (mongoId) => DokployMongo.getMongo({ mongoId }),
  redis: (redisId) => DokployRedis.getRedis({ redisId }),
  libsql: (libsqlId) => DokployLibsql.getLibsql({ libsqlId }),
};

// A row deleted after `project.all` listed it names nothing.
const none = () => Effect.succeed(undefined);

const environmentEnv = (environmentId: string) =>
  DokployEnvironment.getEnvironment({ environmentId }).pipe(
    query(
      "environment.one",
      EnvOnly,
      whenNotFound(/^Environment not found$/, () => new EnvironmentNotFound({ environmentId })),
    ),
    Effect.catchTag("Dokploy.EnvironmentNotFound", none),
  );

const applicationEnv = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ApplicationEnv, missingApplication(applicationId)),
    Effect.catchTag("Dokploy.ApplicationNotFound", none),
  );

const composeEnv = (composeId: string) =>
  DokployCompose.getCompose({ composeId }).pipe(
    query("compose.one", EnvOnly, missingCompose(composeId)),
    Effect.catchTag("Dokploy.ComposeNotFound", none),
  );

const databaseEnv = (kind: DatabaseKind, databaseId: string) =>
  DATABASE_READS[kind](databaseId).pipe(
    query(`${kind}.one`, EnvOnly, missingDatabase(kind, databaseId)),
    Effect.catchTag("Dokploy.DatabaseNotFound", none),
  );

/**
 * The rows within `within` whose env text names the vault provider
 * `name`, read fresh: `user.get` must give an owner's or an admin's role,
 * then `project.all`, and `environment.one` and each service's `one`
 * per environment within, empty environments included, and every other
 * application's `one`. A project's env counts when any of its environments
 * is within, or the project itself is when it has none. One request per
 * environment within, per service within and per application.
 *
 * Fails with {@link VaultInventoryIncomplete} when any application of the
 * organization keeps saved rollback contexts and nothing else names the
 * provider: a rollback redeploys the env of the environment it was saved
 * in, which the application may have left since. A reference a dashboard
 * user adds after this read and before the caller acts on it is not seen.
 */
export const vaultUsers = Effect.fn("Dokploy.VaultReferences")(function* (
  name: string,
  within: Within,
) {
  const membership = yield* UserApi.get();
  if (membership.role !== "owner" && membership.role !== "admin") {
    return yield* new VaultInventoryIncomplete({ reason: "role", applicationIds: [] });
  }
  const users: Array<VaultUser> = [];
  const rollbacks: Array<string> = [];
  const names = (kind: VaultUser["kind"], id: string, found: ReadonlyArray<string>) => {
    if (found.includes(name)) users.push({ kind, id });
  };
  const projects = yield* DokployProject.listProjects({}).pipe(query("project.all", Projects));
  for (const project of projects) {
    const environments = project.environments.filter((environment) =>
      within(project.projectId, environment.environmentId),
    );
    if (
      environments.length > 0 ||
      (project.environments.length === 0 && within(project.projectId))
    ) {
      names("project", project.projectId, project.env);
    }
    for (const environment of project.environments) {
      const scoped = environments.includes(environment);
      if (scoped) {
        const row = yield* environmentEnv(environment.environmentId);
        if (row !== undefined) names("environment", environment.environmentId, row.env);
      }
      // Rollbacks are checked everywhere: one saved elsewhere may resolve here.
      for (const applicationId of environment.applications) {
        const app = yield* applicationEnv(applicationId);
        if (app === undefined) continue;
        if (scoped) {
          names("application", applicationId, [
            ...app.env,
            ...app.buildArgs,
            ...app.buildSecrets,
            ...app.previewEnv,
            ...app.previewBuildArgs,
            ...app.previewBuildSecrets,
          ]);
        }
        if (app.deployments.some((deployment) => deployment.rollbackId !== null)) {
          rollbacks.push(applicationId);
        }
      }
      if (!scoped) continue;
      for (const composeId of environment.compose) {
        const compose = yield* composeEnv(composeId);
        if (compose !== undefined) names("compose", composeId, compose.env);
      }
      for (const kind of DATABASE_KINDS) {
        for (const databaseId of environment[kind]) {
          const database = yield* databaseEnv(kind, databaseId);
          if (database !== undefined) names(kind, databaseId, database.env);
        }
      }
    }
  }
  if (users.length === 0 && rollbacks.length > 0) {
    return yield* new VaultInventoryIncomplete({ reason: "rollback", applicationIds: rollbacks });
  }
  return users as ReadonlyArray<VaultUser>;
});
