/**
 * What the database bindings of a Dokploy Service share. A Service program
 * imports this module, and so does its deployed bundle, so it holds no
 * provider, SDK, auth or bundler code.
 *
 * During the plan a binding checks the database declaration it is given and
 * registers named inputs on its Service. The provider turns them into one
 * connection URL per binding in the Service's env. In the deployed process
 * a binding only reads that env key.
 */
import * as Binding from "alchemy/Binding";
import {
  collectRefs,
  ExprSymbol,
  isLiteralExpr,
  isOutput,
  isPropExpr,
  isResourceExpr,
  upstreamAny,
} from "alchemy/Output";
// Declares the global `__ALCHEMY_RUNTIME__`, which bundling folds to true.
import type {} from "alchemy/Phase";
import { getRefMetadata, isRef } from "alchemy/Ref";
import { isResourceOfType, type ResourceLike } from "alchemy/Resource";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { TargetStamp } from "./Target.ts";

/** The database engines a Service can connect to. */
export type ConnectEngine = "postgres" | "mysql" | "mongo" | "redis";

/** What one binding registers on its Service: named inputs of one database. */
export interface DatabaseBinding {
  readonly engine: ConnectEngine;
  readonly alias: string;
  /** The env key the URL reaches the process in. */
  readonly key: string;
  /** The database declaration's FQN. */
  readonly fqn: string;
  readonly databaseId: string;
  readonly target: TargetStamp;
  readonly environmentId: string;
  readonly claimed: boolean;
  readonly adopted: boolean;
  readonly host: string;
  readonly port: number;
  /** The server the database runs on, as it recorded; absent on the Dokploy server. */
  readonly serverId?: string;
  /** The Swarm node of that server, as the database recorded it. */
  readonly nodeId?: string;
  readonly databaseName?: string;
  readonly databaseUser?: string;
  readonly externalPort: number | null;
  /** The database's own revision of its applied password. */
  readonly passwordRevision: string | undefined;
  /** The declaration's own password, the Redacted value it checked. */
  readonly password: Redacted.Redacted<string>;
}

/** A binding as the bundled program sees it: where its URL arrives, and a reader of it. */
export interface DatabaseConnection {
  /** The env key the URL reaches the process in. */
  readonly key: string;
  /**
   * The connection URL, read from the process env when run. Running it
   * during the plan is a defect: the URL exists only in the deployed process.
   */
  readonly connectionString: Effect.Effect<Redacted.Redacted<string>, ConnectionUrlMissing>;
}

/** How one engine's binding finds its database. */
export interface ConnectSpec {
  readonly binding: string;
  readonly engine: ConnectEngine;
  readonly type: string;
  readonly idField: string;
  /** The attributes the URL takes besides host, port and password. */
  readonly fields: ReadonlyArray<"databaseName" | "databaseUser">;
}

/** Why a binding was refused during the plan. */
export type ConnectionRefusal =
  | "alias"
  | "host"
  | "supplier"
  | "declaration"
  | "other-stack"
  | "unregistered"
  | "type"
  | "adopted"
  | "server"
  | "password"
  | "key"
  | "cycle";

/**
 * Where the declarations of a refused binding put the database and its
 * Service, when they name different servers: the database on a server and
 * the Service on the Dokploy server, the reverse, or two different servers.
 */
export type ConnectionSides = "database-on-server" | "service-on-server" | "different-servers";

const SIDES: Record<ConnectionSides, string> = {
  "database-on-server":
    "returns a database declared on a server, while the Service runs on the Dokploy server",
  "service-on-server":
    "returns a database that runs on the Dokploy server, while the Service is declared on a server",
  "different-servers": "returns a database declared on another server than the Service",
};

