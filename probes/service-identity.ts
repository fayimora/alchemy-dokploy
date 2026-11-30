/**
 * Probe how the provider can find an application's Swarm service by id:
 * inspecting a service by its full id and by the short id `docker service ls`
 * prints, after a Git build has tagged `<appName>:latest`; the task's
 * `ServiceID`; the `dokploy.application.id` label Dokploy puts on the
 * service; what `swarm.getNodeApps` and `swarm.getNodes` answer; a stopped
 * service and a deleted one; and the enabled bit of application patches.
 * Writes fixtures under `probes/fixtures/service/` and the service identity
 * part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:service`. It refuses to run unless
 * test/guard.ts accepts DOKPLOY_URL and DOKPLOY_API_KEY. It deploys a public
 * image and builds a public Git repository into applications named
 * `alchemy-test-svc-*`, and removes everything it made, including leftovers
 * of a run that crashed.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { assertTestTarget } from "../test/guard.ts";
import {
  type Exchange,
  FIXTURES_DIR,
  PROBES_DIR,
  RESULTS_PATH,
  SERVICE_HEADING,
  asArray,
  field,
  joinResults,
  makeCanary,
  makeClient,
  readResults,
  safeText,
  scanForSecrets,
  stringField,
  writeFixture,
  writeSafe,
} from "./lib.ts";

type Verdict = "confirmed" | "refuted" | "partly";

interface Row {
  readonly id: string;
  readonly claim: string;
  readonly verdict: Verdict;
  readonly evidence: string;
}

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-svc-";
const DIR = join(FIXTURES_DIR, "service");
const WHOAMI = "traefik/whoami:v1.11";
const GIT_URL = "https://github.com/traefik/whoami.git";
const GIT_BRANCH = "master";
const OWNER_LABEL = "dokploy.application.id";
const TERMINAL = new Set(["done", "error", "cancelled"]);

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
const client = makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? "");
const call = client.call;

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${message.split("\n")[0]}` : ""}.`,
    );
  }
  return exchange;
};

const fixture = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string =>
  writeFixture(exchange, keep, variant, DIR);

const fx = (name: string): string => `\`${name}\``;
const code = (value: unknown): string =>
  `\`${typeof value === "string" && value !== "" ? value : JSON.stringify(value)}\``;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const suffix = (): string => randomBytes(4).toString("hex");
const isEmpty = (exchange: Exchange): boolean =>
  exchange.body === undefined ||
  (typeof exchange.body === "object" &&
    exchange.body !== null &&
    Object.keys(exchange.body).length === 0);

// ---------------------------------------------------------------------------
// Reads.

/** What a `docker.getConfig` answer is: a service, a task, another object or nothing. */
const kindOf = (exchange: Exchange): string => {
  if (isEmpty(exchange)) return "nothing";
  if (field(exchange.body, "Spec", "TaskTemplate") !== undefined) return "service";
  if (field(exchange.body, "ServiceID") !== undefined) return "task";
  if (field(exchange.body, "RepoTags") !== undefined) return "image";
  return "other";
};

const SERVICE_KEEP = [
  "$.ID",
  "$.Spec.Name",
  "$.Spec.Mode",
  "$.Spec.TaskTemplate.ForceUpdate",
  "$.Spec.TaskTemplate.ContainerSpec.Image",
  `$.Spec.TaskTemplate.ContainerSpec.Labels["${OWNER_LABEL}"]`,
  "$.UpdateStatus.State",
] as const;

const TASK_INSPECT_KEEP = [
  "$.ID",
  "$.ServiceID",
  "$.CreatedAt",
  "$.Spec.ForceUpdate",
  "$.Spec.ContainerSpec.Image",
  "$.Status.State",
] as const;

const TASK_KEEP = ["$[].containerId", "$[].state", "$[].currentState", "$[].error"] as const;

const inspect = async (containerId: string) => {
  const exchange = ok(await call("GET", "docker.getConfig", { containerId }));
  return {
    exchange,
    kind: kindOf(exchange),
    id: field(exchange.body, "ID"),
    name: field(exchange.body, "Spec", "Name"),
    owner: field(exchange.body, "Spec", "TaskTemplate", "ContainerSpec", "Labels", OWNER_LABEL),
    replicas: field(exchange.body, "Spec", "Mode", "Replicated", "Replicas"),
  };
};

