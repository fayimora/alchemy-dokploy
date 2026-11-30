/**
 * Probe the disposable test instance to check claims read from Dokploy's
 * source, and write response fixtures and `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes`. It refuses to run unless
 * test/guard.ts accepts DOKPLOY_URL and DOKPLOY_API_KEY, creates only rows
 * named `probe-*`, deploys nothing, and removes everything it made, including
 * leftovers from a run that crashed.
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assertTestTarget } from "../test/guard.ts";
import {
  CANARY_PLACEHOLDER,
  ERROR_KEEP,
  FIXTURES_DIR,
  type Exchange,
  type Method,
  PREFIX,
  PROBES_DIR,
  RESULTS_PATH,
  asArray,
  field,
  fieldTypes,
  jsonEqual,
  makeCanary,
  makeClient,
  readResults,
  safeText,
  scanForSecrets,
  stringField,
  writeFixture,
  writeSafe,
} from "./lib.ts";
import { runSdkDebugCanary, type SdkDebugCanaryResult } from "./sdk-debug-canary.ts";

type Verdict = "confirmed" | "refuted" | "partly" | "not run";

interface Row {
  readonly id: string;
  readonly claim: string;
  readonly verdict: Verdict;
  readonly evidence: string;
}

interface Observation {
  readonly topic: string;
  readonly evidence: string;
}

const url = process.env.DOKPLOY_URL;
const apiKey = process.env.DOKPLOY_API_KEY;
const record = await assertTestTarget({ url, apiKey });
const client = makeClient(record.origin, apiKey ?? "");

const exchanges: Array<Exchange> = [];
const call = async (
  method: Method,
  operation: string,
  input?: Record<string, unknown>,
  options?: { readonly apiKey?: string },
): Promise<Exchange> => {
  const exchange = await client.call(method, operation, input, options);
  exchanges.push(exchange);
  return exchange;
};

/** Fail the run when a step the later probes depend on did not succeed. */
const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    throw new Error(`${exchange.operation} answered ${exchange.status}.`);
  }
  return exchange;
};

const rows: Array<Row> = [];
const observations: Array<Observation> = [];
const differences: Array<Observation> = [];
const MISSING_ID = "probe-missing-id";

const describeError = (exchange: Exchange): string => {
  const code = field(exchange.body, "code");
  const message = field(exchange.body, "message");
  const parts = [`${exchange.status}`];
  if (typeof code === "string") parts.push(`code \`${code}\``);
  if (typeof message === "string") {
    // A failed SQL query ends with a `params:` line holding ids and timestamps; leave it out.
    const [shown = "", ...params] = message.split("\nparams:");
    parts.push(`message \`${shown}\``);
    if (params.length > 0) parts.push("then a `params:` line with the row's values");
  }
  if (exchange.emptyBody) parts.push("empty body");
  return parts.join(", ");
};

const fx = (name: string): string => `\`${name}\``;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);

// Leftovers from a crashed run: every project and tag whose name starts with `probe-`.
const sweep = async (): Promise<{ projects: number; tags: number }> => {
  let projects = 0;
  let tags = 0;
  const all = await client.call("GET", "project.all");
  for (const project of asArray(all.body)) {
    const name = field(project, "name");
    const projectId = field(project, "projectId");
    if (typeof name !== "string" || !name.startsWith(PREFIX) || typeof projectId !== "string") {
      continue;
    }
    const tree = await client.call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const application of asArray(field(environment, "applications"))) {
        const applicationId = field(application, "applicationId");
        if (typeof applicationId === "string") {
          await client.call("POST", "application.delete", { applicationId });
        }
      }
    }
    await client.call("POST", "project.remove", { projectId });
    projects++;
  }
  const tagList = await client.call("GET", "tag.all");
  for (const tag of asArray(tagList.body)) {
    const name = field(tag, "name");
    const tagId = field(tag, "tagId");
    if (typeof name === "string" && name.startsWith(PREFIX) && typeof tagId === "string") {
      await client.call("POST", "tag.remove", { tagId });
      tags++;
    }
  }
  return { projects, tags };
};

// ---------------------------------------------------------------------------
// Instance reads, and probe 14.

interface InstanceInfo {
  readonly version: string;
  readonly isCloud: unknown;
  readonly access: Record<string, number>;
}

const ACCESS_LISTS = ["accessedProjects", "accessedEnvironments", "accessedServices"] as const;

/** How many ids each of the member's access lists holds. */
const accessCounts = (member: unknown): Record<string, number> =>
  Object.fromEntries(ACCESS_LISTS.map((name) => [name, asArray(field(member, name)).length]));