const REFUSALS: Record<ConnectionRefusal, string> = {
  alias: "has an alias that is not a letter followed by up to 47 letters, digits or _",
  host: "is used outside a Dokploy.Service implementation",
  supplier: "must be given a function that returns the database",
  declaration:
    "must return a database declared in this stack, or a ref to one by its logical id; a declaration Effect, an id, a lookup or an output is not one",
  "other-stack": "returns a ref to a database of another stack or stage",
  unregistered:
    "returns a database that is not declared in this stack. Declare it in the stack before the Service",
  type: "returns a resource of another type",
  adopted: "returns a database adopted by id. Only a database this stack created can be bound",
  server: "returns a database declared on another server than the Service",
  password:
    "returns a database whose password is not a Redacted value, a Config.Redacted read outside the Service, or an Alchemy.Random's text, so the plan could hold it in clear. Give the database Redacted.make(...), Config.Redacted(...) or Alchemy.Random(...).text",
  key: "uses an env key another binding of this Service already uses. Give each database its own alias",
  cycle:
    "returns a database whose props, or those of a resource or Action they name, refer back to this Service. Destroy could then remove the database first: remove that reference",
};

/** A database binding the plan refused. Names the alias and the database, never a value. */
export class ConnectionRefused extends Data.TaggedError("Dokploy.ConnectionRefused")<{
  readonly binding: string;
  readonly alias: string;
  readonly reason: ConnectionRefusal;
  /** For reason `server`: where each declaration runs. */
  readonly sides?: ConnectionSides;
}> {
  override get message() {
    const head = `Dokploy.${this.binding}(${JSON.stringify(this.alias)})`;
    if (this.reason === "server") {
      const sides = this.sides === undefined ? REFUSALS.server : SIDES[this.sides];
      return `${head} ${sides}. A Service reaches a database by its host name only on the Swarm of its own server. Nothing was written. Declare both with the same serverId, or both without one.`;
    }
    return `${head} ${REFUSALS[this.reason]}.`;
  }
}

/**
 * The server a declaration's `serverId` names: `null` for the Dokploy
 * server when it names none, the id when it is a plain string, and
 * `undefined` when it is not known until the plan resolves it.
 */
const declaredServer = (value: unknown): string | null | undefined => {
  const plain = isLiteralExpr(value) ? (value as { readonly value: unknown }).value : value;
  if (plain === undefined) return null;
  return typeof plain === "string" && !isOutput(plain) ? plain : undefined;
};

/**
 * Where the declarations of a database and of its Service run, when both
 * are known and differ; `undefined` when they agree or either is not known
 * yet, which the deploy then checks against Dokploy.
 */
export const serverSides = (database: unknown, service: unknown): ConnectionSides | undefined => {
  const db = declaredServer(database);
  const app = declaredServer(service);
  if (db === undefined || app === undefined || db === app) return undefined;
  return app === null
    ? "database-on-server"
    : db === null
      ? "service-on-server"
      : "different-servers";
};

/** The deployed process has no URL in the binding's env key. */
export class ConnectionUrlMissing extends Data.TaggedError("Dokploy.ConnectionUrlMissing")<{
  readonly key: string;
}> {
  override get message() {
    return `The env key ${this.key} is not set in this process. Deploy the Service with its database binding.`;
  }
}

/** A connection URL was read during the plan, where none exists. */
export class ConnectionRuntimeOnly extends Data.TaggedError("Dokploy.ConnectionRuntimeOnly")<{
  readonly key: string;
}> {
  override get message() {
    return `The connection URL in ${this.key} exists only in the deployed Service. Read it inside a request or a background run, not while the stack is planned.`;
  }
}

const ALIAS = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

/** What a refusal names in place of an alias that is not one. */
const INVALID_ALIAS = "<invalid alias>";

/** The env key of a binding: `DOKPLOY_<ENGINE>_<ALIAS>_URL`, upper case. */
export const connectionKey = (engine: ConnectEngine, alias: string) =>
  `DOKPLOY_${engine.toUpperCase()}_${alias.toUpperCase()}_URL`;

/** The value of `key` in the running process's own env. */
const processEnv = (key: string): string | undefined => globalThis.process?.env?.[key];

/** Read `key` from the running process, and only from it. */
const readUrl = (key: string): DatabaseConnection["connectionString"] =>
  Effect.suspend(() => {
    if (!globalThis.__ALCHEMY_RUNTIME__) return Effect.die(new ConnectionRuntimeOnly({ key }));
    const value = processEnv(key);
    return value === undefined || value === ""
      ? Effect.fail(new ConnectionUrlMissing({ key }))
      : Effect.succeed(Redacted.make(value));
  });

