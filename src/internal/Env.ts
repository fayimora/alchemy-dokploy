import { createHash } from "node:crypto";
import { parse } from "dotenv";
import { Data, Effect, Redacted } from "effect";

/** An env map as the props take it: plain or redacted values by variable name. */
export type EnvMap = Readonly<Record<string, string | Redacted.Redacted<string>>>;

/** An env key is not a variable name: a letter or `_`, then letters, digits or `_`. */
export class InvalidEnvKey extends Data.TaggedError("Dokploy.InvalidEnvKey")<{
  readonly key: string;
}> {
  override get message() {
    return `The env key ${JSON.stringify(this.key)} is not a valid variable name.`;
  }
}

/**
 * An env value cannot be written so that Dokploy reads it back unchanged. It
 * names the key, never the value.
 */
export class UnrepresentableEnvValue extends Data.TaggedError("Dokploy.UnrepresentableEnvValue")<{
  readonly key: string;
}> {
  override get message() {
    return `The value of env key ${this.key} cannot be stored in Dokploy unchanged. Dokploy's parser would read it, or the keys next to it, back differently.`;
  }
}

const VALID_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Quote one value for Dokploy's parser (`dotenv` 16.4.5 `parse`). Single and
 * backtick quotes keep their content as it is, newlines included, but
 * `dotenv` turns every carriage return into a newline before it parses.
 * Double quotes come next: `dotenv` turns `\n` and `\r` inside them into
 * line breaks and keeps every other backslash, so they cannot hold a literal
 * `"` or a backslash before `n` or `r`. Last, a value with every quote kind
 * can go unquoted if it is one line with no `#`, does not start with a quote
 * and has no space at either end.
 */
const quote = (value: string): string | undefined => {
  if (!value.includes("\r")) {
    if (!value.includes("'")) return `'${value}'`;
    if (!value.includes("`")) return `\`${value}\``;
  }
  if (!value.includes('"') && !/\\[nr]/.test(value)) {
    return `"${value.replaceAll("\r", "\\r")}"`;
  }
  if (/^[^\s'"`#][^#\r\n]*$/.test(value) && value.trim() === value) return value;
  return undefined;
};

const plainValue = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

/**
 * Serialize an env map into the one dotenv string Dokploy stores per project
 * and environment: one `KEY=value` line per key, keys sorted, each value
 * quoted so Dokploy reads back exactly the input. `${{project.NAME}}`
 * references pass through unchanged; Dokploy resolves them at deploy time.
 *
 * The whole string is then parsed with Dokploy's parser, because lines can
 * interact: it must read back the same keys with the same values. Otherwise
 * this fails with {@link UnrepresentableEnvValue}, naming a key of `env`.
 */
export const serializeEnv = (
  env: EnvMap,
): Effect.Effect<Redacted.Redacted<string>, InvalidEnvKey | UnrepresentableEnvValue> =>
  Effect.gen(function* () {
    const keys = Object.keys(env).toSorted();
    const lines: Array<string> = [];
    for (const key of keys) {
      if (!VALID_KEY.test(key)) return yield* new InvalidEnvKey({ key });
      const quoted = quote(plainValue(env[key]!));
      if (quoted === undefined) return yield* new UnrepresentableEnvValue({ key });
      lines.push(`${key}=${quoted}`);
    }
    const text = lines.join("\n");
    const parsed = parse(text);
    const changed = keys.find((key) => parsed[key] !== plainValue(env[key]!));
    if (changed !== undefined) return yield* new UnrepresentableEnvValue({ key: changed });
    if (Object.keys(parsed).length !== keys.length) {
      return yield* new UnrepresentableEnvValue({ key: keys[0]! });
    }
    return Redacted.make(text);
  });

/**
 * The key names Dokploy's parser finds in a live env string, sorted and
 * without duplicates. Values are parsed but never kept.
 */
export const envKeys = (env: Redacted.Redacted<string>): ReadonlyArray<string> =>
  Object.keys(parse(Redacted.value(env))).toSorted();

/**
 * A revision id for an env string: its SHA-256, in hex. It changes whenever
 * the stored string changes, so a workload can tell that its env moved on.
 */
export const envRevision = (env: Redacted.Redacted<string>): string =>
  createHash("sha256").update(Redacted.value(env)).digest("hex");

/** A managed env, serialized: the string to write and its revision. */
export interface PreparedEnv {
  readonly text: Redacted.Redacted<string>;
  readonly revision: string;
}

/**
 * Serialize an env prop together with its revision. An omitted env gives
 * `undefined`, so the live env is left alone; an empty map gives an empty
 * string, which clears it.
 */
export const prepareEnv = (
  env: EnvMap | undefined,
): Effect.Effect<PreparedEnv | undefined, InvalidEnvKey | UnrepresentableEnvValue> =>
  env === undefined
    ? Effect.undefined
    : Effect.map(serializeEnv(env), (text) => ({ text, revision: envRevision(text) }));

/**
 * The `env` field of an update request: the prepared env when it differs
 * from `live`, otherwise nothing.
 */
export const envChange = (
  prepared: PreparedEnv | undefined,
  live: Redacted.Redacted<string>,
): { readonly env?: Redacted.Redacted<string> } =>
  prepared === undefined || prepared.revision === envRevision(live) ? {} : { env: prepared.text };

/** The live env keys that `env` lacks, sorted. Values are never read out. */
export const droppedEnvKeys = (
  live: Redacted.Redacted<string>,
  env: EnvMap,
): ReadonlyArray<string> => envKeys(live).filter((key) => !Object.hasOwn(env, key));

/**
 * Whether Dokploy's parser reads `live` as exactly the keys and values of
 * `env`. Values are compared, never kept.
 */
export const sameEnv = (live: Redacted.Redacted<string>, env: EnvMap): boolean => {
  const parsed = parse(Redacted.value(live));
  const keys = Object.keys(env);
  return (
    Object.keys(parsed).length === keys.length &&
    keys.every((key) => parsed[key] === plainValue(env[key]!))
  );
};

/**
 * The env as Dokploy hands it to Swarm: `KEY=value` for each variable
 * Dokploy's parser reads in the stored string, sorted, redacted.
 */
export const swarmEnv = (
  env: Redacted.Redacted<string>,
): Redacted.Redacted<ReadonlyArray<string>> =>
  Redacted.make(
    Object.entries(parse(Redacted.value(env)))
      .map(([key, value]) => `${key}=${value}`)
      .toSorted(),
  );