const IDENTITY_CANDIDATES: ReadonlyArray<{
  readonly fixture: string;
  readonly path: string;
  readonly note: string;
}> = [
  {
    fixture: "settings.getWebServerSettings.json",
    path: "$.id",
    note: "Generated id (nanoid) of the instance's single web server settings row. Created once per instance, so it is the strongest instance-level id the API exposes.",
  },
  {
    fixture: "settings.getWebServerSettings.json",
    path: "$.serverIp",
    note: "The server's IP address as Dokploy recorded it. Identifies the host, but changes if the instance moves.",
  },
  {
    fixture: "settings.getWebServerSettings.json",
    path: "$.host",
    note: "The panel's domain, when one is assigned. Set by the user.",
  },
  {
    fixture: "settings.getWebServerSettings.json",
    path: "$.createdAt",
    note: "Timestamp of the settings row, roughly the install time.",
  },
  {
    fixture: "settings.getIp.json",
    path: "$",
    note: "The same server IP as `serverIp`, as a bare string.",
  },
  {
    fixture: "organization.one.json",
    path: "$.id",
    note: "Generated id of the organization the key belongs to. Unique per organization, not per instance.",
  },
  {
    fixture: "organization.one.json",
    path: "$.createdAt",
    note: "Timestamp of the organization, close to the first signup.",
  },
  {
    fixture: "organization.one.json",
    path: "$.ownerId",
    note: "Generated id of the owner user.",
  },
  {
    fixture: "organization.one.json",
    path: "$.name",
    note: "The organization's name. The bootstrap writes a random marker into it and test/guard.ts checks it, but any member with rights can rename it.",
  },
  {
    fixture: "user.get.json",
    path: "$.id",
    note: "Generated id of the membership row for this key's user.",
  },
  {
    fixture: "user.get.json",
    path: "$.userId",
    note: "Generated id of the user the key belongs to.",
  },
  {
    fixture: "settings.getDokployVersion.json",
    path: "$",
    note: "The version string. Shared by every instance on that release.",
  },
  {
    fixture: "settings.getReleaseTag.json",
    path: "$",
    note: "The image tag. Shared by every instance on that release.",
  },
];

const fieldsByFixture = new Map<string, Record<string, string>>();
let candidateRows: typeof IDENTITY_CANDIDATES = [];

const instanceReads = async (): Promise<InstanceInfo> => {
  const version = ok(await call("GET", "settings.getDokployVersion"));
  writeFixture(version, ["$"]);
  const isCloud = ok(await call("GET", "settings.isCloud"));
  writeFixture(isCloud, ["$"]);
  const releaseTag = ok(await call("GET", "settings.getReleaseTag"));
  writeFixture(releaseTag, ["$"]);
  fieldsByFixture.set("settings.getReleaseTag.json", fieldTypes(releaseTag.body));
  const ip = ok(await call("GET", "settings.getIp"));
  writeFixture(ip, []);
  fieldsByFixture.set("settings.getIp.json", fieldTypes(ip.body));
  const web = ok(await call("GET", "settings.getWebServerSettings"));
  writeFixture(web, ["$.certificateType", "$.https", "$.enableDockerCleanup"]);
  fieldsByFixture.set("settings.getWebServerSettings.json", fieldTypes(web.body));
  const user = ok(await call("GET", "user.get"));
  writeFixture(user, ["$.role", "$.isDefault", "$.organizationId"]);
  fieldsByFixture.set("user.get.json", fieldTypes(user.body));
  const organizationId = stringField(user.body, "organizationId");
  const organization = ok(await call("GET", "organization.one", { organizationId }));
  writeFixture(organization, ["$.id"]);
  fieldsByFixture.set("organization.one.json", fieldTypes(organization.body));
  fieldsByFixture.set("settings.getDokployVersion.json", fieldTypes(version.body));

  const present = IDENTITY_CANDIDATES.filter(
    (candidate) => fieldsByFixture.get(candidate.fixture)?.[candidate.path] !== undefined,
  );
  const hasSettingsId = present.some(
    (candidate) =>
      candidate.fixture === "settings.getWebServerSettings.json" && candidate.path === "$.id",
  );
  rows.push({
    id: "14",
    claim:
      "The API exposes a value that identifies this instance, as opposed to an organization or a release.",
    verdict: hasSettingsId ? "confirmed" : "partly",
    evidence: hasSettingsId
      ? `\`settings.getWebServerSettings\` returns \`id\`, the generated id of the instance's one settings row; the other candidates are listed below. Rests on ${fx("settings.getWebServerSettings.json")}, ${fx("user.get.json")} and ${fx("organization.one.json")}.`
      : `No settings row id came back; only the candidates listed below. Rests on ${fx("settings.getWebServerSettings.json")}.`,
  });
  candidateRows = present;
  return { version: String(version.body), isCloud: isCloud.body, access: accessCounts(user.body) };
};

