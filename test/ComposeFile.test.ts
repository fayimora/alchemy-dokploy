import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { afterEach, beforeEach, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  nextRevisions,
  parseComposeFile,
  parseRenderedFile,
  renderComposeFile,
  REVISION_LABEL,
  type ComposeModel,
} from "../src/internal/ComposeFile.ts";
import { MARKER_LABEL } from "../src/internal/WorkloadMarker.ts";

// A made-up secret, written into the files next to what each one refuses.
const CANARY = "alchemy-test-compose-canary-5d1e";

const MARKER = "alchemy-owner/v1/https%3A%2F%2Fdokploy.test/app/dev/Web/cmp-1";

const WEB = `services:
  web:
    image: traefik/whoami:v1.11
    environment:
      SECRET: ${CANARY}
`;

const parsed = (text: string) => Effect.runSync(parseComposeFile(text));
const refusal = (text: string) => Effect.runSync(Effect.flip(parseComposeFile(text)));
const document = (model: ComposeModel) => Redacted.value(model.document) as any;
const rendered = (model: ComposeModel, revisions: Record<string, string>) =>
  Redacted.value(renderComposeFile(model, { marker: MARKER, revisions }));

// Whatever the parser could print: process warnings, stderr and the console.
const printed: Array<string> = [];
const onWarning = (warning: Error) => printed.push(String(warning), warning.message);
beforeEach(() => {
  printed.length = 0;
  process.on("warning", onWarning);
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
      printed.push(args.map(String).join(" "));
    });
  }
  const write = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: any, ...rest: Array<any>) => {
    printed.push(String(chunk));
    return write(chunk, ...rest);
  });
});
afterEach(() => {
  process.off("warning", onWarning);
  vi.restoreAllMocks();
});

/** Wait for warnings `process.emitWarning` delivers on the next tick. */
const settled = Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));

