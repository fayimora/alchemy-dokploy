import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, get, type IncomingMessage } from "node:http";
import { createServer, Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { packEnvValue } from "alchemy/RuntimeContext";
import { unzipFiles } from "alchemy/Util/zip";
import { Effect, Redacted } from "effect";
import {
  bundleServiceProgram,
  packageServiceBundle,
  SERVICE_BASE_IMAGE,
  SERVICE_BUNDLE_LIMITS,
  type ServiceBundle,
  type ServicePayloadFile,
  type ServiceProgram,
} from "../src/internal/ServiceBundle.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureMain = join(repo, "test/fixtures/runtime-bundle/main.ts");
const serviceFixture = join(repo, "test/fixtures/runtime-bundle/service.ts");
const bindingsFixture = join(repo, "test/fixtures/runtime-bundle/bindings.ts");
const MiB = 1024 * 1024;

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const file = (path: string, content: string | Uint8Array = "export {};\n"): ServicePayloadFile => ({
  path,
  content: typeof content === "string" ? encode(content) : content,
});

const pack = (payload: ReadonlyArray<ServicePayloadFile>, baseImage?: string) =>
  Effect.runPromise(packageServiceBundle(payload, baseImage));
const packError = (payload: ReadonlyArray<ServicePayloadFile>) =>
  Effect.runPromise(packageServiceBundle(payload).pipe(Effect.flip)).then((error) => error.message);
const build = (main: string) =>
  Effect.runPromise(bundleServiceProgram(main).pipe(Effect.provide(NodeServices.layer)));

const unzip = (bundle: ServiceBundle) => Effect.runPromise(unzipFiles(bundle.archive));
const dockerfileOf = async (bundle: ServiceBundle) => decode((await unzip(bundle)).Dockerfile!);

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Run `body` in a fresh Node process in time zone `zone`, with `ServiceBundle`
 * and `Effect` in scope, and return the string it resolves to. A zone must be
 * set at process start: dates built at import keep the zone they were built in.
 */
const inTimeZone = (zone: string, body: string) => {
  const script = [
    'import { createHash } from "node:crypto";',
    'import { NodeServices } from "@effect/platform-node";',
    'import * as Effect from "effect/Effect";',
    `const ServiceBundle = await import(${JSON.stringify(pathToFileURL(join(repo, "src/internal/ServiceBundle.ts")).href)});`,
    'const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");',
    `const result = await (async () => { ${body} })();`,
    "console.log(`RESULT ${result}`);",
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repo,
    env: { TZ: zone },
    encoding: "utf8",
    timeout: 60_000,
  });
  const line = child.stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
  if (child.status !== 0 || line === undefined) throw new Error(child.stderr);
  return line.slice("RESULT ".length);
};

const temporaryDirs: string[] = [];
const temporaryDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), `alchemy-test-${prefix}-`));
  temporaryDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temporaryDirs) rmSync(dir, { recursive: true, force: true });
});