// ---------------------------------------------------------------------------
// Probe 2: error shapes.

const errorProbes = async (): Promise<void> => {
  const project = await call("GET", "project.one", { projectId: MISSING_ID });
  const projectFixture = writeFixture(project, ERROR_KEEP, "not-found");
  const environment = await call("GET", "environment.one", { environmentId: MISSING_ID });
  const environmentFixture = writeFixture(environment, ERROR_KEEP, "not-found");
  const application = await call("GET", "application.one", { applicationId: MISSING_ID });
  const applicationFixture = writeFixture(application, ERROR_KEEP, "not-found");
  const update = await call("POST", "environment.update", {
    environmentId: MISSING_ID,
    description: "probe",
  });
  const updateFixture = writeFixture(update, ERROR_KEEP, "not-found");
  const remove = await call("POST", "project.remove", { projectId: MISSING_ID });
  const removeFixture = writeFixture(remove, ERROR_KEEP, "not-found");
  const invalid = await call("GET", "project.all", undefined, { apiKey: "probe-invalid-key" });
  const invalidFixture = writeFixture(invalid, ERROR_KEEP, "invalid-key");

  const projectMatches =
    project.status === 404 &&
    field(project.body, "code") === "NOT_FOUND" &&
    field(project.body, "message") === "Project not found";
  const updateWraps = update.status === 400;
  rows.push({
    id: "2",
    claim:
      'A missing id on `project.one` gives 404 with `{code: "NOT_FOUND", message: "Project not found"}`, and `environment.update` wraps a missing id as 400. An invalid key gives 401.',
    verdict:
      projectMatches && updateWraps && invalid.status === 401
        ? "confirmed"
        : projectMatches || updateWraps
          ? "partly"
          : "refuted",
    evidence:
      `\`project.one\`: ${describeError(project)} (${fx(projectFixture)}). ` +
      `\`environment.one\`: ${describeError(environment)} (${fx(environmentFixture)}). ` +
      `\`application.one\`: ${describeError(application)} (${fx(applicationFixture)}). ` +
      `\`environment.update\`: ${describeError(update)} (${fx(updateFixture)}). ` +
      `\`project.remove\`: ${describeError(remove)} (${fx(removeFixture)}). ` +
      `Invalid key on \`project.all\`: ${describeError(invalid)} (${fx(invalidFixture)}).`,
  });
};

// ---------------------------------------------------------------------------
// Probe 3 and the project and environment fixtures.

interface ProjectContext {
  readonly projectId: string;
  readonly environmentId: string;
  readonly envSent: string;
}

const PROJECT_KEEP = [
  "$.projectId",
  "$.name",
  "$.description",
  "$.env",
  "$.environments[].name",
  "$.environments[].isDefault",
  "$.projectTags[].tagId",
  "$.projectTags[].tag.name",
] as const;

const ENVIRONMENT_KEEP = [
  "$.environmentId",
  "$.name",
  "$.description",
  "$.env",
  "$.isDefault",
  "$.projectId",
] as const;