describe("parseComposeFile refuses", () => {
  it.effect.each<readonly [string, string, Record<string, unknown>]>([
    [
      "invalid YAML, by code and position",
      `services:\n  web:\n    environment: [${CANARY},\n  api: {}\n`,
      { reason: "syntax", code: "BAD_INDENT", line: 4, column: 3 },
    ],
    [
      "a parser warning, such as an unknown tag",
      `services:\n  web:\n    image: !custom ${CANARY}\n`,
      { reason: "warning", code: "TAG_RESOLVE_FAILED", line: 3, column: 12 },
    ],
    ["two documents", `${WEB}---\n${WEB}`, { reason: "documents" }],
    ["an empty file", "# nothing\n", { reason: "documents" }],
    ["YAML 1.1", `%YAML 1.1\n---\n${WEB}`, { reason: "version" }],
    [
      "an anchor",
      `services:\n  web:\n    image: &image nginx:1.27-alpine\n`,
      { reason: "anchor", line: 3, column: 19 },
    ],
    [
      "aliases that point at the same object",
      `x-labels: &labels\n  team: ${CANARY}\nservices:\n  web:\n    image: a\n    labels: *labels\n  api:\n    image: b\n    labels: *labels\n`,
      { reason: "anchor", line: 2, column: 3 },
    ],
    [
      "an alias with no anchor",
      `services:\n  web:\n    image: a\n    labels: *labels\n`,
      { reason: "anchor", line: 4, column: 13 },
    ],
    [
      "a merge key",
      `services:\n  web:\n    <<: { image: nginx }\n`,
      { reason: "merge-key", line: 3, column: 5 },
    ],
    [
      "a tag outside the core schema",
      `services:\n  web:\n    image: a\n    environment:\n      KEY: !!binary ${Buffer.from(CANARY).toString("base64")}\n`,
      { reason: "tag", line: 5, column: 21 },
    ],
    [
      "a key that is a collection",
      `services:\n  web:\n    image: a\n    ? [${CANARY}, b]\n    : c\n`,
      { reason: "complex-key", line: 4, column: 7 },
    ],
    ["a file that is not a mapping", `- ${CANARY}\n`, { reason: "not-a-mapping" }],
    ["no services", `volumes:\n  data: {}\n`, { reason: "no-services" }],
    ["an empty service map", `services: {}\n`, { reason: "no-services", line: 1, column: 11 }],
    ["a service list", `services:\n  - web\n`, { reason: "no-services" }],
    [
      "a service that is not a mapping",
      `services:\n  web:\n`,
      { reason: "service", service: "web" },
    ],
    [
      "include",
      `include:\n  - /srv/other/compose.yml\n${WEB}`,
      { reason: "include", line: 2, column: 3 },
    ],
    [
      "extends",
      `services:\n  base:\n    image: a\n  web:\n    extends: base\n`,
      { reason: "extends", service: "web", line: 5, column: 14 },
    ],
    [
      "profiles",
      `services:\n  web:\n    image: a\n    profiles: [debug]\n`,
      { reason: "profiles", service: "web" },
    ],
    [
      "build in any service",
      `services:\n  web:\n    image: a\n  app:\n    image: b\n    build: .\n`,
      { reason: "build", service: "app", line: 6, column: 12 },
    ],
    [
      "container_name",
      `services:\n  web:\n    image: a\n    container_name: ${CANARY}\n`,
      { reason: "container-name", service: "web", line: 4, column: 21 },
    ],
    [
      "labels that are neither a mapping nor a list of strings",
      `services:\n  web:\n    image: a\n    labels: [1]\n`,
      { reason: "labels", service: "web" },
    ],
    [
      "an interpolated label key in a mapping",
      `services:\n  web:\n    image: a\n    labels:\n      \${KEY}: ${CANARY}\n`,
      { reason: "label-key-interpolated", service: "web" },
    ],
    [
      "an interpolated label key in a list",
      `services:\n  web:\n    image: a\n    labels:\n      - other=1\n      - "\${KEY}=${CANARY}"\n`,
      { reason: "label-key-interpolated", service: "web", line: 6, column: 9 },
    ],
    [
      "a Traefik label",
      `services:\n  web:\n    image: a\n    labels:\n      traefik.enable: "true"\n`,
      { reason: "label-key-reserved", service: "web" },
    ],
    [
      "a Traefik label in another case, with spaces",
      `services:\n  web:\n    image: a\n    labels:\n      - " Traefik.http.routers.x.rule=Host(\`${CANARY}\`)"\n`,
      { reason: "label-key-reserved", service: "web" },
    ],
    [
      "the provider's marker label",
      `services:\n  web:\n    image: a\n    labels:\n      ${MARKER_LABEL}: ${CANARY}\n`,
      { reason: "label-key-reserved", service: "web" },
    ],
    [
      "any other label with the provider's prefix",
      `services:\n  web:\n    image: a\n    labels:\n      - run.alchemy.other=x\n`,
      { reason: "label-key-reserved", service: "web" },
    ],
    [
      "a relative bind",
      `services:\n  web:\n    image: a\n    volumes:\n      - data:/data\n      - ./data:/srv\n`,
      { reason: "bind-relative", service: "web", line: 6, column: 9 },
    ],
    [
      "a bind from the parent directory",
      `services:\n  web:\n    image: a\n    volumes: ["../data:/srv"]\n`,
      { reason: "bind-relative", service: "web" },
    ],
    [
      "a bind from the home directory",
      `services:\n  web:\n    image: a\n    volumes: ["~/data:/srv:ro"]\n`,
      { reason: "bind-relative", service: "web" },
    ],
    [
      "a relative bind in the long syntax",
      `services:\n  web:\n    image: a\n    volumes:\n      - type: bind\n        source: data\n        target: /srv\n`,
      { reason: "bind-relative", service: "web" },
    ],
    [
      "an interpolated bind",
      `services:\n  web:\n    image: a\n    volumes: ["\${DATA:-./data}:/srv"]\n`,
      { reason: "bind-interpolated", service: "web" },
    ],
    [
      "an interpolated bind in the long syntax",
      `services:\n  web:\n    image: a\n    volumes:\n      - type: bind\n        source: \${DATA}\n        target: /srv\n`,
      { reason: "bind-interpolated", service: "web" },
    ],
    [
      "an interpolated mount type",
      `services:\n  web:\n    image: a\n    volumes:\n      - type: \${TYPE}\n        source: /srv\n        target: /srv\n`,
      { reason: "bind-interpolated", service: "web" },
    ],
    [
      "a bind under another project's directory",
      `services:\n  web:\n    image: a\n    volumes: ["/etc/dokploy/compose/other-x1y2z3/code:/srv"]\n`,
      { reason: "bind-project", service: "web" },
    ],
    [
      "a bind that resolves under the projects' directory",
      `services:\n  web:\n    image: a\n    volumes:\n      - type: bind\n        source: /etc//dokploy/./x/../compose/\n        target: /srv\n`,
      { reason: "bind-project", service: "web" },
    ],
    [
      "a bind of a directory above the projects' directory",
      `services:\n  web:\n    image: a\n    volumes: ["/etc/dokploy:/srv:ro"]\n`,
      { reason: "bind-project", service: "web" },
    ],
    [
      "a bind of a directory above the projects' directory, with a trailing slash",
      `services:\n  web:\n    image: a\n    volumes: ["/etc/:/srv:ro"]\n`,
      { reason: "bind-project", service: "web" },
    ],
    [
      "a bind of the root",
      `services:\n  web:\n    image: a\n    volumes: ["/:/host"]\n`,
      { reason: "bind-project", service: "web" },
    ],
    [
      "a relative config file",
      `${WEB}configs:\n  app:\n    file: ./app.conf\n`,
      { reason: "bind-relative", line: 8, column: 11 },
    ],
    [
      "a secret file in a project's directory",
      `${WEB}secrets:\n  env:\n    file: /etc/dokploy/compose/other-x1y2z3/code/.env\n`,
      { reason: "bind-project" },
    ],
    [
      "a local volume that binds a host path",
      `${WEB}volumes:\n  data:\n    driver: local\n    driver_opts: { type: none, o: bind, device: /srv/data }\n`,
      { reason: "volume-bind", line: 9, column: 18 },
    ],
    [
      "a volume with the default driver and rbind",
      `${WEB}volumes:\n  data:\n    driver_opts:\n      o: "ro, rbind"\n      device: /srv/data\n`,
      { reason: "volume-bind" },
    ],
    [
      "a volume whose name is interpolated",
      `${WEB}volumes:\n  data:\n    name: "\${STORE_VOLUME}"\n`,
      { reason: "volume-name-interpolated", line: 8, column: 11 },
    ],
  ])("%s", ([, text, expected]) =>
    Effect.gen(function* () {
      const error = refusal(text);
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeFileInvalid", ...expected });
      yield* settled;
      const shown = [error.message, JSON.stringify(error), String(error), ...printed].join("\n");
      expect(shown).not.toContain(CANARY);
      expect(shown).not.toContain(Buffer.from(CANARY).toString("base64"));
      expect(printed).toEqual([]);
    }),
  );

  it.effect.each([
    ["0", "scale: 0"],
    ["a string", 'scale: "2"'],
    ["an interpolation", "scale: ${REPLICAS}"],
    ["a fraction", "deploy:\n      replicas: 1.5"],
    ["two different counts", "scale: 2\n    deploy:\n      replicas: 3"],
  ])("a replica count that is %s", ([, count]) =>
    Effect.sync(() => {
      expect(refusal(`services:\n  web:\n    image: a\n    ${count}\n`)).toMatchObject({
        reason: "replicas",
        service: "web",
      });
    }),
  );

  it.effect("with a message that names the code and position, and no part of the file", () =>
    Effect.sync(() => {
      const error = refusal(`services:\n  web:\n    image: !custom ${CANARY}\n`);
      expect(error.message).toBe(
        "The Compose file is not supported at line 3, column 12: the YAML parser warned about it (TAG_RESOLVE_FAILED).",
      );
    }),
  );
});

