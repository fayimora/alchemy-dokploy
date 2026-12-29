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
 * `RESULTS.md` holds the output of fifteen scripts. probes/run.ts writes the
 * top, probes/deploy.ts writes the part from {@link DEPLOY_HEADING},
 * probes/application-extras.ts the part from {@link EXTRAS_HEADING},
 * probes/service-identity.ts the part from {@link SERVICE_HEADING},
 * probes/databases.ts the part from {@link DATABASES_HEADING},
 * probes/compose.ts the part from {@link COMPOSE_HEADING},
 * probes/backups.ts the part from {@link BACKUPS_HEADING},
 * probes/deps-b.ts the part from {@link DEPS_B_HEADING},
 * probes/deps-a.ts the part from {@link DEPS_A_HEADING},
 * probes/org-a.ts the part from {@link ORG_A_HEADING},
 * probes/org-b.ts the part from {@link ORG_B_HEADING},
 * probes/settings.ts the part from {@link SETTINGS_HEADING},
 * probes/runtime.ts the part from {@link RUNTIME_HEADING},
 * probes/settings-risky.ts the part from {@link SETTINGS_RISKY_HEADING} and
 * probes/remote.ts the part from {@link REMOTE_HEADING}; each
 * keeps the others' parts when it rewrites the file.
 */
export const DEPLOY_HEADING = "## Deploy probes";
export const EXTRAS_HEADING = "## Application extras probes";
export const SERVICE_HEADING = "## Service identity probes";
export const DATABASES_HEADING = "## Database probes";
export const COMPOSE_HEADING = "## Compose probes";
export const BACKUPS_HEADING = "## Backup probes";
export const DEPS_B_HEADING = "## Notification and Git provider probes";
export const DEPS_A_HEADING = "## SSH key, registry, certificate and server probes";
export const ORG_A_HEADING = "## Organization, member, invitation and API key probes";
export const ORG_B_HEADING = "## AI, DNS, vault and telemetry probes";
export const SETTINGS_HEADING = "## Instance and host settings probes";
export const RUNTIME_HEADING = "## Uploaded archive and networking probes";
export const SETTINGS_RISKY_HEADING = "## Disruptive instance settings probes";
export const REMOTE_HEADING = "## Remote server probes";

export interface Results {
  readonly main: string;
  readonly deploy: string;
  readonly extras: string;
  readonly service: string;
  readonly databases: string;
  readonly compose: string;
  readonly backups: string;
  readonly depsB: string;
  readonly depsA: string;
  readonly orgA: string;
  readonly orgB: string;
  readonly settings: string;
  readonly runtime: string;
  readonly settingsRisky: string;
  readonly remote: string;
}

const PARTS = [
  ["deploy", DEPLOY_HEADING],
  ["extras", EXTRAS_HEADING],
  ["service", SERVICE_HEADING],
  ["databases", DATABASES_HEADING],
  ["compose", COMPOSE_HEADING],
  ["backups", BACKUPS_HEADING],
  ["depsB", DEPS_B_HEADING],
  ["depsA", DEPS_A_HEADING],
  ["orgA", ORG_A_HEADING],
  ["orgB", ORG_B_HEADING],
  ["settings", SETTINGS_HEADING],
  ["runtime", RUNTIME_HEADING],
  ["settingsRisky", SETTINGS_RISKY_HEADING],
  ["remote", REMOTE_HEADING],
] as const;

/** The current `RESULTS.md`, split at the part headings. */
export const readResults = (): Results => {
  let text: string;
  try {
    text = readFileSync(RESULTS_PATH, "utf8");
  } catch (error) {
    // Only an absent file is empty: the next write would drop every part of any other.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {
      main: "",
      deploy: "",
      extras: "",
      service: "",
      databases: "",
      compose: "",
      backups: "",
      depsB: "",
      depsA: "",
      orgA: "",
      orgB: "",
      settings: "",
      runtime: "",
      settingsRisky: "",
      remote: "",
    };
  }
  const starts = PARTS.map(([name, heading]) => {
    const index = text.indexOf(`\n${heading}\n`);
    return { name, at: index === -1 ? text.length : index + 1 };
  });
  // Each part runs to the next heading that follows it.
  const end = (at: number) =>
    Math.min(text.length, ...starts.filter((start) => start.at > at).map((start) => start.at));
  const part = (name: (typeof PARTS)[number][0]) => {
    const at = starts.find((start) => start.name === name)!.at;
    return text.slice(at, end(at));
  };
  return {
    main: text.slice(0, Math.min(...starts.map((start) => start.at))),
    deploy: part("deploy"),
    extras: part("extras"),
    service: part("service"),
    databases: part("databases"),
    compose: part("compose"),
    backups: part("backups"),
    depsB: part("depsB"),
    depsA: part("depsA"),
    orgA: part("orgA"),
    orgB: part("orgB"),
    settings: part("settings"),
    runtime: part("runtime"),
    settingsRisky: part("settingsRisky"),
    remote: part("remote"),
  };
};