const projectProbes = async (): Promise<ProjectContext> => {
  const created = ok(
    await call("POST", "project.create", {
      name: "probe-project",
      description: "probe",
      env: "PROBE_VAR=hello",
    }),
  );
  const createFixture = writeFixture(created, [
    "$.project.projectId",
    "$.project.name",
    "$.project.description",
    "$.project.env",
    "$.environment.environmentId",
    "$.environment.name",
    "$.environment.isDefault",
    "$.environment.projectId",
  ]);
  const projectId = stringField(created.body, "project", "projectId");
  const environmentId = stringField(created.body, "environment", "environmentId");
  const topKeys =
    typeof created.body === "object" && created.body !== null
      ? Object.keys(created.body).sort((a, b) => a.localeCompare(b))
      : [];
  const wrapped = jsonEqual(topKeys, ["environment", "project"]);
  const defaultName = field(created.body, "environment", "name");
  const isDefault = field(created.body, "environment", "isDefault");

  const one = ok(await call("GET", "project.one", { projectId }));
  writeFixture(one, PROJECT_KEEP);
  const all = ok(await call("GET", "project.all"));
  writeFixture(all, ["$[].projectId", "$[].name", "$[].environments[].name"]);
  const listed = asArray(field(one.body, "environments"));

  const production = await call("POST", "environment.create", {
    name: "production",
    projectId,
    description: "probe",
  });
  const productionFixture = writeFixture(
    production,
    [...ERROR_KEEP, "$.environmentId", "$.name"],
    "production",
  );
  const refused = production.status !== 200;

  rows.push({
    id: "3",
    claim:
      "`project.create` returns `{project, environment}` and creates a default environment named `production`; `environment.create` refuses the name `production`.",
    verdict:
      wrapped && defaultName === "production" && isDefault === true && refused
        ? "confirmed"
        : wrapped || refused
          ? "partly"
          : "refuted",
    evidence:
      `\`project.create\` answered with top-level keys ${topKeys.map((key) => `\`${key}\``).join(" and ")}; the environment is named \`${String(defaultName)}\` with \`isDefault\` ${String(isDefault)}, and \`project.one\` lists ${listed.length} environment(s) (${fx(createFixture)}, ${fx("project.one.json")}). ` +
      `\`environment.create\` with \`production\`: ${describeError(production)} (${fx(productionFixture)}).`,
  });

  const canary = makeCanary();
  const envSent = `PROBE_VAR=hello\nPROBE_SECRET=${canary}`;
  const updated = ok(
    await call("POST", "project.update", { projectId, description: "probe updated", env: envSent }),
  );
  writeFixture(updated, ["$.projectId", "$.name", "$.description", "$.env"]);
  const after = ok(await call("GET", "project.one", { projectId }));
  const afterFixture = writeFixture(after, PROJECT_KEEP, "after-update");
  const plain = field(after.body, "env") === envSent;
  const updateReturned = field(updated.body, "env") === envSent;
  observations.push({
    topic: "Project `env` on read",
    evidence: plain
      ? `\`project.one\` returns the \`env\` sent through \`project.update\` in plain text, byte for byte, and \`project.update\` echoes it ${updateReturned ? "too" : "not at all"} (${fx(afterFixture)}, ${fx("project.update.json")}; the canary is replaced with \`${CANARY_PLACEHOLDER}\`).`
      : `\`project.one\` did not return the \`env\` sent through \`project.update\` as sent (${fx(afterFixture)}).`,
  });

  return { projectId, environmentId, envSent };
};

const environmentProbes = async (project: ProjectContext): Promise<void> => {
  const created = ok(
    await call("POST", "environment.create", {
      name: "probe-env",
      projectId: project.projectId,
      description: "probe",
    }),
  );
  writeFixture(created, ENVIRONMENT_KEEP);
  const environmentId = stringField(created.body, "environmentId");
  writeFixture(ok(await call("GET", "environment.one", { environmentId })), ENVIRONMENT_KEEP);
  writeFixture(ok(await call("GET", "environment.byProjectId", { projectId: project.projectId })), [
    "$[].environmentId",
    "$[].name",
    "$[].isDefault",
  ]);
  const canary = makeCanary();
  const envSent = `PROBE_ENV_VAR=hello\nPROBE_ENV_SECRET=${canary}`;
  writeFixture(
    ok(
      await call("POST", "environment.update", {
        environmentId,
        description: "probe updated",
        env: envSent,
      }),
    ),
    ENVIRONMENT_KEEP,
  );
  const after = ok(await call("GET", "environment.one", { environmentId }));
  const afterFixture = writeFixture(after, ENVIRONMENT_KEEP, "after-update");
  observations.push({
    topic: "Environment `env` on read",
    evidence:
      field(after.body, "env") === envSent
        ? `\`environment.one\` returns the \`env\` sent through \`environment.update\` in plain text, byte for byte (${fx(afterFixture)}).`
        : `\`environment.one\` did not return the \`env\` as sent (${fx(afterFixture)}).`,
  });

  const rename = await call("POST", "environment.update", {
    environmentId: project.environmentId,
    name: "production",
  });
  const renameFixture = writeFixture(rename, ERROR_KEEP, "rename-default");
  const removeDefault = await call("POST", "environment.remove", {
    environmentId: project.environmentId,
  });
  const removeDefaultFixture = writeFixture(removeDefault, ERROR_KEEP, "default");
  observations.push({
    topic: "Default environment guards",
    evidence: `Renaming the default environment, even to its own name: ${describeError(rename)} (${fx(renameFixture)}). Removing it: ${describeError(removeDefault)} (${fx(removeDefaultFixture)}).`,
  });

  writeFixture(ok(await call("POST", "environment.remove", { environmentId })), [
    "$.environmentId",
    "$.name",
  ]);
};

// ---------------------------------------------------------------------------
// Tags, probes 7, 15 and 17, and probe 1.