const readTasks = async (appName: string) => {
  const exchange = ok(await call("GET", "docker.getServiceContainersByAppName", { appName }));
  const tasks = asArray(exchange.body).map((task) => ({
    id: String(field(task, "containerId")),
    desired: String(field(task, "state")),
    current: String(field(task, "currentState")).split(" ")[0] ?? "",
  }));
  return { exchange, tasks };
};

const describeTasks = (tasks: ReadonlyArray<{ desired: string; current: string }>): string =>
  tasks.length === 0 ? "none" : tasks.map((task) => `${task.desired}/${task.current}`).join(", ");

const listServices = async () => {
  const exchange = ok(await call("GET", "swarm.getNodeApps"));
  const entries = asArray(exchange.body).map((entry) => ({
    id: String(field(entry, "ID")),
    name: String(field(entry, "Name")),
  }));
  return { exchange, entries };
};

const waitFor = async <T>(read: () => Promise<T>, done: (value: T) => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await sleep(1_000);
  }
};

/** Deploy and wait for the new row to end and a task to run. */
const deploy = async (applicationId: string, appName: string, timeoutMs: number) => {
  const known = new Set(
    asArray(ok(await call("GET", "deployment.all", { applicationId })).body).map((row) =>
      field(row, "deploymentId"),
    ),
  );
  ok(
    await call("POST", "application.deploy", {
      applicationId,
      title: `${PREFIX}${suffix()}`,
      description: "",
    }),
  );
  const row = await waitFor(
    async () =>
      asArray(ok(await call("GET", "deployment.all", { applicationId })).body).find(
        (item) => !known.has(field(item, "deploymentId")),
      ),
    (item) => item !== undefined && TERMINAL.has(String(field(item, "status"))),
    timeoutMs,
  );
  const status = field(row, "status");
  if (status !== "done") throw new Error(`the deploy of ${appName} ended ${String(status)}.`);
  await waitFor(
    () => readTasks(appName),
    ({ tasks }) => tasks.some((task) => task.desired === "running" && task.current === "Running"),
    90_000,
  );
};

// ---------------------------------------------------------------------------
// Set-up and clean-up.

const createApp = async (environmentId: string, label: string) => {
  const created = ok(
    await call("POST", "application.create", {
      name: `${PREFIX}${label}`,
      appName: `${PREFIX}${label}`,
      environmentId,
      description: "service identity probe",
    }),
  );
  return {
    applicationId: stringField(created.body, "applicationId"),
    appName: stringField(created.body, "appName"),
  };
};

/** Drop waiting jobs, let a running one finish, then delete the application. */
const deleteApp = async (applicationId: string): Promise<Exchange> => {
  await call("POST", "application.cleanQueues", { applicationId });
  await waitFor(
    async () => asArray((await call("GET", "deployment.all", { applicationId })).body),
    (rows) => !rows.some((row) => field(row, "status") === "running"),
    300_000,
  );
  return call("POST", "application.delete", { applicationId });
};

const sweep = async (): Promise<number> => {
  let projects = 0;
  for (const project of asArray((await call("GET", "project.all")).body)) {
    const name = field(project, "name");
    const projectId = field(project, "projectId");
    if (typeof name !== "string" || !name.startsWith(PREFIX) || typeof projectId !== "string") {
      continue;
    }
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const application of asArray(field(environment, "applications"))) {
        const applicationId = field(application, "applicationId");
        if (typeof applicationId === "string") await deleteApp(applicationId);
      }
    }
    await call("POST", "project.remove", { projectId });
    projects++;
  }
  return projects;
};

// ---------------------------------------------------------------------------
// The probe.

/** The fields of `application.one` the provider reads, without env, passwords or tokens. */
const APPLICATION_KEEP = [
  "$.applicationId",
  "$.appName",
  "$.name",
  "$.description",
  "$.environmentId",
  "$.environment.projectId",
  "$.environment.project.organizationId",
  "$.applicationStatus",
  "$.sourceType",
  "$.dockerImage",
  "$.username",
  "$.registryUrl",
  "$.command",
  "$.args",
  "$.replicas",
  "$.memoryLimit",
  "$.memoryReservation",
  "$.cpuLimit",
  "$.cpuReservation",
  "$.labelsSwarm",
  "$.modeSwarm",
  "$.endpointSpecSwarm",
  "$.serverId",
  "$.ports",
  "$.customGitUrl",
  "$.customGitBranch",
  "$.customGitBuildPath",
  "$.customGitSSHKeyId",
  "$.enableSubmodules",
  "$.buildType",
  "$.dockerfile",
  "$.dockerContextPath",
  "$.dockerBuildStage",
  "$.herokuVersion",
  "$.railpackVersion",
  "$.publishDirectory",
  "$.isStaticSpa",
  "$.createEnvFile",
  "$.registryId",
  "$.buildRegistryId",
  "$.rollbackRegistryId",
  "$.buildServerId",
  "$.healthCheckSwarm",
  "$.restartPolicySwarm",
  "$.updateConfigSwarm",
  "$.rollbackConfigSwarm",
  "$.placementSwarm",
  "$.stopGracePeriodSwarm",
  "$.mounts",
] as const;

