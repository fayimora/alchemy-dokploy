import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Redacted } from "effect";
import {
  isNode,
  isScalar,
  LineCounter,
  parseAllDocuments,
  stringify,
  visit,
  type Document,
} from "yaml";
import { MARKER_LABEL } from "./WorkloadMarker.ts";

// A Compose file as the provider writes it to Dokploy. The provider parses
// the declared file with the `yaml` package Dokploy parses it with, refuses
// what it cannot reason about, adds its own two labels to every service and
// writes the result. Dokploy parses that again at deploy, adds its labels
// and the domains' Traefik labels, and writes it for `docker compose`.
//
// The file may hold secrets, so neither the parser's messages nor any
// value of the file reach an error: a refusal names its reason, the
// parser's code, a service name and a line and column. The parser never
// logs: it collects its diagnostics and this module reads their codes. The
// file becomes data only once no key is a collection, the one case where
// `toJS` logs, quoting the key.

/** The label that holds a service's revision: a random token, new whenever what runs may change. */
export const REVISION_LABEL = "run.alchemy.revision";

/** Labels with this prefix belong to the provider. */
const OWN_PREFIX = "run.alchemy.";

/** Where Dokploy keeps every Compose project's files: `<root>/<appName>/code/`. */
export const PROJECTS_ROOT = "/etc/dokploy/compose";

export type ComposeFileRefusal =
  | "syntax"
  | "warning"
  | "documents"
  | "version"
  | "anchor"
  | "merge-key"
  | "tag"
  | "complex-key"
  | "not-a-mapping"
  | "no-services"
  | "service"
  | "include"
  | "extends"
  | "profiles"
  | "build"
  | "container-name"
  | "replicas"
  | "labels"
  | "label-key-interpolated"
  | "label-key-reserved"
  | "bind-relative"
  | "bind-interpolated"
  | "bind-project"
  | "volume-bind"
  | "volume-name-interpolated";

const REASONS: Record<ComposeFileRefusal, string> = {
  syntax: "it is not valid YAML",
  warning: "the YAML parser warned about it",
  documents: "it must hold exactly one YAML document",
  version: "only YAML 1.2 is supported",
  anchor: "anchors and aliases are not supported; write each value out",
  "merge-key": "merge keys (<<) are not supported; write each value out",
  tag: "only the standard tags !!str, !!int, !!float, !!bool, !!null, !!map and !!seq are supported",
  "complex-key": "a mapping key must be a plain value",
  "not-a-mapping": "the file must be a mapping",
  "no-services": "it must declare at least one service under services",
  service: "a service must be a mapping",
  include: "include is not supported: the file is the whole project",
  extends: "extends is not supported; write the service out",
  profiles: "profiles are not supported: every service must run",
  build:
    "build is not supported: Dokploy writes the generated .env into the project, so a build whose context copies it bakes the env into the image; use a prebuilt image",
  "container-name":
    "container_name is not supported: Compose must name the containers after the project, so a container left of it can be found",
  replicas:
    "scale and deploy.replicas must be whole numbers of at least 1, and equal when both are set",
  labels: "labels must be a mapping or a list of strings",
  "label-key-interpolated": "a label key must not use $ interpolation",
  "label-key-reserved": `label keys starting with traefik. or ${OWN_PREFIX} are reserved: use domains for routing`,
  "bind-relative":
    "a bind mount needs an absolute host path: relative paths resolve under the project directory, which Dokploy empties on every deploy",
  "bind-interpolated": "a volume or bind mount source must not use $ interpolation",
  "bind-project": `a bind mount must not reach into ${PROJECTS_ROOT}, where Dokploy keeps the projects' files`,
  "volume-bind": "a local volume must not bind a host path through driver_opts",
  "volume-name-interpolated":
    "the name of a volume the project makes must not use $ interpolation: state records each volume by its Docker name before the deploy, to keep it and to tell it is there",
};

/**
 * The Compose file cannot be used. It names the reason and where, never a
 * value of the file or the parser's message, which quotes the line.
 */