const TAG_KEEP = ["$.tagId", "$.name", "$.color"] as const;
const APPLICATION_KEEP = [
  "$.applicationId",
  "$.name",
  "$.description",
  "$.labelsSwarm",
  "$.applicationStatus",
  "$.sourceType",
  "$.environmentId",
] as const;

const tagProbes = async (project: ProjectContext): Promise<string> => {
  const created = ok(await call("POST", "tag.create", { name: "probe-tag", color: "#336699" }));
  writeFixture(created, TAG_KEEP);
  const tagId = stringField(created.body, "tagId");
  const sameName = await call("POST", "tag.create", { name: "probe-tag", color: "#336699" });
  const sameNameFixture = writeFixture(sameName, [...ERROR_KEEP, "$.tagId", "$.name"], "duplicate");
  observations.push({
    topic: "Creating a tag with a name already in use",
    evidence: `${describeError(sameName)} (${fx(sameNameFixture)}).`,
  });
  if (sameName.status !== 409) {
    differences.push({
      topic: "Duplicate `tag.create`",
      evidence: `The catalog says a tag name clash gives 409. The live answer is ${describeError(sameName)} (${fx(sameNameFixture)}).`,
    });
  }
  writeFixture(ok(await call("GET", "tag.all")), ["$[].tagId", "$[].name", "$[].color"]);
  writeFixture(ok(await call("GET", "tag.one", { tagId })), TAG_KEEP);
  writeFixture(
    ok(await call("POST", "tag.update", { tagId, name: "probe-tag-renamed", color: "#663399" })),
    TAG_KEEP,
  );
  writeFixture(
    ok(await call("POST", "tag.assignToProject", { projectId: project.projectId, tagId })),
    ["$.id", "$.projectId", "$.tagId"],
  );
  const duplicate = await call("POST", "tag.assignToProject", {
    projectId: project.projectId,
    tagId,
  });
  const duplicateFixture = writeFixture(duplicate, ERROR_KEEP, "duplicate");
  writeFixture(
    ok(await call("GET", "project.one", { projectId: project.projectId })),
    PROJECT_KEEP,
    "with-tag",
  );
  observations.push({
    topic: "Assigning the same tag twice",
    evidence: `A second \`tag.assignToProject\` with the same pair: ${describeError(duplicate)} (${fx(duplicateFixture)}).`,
  });
  if (duplicate.status !== 409) {
    differences.push({
      topic: "Duplicate `tag.assignToProject`",
      evidence: `The catalog says a duplicate pair gives 409. The live answer is ${describeError(duplicate)} (${fx(duplicateFixture)}).`,
    });
  }
  return tagId;
};

const labelProbes = async (
  project: ProjectContext,
): Promise<{ applicationId: string; labels: Record<string, string> }> => {
  const created = ok(
    await call("POST", "application.create", {
      name: "probe-app",
      appName: "probe-app",
      environmentId: project.environmentId,
      description: "probe",
    }),
  );
  writeFixture(created, APPLICATION_KEEP);
  const applicationId = stringField(created.body, "applicationId");

  const first = { "probe.label.one": "hello", "com.example.probe": "two" };
  const set = await call("POST", "application.update", { applicationId, labelsSwarm: first });
  const setFixture = writeFixture(set, ["$"]);
  const read = ok(await call("GET", "application.one", { applicationId }));
  const readFixture = writeFixture(read, APPLICATION_KEEP);
  const survived = jsonEqual(field(read.body, "labelsSwarm"), first);
  rows.push({
    id: "7",
    claim:
      "`application.update` accepts arbitrary non-Traefik `labelsSwarm` keys with a normal API key, and they survive a read.",
    verdict: set.status === 200 && survived ? "confirmed" : "refuted",
    evidence: `\`application.update\` with two made-up label keys answered ${set.status} with body \`${JSON.stringify(set.body)}\` (${fx(setFixture)}); \`application.one\` then returned ${survived ? "exactly those labels" : "different labels"} (${fx(readFixture)}). The key is an owner key, so the Traefik label restriction for limited roles was not exercised.`,
  });

  const second = { "probe.label.three": "three" };
  const replace = ok(
    await call("POST", "application.update", { applicationId, labelsSwarm: second }),
  );
  writeFixture(replace, ["$"], "replace-labels");
  const afterReplace = ok(await call("GET", "application.one", { applicationId }));
  const replaceFixture = writeFixture(afterReplace, APPLICATION_KEEP, "after-replace");
  const replaced = jsonEqual(field(afterReplace.body, "labelsSwarm"), second);

  const omit = ok(
    await call("POST", "application.update", { applicationId, description: "probe updated" }),
  );
  writeFixture(omit, ["$"], "omit-labels");
  const afterOmit = ok(await call("GET", "application.one", { applicationId }));
  const omitFixture = writeFixture(afterOmit, APPLICATION_KEEP, "after-omit");
  const kept = jsonEqual(field(afterOmit.body, "labelsSwarm"), second);
  rows.push({
    id: "15",
    claim:
      "An `application.update` that sends `labelsSwarm` replaces the whole column, and one that omits it leaves it alone.",
    verdict: replaced && kept ? "confirmed" : replaced || kept ? "partly" : "refuted",
    evidence: `Sending one new label after two others left ${replaced ? "only the new label" : "a merged or different set"} (${fx(replaceFixture)}). An update with only \`description\` left the labels ${kept ? "unchanged" : "changed"} (${fx(omitFixture)}).`,
  });
  return { applicationId, labels: second };
};