describe("parseComposeFile accepts", () => {
  it.effect("services with their replica counts", () =>
    Effect.sync(() => {
      const model = parsed(
        `services:\n  web:\n    image: a\n    scale: 2\n  api:\n    image: b\n    deploy:\n      replicas: 3\n  job:\n    image: c\n    scale: 1\n    deploy: { replicas: 1 }\n  box:\n    image: d\n`,
      );
      expect(model.services).toEqual([
        { name: "web", replicas: 2 },
        { name: "api", replicas: 3 },
        { name: "job", replicas: 1 },
        { name: "box", replicas: 1 },
      ]);
    }),
  );

  it.effect("named, anonymous and absolute mounts, other drivers and top-level definitions", () =>
    Effect.sync(() => {
      const model = parsed(
        `services:\n  web:\n    image: a\n    volumes:\n      - data:/data\n      - /cache\n      - /srv/web:/srv:ro\n      - type: volume\n        source: data\n        target: /more\n      - type: tmpfs\n        target: /tmp\n    labels:\n      com.example.team: web\n      dokploy.note: kept\nvolumes:\n  data: {}\n  nfs:\n    driver: other\n    driver_opts: { o: bind }\n  shared:\n    external: true\n    name: \${SHARED_VOLUME}\nnetworks:\n  shared:\n    external: true\nconfigs:\n  app:\n    file: /srv/app.conf\n`,
      );
      expect(model.services).toEqual([{ name: "web", replicas: 1 }]);
    }),
  );

  it.effect("an external network named after a Dokploy network, which services join", () =>
    Effect.sync(() => {
      const model = parsed(
        `services:\n  web:\n    image: a\n    networks:\n      shared:\n        aliases: [api]\nnetworks:\n  shared:\n    external: true\n    name: alchemy-test-shared-0a1b2c3d\n`,
      );
      expect(document(model).networks).toEqual({
        shared: { external: true, name: "alchemy-test-shared-0a1b2c3d" },
      });
    }),
  );

  it.effect("values with explicit core tags, and a file that is a Redacted string", () =>
    Effect.gen(function* () {
      const model = yield* parseComposeFile(
        Redacted.make(
          `services:\n  web:\n    image: !!str a\n    environment: !!map { N: !!int 1 }\n`,
        ),
      );
      expect(document(model).services.web).toEqual({ image: "a", environment: { N: 1 } });
    }),
  );

  it.effect("keeps every value of the file out of the model's printed form", () =>
    Effect.sync(() => {
      const model = parsed(WEB);
      expect(JSON.stringify(model)).not.toContain(CANARY);
      expect(String(model.document)).not.toContain(CANARY);
    }),
  );
});

