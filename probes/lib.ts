/**
 * Shared plumbing for the live API probes: one HTTP helper, the fixture
 * writer and the secret checks every written file goes through.
 *
 * A fixture never holds a raw response. The caller names the fields to keep;
 * every other field is recorded by path and JSON type only.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROBES_DIR = dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = join(PROBES_DIR, "fixtures");
export const RESULTS_PATH = join(PROBES_DIR, "RESULTS.md");

/**
 * `RESULTS.md` holds the output of two scripts. probes/run.ts writes the top
 * and probes/deploy.ts writes everything from this heading on; each keeps the
 * other's part when it rewrites the file.
 */
export const DEPLOY_HEADING = "## Deploy probes";

/** The current `RESULTS.md`, split at {@link DEPLOY_HEADING}. */
export const readResults = (): { readonly main: string; readonly deploy: string } => {
  let text: string;
  try {
    text = readFileSync(RESULTS_PATH, "utf8");
  } catch {
    return { main: "", deploy: "" };
  }
  const index = text.indexOf(`\n${DEPLOY_HEADING}\n`);
  return index === -1
    ? { main: text, deploy: "" }
    : { main: text.slice(0, index + 1), deploy: text.slice(index + 1) };
};

/** Every name the probes create starts with this, so a later run can sweep leftovers. */
export const PREFIX = "probe-";

export type Method = "GET" | "POST";

export interface Exchange {
  readonly operation: string;
  readonly method: Method;
  readonly path: string;
  readonly request: Record<string, unknown>;
  readonly status: number;
  readonly contentType: string | null;
  readonly bodyBytes: number;
  readonly emptyBody: boolean;
  /** The parsed body, or `undefined` when the body was empty or not JSON. */
  readonly body: unknown;
}

// Canaries are replaced before anything is written. Strict secrets (the API
// key, tokens seen in responses) stop the write instead.
const canaries = new Set<string>();
const strictSecrets = new Set<string>();

export const CANARY_PLACEHOLDER = "canary-<redacted>";

/** A made-up value that stands in for a secret: `canary-<16 hex>`. */
export const makeCanary = (): string => {
  const canary = `canary-${randomBytes(8).toString("hex")}`;
  canaries.add(canary);
  return canary;
};

export const registerSecret = (value: string): void => {
  if (value !== "") strictSecrets.add(value);
};

const SECRET_KEY = /token|secret|password|privatekey|apikey|^key$|hash/i;

/** Remember every string under a credential-looking key, so no file can carry it. */
const collectSecrets = (value: unknown, key = ""): void => {
  if (typeof value === "string") {
    if (SECRET_KEY.test(key) && value.length >= 8) strictSecrets.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSecrets(item, key);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [name, item] of Object.entries(value)) collectSecrets(item, name);
  }
};

const scrubCanaries = (text: string): string => {
  let result = text;
  for (const canary of canaries) result = result.replaceAll(canary, CANARY_PLACEHOLDER);
  return result;
};

/** Replace canaries, then refuse to go on if any other known secret is still present. */
export const safeText = (text: string, what: string): string => {
  const scrubbed = scrubCanaries(text);
  for (const secret of strictSecrets) {
    if (scrubbed.includes(secret)) {
      throw new Error(`refusing to write ${what}: it would contain a secret value.`);
    }
  }
  return scrubbed;
};

export const writeSafe = (path: string, text: string): void => {
  const content = safeText(text, path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

/**
 * Read every file under `dir` and count those holding a canary used in this
 * run or a strict secret (the API key, tokens seen in responses).
 */
export const scanForSecrets = (
  dir: string,
): { files: number; withCanary: number; withSecret: number; canaries: number; secrets: number } => {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  let withCanary = 0;
  let withSecret = 0;
  for (const path of paths) {
    const text = readFileSync(path, "utf8");
    if ([...canaries].some((canary) => text.includes(canary))) withCanary++;
    if ([...strictSecrets].some((secret) => text.includes(secret))) withSecret++;
  }
  return {
    files: paths.length,
    withCanary,
    withSecret,
    canaries: canaries.size,
    secrets: strictSecrets.size,
  };
};

export interface Client {
  readonly call: (
    method: Method,
    operation: string,
    input?: Record<string, unknown>,
    options?: { readonly apiKey?: string },
  ) => Promise<Exchange>;
}

export const makeClient = (origin: string, apiKey: string): Client => {
  registerSecret(apiKey);
  const call: Client["call"] = async (method, operation, input = {}, options = {}) => {
    const path = `/api/${operation}`;
    let url = `${origin}${path}`;
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-api-key": options.apiKey ?? apiKey,
    };
    let body: string | undefined;
    if (method === "GET") {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(input)) query.append(name, String(value));
      const text = query.toString();
      if (text !== "") url = `${url}?${text}`;
    } else {
      headers["content-type"] = "application/json";
      body = JSON.stringify(input);
    }
    // `fetch` keeps `x-api-key` on a redirect to another origin, so none is followed.
    const response = await fetch(url, {
      method,
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    let parsed: unknown;
    if (text !== "") {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = undefined;
      }
    }
    collectSecrets(parsed);
    return {
      operation,
      method,
      path,
      request: input,
      status: response.status,
      contentType: response.headers.get("content-type"),
      bodyBytes: bytes.byteLength,
      emptyBody: bytes.byteLength === 0,
      body: parsed,
    };
  };
  return { call };
};

const typeOf = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length === 0 ? "array (empty)" : "array";
  return typeof value;
};