const duplicateProbe = async (
  project: ProjectContext,
  applicationId: string,
  labels: Record<string, string>,
): Promise<void> => {
  const duplicated = ok(
    await call("POST", "project.duplicate", {
      sourceEnvironmentId: project.environmentId,
      name: "probe-project-copy",
      description: "probe copy",
      includeServices: true,
      selectedServices: [{ id: applicationId, type: "application" }],
      duplicateInSameProject: false,
    }),
  );
  const duplicateFixture = writeFixture(duplicated, [
    "$.environmentId",
    "$.name",
    "$.isDefault",
    "$.projectId",
  ]);
  const copyId = stringField(duplicated.body, "projectId");
  const copy = ok(await call("GET", "project.one", { projectId: copyId }));
  const copyFixture = writeFixture(copy, PROJECT_KEEP, "duplicate");
  const copyTags = asArray(field(copy.body, "projectTags")).length;
  const copyEnv = field(copy.body, "env");
  const copiedApplication = asArray(field(copy.body, "environments"))
    .flatMap((environment) => asArray(field(environment, "applications")))
    .map((application) => field(application, "applicationId"))
    .find((id) => typeof id === "string");
  let labelsCopied = false;
  let appFixture = "(no copied application)";
  if (typeof copiedApplication === "string") {
    const app = ok(await call("GET", "application.one", { applicationId: copiedApplication }));
    appFixture = writeFixture(app, APPLICATION_KEEP, "duplicate");
    labelsCopied = jsonEqual(field(app.body, "labelsSwarm"), labels);
    writeFixture(
      ok(await call("POST", "application.delete", { applicationId: copiedApplication })),
      ["$.applicationId", "$.name"],
      "duplicate",
    );
  }
  rows.push({
    id: "17",
    claim: "`project.duplicate` copies the project's tags and the application's `labelsSwarm`.",
    verdict:
      copyTags > 0 && labelsCopied
        ? "confirmed"
        : copyTags > 0 || labelsCopied
          ? "partly"
          : "refuted",
    evidence: `The copy has ${copyTags} tag(s) where the source had one, so tags are ${copyTags > 0 ? "copied" : "not copied"} (${fx(copyFixture)}). The copied application's \`labelsSwarm\` ${labelsCopied ? "matches" : "does not match"} the source's (${fx(appFixture)}). \`project.duplicate\` answered with an environment row, not a project (${fx(duplicateFixture)}).`,
  });
  observations.push({
    topic: "`project.duplicate` and the project `env`",
    evidence:
      copyEnv === project.envSent
        ? `The copy carries the source project's \`env\` (${fx(copyFixture)}).`
        : `The copy's \`env\` is ${JSON.stringify(copyEnv)}, not the source project's \`env\`: with \`duplicateInSameProject: false\` the handler never loads the source environment, so it creates the project without it (${fx(copyFixture)}).`,
  });
  if (copyTags === 0 || copyEnv !== project.envSent) {
    differences.push({
      topic: "`project.duplicate`",
      evidence: `The operation table sums it up as "Clone project tree". The copy keeps the selected application${labelsCopied ? " and its labels" : ""}, but ${[copyTags === 0 ? "not the project's tags" : "", copyEnv !== project.envSent ? "not the project's `env`" : ""].filter((part) => part !== "").join(" and ")} (${fx(copyFixture)}).`,
    });
  }
  writeFixture(ok(await call("POST", "project.remove", { projectId: copyId })), [
    "$.projectId",
    "$.name",
  ]);
};