describe("packageServiceBundle", () => {
  it("hashes a fixed payload to a pinned value", async () => {
    const bundle = await pack([file("index.mjs", "console.log(1);\n")]);
    expect(bundle.hash).toBe("c51188327858d0f4263462ff24948f40e923397d22b66bb978947d1ee7e9745c");
  });

  it("generates a labelled Dockerfile that copies each named file and runs as node", async () => {
    const bundle = await pack([file("index.mjs"), file("assets/logo-1a2b.png", "png")]);
    const files = await unzip(bundle);
    expect(Object.keys(files).sort()).toEqual([
      ".dockerignore",
      "Dockerfile",
      "payload/assets/logo-1a2b.png",
      "payload/index.mjs",
    ]);
    expect(decode(files.Dockerfile!)).toBe(
      [
        `FROM ${SERVICE_BASE_IMAGE}`,
        "WORKDIR /app",
        `LABEL run.alchemy.service.bundle="${bundle.hash}"`,
        'COPY ["payload/assets/logo-1a2b.png", "/app/assets/logo-1a2b.png"]',
        'COPY ["payload/index.mjs", "/app/index.mjs"]',
        "USER node",
        "HEALTHCHECK --interval=5s --timeout=3s --start-period=15s --retries=3 " +
          `CMD ["node", "-e", "try{const s=require('net').connect({host:'127.0.0.1',` +
          "port:Number(process.env.PORT)},()=>process.exit(0));s.on('error',()=>process.exit(1));" +
          `s.setTimeout(2500,()=>process.exit(1))}catch{process.exit(1)}"]`,
        'CMD ["node", "/app/index.mjs"]',
        "",
      ].join("\n"),
    );
    expect(decode(files[".dockerignore"]!)).toBe(
      "*\n!payload/assets/logo-1a2b.png\n!payload/index.mjs\n",
    );
    expect(bundle.files).toEqual([
      { path: ".dockerignore", size: files[".dockerignore"]!.length },
      { path: "Dockerfile", size: files.Dockerfile!.length },
      { path: "payload/assets/logo-1a2b.png", size: 3 },
      { path: "payload/index.mjs", size: 11 },
    ]);
  });

  it("pins the base image by digest", () => {
    expect(SERVICE_BASE_IMAGE).toMatch(/^node:24\.[0-9.]+-alpine[0-9.]+@sha256:[0-9a-f]{64}$/);
  });

  it("changes the hash with the base image, any byte or any path, not with input order", async () => {
    const base = await pack([file("index.mjs"), file("assets/a.txt", "a")]);
    const reordered = await pack([file("assets/a.txt", "a"), file("index.mjs")]);
    expect(reordered.hash).toBe(base.hash);
    expect(Buffer.from(reordered.archive).equals(Buffer.from(base.archive))).toBe(true);
    const variants = await Promise.all([
      pack([file("index.mjs"), file("assets/a.txt", "a")], SERVICE_BASE_IMAGE.replace(/.$/, "0")),
      pack([file("index.mjs"), file("assets/a.txt", "b")]),
      pack([file("index.mjs"), file("assets/b.txt", "a")]),
      pack([file("index.mjs", "export {}; \n"), file("assets/a.txt", "a")]),
    ]);
    for (const variant of variants) expect(variant.hash).not.toBe(base.hash);
  });

  it("writes the same archive bytes in every time zone", async () => {
    const local = await pack([file("index.mjs"), file("assets/a.txt", "a")]);
    const body = `
      const encode = (text) => new TextEncoder().encode(text);
      const bundle = await Effect.runPromise(ServiceBundle.packageServiceBundle([
        { path: "index.mjs", content: encode("export {};\\n") },
        { path: "assets/a.txt", content: encode("a") },
      ]));
      return sha256(bundle.archive);`;
    for (const zone of ["UTC", "Pacific/Kiritimati", "America/Adak"]) {
      expect(inTimeZone(zone, body)).toBe(sha256(local.archive));
    }
  }, 60_000);

  it.each([
    ["an absolute path", "/index.mjs"],
    ["a parent segment", "assets/../index.mjs"],
    ["a dot segment", "assets/./a.txt"],
    ["a backslash", "assets\\a.txt"],
    ["a dotenv file", ".env"],
    ["a nested dotenv file", "assets/.env"],
    ["a package manifest", "package.json"],
    ["a chunk directory", "chunks/a.mjs"],
    ["a nested asset", "assets/sub/a.txt"],
    ["a source map", "assets/index.mjs.map"],
    ["a native addon", "assets/addon.node"],
    ["an empty path", ""],
    ["a non-ASCII name", "assets/é.txt"],
  ])("refuses %s", async (_label, path) => {
    expect(await packError([file("index.mjs"), file(path)])).toContain("may not contain");
  });

  it("refuses duplicate and case-colliding paths and a missing entry", async () => {
    expect(await packError([file("index.mjs"), file("index.mjs")])).toContain("twice");
    expect(
      await packError([file("index.mjs"), file("assets/A.txt"), file("assets/a.txt")]),
    ).toContain("twice");
    expect(await packError([file("assets/a.txt")])).toContain("no index.mjs");
  });

  it("allows 1024 files including the generated ones, and no more", async () => {
    const assets = (count: number) =>
      Array.from({ length: count }, (_, index) => file(`assets/a${index}.txt`, "a"));
    // The Dockerfile and .dockerignore count too.
    const atLimit = [file("index.mjs"), ...assets(SERVICE_BUNDLE_LIMITS.files - 3)];
    expect((await pack(atLimit)).files).toHaveLength(SERVICE_BUNDLE_LIMITS.files);
    expect(await packError([...atLimit, file("assets/extra.txt", "a")])).toContain(
      "the limit is 1024",
    );
  });

  it("allows 240-byte paths, and no longer", async () => {
    // "payload/assets/" is 15 bytes.
    const named = (length: number) => file(`assets/${"a".repeat(length - 15)}`, "a");
    await pack([file("index.mjs"), named(240)]);
    expect(await packError([file("index.mjs"), named(241)])).toContain("longer than 240 bytes");
  });

  it("refuses a file over 16 MiB", async () => {
    await pack([file("index.mjs", new Uint8Array(16 * MiB))]);
    expect(await packError([file("index.mjs", new Uint8Array(16 * MiB + 1))])).toContain(
      "larger than 16777216 bytes",
    );
  });

  it("refuses more than 32 MiB expanded", async () => {
    const big = (path: string) => file(path, new Uint8Array(11 * MiB));
    expect(await packError([big("index.mjs"), big("assets/a.bin"), big("assets/b.bin")])).toContain(
      "the limit is 33554432",
    );
  });

  // Compressing 18 MiB of noise takes seconds on a busy machine.
  it("refuses an archive over 16 MiB compressed", async () => {
    const noise = (path: string) => file(path, randomBytes(9 * MiB));
    expect(await packError([noise("index.mjs"), noise("assets/a.bin")])).toContain("archive is");
  }, 30_000);
});

