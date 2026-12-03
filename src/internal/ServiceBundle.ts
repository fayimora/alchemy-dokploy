/**
 * The archive a Dokploy Service uploads: the bundled program under
 * `payload/`, a generated Dockerfile and `.dockerignore`, and the content
 * hash its image is labelled with.
 *
 * The program must be self-contained JavaScript. Node builtins are the only
 * imports left to the runtime: no native addons, no package installs in the
 * image, and no files read relative to a package at runtime. A computed
 * `require` or a runtime file read cannot be checked here; run the emitted
 * entry outside a project with `node_modules` to be sure.
 *
 * This package declares `sideEffects: false`, so a program that imports the
 * package root compiles only what it uses, not the providers, auth, the SDK
 * or the bundler.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import * as Bundle from "alchemy/Bundle/Bundle";
import { findCwdForBundle, resolveMainPath } from "alchemy/Bundle/TempRoot";
import { zipFiles } from "alchemy/Util/zip";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

/**
 * Node 24 LTS on Alpine, pinned by the digest of its multi-platform index.
 * Changing it changes every bundle hash, so every Service rolls out.
 */
export const SERVICE_BASE_IMAGE =
  "node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c";

/** Image label holding the bundle hash; the running container's inspect shows it. */
export const SERVICE_BUNDLE_LABEL = "run.alchemy.service.bundle";

/**
 * The image health check: a TCP connect to `127.0.0.1:$PORT` from Node,
 * silent, without calling a handler. It proves a listener, not route
 * semantics.
 */
export const SERVICE_HEALTH_CHECK = {
  intervalSeconds: 5,
  timeoutSeconds: 3,
  startPeriodSeconds: 15,
  retries: 3,
} as const;

const MiB = 1024 * 1024;

/**
 * Provider memory budgets, far below the server's 1 GiB request limit.
 * Counts and expanded sizes include the generated files.
 */
export const SERVICE_BUNDLE_LIMITS = {
  files: 1024,
  expandedBytes: 32 * MiB,
  fileBytes: 16 * MiB,
  archiveBytes: 16 * MiB,
  pathBytes: 240,
} as const;

/** Bump when the archive layout or the manifest encoding changes. */
const MANIFEST_VERSION = "alchemy-dokploy/service-bundle/v1";
/** Stands in for the hash inside the Dockerfile while hashing it. */
const HASH_PLACEHOLDER = "<bundle-hash>";
const FILE_MODE = 0o100644;
const ENTRY = "index.mjs";

const HEALTH_PROBE =
  "try{const s=require('net').connect({host:'127.0.0.1',port:Number(process.env.PORT)}," +
  "()=>process.exit(0));s.on('error',()=>process.exit(1));s.setTimeout(" +
  `${SERVICE_HEALTH_CHECK.timeoutSeconds * 1000 - 500},()=>process.exit(1))}catch{process.exit(1)}`;