/**
 * Map every field path to its JSON type. Objects are walked; an array is
 * described by its first element. Paths look like `$.environments[].name`.
 */
export const fieldTypes = (value: unknown): Record<string, string> => {
  const fields: Record<string, string> = {};
  const walk = (item: unknown, path: string): void => {
    fields[path] = typeOf(item);
    if (Array.isArray(item)) {
      if (item.length > 0) walk(item[0], `${path}[]`);
      return;
    }
    if (typeof item === "object" && item !== null) {
      for (const [name, child] of Object.entries(item)) walk(child, `${path}.${name}`);
    }
  };
  if (value !== undefined) walk(value, "$");
  return fields;
};

type Token = { readonly key: string } | { readonly element: true };

const parsePath = (path: string): ReadonlyArray<Token> => {
  if (path !== "$" && !path.startsWith("$.") && !path.startsWith("$[")) {
    throw new Error(`a kept path must start with $: ${path}`);
  }
  const tokens: Array<Token> = [];
  for (const part of path.slice(1).split(".")) {
    if (part === "") continue;
    let name = part;
    let elements = 0;
    while (name.endsWith("[]")) {
      name = name.slice(0, -2);
      elements++;
    }
    if (name !== "") tokens.push({ key: name });
    for (let index = 0; index < elements; index++) tokens.push({ element: true });
  }
  return tokens;
};

/**
 * Build the response sample from an allowlist of paths. Arrays are sampled
 * at their first element. A kept path that is absent is left out.
 */
export const pick = (value: unknown, keep: ReadonlyArray<string>): unknown => {
  let sample: unknown;
  for (const path of keep) {
    const tokens = parsePath(path);
    if (tokens.length === 0) {
      sample = value;
      continue;
    }
    const copy = (source: unknown, target: unknown, index: number): unknown => {
      if (index === tokens.length) return source;
      const token = tokens[index]!;
      if ("element" in token) {
        if (!Array.isArray(source) || source.length === 0) return target;
        const existing = Array.isArray(target) ? (target as Array<unknown>) : [];
        return [copy(source[0], existing[0], index + 1)];
      }
      if (typeof source !== "object" || source === null || Array.isArray(source)) return target;
      if (!(token.key in source)) return target;
      const record = source as Record<string, unknown>;
      const existing =
        typeof target === "object" && target !== null && !Array.isArray(target)
          ? (target as Record<string, unknown>)
          : {};
      return { ...existing, [token.key]: copy(record[token.key], existing[token.key], index + 1) };
    };
    sample = copy(value, sample, 0);
  }
  return sample;
};

/** Fixture file name for an operation, with an optional variant such as `not-found`. */
export const fixtureName = (operation: string, variant?: string): string =>
  variant === undefined ? `${operation}.json` : `${operation}.${variant}.json`;

/** Write `<dir>/<operation>[.<variant>].json`, by default under `probes/fixtures/`, and return its file name. */
export const writeFixture = (
  exchange: Exchange,
  keep: ReadonlyArray<string>,
  variant?: string,
  dir: string = FIXTURES_DIR,
): string => {
  const name = fixtureName(exchange.operation, variant);
  const fixture = {
    operation: exchange.operation,
    ...(variant !== undefined ? { variant } : {}),
    method: exchange.method,
    path: exchange.path,
    request: exchange.request,
    status: exchange.status,
    contentType: exchange.contentType,
    emptyBody: exchange.emptyBody,
    bodyBytes: exchange.bodyBytes,
    kept: keep,
    sample: exchange.body === undefined ? null : (pick(exchange.body, keep) ?? null),
    fields: fieldTypes(exchange.body),
  };
  writeSafe(join(dir, name), `${JSON.stringify(fixture, null, 2)}\n`);
  return name;
};

/** Paths kept for any tRPC error body. */
export const ERROR_KEEP = [
  "$.message",
  "$.code",
  "$.data.code",
  "$.data.httpStatus",
  "$.data.path",
] as const;

export const field = (value: unknown, ...path: ReadonlyArray<string | number>): unknown => {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
};

export const stringField = (value: unknown, ...path: ReadonlyArray<string | number>): string => {
  const result = field(value, ...path);
  if (typeof result !== "string" || result === "") {
    throw new Error(`expected a string at ${path.join(".")}`);
  }
  return result;
};

export const asArray = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

/** Deep equality for JSON values, ignoring key order. */
export const jsonEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => jsonEqual(item, right[index]))
    );
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every((key) => key in rightRecord && jsonEqual(leftRecord[key], rightRecord[key]))
  );
};