describe("renderComposeFile", () => {
  it.effect("adds the marker and revision to labels in a mapping, keeping the user's", () =>
    Effect.sync(() => {
      const model = parsed(
        `services:\n  web:\n    image: a\n    labels:\n      team: web\n      price: "5$$ or $$5"\n`,
      );
      expect(parseYaml(rendered(model, { web: "0123456789abcdef" })).services.web.labels).toEqual({
        team: "web",
        price: "5$$ or $$5",
        [MARKER_LABEL]: MARKER,
        [REVISION_LABEL]: "0123456789abcdef",
      });
    }),
  );

  it.effect("appends them to labels in a list, keeping the user's", () =>
    Effect.sync(() => {
      const model = parsed(
        `services:\n  web:\n    image: a\n    labels:\n      - team=web\n      - flag\n      - "cost=$$5"\n`,
      );
      expect(parseYaml(rendered(model, { web: "0123456789abcdef" })).services.web.labels).toEqual([
        "team=web",
        "flag",
        "cost=$$5",
        `${MARKER_LABEL}=${MARKER}`,
        `${REVISION_LABEL}=0123456789abcdef`,
      ]);
    }),
  );

  it.effect("gives a service with no labels a mapping, and each service its own revision", () =>
    Effect.sync(() => {
      const model = parsed(`services:\n  web:\n    image: a\n  api:\n    image: b\n`);
      const file = parseYaml(rendered(model, { web: "1111111111111111", api: "2222222222222222" }));
      expect(file.services.web.labels).toEqual({
        [MARKER_LABEL]: MARKER,
        [REVISION_LABEL]: "1111111111111111",
      });
      expect(file.services.api.labels[REVISION_LABEL]).toBe("2222222222222222");
    }),
  );

  it.effect("doubles a $ in its own values, so Compose reads them literally", () =>
    Effect.sync(() => {
      const model = parsed(`services:\n  web:\n    image: a\n`);
      const text = Redacted.value(
        renderComposeFile(model, { marker: "a$b", revisions: { web: "r$1" } }),
      );
      expect(parseYaml(text).services.web.labels).toEqual({
        [MARKER_LABEL]: "a$$b",
        [REVISION_LABEL]: "r$$1",
      });
    }),
  );

  it.effect("renders the same text every time, with no anchors", () =>
    Effect.sync(() => {
      const model = parsed(
        `services:\n  web:\n    image: a\n    environment: { A: "1" }\n  api:\n    image: a\n    environment: { A: "1" }\n`,
      );
      const revisions = { web: "1111111111111111", api: "1111111111111111" };
      const first = rendered(model, revisions);
      expect(rendered(model, revisions)).toBe(first);
      expect(first).not.toMatch(/[&*]/);
    }),
  );

  it.effect("reads back as the declared file once its own labels are taken out", () =>
    Effect.gen(function* () {
      const text = `name: ignored\nservices:\n  web:\n    image: traefik/whoami:v1.11\n    command: ["--port", "8080"]\n    environment:\n      LONG: ${"x".repeat(200)} y\n      MULTI: "one\\ntwo"\n      YES: "yes"\n      NUM: "0755"\n      SECRET: \${SECRET}\n    labels: [team=web]\n    healthcheck:\n      test: ["CMD", "true"]\n      interval: 2s\n  box:\n    image: busybox:1.37\n    labels: {}\n    volumes: [data:/data]\nvolumes:\n  data: {}\n`;
      const model = parsed(text);
      const back = yield* parseRenderedFile(
        renderComposeFile(model, {
          marker: MARKER,
          revisions: { web: "1111111111111111", box: "2222222222222222" },
        }),
      );
      expect(document(back)).toEqual(document(model));
    }),
  );

  it.effect("refuses its own labels other than the marker and revision when reading back", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        parseRenderedFile(
          Redacted.make(`services:\n  web:\n    image: a\n    labels: [run.alchemy.other=1]\n`),
        ),
      );
      expect(error).toMatchObject({ reason: "label-key-reserved" });
    }),
  );
});