const emptyBodyProbe = async (applicationId: string): Promise<void> => {
  // Going by the source, none of the update or remove handlers called above
  // returns nothing, so also call one that does: clearing the (empty) queue
  // of an application that was never deployed.
  const clean = await call("POST", "application.cleanQueues", { applicationId });
  const cleanFixture = writeFixture(clean, ["$"]);
  const writes = exchanges.filter(
    (exchange) =>
      exchange.status === 200 &&
      /\.(update|remove|delete|removeFromProject)$/.test(exchange.operation),
  );
  const emptyWrites = writes.filter((exchange) => exchange.emptyBody);
  const confirmed = clean.status === 200 && clean.emptyBody;
  rows.push({
    id: "1",
    claim: "A handler that returns nothing produces HTTP 200 with an empty body.",
    verdict: confirmed ? "confirmed" : "refuted",
    evidence:
      `\`application.cleanQueues\`, whose handler returns nothing, answered ${clean.status} with ${clean.bodyBytes} bytes and content type \`${String(clean.contentType)}\` (${fx(cleanFixture)}). ` +
      (emptyWrites.length === 0
        ? `None of the ${writes.length} successful update and remove calls made before it had an empty body: they return the row, \`true\` or \`{success: true}\`.`
        : `Empty update or remove bodies: ${emptyWrites.map((exchange) => `\`${exchange.operation}\``).join(", ")}.`),
  });
};

// ---------------------------------------------------------------------------
// Probe 19.

const sdkProbe = async (project: ProjectContext): Promise<void> => {
  const canary = makeCanary();
  ok(
    await call("POST", "project.update", {
      projectId: project.projectId,
      env: `PROBE_VAR=hello\nPROBE_SDK_SECRET=${canary}`,
    }),
  );
  let result: SdkDebugCanaryResult;
  try {
    result = await runSdkDebugCanary({ projectId: project.projectId, canary });
  } catch (error) {
    rows.push({
      id: "19",
      claim:
        "With debug logging on, the published SDK writes a project's `env` into its log in plain text.",
      verdict: "not run",
      evidence: `The SDK run failed before it could read the project: ${errorText(error)}`,
    });
    return;
  }
  const { debug, control } = result;
  const leaked = debug.canaryEntries.length > 0;
  rows.push({
    id: "19",
    claim:
      "With debug logging on, the published SDK writes a project's `env` into its log in plain text.",
    verdict: !debug.succeeded ? "not run" : leaked ? "confirmed" : "refuted",
    evidence:
      `With \`TelemetryDebug.layer\` from \`@distilled.cloud/core@${result.coreVersion}\` and \`MinimumLogLevel\` \`Debug\`, \`project.getProject\` logged ${debug.entries.length} entries (${debug.entries.map((entry) => `\`${entry}\``).join(", ")}); the canary ${leaked ? `appears in ${debug.canaryEntries.map((entry) => `\`${entry}\``).join(", ")}` : "appears in none of them"}. ` +
      `Without the layer the same call logged ${control.entries.length} entries and the canary ${control.canaryEntries.length > 0 ? "appears" : "does not appear"}. The API key appears in ${debug.apiKeyFound || control.apiKeyFound ? "the log" : "neither log"}. The log was kept in memory only.`,
  });
};

// ---------------------------------------------------------------------------

const ROW_ORDER = ["1", "2", "3", "7", "14", "15", "17", "19"];

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