/** Join the parts of `RESULTS.md` in their order, one blank line apart. */
export const joinResults = (results: Results): string =>
  [
    results.main,
    results.deploy,
    results.extras,
    results.service,
    results.databases,
    results.compose,
    results.backups,
    results.depsB,
    results.depsA,
    results.orgA,
    results.orgB,
    results.settings,
    results.runtime,
    results.settingsRisky,
    results.remote,
  ]
    .map((part) => part.trimEnd())
    .filter((part) => part !== "")
    .join("\n\n")
    .concat("\n");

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

// Fixed values a probe writes into secret fields on purpose, such as the
// placeholders that overwrite a secret before a row is removed.
const publicValues = new Set<string>();

/** Never treat `value` as a secret, even under a credential-looking key. */
export const registerPublic = (value: string): void => {
  publicValues.add(value);
};

const SECRET_KEY = /token|secret|password|privatekey|apikey|^key$|hash/i;

/** Remember every string under a credential-looking key, so no file can carry it. */
export const collectSecrets = (value: unknown, key = ""): void => {
  if (typeof value === "string") {
    if (SECRET_KEY.test(key) && value.length >= 8 && !publicValues.has(value)) {
      strictSecrets.add(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSecrets(item, key);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [name, item] of Object.entries(value)) {
      // Validation errors name fields such as `secretAccessKey` and hold messages, not values;
      // telemetry `credentialFields` describe a form's fields and hold no values either.
      if (name !== "zodError" && name !== "credentialFields") collectSecrets(item, name);
    }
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
    options?: {
      readonly apiKey?: string;
      /** How long to wait for the answer; 30 s unless set. */
      readonly timeoutMs?: number;
    },
  ) => Promise<Exchange>;
  /**
   * POST a multipart form. `request` is what the fixture records in place of
   * the form, so file contents stay out of it.
   */
  readonly upload: (
    operation: string,
    form: FormData,
    request: Record<string, unknown>,
  ) => Promise<Exchange>;
}

export const makeClient = (origin: string, apiKey: string): Client => {
  registerSecret(apiKey);
  const send = async (
    method: Method,
    operation: string,
    request: Record<string, unknown>,
    init: {
      readonly query?: string;
      readonly body?: string | FormData;
      readonly apiKey?: string;
      readonly timeoutMs?: number;
    },
  ): Promise<Exchange> => {
    const path = `/api/${operation}`;
    const url = `${origin}${path}${init.query === undefined || init.query === "" ? "" : `?${init.query}`}`;
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-api-key": init.apiKey ?? apiKey,
    };
    // `fetch` sets the multipart boundary itself.
    if (typeof init.body === "string") headers["content-type"] = "application/json";
    // `fetch` keeps `x-api-key` on a redirect to another origin, so none is followed.
    const response = await fetch(url, {
      method,
      headers,
      body: init.body,
      redirect: "error",
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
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
      request,
      status: response.status,
      contentType: response.headers.get("content-type"),
      bodyBytes: bytes.byteLength,
      emptyBody: bytes.byteLength === 0,
      body: parsed,
    };
  };
  const call: Client["call"] = (method, operation, input = {}, options = {}) => {
    if (method === "GET") {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(input)) query.append(name, String(value));
      return send(method, operation, input, { query: query.toString(), ...options });
    }
    return send(method, operation, input, { body: JSON.stringify(input), ...options });
  };
  const upload: Client["upload"] = (operation, form, request) =>
    send("POST", operation, request, { body: form });
  return { call, upload };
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

// `.name`, `["a key.with dots"]` or `[]` for every element.
const SEGMENT = /\.([^.[\]"]+)|\["([^"]+)"\]|(\[\])/gy;

const parsePath = (path: string): ReadonlyArray<Token> => {
  if (!path.startsWith("$")) throw new Error(`a kept path must start with $: ${path}`);
  const tokens: Array<Token> = [];
  SEGMENT.lastIndex = 1;
  while (SEGMENT.lastIndex < path.length) {
    const match = SEGMENT.exec(path);
    if (match === null) throw new Error(`a kept path is malformed: ${path}`);
    const key = match[1] ?? match[2];
    tokens.push(key === undefined ? { element: true } : { key });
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