/**
 * Whether `value` is the `text` of an `Alchemy.Random` declared in the
 * stack, as `random.text` gives it. Its provider only ever makes a
 * Redacted string. Anything derived from it, such as `Output.map`, is not.
 */
const isRandomText = (value: unknown) => {
  if (!isPropExpr(value)) return false;
  const prop = (value as unknown as { readonly [ExprSymbol]: typeof value })[ExprSymbol];
  if (prop.identifier !== "text" || !isResourceExpr(prop.expr)) return false;
  const resource = (prop.expr as unknown as { readonly [ExprSymbol]: typeof prop.expr })[
    ExprSymbol
  ];
  return isResourceOfType(resource.src, "Alchemy.Random");
};

/**
 * Whether a database's password input is sure to stay Redacted in the
 * plan: a Redacted string, or an `Alchemy.Random`'s `text`. A declaration
 * outside any Service declares a Config it resolved to one as that value.
 * Any other output, a Config, or anything else, could resolve to the
 * password in clear, so it is never evaluated.
 */
const isSecretPassword = (password: unknown) =>
  isRandomText(password) ||
  (!isOutput(password) &&
    !Effect.isEffect(password) &&
    Redacted.isRedacted(password) &&
    typeof Redacted.value(password) === "string");

/** The env keys of each Service's bindings, by the sid that holds each. */
const reserved = new WeakMap<object, Map<string, string>>();

/**
 * The database a supplier returned: a resource declared in this stack, or a
 * ref to one by its logical id in this stack and stage. Nothing else is
 * evaluated, so a declaration's props are never read inside the Service.
 */
const declarationOf = Effect.fn(function* (spec: ConnectSpec, alias: string, value: unknown) {
  const refuse = (reason: ConnectionRefusal) =>
    Effect.die(new ConnectionRefused({ binding: spec.binding, alias, reason }));
  const stack = Option.getOrUndefined(yield* Effect.serviceOption(Stack));
  if (stack === undefined) return yield* refuse("host");
  // An output of another resource answers to every key, a ref's included.
  if (isOutput(value) || Effect.isEffect(value)) return yield* refuse("declaration");
  if (isRef(value)) {
    const ref = getRefMetadata(value);
    const stage = Option.getOrUndefined(yield* Effect.serviceOption(Stage));
    if (
      (ref.stack !== undefined && ref.stack !== stack.name) ||
      (ref.stage !== undefined && ref.stage !== stage)
    ) {
      return yield* refuse("other-stack");
    }
    const declared = stack.resources[ref.id];
    if (declared === undefined) return yield* refuse("unregistered");
    if (!isResourceOfType(declared, spec.type)) return yield* refuse("type");
    return declared as ResourceLike;
  }
  if (typeof value !== "object" || value === null || !("FQN" in value)) {
    return yield* refuse("declaration");
  }
  const fqn = (value as { readonly FQN: unknown }).FQN;
  if (typeof fqn !== "string" || stack.resources[fqn] !== value) {
    return yield* refuse("unregistered");
  }
  if (!isResourceOfType(value, spec.type)) return yield* refuse("type");
  return value as ResourceLike;
});

/**
 * Whether `from`'s props or bindings, or those of a resource or Action they
 * name, reach `to`. An Action's edges are its input and what it captures.
 */
const reaches = (stack: Omit<StackSpec, "output">, from: string, to: string) => {
  const seen = new Set<string>();
  const next = [from];
  while (next.length > 0) {
    const fqn = next.pop()!;
    if (seen.has(fqn)) continue;
    seen.add(fqn);
    const resource = stack.resources[fqn];
    const action = stack.actions?.[fqn];
    const edges =
      resource !== undefined
        ? [resource.Props, stack.bindings[fqn] ?? []]
        : action !== undefined
          ? [action.Input, action.Captures]
          : undefined;
    if (edges === undefined) continue;
    const refs = collectRefs(edges).filter(
      (ref) =>
        (ref.stack ?? stack.name) === stack.name && (ref.stage ?? stack.stage) === stack.stage,
    );
    const named = [...Object.keys(upstreamAny(edges)), ...refs.map((ref) => ref.resourceId)];
    if (named.includes(to)) return true;
    next.push(...named);
  }
  return false;
};