/** The entry or an emitted asset, in a small ASCII alphabet with no dot segments. */
const PAYLOAD_PATH = /^(?:index\.mjs|assets\/[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)$/;
const REFUSED_EXTENSION = /\.(?:map|node)$/;

export class ServiceBundleError extends Data.TaggedError("ServiceBundleError")<{
  readonly message: string;
}> {}

export interface ServicePayloadFile {
  /** Relative POSIX path below `payload/`. */
  readonly path: string;
  readonly content: Uint8Array;
}

export interface ServiceBundle {
  /** SHA-256 of the archive manifest, 64 lowercase hex. */
  readonly hash: string;
  /** Archive entries, sorted, with their expanded sizes. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
  /** The deterministic ZIP to upload. */
  readonly archive: Uint8Array;
}

export interface ServiceProgram extends ServiceBundle {
  /** Ids of the modules compiled into the program, for inspection only. */
  readonly modules: ReadonlyArray<string>;
}

interface ArchiveEntry {
  readonly path: string;
  readonly content: Uint8Array;
}

const fail = (message: string) => Effect.fail(new ServiceBundleError({ message }));

const byPath = (a: { readonly path: string }, b: { readonly path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

const renderDockerfile = (payloadPaths: ReadonlyArray<string>, baseImage: string, hash: string) => {
  const execForm = (items: ReadonlyArray<string>) =>
    `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;
  const { intervalSeconds, timeoutSeconds, startPeriodSeconds, retries } = SERVICE_HEALTH_CHECK;
  return [
    `FROM ${baseImage}`,
    "WORKDIR /app",
    `LABEL ${SERVICE_BUNDLE_LABEL}="${hash}"`,
    ...payloadPaths.map((path) => `COPY ${execForm([`payload/${path}`, `/app/${path}`])}`),
    "USER node",
    `HEALTHCHECK --interval=${intervalSeconds}s --timeout=${timeoutSeconds}s ` +
      `--start-period=${startPeriodSeconds}s --retries=${retries} ` +
      `CMD ${execForm(["node", "-e", HEALTH_PROBE])}`,
    `CMD ${execForm(["node", `/app/${ENTRY}`])}`,
    "",
  ].join("\n");
};

const renderDockerignore = (payloadPaths: ReadonlyArray<string>) =>
  ["*", ...payloadPaths.map((path) => `!payload/${path}`), ""].join("\n");

/** Versioned, length-delimited: path, mode, length and bytes of every entry in path order. */
const manifestHash = (entries: ReadonlyArray<ArchiveEntry>) => {
  const hash = createHash("sha256");
  hash.update(`${MANIFEST_VERSION}\n`);
  for (const entry of entries) {
    const path = Buffer.from(entry.path, "utf8");
    const header = Buffer.alloc(16);
    header.writeUInt32BE(path.length, 0);
    header.writeUInt32BE(FILE_MODE, 4);
    header.writeBigUInt64BE(BigInt(entry.content.length), 8);
    hash.update(header.subarray(0, 4));
    hash.update(path);
    hash.update(header.subarray(4));
    hash.update(entry.content);
  }
  return hash.digest("hex");
};

const checkPayloadPaths = Effect.fn(function* (payload: ReadonlyArray<ServicePayloadFile>) {
  const seen = new Set<string>();
  for (const file of payload) {
    if (!PAYLOAD_PATH.test(file.path) || REFUSED_EXTENSION.test(file.path)) {
      return yield* fail(`The bundle may not contain the file ${JSON.stringify(file.path)}.`);
    }
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) {
      return yield* fail(`The bundle contains ${JSON.stringify(file.path)} twice.`);
    }
    seen.add(folded);
  }
  if (!seen.has(ENTRY)) return yield* fail(`The bundle has no ${ENTRY}.`);
});

const checkLimits = Effect.fn(function* (entries: ReadonlyArray<ArchiveEntry>) {
  const limits = SERVICE_BUNDLE_LIMITS;
  if (entries.length > limits.files) {
    return yield* fail(`The bundle has ${entries.length} files; the limit is ${limits.files}.`);
  }
  let expanded = 0;
  for (const entry of entries) {
    if (Buffer.byteLength(entry.path, "utf8") > limits.pathBytes) {
      return yield* fail(`The bundle path ${entry.path} is longer than ${limits.pathBytes} bytes.`);
    }
    if (entry.content.length > limits.fileBytes) {
      return yield* fail(`The bundle file ${entry.path} is larger than ${limits.fileBytes} bytes.`);
    }
    expanded += entry.content.length;
  }
  if (expanded > limits.expandedBytes) {
    return yield* fail(`The bundle is ${expanded} bytes; the limit is ${limits.expandedBytes}.`);
  }
});

/**
 * Package program files into the upload archive: check names and limits,
 * generate the Dockerfile and `.dockerignore`, hash, label, then ZIP once.
 */
export const packageServiceBundle = Effect.fn(function* (
  payload: ReadonlyArray<ServicePayloadFile>,
  baseImage: string = SERVICE_BASE_IMAGE,
) {
  yield* checkPayloadPaths(payload);
  const payloadPaths = payload.map((file) => file.path).sort();
  const encode = (text: string) => new TextEncoder().encode(text);
  const withDockerfile = (hash: string): ReadonlyArray<ArchiveEntry> =>
    [
      ...payload.map((file) => ({ path: `payload/${file.path}`, content: file.content })),
      { path: ".dockerignore", content: encode(renderDockerignore(payloadPaths)) },
      { path: "Dockerfile", content: encode(renderDockerfile(payloadPaths, baseImage, hash)) },
    ].sort(byPath);

  const hash = manifestHash(withDockerfile(HASH_PLACEHOLDER));
  const entries = withDockerfile(hash);
  yield* checkLimits(entries);
  const archive = yield* zipFiles(entries.map((entry) => ({ ...entry, mode: FILE_MODE })));
  if (archive.length > SERVICE_BUNDLE_LIMITS.archiveBytes) {
    return yield* fail(
      `The bundle archive is ${archive.length} bytes; the limit is ${SERVICE_BUNDLE_LIMITS.archiveBytes}.`,
    );
  }
  return {
    hash,
    files: entries.map((entry) => ({ path: entry.path, size: entry.content.length })),
    archive,
  } satisfies ServiceBundle;
});

const isBuiltin = (id: string) => id.startsWith("node:") || builtinModules.includes(id);

/** The generated entry: the bootstrap and the user's default export, nothing else. */
const entryShim = (main: string) => `import { bootstrap } from "alchemy-dokploy/Bootstrap";
import entrypoint from ${JSON.stringify(main)};

await bootstrap(entrypoint);
`;

/**
 * Bundle `main` (a file URL or path to a local module) with the bootstrap
 * into one ESM file for Node, then package it. The build stays in memory.
 */
export const bundleServiceProgram = Effect.fn(function* (main: string) {
  const fs = yield* FileSystem.FileSystem;
  const realMain = yield* resolveMainPath(main).pipe(
    Effect.mapError(
      () => new ServiceBundleError({ message: `Cannot find the Service main ${main}.` }),
    ),
  );
  const stat = yield* fs.stat(realMain).pipe(Effect.option);
  if (stat._tag === "None" || stat.value.type !== "File") {
    return yield* fail(`The Service main ${main} is not a regular file.`);
  }
  const cwd = yield* findCwdForBundle(realMain).pipe(Effect.orDie);
  const virtualEntry = yield* Bundle.virtualEntryPlugin;

  const externals = new Set<string>();
  const modules = new Set<string>();
  const output = yield* Bundle.build(
    {
      input: realMain,
      cwd,
      platform: "node",
      resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
      plugins: [
        virtualEntry(entryShim),
        {
          name: "alchemy-dokploy:service-imports",
          generateBundle(_options, bundle) {
            for (const file of Object.values(bundle)) {
              if (file.type !== "chunk") continue;
              for (const id of file.moduleIds) modules.add(id);
              for (const id of [...file.imports, ...file.dynamicImports]) {
                if (!(id in bundle)) externals.add(id);
              }
            }
          },
        },
      ],
    },
    {
      format: "esm",
      codeSplitting: false,
      sourcemap: false,
      entryFileNames: ENTRY,
      assetFileNames: "assets/[name]-[hash][extname]",
    },
  ).pipe(Effect.mapError((error) => new ServiceBundleError({ message: error.message })));

  const unbundled = [...externals].filter((id) => !isBuiltin(id)).sort();
  if (unbundled.length > 0) {
    return yield* fail(
      `The Service program imports ${unbundled.map((id) => JSON.stringify(id)).join(", ")}, ` +
        "which the bundle cannot contain. Install the package in the project or remove the import.",
    );
  }
  const bundle = yield* packageServiceBundle(
    output.files.map((file) => ({
      path: file.path,
      content:
        typeof file.content === "string" ? new TextEncoder().encode(file.content) : file.content,
    })),
  );
  return { ...bundle, modules: [...modules].sort() } satisfies ServiceProgram;
});