describe("nextRevisions", () => {
  const BASE = `services:\n  web:\n    image: a\n  api:\n    image: b\n`;
  const KEPT = { web: "1111111111111111", api: "2222222222222222" };

  it.effect("keeps every revision when nothing changed, the provider's labels aside", () =>
    Effect.gen(function* () {
      const declared = parsed(BASE);
      const live = yield* parseRenderedFile(
        renderComposeFile(declared, { marker: MARKER, revisions: KEPT }),
      );
      expect(nextRevisions({ previous: live, next: declared, revisions: KEPT })).toEqual(KEPT);
    }),
  );

  it.effect("gives only the changed service a new revision", () =>
    Effect.sync(() => {
      const next = nextRevisions({
        previous: parsed(BASE),
        next: parsed(BASE.replace("image: b", "image: c")),
        revisions: KEPT,
      });
      expect(next.web).toBe(KEPT.web);
      expect(next.api).toMatch(/^[0-9a-f]{16}$/);
      expect(next.api).not.toBe(KEPT.api);
    }),
  );

  it.effect("gives a new service a revision and drops a removed one", () =>
    Effect.sync(() => {
      const next = nextRevisions({
        previous: parsed(BASE),
        next: parsed(`services:\n  web:\n    image: a\n  job:\n    image: c\n`),
        revisions: KEPT,
      });
      expect(Object.keys(next)).toEqual(["web", "job"]);
      expect(next.web).toBe(KEPT.web);
      expect(next.job).toMatch(/^[0-9a-f]{16}$/);
    }),
  );

  it.effect.each(["configs", "secrets", "networks", "volumes"])(
    "rotates every revision when the top-level %s change",
    (key) =>
      Effect.sync(() => {
        const next = nextRevisions({
          previous: parsed(`${BASE}${key}:\n  one:\n    external: true\n`),
          next: parsed(`${BASE}${key}:\n  two:\n    external: true\n`),
          revisions: KEPT,
        });
        expect(next.web).not.toBe(KEPT.web);
        expect(next.api).not.toBe(KEPT.api);
      }),
  );

  it.effect("rotates the services `rotate` names, or all of them", () =>
    Effect.sync(() => {
      const same = { previous: parsed(BASE), next: parsed(BASE), revisions: KEPT };
      const named = nextRevisions({ ...same, rotate: ["api"] });
      expect(named.web).toBe(KEPT.web);
      expect(named.api).not.toBe(KEPT.api);
      const all = nextRevisions({ ...same, rotate: "all" });
      expect(all.web).not.toBe(KEPT.web);
      expect(all.api).not.toBe(KEPT.api);
    }),
  );

  it.effect("gives every service a new revision when there is no previous file", () =>
    Effect.sync(() => {
      const next = nextRevisions({ previous: undefined, next: parsed(BASE), revisions: KEPT });
      expect(next.web).not.toBe(KEPT.web);
      expect(next.api).not.toBe(KEPT.api);
      expect(next.web).not.toBe(next.api);
    }),
  );
});