/** Lay the archive out as the image would, from the Dockerfile's COPY lines. */
const installImage = async (bundle: ServiceBundle) => {
  const files = await unzip(bundle);
  const dockerfile = decode(files.Dockerfile!);
  const dir = temporaryDir("service-image");
  for (const line of dockerfile.split("\n").filter((entry) => entry.startsWith("COPY "))) {
    const [source, destination] = JSON.parse(line.slice("COPY ".length)) as [string, string];
    const target = join(dir, posix.relative("/app", destination));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, files[source]!);
  }
  const probe = JSON.parse(/^HEALTHCHECK .* CMD (\[.*\])$/m.exec(dockerfile)![1]!) as string[];
  return { dir, probe };
};

const freePort = () =>
  new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolvePort(port));
    });
  });

interface Running {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly output: () => string;
}

/** Start `index.mjs` with exactly `env`: nothing from this process's environment. */
const start = (dir: string, env: Record<string, string>): Running => {
  const child = spawn(process.execPath, ["index.mjs"], {
    cwd: dir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.on("exit", (code, signal) => done({ code, signal })),
  );
  return { child, exited, output: () => output };
};

const getText = async (port: number, running: Running) => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (running.child.exitCode !== null) break;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      return { status: response.status, body: await response.text() };
    } catch {
      await new Promise((wait) => setTimeout(wait, 100));
    }
  }
  throw new Error(`The program did not answer:\n${running.output()}`);
};

const runtimeEnv = (port: number, greeting: string) => ({
  PORT: String(port),
  ALCHEMY_STACK_NAME: "alchemy-test-stack",
  ALCHEMY_STAGE: "test",
  ALCHEMY_PHASE: "runtime",
  // A captured config value arrives packed the way the host context writes it.
  FIXTURE_GREETING: packEnvValue(Redacted.make(greeting)),
});