/**
 * Fail when a database a Service binds refers back to that Service, through
 * its own props or those of a resource or Action they name. The engine would drop the
 * binding's edge from the cycle, and destroy could remove the database
 * before the Service. Checks every binding that names `fqn`, as the Service
 * or as the database.
 */
export const refuseBindingCycles = Effect.fn(function* (fqn: string) {
  const stack = yield* Stack;
  for (const [host, bindings] of Object.entries(stack.bindings)) {
    for (const { sid, data } of bindings) {
      const binding = /^Dokploy\.(Connect\w+)\(/.exec(sid)?.[1];
      const bound = data as { readonly fqn?: unknown; readonly alias?: unknown } | undefined;
      if (binding === undefined || typeof bound?.fqn !== "string") continue;
      if (typeof bound.alias !== "string" || (host !== fqn && bound.fqn !== fqn)) continue;
      if (reaches(stack, bound.fqn, host)) {
        return yield* new ConnectionRefused({ binding, alias: bound.alias, reason: "cycle" });
      }
    }
  }
});

/**
 * Bind one database to the Service whose implementation runs this, and
 * return its connection. In the deployed process only the env key is
 * computed: the supplier never runs there.
 */
export const connect = (spec: ConnectSpec, alias: string, supplier: unknown) =>
  Effect.gen(function* () {
    // An alias that fails the check may be anything, a URL included, so
    // the refusal shows a placeholder in its place.
    if (typeof alias !== "string" || !ALIAS.test(alias)) {
      return yield* Effect.die(
        new ConnectionRefused({ binding: spec.binding, alias: INVALID_ALIAS, reason: "alias" }),
      );
    }
    const refuse = (reason: ConnectionRefusal) =>
      Effect.die(new ConnectionRefused({ binding: spec.binding, alias, reason }));
    const key = connectionKey(spec.engine, alias);
    const connection: DatabaseConnection = { key, connectionString: readUrl(key) };
    if (globalThis.__ALCHEMY_RUNTIME__) return connection;

    const host = yield* Binding.Host;
    if (host === undefined || !isResourceOfType(host, "Dokploy.Service")) {
      return yield* refuse("host");
    }
    if (typeof supplier !== "function") return yield* refuse("supplier");
    const database = yield* declarationOf(spec, alias, supplier());
    const props = (database.Props ?? {}) as Readonly<Record<string, unknown>>;
    if (props[spec.idField] !== undefined) return yield* refuse("adopted");
    // A Service reaches a database by its host name only on its own Swarm.
    const sides = serverSides(
      props.serverId,
      ((host.Props ?? {}) as Readonly<Record<string, unknown>>).serverId,
    );
    if (sides !== undefined) {
      return yield* Effect.die(
        new ConnectionRefused({ binding: spec.binding, alias, reason: "server", sides }),
      );
    }
    if (!isSecretPassword(props.password)) return yield* refuse("password");

    const sid = `Dokploy.${spec.binding}(${alias}, ${database.FQN})`;
    let keys = reserved.get(host);
    if (keys === undefined) reserved.set(host, (keys = new Map()));
    const holder = keys.get(key);
    if (holder !== undefined && holder !== sid) return yield* refuse("key");
    keys.set(key, sid);

    const attribute = (name: string) => (database as unknown as Record<string, unknown>)[name];
    const data: Record<string, unknown> = {
      engine: spec.engine,
      alias,
      key,
      fqn: database.FQN,
      databaseId: attribute(spec.idField),
      target: attribute("target"),
      environmentId: attribute("environmentId"),
      claimed: attribute("claimed"),
      adopted: attribute("adopted"),
      host: attribute("host"),
      port: attribute("port"),
      serverId: attribute("serverId"),
      nodeId: attribute("nodeId"),
      externalPort: attribute("externalPort"),
      passwordRevision: attribute("passwordRevision"),
      password: props.password,
    };
    for (const field of spec.fields) data[field] = attribute(field);
    const service = host as unknown as {
      readonly bind: (sid: string, data: unknown) => Effect.Effect<void>;
    };
    yield* service.bind(sid, data);
    return connection;
  });