const rows: Array<Row> = [];
const notes: Array<{ topic: string; evidence: string }> = [];

const probe = async (environmentId: string): Promise<void> => {
  // Before any deploy.
  const nodes = ok(await call("GET", "swarm.getNodes"));
  const nodesFixture = fixture(nodes, [
    "$[].Status",
    "$[].Availability",
    "$[].ManagerStatus",
    "$[].EngineVersion",
  ]);
  const nodeCount = asArray(nodes.body).length;

  const git = await createApp(environmentId, "git");
  const before = await listServices();
  const beforeFixture = fixture(before.exchange, ["$[].ID", "$[].Name"], "before-deploy");
  const byNameBefore = await inspect(git.appName);
  const byNameBeforeFixture = fixture(byNameBefore.exchange, ["$"], "before-deploy");
  const tasksBefore = await readTasks(git.appName);
  const tasksBeforeFixture = fixture(tasksBefore.exchange, TASK_KEEP, "before-deploy");

  // A Docker source, read by name.
  const docker = await createApp(environmentId, "docker");
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId: docker.applicationId,
      dockerImage: WHOAMI,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  await deploy(docker.applicationId, docker.appName, 180_000);
  const dockerService = await inspect(docker.appName);
  const dockerFixture = fixture(dockerService.exchange, SERVICE_KEEP, "docker-by-name");

  // A Git source: the name now reads the image.
  ok(
    await call("POST", "application.saveGitProvider", {
      applicationId: git.applicationId,
      customGitUrl: GIT_URL,
      customGitBranch: GIT_BRANCH,
      customGitBuildPath: "/",
      watchPaths: [],
      enableSubmodules: false,
    }),
  );
  ok(
    await call("POST", "application.saveBuildType", {
      applicationId: git.applicationId,
      buildType: "dockerfile",
      dockerfile: "Dockerfile",
      dockerContextPath: null,
      dockerBuildStage: null,
      herokuVersion: null,
      railpackVersion: null,
      publishDirectory: null,
      isStaticSpa: false,
    }),
  );
  await deploy(git.applicationId, git.appName, 600_000);
  const one = ok(await call("GET", "application.one", { applicationId: git.applicationId }));
  const oneFixture = fixture(one, APPLICATION_KEEP, "git-built");
  const byName = await inspect(git.appName);
  const byNameFixture = fixture(byName.exchange, ["$.Spec.Name", "$.ID"], "git-app-name");
  const { exchange: tasksExchange, tasks } = await readTasks(git.appName);
  const tasksFixture = fixture(tasksExchange, TASK_KEEP, "git");
  const running = tasks.find((task) => task.desired === "running");
  if (running === undefined) throw new Error("the Git build runs no task.");
  const task = await inspect(running.id);
  const taskFixture = fixture(task.exchange, TASK_INSPECT_KEEP, "git-task");
  const serviceId = stringField(task.exchange.body, "ServiceID");
  const byId = await inspect(serviceId);
  const byIdFixture = fixture(byId.exchange, SERVICE_KEEP, "service-by-id");
  const after = await listServices();
  const afterFixture = fixture(after.exchange, ["$[].ID", "$[].Name"], "after-deploy");
  const listed = after.entries.find((entry) => entry.name === git.appName);
  const byPrefix = listed === undefined ? undefined : await inspect(listed.id);
  const byPrefixFixture =
    byPrefix === undefined
      ? "not listed"
      : fx(fixture(byPrefix.exchange, SERVICE_KEEP, "service-by-prefix"));

  // Patches: only the enabled bit is kept.
  const noPatches = ok(
    await call("GET", "patch.byEntityId", { id: git.applicationId, type: "application" }),
  );
  const noPatchesFixture = fixture(noPatches, ["$"], "none");
  const created = ok(
    await call("POST", "patch.create", {
      applicationId: git.applicationId,
      filePath: `${PREFIX}patch.txt`,
      content: makeCanary(),
      type: "create",
    }),
  );
  const patchId = stringField(created.body, "patchId");
  const enabled = ok(
    await call("GET", "patch.byEntityId", { id: git.applicationId, type: "application" }),
  );
  const enabledFixture = fixture(enabled, ["$[].enabled", "$[].type"], "enabled");
  ok(await call("POST", "patch.toggleEnabled", { patchId, enabled: false }));
  const disabled = ok(
    await call("GET", "patch.byEntityId", { id: git.applicationId, type: "application" }),
  );
  const disabledFixture = fixture(disabled, ["$[].enabled", "$[].type"], "disabled");
  ok(await call("POST", "patch.delete", { patchId }));

  // Scaled to zero.
  ok(await call("POST", "application.stop", { applicationId: git.applicationId }));
  const stopped = await waitFor(
    () => inspect(serviceId),
    (value) => value.replicas === 0,
    60_000,
  );
  const stoppedFixture = fixture(stopped.exchange, SERVICE_KEEP, "stopped");
  const stoppedTasks = await waitFor(
    () => readTasks(git.appName),
    ({ tasks: list }) => !list.some((item) => item.desired === "running"),
    60_000,
  );
  const stoppedTasksFixture = fixture(stoppedTasks.exchange, TASK_KEEP, "stopped");

  // Deleted.
  ok(await deleteApp(git.applicationId));
  const gone = await waitFor(
    () => inspect(serviceId),
    (value) => value.kind === "nothing",
    60_000,
  );
  const goneFixture = fixture(gone.exchange, ["$"], "stale-id");
  const goneByPrefix = listed === undefined ? undefined : await inspect(listed.id);
  const goneTasks = await readTasks(git.appName);
  const goneTasksFixture = fixture(goneTasks.exchange, TASK_KEEP, "deleted");
  const deleted = await listServices();
  const deletedFixture = fixture(deleted.exchange, ["$[].ID", "$[].Name"], "after-delete");
  ok(await deleteApp(docker.applicationId));

  const names = (entries: ReadonlyArray<{ name: string }>) =>
    entries
      .map((entry) => entry.name)
      .toSorted()
      .map(code)
      .join(", ") || "none";
  rows.push({
    id: "A1",
    claim:
      "After a Git build has tagged `<appName>:latest`, `docker.getConfig` with the service's full id, and with the short id `swarm.getNodeApps` prints, returns the service.",
    verdict:
      byId.kind === "service" && byId.id === serviceId && byPrefix?.id === serviceId
        ? "confirmed"
        : byId.kind === "service"
          ? "partly"
          : "refuted",
    evidence: `The app name read ${code(byName.kind)} (${fx(byNameFixture)}). The running task read ${code(task.kind)} with \`ServiceID\` set (${fx(taskFixture)}); that id read ${code(byId.kind)} with \`ID\` equal to it: ${byId.id === serviceId}, \`Spec.Name\` equal to the app name: ${byId.name === git.appName} (${fx(byIdFixture)}). \`swarm.getNodeApps\` listed the service under an id of ${listed?.id.length ?? 0} characters, a prefix of the full id: ${listed !== undefined && serviceId.startsWith(listed.id)}; that short id read ${code(byPrefix?.kind)} with the full \`ID\`: ${byPrefix?.id === serviceId} (${byPrefixFixture}).`,
  });
  rows.push({
    id: "A2",
    claim:
      "`swarm.getNodeApps` returns one object per service with `ID` and `Name`, and is not empty on a running Dokploy host.",
    verdict:
      before.entries.length > 0 && listed !== undefined
        ? "confirmed"
        : listed !== undefined
          ? "partly"
          : "refuted",
    evidence: `Before the first deploy it listed ${before.entries.length} service(s): ${names(before.entries)} (${fx(beforeFixture)}). After the deploys: ${names(after.entries)} (${fx(afterFixture)}). After \`application.delete\`: ${names(deleted.entries)}; the deleted app listed: ${deleted.entries.some((entry) => entry.name === git.appName)} (${fx(deletedFixture)}). From source: the listing is \`docker service ls\` without \`--no-trunc\`, drops every name starting \`dokploy-\`, and answers \`[]\` on any error, so a list without a name proves nothing when it is empty, and nothing at all for a \`dokploy-\` name.`,
  });
  rows.push({
    id: "Owner",
    claim: `Dokploy puts the application id on its service as the container label \`${OWNER_LABEL}\`.`,
    verdict:
      dockerService.owner === docker.applicationId && byId.owner === git.applicationId
        ? "confirmed"
        : "refuted",
    evidence: `The Docker source's service, read by name, carries it equal to its application id: ${dockerService.owner === docker.applicationId} (${fx(dockerFixture)}). The Git source's, read by id: ${byId.owner === git.applicationId} (${fx(byIdFixture)}).`,
  });
  notes.push(
    {
      topic: "Before the first deploy",
      evidence: `\`docker.getConfig\` with the app name read ${code(byNameBefore.kind)} (${fx(byNameBeforeFixture)}), and \`docker.getServiceContainersByAppName\` listed ${tasksBefore.tasks.length} task(s) (${fx(tasksBeforeFixture)}).`,
    },
    {
      topic: "Tasks of a Git build",
      evidence: `${describeTasks(tasks)} (${fx(tasksFixture)}).`,
    },
    {
      topic: "`swarm.getNodes`",
      evidence: `${nodeCount} node(s) (${fx(nodesFixture)}). From source: \`docker node ls\`; any stderr answers nothing and an exception answers nothing either, so an unreadable inventory is an empty body, never a list.`,
    },
    {
      topic: "Scaled to zero",
      evidence: `After \`application.stop\` the service id read ${code(stopped.kind)} with replicas ${code(stopped.replicas)} (${fx(stoppedFixture)}); the tasks: ${describeTasks(stoppedTasks.tasks)} (${fx(stoppedTasksFixture)}).`,
    },
    {
      topic: "Deleted",
      evidence: `After \`application.delete\` the full id read ${code(gone.kind)} (${fx(goneFixture)}) and the short id ${code(goneByPrefix?.kind)}; the tasks: ${describeTasks(goneTasks.tasks)} (${fx(goneTasksFixture)}).`,
    },
    {
      topic: "Patches",
      evidence: `\`patch.byEntityId\` answered ${JSON.stringify(noPatches.body)} for an application without patches (${fx(noPatchesFixture)}); after \`patch.create\` it listed the patch with \`enabled\` ${code(field(enabled.body, 0, "enabled"))} (${fx(enabledFixture)}), and after \`patch.toggleEnabled\` ${code(field(disabled.body, 0, "enabled"))} (${fx(disabledFixture)}). The patch content is a canary and is not kept.`,
    },
    {
      topic: "`application.one` of a built Git app",
      evidence: `Recorded with the Git, build, registry, build server, Swarm and mount fields (${fx(oneFixture)}).`,
    },
  );
};

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