const writeResults = (
  info: InstanceInfo,
  final: { projects: number; tags: number; swept: { projects: number; tags: number } },
): void => {
  const sorted = [...rows].sort((a, b) => ROW_ORDER.indexOf(a.id) - ROW_ORDER.indexOf(b.id));
  const lines = [
    "# Live API probes",
    "",
    `Dokploy ${info.version} (from \`settings.getDokployVersion\`), \`settings.isCloud\` ${String(info.isCloud)}. Run on ${new Date().toISOString().slice(0, 10)}.`,
    "",
    "Written by `probes/run.ts` (`mise exec -- pnpm probes`). Each fixture under `probes/fixtures/` holds the request, the status, an allowlisted sample of the response and the type of every response field. Canary values are replaced with `canary-<redacted>`.",
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...sorted.map(
      (row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`,
    ),
    "",
    "## Probe 14: fields that could identify the instance",
    "",
    "Values are not recorded. Every field below was present in this run.",
    "",
    "| Fixture | Field | What it is |",
    "|---|---|---|",
    ...candidateRows.map(
      (candidate) =>
        `| \`${candidate.fixture}\` | \`${candidate.path}\` | ${cell(candidate.note)} |`,
    ),
    "",
    "## Other observations",
    "",
    "| Topic | Evidence |",
    "|---|---|",
    ...observations.map((item) => `| ${cell(item.topic)} | ${cell(item.evidence)} |`),
    "",
    "## Differences from the research notes",
    "",
    ...(differences.length === 0
      ? ["None found in this run."]
      : [
          "| Topic | Evidence |",
          "|---|---|",
          ...differences.map((item) => `| ${cell(item.topic)} | ${cell(item.evidence)} |`),
        ]),
    "",
    "## Clean-up",
    "",
    `After the run, \`project.all\` returned ${final.projects} project(s) and \`tag.all\` returned ${final.tags} tag(s) (\`project.all.after-cleanup.json\`, \`tag.all.after-cleanup.json\`). The final sweep for \`${PREFIX}\` leftovers removed ${final.swept.projects} project(s) and ${final.swept.tags} tag(s).`,
    "",
  ];
  const { deploy } = readResults();
  const text = deploy === "" ? lines.join("\n") : `${lines.join("\n")}\n${deploy}`;
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
};

const main = async (): Promise<number> => {
  // Start from an empty fixture folder, so a fixture that is no longer written does not linger.
  // Subfolders belong to other probe scripts, such as probes/deploy.ts.
  mkdirSync(FIXTURES_DIR, { recursive: true });
  for (const entry of readdirSync(FIXTURES_DIR, { withFileTypes: true })) {
    if (entry.isFile()) rmSync(join(FIXTURES_DIR, entry.name));
  }
  const leftovers = await sweep();
  if (leftovers.projects + leftovers.tags > 0) {
    console.log(
      `probes: removed ${leftovers.projects} project(s) and ${leftovers.tags} tag(s) left by an earlier run.`,
    );
  }
  let info: InstanceInfo | undefined;
  let failure: unknown;
  try {
    info = await instanceReads();
    await errorProbes();
    const project = await projectProbes();
    await environmentProbes(project);
    const tagId = await tagProbes(project);
    const { applicationId, labels } = await labelProbes(project);
    await duplicateProbe(project, applicationId, labels);
    await emptyBodyProbe(applicationId);
    await sdkProbe(project);
    writeFixture(
      ok(await call("POST", "tag.removeFromProject", { projectId: project.projectId, tagId })),
      ["$"],
    );
    writeFixture(ok(await call("POST", "application.delete", { applicationId })), [
      "$.applicationId",
      "$.name",
    ]);
    writeFixture(ok(await call("POST", "tag.remove", { tagId })), ["$"]);
    writeFixture(ok(await call("POST", "project.remove", { projectId: project.projectId })), [
      "$.projectId",
      "$.name",
    ]);
  } catch (error) {
    failure = error;
  } finally {
    const swept = await sweep();
    const projects = await call("GET", "project.all");
    writeFixture(projects, ["$[].name"], "after-cleanup");
    const tags = await call("GET", "tag.all");
    writeFixture(tags, ["$[].name"], "after-cleanup");
    const projectCount = asArray(projects.body).length;
    const tagCount = asArray(tags.body).length;
    console.log(`probes: after clean-up, ${projectCount} project(s) and ${tagCount} tag(s).`);
    const member = await call("GET", "user.get");
    const memberFixture = writeFixture(member, ["$.role"], "after-cleanup");
    if (failure === undefined && info !== undefined) {
      const after = accessCounts(member.body);
      const before = info.access;
      const grown = ACCESS_LISTS.map(
        (name) => `\`${name}\` ${(after[name] ?? 0) - (before[name] ?? 0)}`,
      ).join(", ");
      observations.push({
        topic: "Ids left on the owner's membership",
        evidence: `Creating projects, environments and applications adds their ids to the owner's access lists, and removing the rows does not take the ids out again. Over this run the lists in \`user.get\` grew by: ${grown} (${fx("user.get.json")}, ${fx(memberFixture)}). So \`user.get\` grows a little with every run, even though no project or tag is left.`,
      });
      writeResults(info, { projects: projectCount, tags: tagCount, swept });
    }
    if (projectCount + tagCount > 0) failure ??= new Error("the instance is not empty.");
  }
  if (failure !== undefined) {
    console.error(`probes: ${errorText(failure)}`);
    return 1;
  }
  for (const row of rows) console.log(`probes: ${row.id.padStart(2)} ${row.verdict}`);
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `probes: secret scan of ${scan.files} files under probes/: ${scan.canaries} canaries ${scan.withCanary === 0 ? "not found" : `found in ${scan.withCanary} file(s)`}; API key and ${scan.secrets - 1} response token(s) ${scan.withSecret === 0 ? "not found" : `found in ${scan.withSecret} file(s)`}.`,
  );
  if (scan.withCanary + scan.withSecret > 0) return 1;
  return 0;
};

process.exitCode = await main();
