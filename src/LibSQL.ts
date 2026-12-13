import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { libsqlProvider, LIBSQL_TYPE, type LibSQLAttributes } from "./internal/LibSQL.ts";
import { checkDeclared, type LibSQLProps } from "./internal/LibSQLChecks.ts";
import type { Providers } from "./Providers.ts";

export type { LibSQLAttributes, LibSQLProps };

export type LibSQL = Resource<"Dokploy.LibSQL", LibSQLProps, LibSQLAttributes, never, Providers>;

/**
 * A Dokploy LibSQL database: one `sqld` primary as a Swarm service on the
 * Dokploy server, with its data in the Docker volume `<appName>-data`.
 *
 * Dokploy runs the same `libsql-server` image for every LibSQL database,
 * so the image is not a prop: the provider writes that image to the row
 * and verifies the service runs it. The user, password and
 * `enableNamespaces` are fixed when the database is created. Destroy
 * removes the database and keeps its data volume.
 *
 * Not supported yet, and refused as props: adoption, a remote server,
 * published ports, env, replicas, backups, Service bindings, and
 * start, stop or rebuild.
 *
 * The password is a prop, so it sits in state as one: in plain text unless
 * the stack encrypts its state.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const db = yield* Dokploy.LibSQL("Database", {
 *   environmentId: project.defaultEnvironmentId,
 *   name: "app-db",
 *   databaseUser: "app",
 *   password: Redacted.make(process.env.LIBSQL_PASSWORD!),
 * });
 * ```
 */
export const LibSQL = guardDeclaration(
  Resource<LibSQL>(LIBSQL_TYPE),
  (props) => checkDeclared(props),
  { resolved: true, secrets: ["password"] },
);

export const LibSQLProvider = () => Provider.succeed(LibSQL, libsqlProvider());