export class ComposeFileInvalid extends Data.TaggedError("Dokploy.ComposeFileInvalid")<{
  readonly reason: ComposeFileRefusal;
  /** The YAML parser's error or warning code, for `syntax` and `warning`. */
  readonly code?: string;
  readonly service?: string;
  readonly line?: number;
  readonly column?: number;
}> {
  override get message() {
    const where = [
      this.service === undefined ? undefined : `service ${this.service}`,
      this.line === undefined ? undefined : `line ${this.line}, column ${this.column}`,
    ].filter((part) => part !== undefined);
    const code = this.code === undefined ? "" : ` (${this.code})`;
    const at = where.length === 0 ? "" : ` at ${where.join(", ")}`;
    return `The Compose file is not supported${at}: ${REASONS[this.reason]}${code}.`;
  }
}

/** A service of the file, by what a rollout checks. */
export interface ComposeService {
  readonly name: string;
  /** How many containers it runs: `scale`, else `deploy.replicas`, else 1. */
  readonly replicas: number;
}

/** A parsed Compose file. */
export interface ComposeModel {
  /** The file as data. It may hold secrets: compare it, never show it. */
  readonly document: Redacted.Redacted<Readonly<Record<string, unknown>>>;
  readonly services: ReadonlyArray<ComposeService>;
}