const healthy = (probe: ReadonlyArray<string>, port: number) => {
  const [command, ...args] = probe;
  expect(command).toBe("node");
  const result = spawnSync(process.execPath, args, {
    env: { PORT: String(port) },
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.stdout + result.stderr).toBe("");
  return result.status === 0;
};

/** Serve, answer with the captured value, pass the health check, stop cleanly on `signal`. */
const serveAndStop = async (bundle: ServiceBundle, signal: NodeJS.Signals) => {
  const { dir, probe } = await installImage(bundle);
  const port = await freePort();
  const greeting = `hello-${randomBytes(4).toString("hex")}`;
  const running = start(dir, runtimeEnv(port, greeting));
  try {
    expect(await getText(port, running)).toEqual({ status: 200, body: `fixture:${greeting}` });
    expect(healthy(probe, port)).toBe(true);
    const stopping = Date.now();
    running.child.kill(signal);
    expect(await running.exited).toEqual({ code: 0, signal: null });
    expect(Date.now() - stopping).toBeLessThan(8_000);
    expect(healthy(probe, port)).toBe(false);
  } finally {
    running.child.kill("SIGKILL");
  }
};

describe("bundleServiceProgram", () => {
  let program: ServiceProgram;
  beforeAll(async () => {
    program = await build(fixtureMain);
  }, 60_000);

  it("emits one ESM entry beside the generated files, labelled with its hash", async () => {
    expect(program.files.map((entry) => entry.path)).toEqual([
      ".dockerignore",
      "Dockerfile",
      "payload/index.mjs",
    ]);
    expect(await dockerfileOf(program)).toContain(
      `LABEL run.alchemy.service.bundle="${program.hash}"`,
    );
    expect(program.archive.length).toBeLessThan(SERVICE_BUNDLE_LIMITS.archiveBytes);
  });

  it("compiles no SDK, auth, bundler or provider module from a main importing the package root", () => {
    const own = program.modules
      .filter((id) => id.startsWith(`${repo}/src/`))
      .map((id) => id.slice(repo.length + 1));
    expect(own).toEqual(["src/Bootstrap.ts"]);
    expect(program.modules.filter((id) => /@distilled\.cloud|[/+]rolldown@/.test(id))).toEqual([]);
    expect(program.modules.filter((id) => /\/alchemy\/(?:src|lib)\/Bundle\//.test(id))).toEqual([]);
  });

  it("builds the same bytes again in another time zone", () => {
    const body = `
      const program = await Effect.runPromise(
        ServiceBundle.bundleServiceProgram(${JSON.stringify(fixtureMain)}).pipe(
          Effect.provide(NodeServices.layer),
        ),
      );
      return \`\${program.hash} \${sha256(program.archive)}\`;`;
    expect(inTimeZone("Pacific/Kiritimati", body)).toBe(
      `${program.hash} ${sha256(program.archive)}`,
    );
  }, 60_000);

  it("leaves the deployer's environment out of the archive", async () => {
    const canary = `alchemy-test-canary-${randomBytes(8).toString("hex")}`;
    process.env.ALCHEMY_TEST_BUILD_CANARY = canary;
    try {
      const built = await build(fixtureMain);
      for (const content of Object.values(await unzip(built))) {
        expect(Buffer.from(content).includes(canary)).toBe(false);
      }
    } finally {
      delete process.env.ALCHEMY_TEST_BUILD_CANARY;
    }
  }, 60_000);

  it("refuses an import the bundle cannot contain", async () => {
    const dir = temporaryDir("service-main");
    const main = join(dir, "main.mjs");
    writeFileSync(
      main,
      'import missing from "alchemy-test-missing-package";\nexport default missing;\n',
    );
    const error = await Effect.runPromise(
      bundleServiceProgram(main).pipe(Effect.flip, Effect.provide(NodeServices.layer)),
    );
    expect(error.message).toContain('imports "alchemy-test-missing-package"');
  }, 60_000);

  it("refuses a main that is not a regular file", async () => {
    const error = await Effect.runPromise(
      bundleServiceProgram(temporaryDir("service-main")).pipe(
        Effect.flip,
        Effect.provide(NodeServices.layer),
      ),
    );
    expect(error.message).toContain("is not a regular file");
  });

  it("runs from an otherwise empty directory and stops cleanly on SIGTERM", async () => {
    await serveAndStop(program, "SIGTERM");
  }, 60_000);

  it("stops cleanly on SIGINT", async () => {
    await serveAndStop(program, "SIGINT");
  }, 60_000);

  it("exits within Swarm's grace period with a request in flight", async () => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const running = start(dir, runtimeEnv(port, "hello"));
    try {
      await getText(port, running);
      const hanging = fetch(`http://127.0.0.1:${port}/hang`).catch(() => undefined);
      await new Promise((wait) => setTimeout(wait, 200));
      const stopping = Date.now();
      running.child.kill("SIGTERM");
      const exit = await running.exited;
      expect(exit.signal).toBeNull();
      expect(Date.now() - stopping).toBeLessThan(8_000);
      await hanging;
    } finally {
      running.child.kill("SIGKILL");
    }
  }, 60_000);

  it("closes a proxy's keep-alive connection and exits well inside Swarm's grace period", async () => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const running = start(dir, runtimeEnv(port, "hello"));
    // Like a proxy in front of the service: one connection, reused for every request.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const sockets = new Set<unknown>();
    const request = (path = "/") =>
      new Promise<number>((done, reject) => {
        const sent = get(`http://127.0.0.1:${port}${path}`, { agent }, (response) => {
          response.resume();
          response.on("end", () => done(response.statusCode!));
        });
        sent.on("socket", (socket) => sockets.add(socket));
        sent.on("error", reject);
      });
    let polling = true;
    let poll: Promise<void> = Promise.resolve();
    try {
      await getText(port, running);
      expect(await request()).toBe(200);
      // A request in flight when the stop signal arrives keeps its connection
      // busy past the moment the server closes its idle connections.
      const slow = request("/slow");
      await new Promise((wait) => setTimeout(wait, 200));
      const stopping = Date.now();
      running.child.kill("SIGTERM");
      expect(await slow).toBe(200);
      expect(sockets.size).toBe(1);
      // The proxy keeps sending on whatever connection it still holds.
      poll = (async () => {
        while (polling) {
          await request().catch(() => undefined);
          await new Promise((wait) => setTimeout(wait, 100));
        }
      })();
      expect(await running.exited).toEqual({ code: 0, signal: null });
      expect(Date.now() - stopping).toBeLessThan(3_000);
    } finally {
      polling = false;
      await poll;
      agent.destroy();
      running.child.kill("SIGKILL");
    }
  }, 60_000);

  it("closes a keep-alive connection whose streamed body ends after the stop signal", async () => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const running = start(dir, runtimeEnv(port, "hello"));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      await getText(port, running);
      let started: () => void = () => undefined;
      const streaming = new Promise<void>((done) => {
        started = done;
      });
      const body = new Promise<{ status: number; text: string }>((done, reject) => {
        const sent = get(`http://127.0.0.1:${port}/stream`, { agent }, (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
            started();
          });
          response.on("end", () => done({ status: response.statusCode!, text }));
        });
        sent.on("error", reject);
      });
      // The headers and the first part arrive before the stop signal, the
      // rest after it, and the client then sends nothing more.
      await streaming;
      const stopping = Date.now();
      running.child.kill("SIGTERM");
      expect(await body).toEqual({ status: 200, text: "stream:hello" });
      expect(await running.exited).toEqual({ code: 0, signal: null });
      expect(Date.now() - stopping).toBeLessThan(3_000);
    } finally {
      agent.destroy();
      running.child.kill("SIGKILL");
    }
  }, 60_000);

  it("closes only the connection whose stream ended, and sends a slow reader's body whole", async () => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const running = start(dir, runtimeEnv(port, "hello"));
    const streamAgent = new Agent({ keepAlive: true, maxSockets: 1 });
    const largeAgent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      await getText(port, running);
      // A client that reads nothing yet of a buffered response larger than
      // the socket buffers, answered after the stop signal.
      const large = new Promise<IncomingMessage>((done, reject) => {
        const sent = get(`http://127.0.0.1:${port}/large`, { agent: largeAgent }, (response) => {
          response.pause();
          done(response);
        });
        sent.on("error", reject);
      });
      let started: () => void = () => undefined;
      const streaming = new Promise<void>((done) => {
        started = done;
      });
      const streamed = new Promise<string>((done, reject) => {
        const sent = get(`http://127.0.0.1:${port}/stream`, { agent: streamAgent }, (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
            started();
          });
          response.on("end", () => done(text));
        });
        sent.on("error", reject);
      });
      await streaming;
      const stopping = Date.now();
      running.child.kill("SIGTERM");
      const response = await large;
      // The other stream ends while the large body is still unsent.
      expect(await streamed).toBe("stream:hello");
      await new Promise((wait) => setTimeout(wait, 300));
      const received = await new Promise<number>((done) => {
        let length = 0;
        response.on("data", (chunk: Buffer) => (length += chunk.length));
        response.on("error", () => undefined);
        response.on("close", () => done(length));
        response.resume();
      });
      expect(received).toBe(32 * MiB);
      expect(await running.exited).toEqual({ code: 0, signal: null });
      expect(Date.now() - stopping).toBeLessThan(8_000);
    } finally {
      streamAgent.destroy();
      largeAgent.destroy();
      running.child.kill("SIGKILL");
    }
  }, 60_000);

  it("keeps a connection open while a pipelined request on it waits for its answer", async () => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const running = start(dir, runtimeEnv(port, "hello"));
    const socket = new Socket();
    try {
      await getText(port, running);
      const chunks: Array<Buffer> = [];
      let started: () => void = () => undefined;
      const streaming = new Promise<void>((done) => {
        started = done;
      });
      const closed = new Promise<void>((done) => socket.on("close", () => done()));
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        started();
      });
      await new Promise<void>((done) => socket.connect(port, "127.0.0.1", done));
      // Two requests sent at once: the second is answered after the first
      // stream ended, which happens after the stop signal.
      socket.write(
        "GET /stream HTTP/1.1\r\nHost: service\r\n\r\nGET /later HTTP/1.1\r\nHost: service\r\n\r\n",
      );
      await streaming;
      running.child.kill("SIGTERM");
      await closed;
      const text = Buffer.concat(chunks).toString("latin1");
      expect(text).toContain("hello");
      expect(text.endsWith("\r\n\r\nlater")).toBe(true);
      expect(await running.exited).toEqual({ code: 0, signal: null });
    } finally {
      socket.destroy();
      running.child.kill("SIGKILL");
    }
  }, 60_000);

  it("reports a startup failure without its cause", async () => {
    const { dir } = await installImage(program);
    const canary = `alchemy-test-canary-${randomBytes(8).toString("hex")}`;
    const running = start(dir, runtimeEnv(await freePort(), `fail:${canary}`));
    expect(await running.exited).toEqual({ code: 1, signal: null });
    expect(running.output()).toContain("ServiceStartupFailed");
    expect(running.output()).not.toContain(canary);
  }, 60_000);
});