const writeResults = (projects: number): void => {
  const lines = [
    SERVICE_HEADING,
    "",
    `Written by \`probes/service-identity.ts\` (\`mise exec -- pnpm probes:service\`) on ${new Date().toISOString().slice(0, 10)} against Dokploy ${record.dokployVersion}. It deploys \`${WHOAMI}\` and builds ${code(GIT_URL)} into applications named \`${PREFIX}*\`. Fixtures are under \`probes/fixtures/service/\`.`,
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...rows.map(
      (row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`,
    ),
    "",
    "| Topic | Evidence |",
    "|---|---|",
    ...notes.map((note) => `| ${cell(note.topic)} | ${cell(note.evidence)} |`),
    "",
    `After the run \`project.all\` listed ${projects} project(s) starting \`${PREFIX}\`.`,
    "",
  ];
  const text = joinResults({ ...readResults(), service: lines.join("\n") });
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
};

const main = async (): Promise<number> => {
  rmSync(DIR, { recursive: true, force: true });
  await sweep();
  let failure: unknown;
  try {
    const project = ok(
      await call("POST", "project.create", { name: `${PREFIX}project`, description: "probe" }),
    );
    await probe(stringField(project.body, "environment", "environmentId"));
  } catch (error) {
    failure = error;
  }
  await sweep();
  const left = asArray((await call("GET", "project.all")).body).filter((project) =>
    String(field(project, "name")).startsWith(PREFIX),
  ).length;
  if (failure === undefined) writeResults(left);
  if (left > 0) failure ??= new Error("the instance still has this probe's projects.");
  if (failure !== undefined) {
    console.error(
      `service probes: ${failure instanceof Error ? failure.message : JSON.stringify(failure)}`,
    );
    return 1;
  }
  for (const row of rows) console.log(`service probes: ${row.id} ${row.verdict}`);
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `service probes: secret scan of ${scan.files} files: ${scan.withSecret === 0 ? "no secret" : `secrets in ${scan.withSecret}`}, ${scan.withCanary === 0 ? "no canary" : `canaries in ${scan.withCanary}`}.`,
  );
  return scan.withSecret + scan.withCanary > 0 ? 1 : 0;
};

process.exitCode = await main();
