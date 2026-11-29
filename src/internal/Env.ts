import { createHash } from "node:crypto";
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
    return `The value of env key ${this.key} cannot be stored in Dokploy unchanged. Dokploy's parser reads it back differently whichever way it is quoted.`;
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

/**
 * Serialize an env map into the one dotenv string Dokploy stores per project
 * and environment: one `KEY=value` line per key, keys sorted, each value
 * quoted so Dokploy reads back exactly the input. `${{project.NAME}}`
 * references pass through unchanged; Dokploy resolves them at deploy time.
 */
export const serializeEnv = (
  env: EnvMap,
): Effect.Effect<Redacted.Redacted<string>, InvalidEnvKey | UnrepresentableEnvValue> =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    for (const key of Object.keys(env).toSorted()) {
      if (!VALID_KEY.test(key)) return yield* new InvalidEnvKey({ key });
      const raw = env[key]!;
      const quoted = quote(Redacted.isRedacted(raw) ? Redacted.value(raw) : raw);
      if (quoted === undefined) return yield* new UnrepresentableEnvValue({ key });
      lines.push(`${key}=${quoted}`);
    }
    return Redacted.make(lines.join("\n"));
  });

// The line pattern of `dotenv` 16.4.5, the parser Dokploy uses.
const LINE =
  /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

/**
 * The key names Dokploy's parser finds in a live env string, sorted and
 * without duplicates. Values are matched but never kept.
 */
export const envKeys = (env: Redacted.Redacted<string>): ReadonlyArray<string> => {
  const keys = new Set<string>();
  const text = Redacted.value(env).replace(/\r\n?/gm, "\n");
  for (const match of text.matchAll(LINE)) keys.add(match[1]!);
  return [...keys].toSorted();
};

/**
 * A revision id for an env string: its SHA-256, in hex. It changes whenever
 * the stored string changes, so a workload can tell that its env moved on.
 */
export const envRevision = (env: Redacted.Redacted<string>): string =>
  createHash("sha256").update(Redacted.value(env)).digest("hex");
