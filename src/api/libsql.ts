import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Redacted, Schema } from "effect";
import { Present, SwarmColumn, SwarmMode } from "./application.ts";
import { deployStep, missingDatabase, type DatabaseNotFound } from "./database.ts";
import { EnvironmentNotFound, listed } from "./environment.ts";
import type { ApiError } from "./errors.ts";
import { Ignored, mutation, onlyDokployDenials, query, whenNotFound } from "./operation.ts";

// Dokploy's LibSQL procedures, as probed against v0.31.4
// (`probes/fixtures/databases/libsql.*.json`). They differ from the other
// engines' in ways the provider must account for:
//
// - `create` takes every field, `serverId` included (`null` for the
//   Dokploy host), and answers `true`: no id and no app name. The row is
//   found again in its environment's list.
// - `update` writes the create schema's defaults for `dockerImage` and
//   `enableNamespaces` when they are left out, so every update here sends
//   both.
// - Dokploy deploys a fixed image whatever `dockerImage` says; the row's
//   image decides only what the deploy pulls.
//
// `one`, `deploy` and `remove` answer with the password in plain text.
// Only `one` names it, decoded straight into `Redacted`; the other answers
// are dropped while decoding. No Dokploy message is ever kept: an insert
// that fails quotes its parameters, the password among them.

/**
 * The image Dokploy v0.31.4 runs for every LibSQL database, whatever the
 * row's `dockerImage` (`docker.getConfig.libsql.json`). It is also the
 * create schema's default. The provider writes it as the row's image, so
 * the image Dokploy pulls is the one it runs.
 */
export const LIBSQL_IMAGE = "ghcr.io/tursodatabase/libsql-server:v0.24.32";

/** Where Dokploy mounts the data volume (`libsql.one.libsql-before-deploy.json`). */
export const LIBSQL_DATA_PATH = "/var/lib/sqld";

/** The HTTP port `sqld` listens on in its container. */
export const LIBSQL_HTTP_PORT = 8080;

/** The entrypoint Dokploy gives the container (`docker.getConfig.libsql.json`). */
export const LIBSQL_COMMAND = "/bin/sh";

const SQLD =
  "sqld --db-path iku.db --http-listen-addr 0.0.0.0:8080 --grpc-listen-addr 0.0.0.0:5001 --admin-listen-addr 0.0.0.0:5000";

/**
 * The arguments Dokploy gives the container (`docker.getConfig.libsql.json`):
 * the `sqld` command line, with ` --enable-namespaces` appended when the
 * row enables them (`utils/databases/libsql.ts`, `buildLibsql`, v0.31.4).
 */
export const libsqlArgs = (enableNamespaces: boolean): ReadonlyArray<string> => [
  "-c",
  enableNamespaces ? `${SQLD} --enable-namespaces` : SQLD,
];

/**
 * The env Dokploy builds for a primary with no env of its own, as stored
 * env text: the node kind and the HTTP basic auth of the user and
 * password, base64-encoded (`buildLibsql`, v0.31.4). Redacted, since it
 * carries the password.
 */
export const libsqlEnv = (
  databaseUser: string,
  password: Redacted.Redacted<string>,
): Redacted.Redacted<string> => {
  const auth = Buffer.from(`${databaseUser}:${Redacted.value(password)}`, "utf-8").toString(
    "base64",
  );
  return Redacted.make(`SQLD_NODE="primary"\nSQLD_HTTP_AUTH="basic:${auth}"`);
};

const Mount = Schema.Struct({
  mountId: Schema.String,
  type: Schema.String,
  volumeName: Schema.NullOr(Schema.String),
  mountPath: Schema.String,
});

/**
 * A LibSQL database as `libsql.one` answers it, with only the fields the
 * provider reads. Fixture: `libsql.one.libsql-before-deploy.json`. The
 * password and env decode into `Redacted`; the nested project and
 * environment env are dropped.
 */
const Detail = Schema.Struct({
  databaseId: Schema.String,
  name: Schema.String,
  appName: Schema.String,
  description: Schema.NullOr(Schema.String),
  environmentId: Schema.String,
  environment: Schema.Struct({
    projectId: Schema.String,
    project: Schema.Struct({ organizationId: Schema.String }),
  }),
  dockerImage: Schema.String,
  databaseUser: Schema.String,
  databasePassword: Schema.RedactedFromValue(Schema.String),
  sqldNode: Schema.String,
  sqldPrimaryUrl: Schema.NullOr(Schema.String),
  enableNamespaces: Schema.Boolean,
  env: Schema.NullOr(Schema.RedactedFromValue(Schema.String)),
  command: Schema.NullOr(Schema.String),
  externalPort: Schema.NullOr(Schema.Number),
  externalGRPCPort: Schema.NullOr(Schema.Number),
  externalAdminPort: Schema.NullOr(Schema.Number),
  replicas: Schema.Number,
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  modeSwarm: SwarmMode,
  hasEndpointSpec: Present,
  hasNetworkSwarm: Present,
  networkIds: Schema.NullOr(Schema.Array(Schema.String)),
  detachDokployNetwork: Schema.Boolean,
  serverId: Schema.NullOr(Schema.String),
  applicationStatus: Schema.String,
  updateConfigSwarm: SwarmColumn,
  rollbackConfigSwarm: SwarmColumn,
  placementSwarm: SwarmColumn,
  stopGracePeriodSwarm: Schema.NullOr(Schema.Number),
  mounts: Schema.Array(Mount),
}).pipe(
  Schema.encodeKeys({
    databaseId: "libsqlId",
    hasEndpointSpec: "endpointSpecSwarm",
    hasNetworkSwarm: "networkSwarm",
  }),
);