describe("a Dokploy.Service program", () => {
  let program: ServiceProgram;
  beforeAll(async () => {
    program = await build(serviceFixture);
  }, 60_000);

  it("compiles the Service declaration and no SDK, auth, bundler or provider module", () => {
    const own = program.modules
      .filter((id) => id.startsWith(`${repo}/src/`))
      .map((id) => id.slice(repo.length + 1));
    expect(own.toSorted()).toEqual([
      "src/Bootstrap.ts",
      "src/Service.ts",
      "src/internal/ServiceHost.ts",
    ]);
    expect(program.modules.filter((id) => /@distilled\.cloud|[/+]rolldown@/.test(id))).toEqual([]);
    expect(program.modules.filter((id) => /\/alchemy\/(?:src|lib)\/Bundle\//.test(id))).toEqual([]);
  });

  it("serves the class's handler with a captured config value", async () => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const greeting = `hello-${randomBytes(4).toString("hex")}`;
    const { FIXTURE_GREETING: _, ...env } = runtimeEnv(port, greeting);
    const running = start(dir, { ...env, SERVICE_GREETING: packEnvValue(Redacted.make(greeting)) });
    try {
      expect(await getText(port, running)).toEqual({ status: 200, body: `service:${greeting}` });
      running.child.kill("SIGTERM");
      expect(await running.exited).toEqual({ code: 0, signal: null });
    } finally {
      running.child.kill("SIGKILL");
    }
  });

  it.each([
    ["a quoted string", '"quoted"'],
    ["a number", "1.0"],
    ["an empty string", ""],
  ])("reads %s from the env as it was set", async (_, value) => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const { FIXTURE_GREETING: __, ...env } = runtimeEnv(port, "unused");
    const running = start(dir, { ...env, SERVICE_GREETING: value });
    try {
      expect(await getText(port, running)).toEqual({ status: 200, body: `service:${value}` });
    } finally {
      running.child.kill("SIGKILL");
    }
  });
});