type Refusal = Omit<ConstructorParameters<typeof ComposeFileInvalid>[0], "line" | "column"> & {
  /** The offset in the text, turned into a line and column. */
  readonly offset?: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The YAML 1.2 core schema; `!!binary`, `!!set` and the like change what a
// value means between parsers.
const CORE_TAGS = new Set(
  ["str", "int", "float", "bool", "null", "map", "seq"].map((name) => `tag:yaml.org,2002:${name}`),
);

/** The first YAML-level refusal: aliases, anchors, merge keys, tags and keys that are collections. */
const yamlRefusal = (document: Document): Refusal | undefined => {
  let found: Refusal | undefined;
  const refuse = (reason: ComposeFileRefusal, node: unknown) => {
    found = { reason, ...(isNode(node) && node.range ? { offset: node.range[0] } : {}) };
    return visit.BREAK;
  };
  visit(document, {
    Alias: (_, node) => refuse("anchor", node),
    Node: (_, node) => {
      if (node.anchor !== undefined) return refuse("anchor", node);
      if (node.tag !== undefined && !CORE_TAGS.has(node.tag)) return refuse("tag", node);
      return undefined;
    },
    Pair: (_, pair) => {
      if (pair.key !== null && !isScalar(pair.key)) return refuse("complex-key", pair.key);
      if (isScalar(pair.key) && pair.key.value === "<<") return refuse("merge-key", pair.key);
      return undefined;
    },
  });
  return found;
};

/** The key of a label in list form, `KEY=value` or `KEY`. */
const labelKey = (label: string) => {
  const equals = label.indexOf("=");
  return equals === -1 ? label : label.slice(0, equals);
};

/** The keys of a service's labels, or `undefined` when they are neither a mapping nor a list of strings. */
const labelKeys = (labels: unknown): ReadonlyArray<string> | undefined => {
  if (labels === undefined) return [];
  if (isRecord(labels)) return Object.keys(labels);
  if (!Array.isArray(labels) || !labels.every((label) => typeof label === "string")) {
    return undefined;
  }
  return labels.map(labelKey);
};

const OWN_LABELS = new Set([MARKER_LABEL, REVISION_LABEL]);

/** The labels without the provider's own, in the same form. */
const withoutOwnLabels = (labels: unknown): unknown => {
  if (isRecord(labels)) {
    return Object.fromEntries(Object.entries(labels).filter(([key]) => !OWN_LABELS.has(key)));
  }
  if (Array.isArray(labels)) {
    return labels.filter((label: string) => !OWN_LABELS.has(labelKey(label)));
  }
  return labels;
};

const isWithin = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/**
 * Whether a bind of `source` reaches into `root`: it lies inside it, or
 * is the root or a directory above it.
 */
export const overlaps = (source: string, root: string) => {
  const path = posix.normalize(source).replace(/(.)\/+$/, "$1");
  return isWithin(path, root) || isWithin(root, path);
};

/** Why a bind source is refused, if it is. */
const bindRefusal = (source: string): ComposeFileRefusal | undefined => {
  if (source.includes("$")) return "bind-interpolated";
  if (!source.startsWith("/")) return "bind-relative";
  return overlaps(source, PROJECTS_ROOT) ? "bind-project" : undefined;
};

/**
 * Why a service's volume entry is refused, if it is. The short syntax is
 * `[source:]target[:mode]`, where a source starting with `.`, `~` or `/`
 * is a host path and any other names a volume.
 */
const mountRefusal = (entry: unknown): ComposeFileRefusal | undefined => {
  if (typeof entry === "string") {
    if (entry.includes("$")) return "bind-interpolated";
    const colon = entry.indexOf(":");
    if (colon === -1) return undefined;
    const source = entry.slice(0, colon);
    return /^[.~/]/.test(source) ? bindRefusal(source) : undefined;
  }
  if (!isRecord(entry)) return undefined;
  if (typeof entry.type === "string" && entry.type.includes("$")) return "bind-interpolated";
  if (entry.type !== "bind") return undefined;
  return typeof entry.source === "string" ? bindRefusal(entry.source) : undefined;
};

/** Whether a top-level volume is a local volume that mounts a host path, as `mount -o bind` does. */
const isBindVolume = (volume: unknown): boolean => {
  if (!isRecord(volume) || !isRecord(volume.driver_opts)) return false;
  if (volume.driver !== undefined && volume.driver !== "local") return false;
  const o = volume.driver_opts.o;
  const options = typeof o === "string" ? o.split(",").map((option) => option.trim()) : [];
  return (
    options.includes("bind") || options.includes("rbind") || volume.driver_opts.type === "none"
  );
};

/** The service's container count, or `undefined` when it is not supported. */
const replicaCount = (service: Record<string, unknown>): number | undefined => {
  const counts = [service.scale, isRecord(service.deploy) ? service.deploy.replicas : undefined];
  const set = counts.filter((count) => count !== undefined);
  if (!set.every((count) => typeof count === "number" && Number.isInteger(count) && count >= 1)) {
    return undefined;
  }
  if (set.length === 2 && set[0] !== set[1]) return undefined;
  return (set[0] as number | undefined) ?? 1;
};

/**
 * The first refusal of a parsed file, by Compose's rules. `own` says what
 * to do with the provider's own labels: refuse them in a declared file, or
 * remove them from a file the provider rendered.
 */
const composeRefusal = (
  file: unknown,
  own: "refuse" | "strip",
): { readonly refusal: Refusal; readonly path: ReadonlyArray<string | number> } | undefined => {
  const refuse = (reason: ComposeFileRefusal, path: ReadonlyArray<string | number>) => ({
    refusal: {
      reason,
      ...(path[0] === "services" && path[1] !== undefined ? { service: String(path[1]) } : {}),
    },
    path,
  });
  if (!isRecord(file)) return refuse("not-a-mapping", []);
  if ("include" in file) return refuse("include", ["include"]);
  const services = file.services;
  if (!isRecord(services) || Object.keys(services).length === 0) {
    return refuse("no-services", ["services"]);
  }
  for (const [name, service] of Object.entries(services)) {
    const at = (...path: ReadonlyArray<string | number>) => ["services", name, ...path];
    if (!isRecord(service)) return refuse("service", at());
    if ("extends" in service) return refuse("extends", at("extends"));
    if ("profiles" in service) return refuse("profiles", at("profiles"));
    if ("build" in service) return refuse("build", at("build"));
    if ("container_name" in service) return refuse("container-name", at("container_name"));
    if (replicaCount(service) === undefined) return refuse("replicas", at());
    const keys = labelKeys(service.labels);
    if (keys === undefined) return refuse("labels", at("labels"));
    for (const [index, key] of keys.entries()) {
      const label = Array.isArray(service.labels) ? at("labels", index) : at("labels", key);
      if (key.includes("$")) return refuse("label-key-interpolated", label);
      const normalized = key.trim().toLowerCase();
      if (own === "strip" && OWN_LABELS.has(key)) continue;
      if (normalized.startsWith("traefik.") || normalized.startsWith(OWN_PREFIX)) {
        return refuse("label-key-reserved", label);
      }
    }
    if (own === "strip" && service.labels !== undefined) {
      service.labels = withoutOwnLabels(service.labels);
    }
    if (Array.isArray(service.volumes)) {
      for (const [index, entry] of service.volumes.entries()) {
        const reason = mountRefusal(entry);
        if (reason !== undefined) return refuse(reason, at("volumes", index));
      }
    }
  }
  for (const kind of ["configs", "secrets"] as const) {
    const entries = file[kind];
    if (!isRecord(entries)) continue;
    for (const [key, entry] of Object.entries(entries)) {
      if (!isRecord(entry) || typeof entry.file !== "string") continue;
      const reason = bindRefusal(entry.file);
      if (reason !== undefined) return refuse(reason, [kind, key, "file"]);
    }
  }
  if (isRecord(file.volumes)) {
    for (const [key, volume] of Object.entries(file.volumes)) {
      if (isBindVolume(volume)) return refuse("volume-bind", ["volumes", key, "driver_opts"]);
      // Docker Compose interpolates `name`, so the Docker name of the
      // volume would be known only to Dokploy's env at deploy. A file the
      // provider rendered earlier is still read as it was written.
      if (
        own === "refuse" &&
        isRecord(volume) &&
        volume.external !== true &&
        typeof volume.name === "string" &&
        volume.name.includes("$")
      ) {
        return refuse("volume-name-interpolated", ["volumes", key, "name"]);
      }
    }
  }
  return undefined;
};

const parse = (text: string, own: "refuse" | "strip") =>
  Effect.suspend(() => {
    const lineCounter = new LineCounter();
    const fail = (refusal: Refusal, offset = refusal.offset) => {
      const { offset: _, ...fields } = refusal;
      if (offset === undefined) return Effect.fail(new ComposeFileInvalid(fields));
      const position = lineCounter.linePos(offset);
      return Effect.fail(
        new ComposeFileInvalid({ ...fields, line: position.line, column: position.col }),
      );
    };
    // Unlike `parse`, `parseAllDocuments` only collects its errors and
    // warnings; `parse` sends warnings to `process.emitWarning`, source line
    // included. Only their codes and offsets are read here.
    const documents = parseAllDocuments(text, { lineCounter });
    for (const document of documents) {
      const [error] = document.errors;
      if (error !== undefined) return fail({ reason: "syntax", code: error.code }, error.pos[0]);
      const [warning] = document.warnings;
      if (warning !== undefined) {
        return fail({ reason: "warning", code: warning.code }, warning.pos[0]);
      }
    }
    if (documents.length !== 1) return fail({ reason: "documents" });
    const document = documents[0]!;
    if (document.directives.yaml.version !== "1.2") return fail({ reason: "version" });
    const yaml = yamlRefusal(document);
    if (yaml !== undefined) return fail(yaml);

    const file: unknown = document.toJS();
    const refused = composeRefusal(file, own);
    if (refused !== undefined) {
      const node: unknown = document.getIn(refused.path, true);
      return fail(refused.refusal, isNode(node) && node.range ? node.range[0] : undefined);
    }
    const services = (file as { readonly services: Record<string, Record<string, unknown>> })
      .services;
    return Effect.succeed<ComposeModel>({
      document: Redacted.make(file as Record<string, unknown>),
      services: Object.entries(services).map(([name, service]) => ({
        name,
        replicas: replicaCount(service)!,
      })),
    });
  });

/**
 * Parse and check a declared Compose file. Fails with
 * {@link ComposeFileInvalid} for the first part this provider does not
 * support.
 */
export const parseComposeFile = (
  text: string | Redacted.Redacted<string>,
): Effect.Effect<ComposeModel, ComposeFileInvalid> =>
  parse(Redacted.isRedacted(text) ? Redacted.value(text) : text, "refuse");

/**
 * Parse a file the provider rendered, such as the one Dokploy holds, with
 * the provider's own labels removed, so that it compares with the declared
 * file it was rendered from.
 */
export const parseRenderedFile = (
  text: Redacted.Redacted<string>,
): Effect.Effect<ComposeModel, ComposeFileInvalid> => parse(Redacted.value(text), "strip");

// Docker Compose reads `$` in the file as interpolation, so a literal one is
// written `$$`, as Dokploy writes its own labels. A user's label keeps its
// value as written.
const literal = (value: string) => value.replaceAll("$", () => "$$");

/**
 * The file to write: the declared file with the marker and the service's
 * revision added to every service's labels, in the form its labels have.
 * The same model, marker and revisions always give the same text.
 * `revisions` must name every service of the model.
 */
export const renderComposeFile = (
  model: ComposeModel,
  input: { readonly marker: string; readonly revisions: Readonly<Record<string, string>> },
): Redacted.Redacted<string> => {
  const document = structuredClone(Redacted.value(model.document)) as Record<string, unknown>;
  const services = document.services as Record<string, Record<string, unknown>>;
  for (const [name, service] of Object.entries(services)) {
    const revision = input.revisions[name];
    if (revision === undefined) throw new Error(`No revision for service ${name}.`);
    const own = { [MARKER_LABEL]: literal(input.marker), [REVISION_LABEL]: literal(revision) };
    service.labels = Array.isArray(service.labels)
      ? [...service.labels, ...Object.entries(own).map(([key, value]) => `${key}=${value}`)]
      : { ...(service.labels as Record<string, unknown> | undefined), ...own };
  }
  return Redacted.make(stringify(document));
};

/** A new revision: 16 random hex digits. It derives from nothing in the file. */
export const newRevision = (): string => randomBytes(8).toString("hex");

// What a service's containers are made from, besides its own node: the
// top-level definitions a service refers to by name.
const SHARED = ["configs", "secrets", "networks", "volumes"] as const;

// A service as compared: labels that are empty count as none, since the
// provider adds its own to every service.
const comparable = (service: unknown): unknown => {
  if (!isRecord(service)) return service;
  const labels = service.labels;
  const empty =
    (Array.isArray(labels) && labels.length === 0) ||
    (isRecord(labels) && Object.keys(labels).length === 0);
  if (!empty) return service;
  const { labels: _, ...rest } = service;
  return rest;
};

/**
 * The revision of every service of `next`. A service keeps its revision in
 * `revisions` only when `previous`, the file those revisions were written
 * with, declares it the same way and has the same top-level `configs`,
 * `secrets`, `networks` and `volumes`, and `rotate` does not name it.
 * Every other service gets a new one. Pass `rotate: "all"` when something
 * every service may read changed, such as the env.
 */
export const nextRevisions = (input: {
  readonly previous: ComposeModel | undefined;
  readonly next: ComposeModel;
  readonly revisions: Readonly<Record<string, string>>;
  readonly rotate?: "all" | ReadonlyArray<string>;
}): Readonly<Record<string, string>> => {
  const next = Redacted.value(input.next.document);
  const previous =
    input.previous === undefined ? undefined : Redacted.value(input.previous.document);
  const sharedSame =
    previous !== undefined && SHARED.every((key) => isDeepStrictEqual(previous[key], next[key]));
  const previousServices = (previous?.services ?? {}) as Record<string, unknown>;
  const nextServices = next.services as Record<string, unknown>;
  return Object.fromEntries(
    input.next.services.map(({ name }) => {
      const kept = input.revisions[name];
      const keep =
        kept !== undefined &&
        sharedSame &&
        input.rotate !== "all" &&
        !(input.rotate ?? []).includes(name) &&
        Object.hasOwn(previousServices, name) &&
        isDeepStrictEqual(comparable(previousServices[name]), comparable(nextServices[name]));
      return [name, keep ? kept : newRevision()];
    }),
  );
};