export type LibSQLDetail = typeof Detail.Type;

/** Read a LibSQL database. */
export const one = (
  databaseId: string,
): Effect.Effect<LibSQLDetail, DatabaseNotFound | ApiError, Dokploy.DokployOpContext> =>
  Dokploy.libsql
    .getLibsql({ libsqlId: databaseId })
    .pipe(query("libsql.one", Detail, missingDatabase("libsql", databaseId)));

/** What the provider creates a LibSQL database with. */
export interface CreateInput {
  readonly name: string;
  readonly appName: string;
  readonly environmentId: string;
  readonly description: string | null;
  readonly databaseUser: string;
  readonly password: Redacted.Redacted<string>;
  readonly enableNamespaces: boolean;
}

/**
 * Create a primary LibSQL database on the Dokploy host, running
 * {@link LIBSQL_IMAGE}, and its data mount row, `<appName>-data` on
 * {@link LIBSQL_DATA_PATH}. Dokploy appends `-` and six characters to
 * `appName`, answers `true` and creates no service until the first
 * deploy (`libsql.create.libsql.json`). Sent once.
 */
export const create = (
  input: CreateInput,
): Effect.Effect<void, EnvironmentNotFound | ApiError, Dokploy.DokployOpContext> =>
  Dokploy.libsql
    .createLibsql({
      name: input.name,
      appName: input.appName,
      environmentId: input.environmentId,
      dockerImage: LIBSQL_IMAGE,
      description: input.description,
      databaseUser: input.databaseUser,
      databasePassword: input.password,
      sqldNode: "primary",
      sqldPrimaryUrl: null,
      enableNamespaces: input.enableNamespaces,
      // `null` is the Dokploy host; an empty string fails the insert.
      serverId: null,
    })
    .pipe(
      mutation(
        "libsql.create",
        Schema.Literal(true),
        whenNotFound(
          /^Environment not found$/,
          () => new EnvironmentNotFound({ environmentId: input.environmentId }),
        ),
      ),
      Effect.asVoid,
    );

/**
 * The columns an update writes. `dockerImage` and `enableNamespaces` are
 * always sent: Dokploy resets them to its defaults when they are left out
 * (`libsql.one.libsql-after-omit.json`). Sending `labelsSwarm` replaces
 * the whole map.
 */
export interface UpdateFields {
  readonly dockerImage: string;
  readonly enableNamespaces: boolean;
  readonly name?: string;
  readonly description?: string | null;
  readonly labelsSwarm?: Readonly<Record<string, string>> | null;
  readonly rollbackConfigSwarm?: { readonly Parallelism: number; readonly Order: string };
}

/** Update the given columns. Answers `true` (`libsql.update.libsql-omit.json`). */
export const update = (databaseId: string, { labelsSwarm, ...fields }: UpdateFields) =>
  Dokploy.libsql
    .updateLibsql({
      libsqlId: databaseId,
      ...fields,
      ...(labelsSwarm === undefined ? {} : { labelsSwarm: labelsSwarm && { ...labelsSwarm } }),
    })
    .pipe(
      mutation("libsql.update", Schema.Literal(true), missingDatabase("libsql", databaseId)),
      Effect.asVoid,
    );

/**
 * Deploy the database: pull the row's image, then update or create its
 * Swarm service, with Dokploy's fixed image. Its answer, the row with its
 * password, is dropped while decoding (`libsql.deploy.libsql-deploy.json`).
 * A 401 or 403 counts as Dokploy's denial only as its JSON error of this
 * procedure. Sent once.
 */
export const deploy = (databaseId: string) =>
  Dokploy.libsql
    .deployLibsql({ libsqlId: databaseId })
    .pipe(
      onlyDokployDenials("libsql.deploy"),
      mutation(
        "libsql.deploy",
        Ignored,
        missingDatabase("libsql", databaseId),
        deployStep("libsql", databaseId),
      ),
      Effect.asVoid,
    );

/**
 * Remove the database's service and row; its data volume stays
 * (`libsql.remove.libsql-remove.json`). Only the id and app name of the
 * answer are kept. Sent once.
 */
export const remove = (databaseId: string) =>
  Dokploy.libsql
    .deleteLibsql({ libsqlId: databaseId })
    .pipe(
      mutation(
        "libsql.remove",
        Schema.Struct({ databaseId: Schema.String, appName: Schema.String }).pipe(
          Schema.encodeKeys({ databaseId: "libsqlId" }),
        ),
        missingDatabase("libsql", databaseId),
      ),
    );

/** A LibSQL database as its environment lists it. */
export interface LibSQLEntry {
  readonly databaseId: string;
  readonly appName: string;
  readonly name: string;
}

/** The LibSQL databases of an environment, with their `appName`. */
export const inEnvironment = (
  environmentId: string,
): Effect.Effect<
  ReadonlyArray<LibSQLEntry>,
  EnvironmentNotFound | ApiError,
  Dokploy.DokployOpContext
> =>
  listed(
    environmentId,
    "libsql",
    Schema.Struct({ databaseId: Schema.String, appName: Schema.String, name: Schema.String }).pipe(
      Schema.encodeKeys({ databaseId: "libsqlId" }),
    ),
  );