describe("a Dokploy.Service program with database bindings", () => {
  const bindingsMain = join(repo, "test/fixtures/runtime-bundle/bindings.ts");
  let program: ServiceProgram;
  beforeAll(async () => {
    program = await build(bindingsMain);
  }, 60_000);

  it("compiles the bindings and no SDK, auth, bundler or provider module", () => {
    const own = program.modules
      .filter((id) => id.startsWith(`${repo}/src/`))
      .map((id) => id.slice(repo.length + 1));
    expect(own.toSorted()).toEqual([
      "src/Bootstrap.ts",
      "src/ConnectMongo.ts",
      "src/ConnectMySQL.ts",
      "src/ConnectPostgres.ts",
      "src/ConnectRedis.ts",
      "src/Service.ts",
      "src/internal/Connect.ts",
      "src/internal/ServiceHost.ts",
    ]);
    expect(program.modules.filter((id) => /@distilled\.cloud|[/+]rolldown@/.test(id))).toEqual([]);
    expect(program.modules.filter((id) => /\/alchemy\/(?:src|lib)\/Bundle\//.test(id))).toEqual([]);
  });

  it("reads each URL from its own key only, and never runs a supplier", async () => {
    const { dir } = await installImage(program);
    const port = await freePort();
    const { FIXTURE_GREETING: _, ...env } = runtimeEnv(port, "unused");
    const running = start(dir, {
      ...env,
      DOKPLOY_POSTGRES_ORDERS_URL: "fixture:postgresql://u:p@h:5432/d",
      DOKPLOY_MONGO_ORDERS_URL: "fixture:mongodb://u:p@h:27017/",
      // Another engine's key, or a near miss, does not stand in for a binding's own.
      DOKPLOY_MYSQL_ORDER_URL: "fixture:mysql://u:p@h:3306/d",
      DOKPLOY_REDIS_CACHE_URL: "",
    });
    try {
      expect(await getText(port, running)).toEqual({
        status: 200,
        body: [
          "DOKPLOY_POSTGRES_ORDERS_URL=true",
          "DOKPLOY_MYSQL_ORDERS_URL=missing",
          "DOKPLOY_MONGO_ORDERS_URL=true",
          "DOKPLOY_REDIS_CACHE_URL=missing",
        ].join(","),
      });
      running.child.kill("SIGTERM");
      expect(await running.exited).toEqual({ code: 0, signal: null });
      expect(running.output()).not.toContain("supplier");
    } finally {
      running.child.kill("SIGKILL");
    }
  });

  it("bundles the drivers the live fixtures import, and logs in only where a server answers", async () => {
    // A copy of the Postgres entry with its own version module, so a live
    // test writing the fixture's version runs alongside this one.
    const offline = mkdtempSync(join(repo, "test/fixtures/runtime-bindings-offline-"));
    temporaryDirs.push(offline);
    copyFileSync(
      join(repo, "test/fixtures/runtime-bindings/postgres.ts"),
      join(offline, "postgres.ts"),
    );
    writeFileSync(join(offline, "version.ts"), 'export const version = "offline";\n');
    // A Redis that accepts exactly `AUTH default p` and `PING`, framed as RESP.
    const redis = createServer((socket) => {
      const expected = "*3\r\n$4\r\nAUTH\r\n$7\r\ndefault\r\n$1\r\np\r\n*1\r\n$4\r\nPING\r\n";
      let received = "";
      socket.on("data", (chunk) => {
        received += chunk.toString("utf8");
        if (received === expected) socket.end("+OK\r\n+PONG\r\n");
        else if (!expected.startsWith(received)) socket.end("-ERR Protocol error\r\n");
      });
    });
    await new Promise<void>((listening) => redis.listen(0, "127.0.0.1", listening));
    const redisPort = (redis.address() as AddressInfo).port;
    // Nothing listens on port 1, so every other login fails fast.
    const cases = [
      [
        join(offline, "postgres.ts"),
        { DOKPLOY_POSTGRES_ORDERS_URL: "postgresql://u:p@127.0.0.1:1/d" },
        "postgres:false envfile:false version:offline",
      ],
      [
        join(repo, "test/fixtures/runtime-bindings/engines.ts"),
        {
          DOKPLOY_MYSQL_SHOP_URL: "mysql://u:p@127.0.0.1:1/d",
          DOKPLOY_MONGO_DOCS_URL:
            "mongodb://u:p@127.0.0.1:1/?authSource=admin&directConnection=true",
          DOKPLOY_REDIS_CACHE_URL: `redis://default:p@127.0.0.1:${redisPort}`,
        },
        "mysql:false mongo:false redis:true",
      ],
    ] as const;
    for (const [main, urls, body] of cases) {
      const built = await build(main);
      const { dir } = await installImage(built);
      const port = await freePort();
      const { FIXTURE_GREETING: _, ...env } = runtimeEnv(port, "unused");
      const running = start(dir, { ...env, ...urls });
      try {
        expect(await getText(port, running)).toEqual({ status: 200, body });
        running.child.kill("SIGTERM");
        expect(await running.exited).toEqual({ code: 0, signal: null });
      } finally {
        running.child.kill("SIGKILL");
      }
    }
    redis.close();
  }, 120_000);
});

describe("the packed package", () => {
  const consumers: string[] = [];
  beforeAll(() => {
    const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as {
      peerDependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const tarball = join(temporaryDir("service-pack"), "alchemy-dokploy.tgz");
    const run = (args: ReadonlyArray<string>, cwd: string) => {
      const result = spawnSync("pnpm", args, { cwd, encoding: "utf8", timeout: 120_000 });
      if (result.status !== 0) throw new Error(`pnpm ${args.join(" ")} failed:\n${result.stderr}`);
      return result.stdout.trim();
    };
    run(["pack", "--out", tarball], repo);
    // A store on another file system cannot be hard linked, so pnpm would pick
    // an empty one beside the consumer; copy from the usual store instead. A
    // fresh CI store lacks the registry metadata, so pnpm may fetch it.
    const store = dirname(run(["store", "path"], repo));
    for (const name of ["a", "b"]) {
      const consumer = temporaryDir(`service-consumer-${name}`);
      copyFileSync(tarball, join(consumer, "alchemy-dokploy.tgz"));
      writeFileSync(
        join(consumer, "package.json"),
        JSON.stringify({
          name: "alchemy-test-consumer",
          private: true,
          type: "module",
          // Only the package and the peers it declares, at their pinned versions.
          dependencies: {
            "alchemy-dokploy": "file:alchemy-dokploy.tgz",
            ...Object.fromEntries(
              Object.keys(manifest.peerDependencies).map((name) => [
                name,
                manifest.devDependencies[name]!,
              ]),
            ),
          },
        }),
      );
      copyFileSync(fixtureMain, join(consumer, "main.ts"));
      copyFileSync(serviceFixture, join(consumer, "service.ts"));
      copyFileSync(bindingsFixture, join(consumer, "bindings.ts"));
      run(
        ["install", "--prefer-offline", "--store-dir", store, "--package-import-method", "copy"],
        consumer,
      );
      consumers.push(consumer);
    }
  }, 180_000);

  it("bundles the installed bootstrap into the same bytes in two places and runs it", async () => {
    const [a, b] = consumers as [string, string];
    const built = await build(join(a, "main.ts"));
    const elsewhere = await build(join(b, "main.ts"));
    expect(elsewhere.hash).toBe(built.hash);
    expect(Buffer.from(elsewhere.archive).equals(Buffer.from(built.archive))).toBe(true);

    // Everything compiled came from the consumer's own install.
    const outside = built.modules.filter(
      (id) => !id.startsWith(`${a}/`) && !id.startsWith("\0") && id !== "rolldown/runtime.js",
    );
    expect(outside).toEqual([]);
    const own = built.modules.filter((id) => id.includes("/node_modules/alchemy-dokploy/"));
    expect(own.map((id) => id.slice(id.indexOf("/node_modules/alchemy-dokploy/")))).toEqual([
      "/node_modules/alchemy-dokploy/lib/Bootstrap.js",
    ]);

    await serveAndStop(built, "SIGTERM");
  }, 120_000);

  it("type-checks, bundles and serves the public Service class from the install", async () => {
    const [consumer] = consumers as [string];
    writeFileSync(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        files: ["service.ts", "bindings.ts"],
      }),
    );
    const checked = spawnSync(join(repo, "node_modules/.bin/tsc"), ["-p", consumer], {
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(checked.stdout + checked.stderr).toBe("");
    expect(checked.status).toBe(0);

    const built = await build(join(consumer, "service.ts"));
    const outside = built.modules.filter(
      (id) =>
        !id.startsWith(`${consumer}/`) && !id.startsWith("\0") && id !== "rolldown/runtime.js",
    );
    expect(outside).toEqual([]);
    const own = built.modules.filter((id) => id.includes("/node_modules/alchemy-dokploy/"));
    expect(
      own.map((id) => id.slice(id.indexOf("/node_modules/alchemy-dokploy/"))).toSorted(),
    ).toEqual([
      "/node_modules/alchemy-dokploy/lib/Bootstrap.js",
      "/node_modules/alchemy-dokploy/lib/Service.js",
      "/node_modules/alchemy-dokploy/lib/internal/ServiceHost.js",
    ]);

    const { dir } = await installImage(built);
    const port = await freePort();
    const greeting = `hello-${randomBytes(4).toString("hex")}`;
    const { FIXTURE_GREETING: _, ...env } = runtimeEnv(port, greeting);
    const running = start(dir, { ...env, SERVICE_GREETING: packEnvValue(Redacted.make(greeting)) });
    try {
      expect(await getText(port, running)).toEqual({ status: 200, body: `service:${greeting}` });
      running.child.kill("SIGTERM");
      expect(await running.exited).toEqual({ code: 0, signal: null });
    } finally {
      running.child.kill("SIGKILL");
    }
  }, 180_000);

  it("bundles and serves a program with database bindings from the install", async () => {
    const [consumer] = consumers as [string];
    const built = await build(join(consumer, "bindings.ts"));
    const outside = built.modules.filter(
      (id) =>
        !id.startsWith(`${consumer}/`) && !id.startsWith("\0") && id !== "rolldown/runtime.js",
    );
    expect(outside).toEqual([]);
    const own = built.modules.filter((id) => id.includes("/node_modules/alchemy-dokploy/"));
    expect(
      own.map((id) => id.slice(id.indexOf("/node_modules/alchemy-dokploy/"))).toSorted(),
    ).toEqual(
      [
        "Bootstrap",
        "ConnectMongo",
        "ConnectMySQL",
        "ConnectPostgres",
        "ConnectRedis",
        "Service",
        "internal/Connect",
        "internal/ServiceHost",
      ].map((name) => `/node_modules/alchemy-dokploy/lib/${name}.js`),
    );

    const { dir } = await installImage(built);
    const port = await freePort();
    const { FIXTURE_GREETING: _, ...env } = runtimeEnv(port, "unused");
    const running = start(dir, {
      ...env,
      DOKPLOY_POSTGRES_ORDERS_URL: "fixture:postgresql://u:p@h:5432/d",
      DOKPLOY_REDIS_CACHE_URL: "fixture:redis://default:p@h:6379",
    });
    try {
      expect(await getText(port, running)).toEqual({
        status: 200,
        body: [
          "DOKPLOY_POSTGRES_ORDERS_URL=true",
          "DOKPLOY_MYSQL_ORDERS_URL=missing",
          "DOKPLOY_MONGO_ORDERS_URL=missing",
          "DOKPLOY_REDIS_CACHE_URL=true",
        ].join(","),
      });
      running.child.kill("SIGTERM");
      expect(await running.exited).toEqual({ code: 0, signal: null });
      expect(running.output()).not.toContain("supplier");
    } finally {
      running.child.kill("SIGKILL");
    }
  }, 180_000);
});
