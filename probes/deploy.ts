/**
 * Probe how deploys, deployment rows, Swarm tasks and domains behave on the
 * disposable test instance, and write fixtures under
 * `probes/fixtures/deploy/` and the deploy section of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:deploy`. It refuses to run unless
 * test/guard.ts accepts DOKPLOY_URL and DOKPLOY_API_KEY. Unlike
 * probes/run.ts it deploys: public images into applications named
 * `alchemy-test-*`, reached through Traefik with made-up `.invalid` hosts
 * and on the published test ports 30080 and 30081, which the tunnel
 * forwards. It removes everything it made, including leftovers from a run
 * that crashed.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { assertTestTarget } from "../test/guard.ts";
import {
  DEPLOY_HEADING,
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  PROBES_DIR,
  RESULTS_PATH,
  asArray,
  field,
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

interface Observation {
  readonly topic: string;
  readonly evidence: string;
}

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-";
const DIR = join(FIXTURES_DIR, "deploy");
const POLL_MS = 200;
const TRAEFIK_HOST = "127.0.0.1";
const TRAEFIK_PORT = Number(process.env.DOKPLOY_TRAEFIK_TUNNEL_PORT ?? "13080");
/** Published test ports; the tunnel forwards each under the same number. */
const PORT_A = 30080;
const PORT_B = 30081;

const WHOAMI_OLD = "traefik/whoami:v1.10";
const WHOAMI_NEW = "traefik/whoami:v1.11";
const MISSING_IMAGE = "traefik/whoami:no-such-tag";
const EXIT_IMAGE = "busybox:1.37";
const TERMINAL = new Set(["done", "error", "cancelled"]);

const url = process.env.DOKPLOY_URL;
const apiKey = process.env.DOKPLOY_API_KEY;
const record = await assertTestTarget({ url, apiKey });
const client = makeClient(record.origin, apiKey ?? "");
const call = (method: Method, operation: string, input?: Record<string, unknown>) =>
  client.call(method, operation, input);

/** Fail the run when a step the later probes depend on did not succeed. */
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

const rows: Array<Row> = [];
const timings: Array<Observation> = [];
const signals: Array<Observation> = [];

const fx = (name: string): string => `\`${name}\``;
const code = (value: unknown): string =>
  `\`${typeof value === "string" ? value : JSON.stringify(value)}\``;
const seconds = (ms: number | undefined): string =>
  ms === undefined ? "never" : `${(ms / 1000).toFixed(1)} s`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const suffix = (): string => randomBytes(4).toString("hex");
/** What a mutation answered: an empty body, a row, or the value itself. */
const describeBody = (exchange: Exchange): string => {
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (typeof exchange.body === "object" && exchange.body !== null) {
    return `${exchange.status} with the ${Array.isArray(exchange.body) ? "rows" : "row"}`;
  }
  return `${exchange.status} with ${code(exchange.body)}`;
};
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);

// ---------------------------------------------------------------------------
// Reading deployment rows, tasks and Traefik.

const DEPLOYMENT_KEEP = [
  "$[].deploymentId",
  "$[].title",
  "$[].description",
  "$[].status",
  "$[].createdAt",
  "$[].startedAt",
  "$[].finishedAt",
  "$[].errorMessage",
] as const;

// No `containerId` and no `node`: the node is the server's host name.
const TASK_KEEP = [
  "$[].containerId",
  "$[].name",
  "$[].state",
  "$[].currentState",
  "$[].error",
] as const;

const APPLICATION_KEEP = [
  "$.applicationStatus",
  "$.sourceType",
  "$.dockerImage",
  "$.command",
] as const;

const DOMAIN_KEEP = [
  "$.host",
  "$.https",
  "$.certificateType",
  "$.port",
  "$.path",
  "$.domainType",
  "$.enabled",
] as const;

const QUEUE_KEEP = [
  "$[].id",
  "$[].state",
  "$[].data.applicationId",
  "$[].data.titleLog",
  "$[].data.type",
] as const;

interface DeploymentRow {
  readonly deploymentId: string;
  readonly title: unknown;
  readonly description: unknown;
  readonly status: string;
  readonly createdAt: unknown;
  readonly startedAt: unknown;
  readonly finishedAt: unknown;
  readonly errorMessage: unknown;
}

const toRow = (value: unknown): DeploymentRow | undefined => {
  const deploymentId = field(value, "deploymentId");
  if (typeof deploymentId !== "string") return undefined;
  return {
    deploymentId,
    title: field(value, "title"),
    description: field(value, "description"),
    status: String(field(value, "status")),
    createdAt: field(value, "createdAt"),
    startedAt: field(value, "startedAt"),
    finishedAt: field(value, "finishedAt"),
    errorMessage: field(value, "errorMessage"),
  };
};

/** `deployment.all` lists the newest row first. */
const listRows = async (
  applicationId: string,
): Promise<{ exchange: Exchange; rows: ReadonlyArray<DeploymentRow> }> => {
  const exchange = ok(await call("GET", "deployment.all", { applicationId }));
  const list = asArray(exchange.body)
    .map(toRow)
    .filter((row) => row !== undefined);
  return { exchange, rows: list };
};

const rowIds = async (applicationId: string): Promise<Set<string>> =>
  new Set((await listRows(applicationId)).rows.map((row) => row.deploymentId));

/** Milliseconds between two ISO timestamps written by the server. */
const between = (from: unknown, to: unknown): number | undefined =>
  typeof from === "string" && typeof to === "string"
    ? Date.parse(to) - Date.parse(from)
    : undefined;

interface Watch {
  /** New rows, oldest first, as last read. */
  readonly rows: ReadonlyArray<DeploymentRow>;
  /** Milliseconds after `since` at which each row was first listed. */
  readonly firstSeen: ReadonlyMap<string, number>;
  /** Milliseconds after `since` at which each row was first listed in a final state. */
  readonly finishedSeen: ReadonlyMap<string, number>;
  /** The statuses each row was listed with, in order. */
  readonly statuses: ReadonlyMap<string, ReadonlyArray<string>>;
  /** `applicationStatus` from `application.one`, each time it changed. */
  readonly appStatuses: ReadonlyArray<{ readonly ms: number; readonly status: string }>;
  readonly fixtures: ReadonlyArray<string>;
}

/**
 * Poll `deployment.all` and `application.one` until `expected` rows not in
 * `known` are listed and all of them are in a final state.
 */
const watchRows = async (input: {
  readonly applicationId: string;
  readonly known: ReadonlySet<string>;
  readonly expected: number;
  readonly since: number;
  readonly label: string;
  readonly timeoutMs?: number;
}): Promise<Watch> => {
  const firstSeen = new Map<string, number>();
  const finishedSeen = new Map<string, number>();
  const statuses = new Map<string, Array<string>>();
  const appStatuses: Array<{ ms: number; status: string }> = [];
  const fixtures: Array<string> = [];
  const deadline = Date.now() + (input.timeoutMs ?? 180_000);
  for (;;) {
    const list = await listRows(input.applicationId);
    const app = ok(await call("GET", "application.one", { applicationId: input.applicationId }));
    const ms = Date.now() - input.since;
    const appStatus = String(field(app.body, "applicationStatus"));
    if (appStatuses.at(-1)?.status !== appStatus) appStatuses.push({ ms, status: appStatus });
    const fresh = list.rows.filter((row) => !input.known.has(row.deploymentId)).toReversed();
    for (const row of fresh) {
      if (!firstSeen.has(row.deploymentId)) firstSeen.set(row.deploymentId, ms);
      const sequence = statuses.get(row.deploymentId) ?? [];
      if (sequence.at(-1) !== row.status) sequence.push(row.status);
      statuses.set(row.deploymentId, sequence);
      if (TERMINAL.has(row.status) && !finishedSeen.has(row.deploymentId)) {
        finishedSeen.set(row.deploymentId, ms);
      }
    }
    if (fresh.length > 0 && fixtures.length === 0) {
      fixtures.push(fixture(list.exchange, DEPLOYMENT_KEEP, `${input.label}-first-sighting`));
    }
    const finished =
      fresh.length >= input.expected && fresh.every((row) => TERMINAL.has(row.status));
    if (finished) {
      fixtures.push(fixture(list.exchange, DEPLOYMENT_KEEP, `${input.label}-finished`));
      return { rows: fresh, firstSeen, finishedSeen, statuses, appStatuses, fixtures };
    }
    if (Date.now() > deadline) {
      throw new Error(`the ${input.label} deployment rows did not finish in time.`);
    }
    await sleep(POLL_MS);
  }
};

/** Poll until a row not in `known` is listed; return when, in ms after `since`. */
const waitForNewRow = async (
  applicationId: string,
  known: ReadonlySet<string>,
  since: number,
): Promise<{ row: DeploymentRow; ms: number }> => {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const fresh = (await listRows(applicationId)).rows.find((row) => !known.has(row.deploymentId));
    if (fresh !== undefined) return { row: fresh, ms: Date.now() - since };
    await sleep(POLL_MS);
  }
  throw new Error("no deployment row appeared within 120 s.");
};

interface Task {
  /** The Swarm task id; the field is named `containerId`. */
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly currentState: string;
  readonly error: string;
}

const readTasks = async (
  appName: string,
): Promise<{ exchange: Exchange; tasks: ReadonlyArray<Task> }> => {
  const exchange = ok(await call("GET", "docker.getServiceContainersByAppName", { appName }));
  const tasks = asArray(exchange.body).map((task) => ({
    id: String(field(task, "containerId")),
    name: String(field(task, "name")),
    state: String(field(task, "state")),
    currentState: String(field(task, "currentState")),
    // An empty error comes back as `""`, or as `Error:` on the last task listed.
    error: String(field(task, "error")).replace(/^Error:$/, ""),
  }));
  return { exchange, tasks };
};

const TASK_INSPECT_KEEP = [
  "$.CreatedAt",
  "$.DesiredState",
  "$.Status.State",
  "$.Status.Err",
  "$.Spec.ContainerSpec.Image",
  "$.Spec.ForceUpdate",
] as const;

/**
 * `docker.getConfig` runs `docker inspect` on any id, so it also reads a
 * Swarm task: the image it runs and the `ForceUpdate` counter Dokploy bumps on
 * every deploy.
 */
const inspectTask = async (
  task: Task | undefined,
  variant: string,
): Promise<{ image: unknown; forceUpdate: unknown; fixture: string }> => {
  if (task === undefined) {
    return { image: undefined, forceUpdate: undefined, fixture: "(no task)" };
  }
  const exchange = ok(await call("GET", "docker.getConfig", { containerId: task.id }));
  return {
    image: field(exchange.body, "Spec", "ContainerSpec", "Image"),
    forceUpdate: field(exchange.body, "Spec", "ForceUpdate"),
    fixture: fixture(exchange, TASK_INSPECT_KEEP, variant),
  };
};

/** `currentState` reads like `Running 3 seconds ago`; keep the word. */
const stateWord = (task: Task): string => task.currentState.split(" ")[0] ?? "";

/** How long ago `currentState` says the task entered its state, when Docker words it in seconds or minutes. */
const taskAge = (task: Task): number | undefined => {
  const text = task.currentState;
  const amount = /(\d+) (second|minute)s? ago/.exec(text);
  if (amount !== null) return Number(amount[1]) * (amount[2] === "minute" ? 60_000 : 1_000);
  if (text.includes("About a minute ago")) return 60_000;
  return undefined;
};

const isRunning = (task: Task): boolean =>
  task.state === "running" && stateWord(task) === "Running";

/** Poll the Swarm tasks until one task the service wants running is running. */
const waitForRunningTask = async (
  appName: string,
  since: number,
  timeoutMs = 90_000,
): Promise<{
  ms: number | undefined;
  exchange: Exchange;
  task: Task | undefined;
  seen: ReadonlyArray<string>;
}> => {
  const seen: Array<string> = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { exchange, tasks } = await readTasks(appName);
    const wanted = tasks.find((task) => task.state === "running");
    const word = wanted === undefined ? "(no task)" : stateWord(wanted);
    if (seen.at(-1) !== word) seen.push(word);
    if (wanted !== undefined && isRunning(wanted)) {
      return { ms: Date.now() - since, exchange, task: wanted, seen };
    }
    if (Date.now() > deadline) return { ms: undefined, exchange, task: undefined, seen };
    await sleep(POLL_MS);
  }
};

interface Answer {
  readonly status: number;
  /** The `Name:` line whoami prints, when it answered. */
  readonly name: string | undefined;
}

/**
 * GET / on a local port, with the given `Host` header when there is one.
 * `fetch` does not let a caller set `Host`.
 */
const localGet = (port: number, host?: string): Promise<Answer> =>
  new Promise((resolve) => {
    const req = request(
      // A new connection each time, so no answer comes over a connection opened before a deploy.
      {
        host: TRAEFIK_HOST,
        port,
        path: "/",
        headers: host === undefined ? {} : { host },
        agent: false,
        timeout: 5_000,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          const line = body.split("\n").find((item) => item.startsWith("Name: "));
          resolve({ status: response.statusCode ?? 0, name: line?.slice("Name: ".length).trim() });
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: -1, name: undefined }));
    req.end();
  });

/** GET / through Traefik with the given `Host` header. */
const traefikGet = (host: string): Promise<Answer> => localGet(TRAEFIK_PORT, host);

const describeAnswer = (answer: Answer): string =>
  answer.status === 200 ? `200 ${answer.name ?? "(no name)"}` : String(answer.status);

/** Poll Traefik until `done` holds; return when, and every distinct answer on the way. */
const waitForHost = async (
  host: string,
  done: (answer: Answer) => boolean,
  since: number,
  timeoutMs = 60_000,
): Promise<{ ms: number | undefined; seen: ReadonlyArray<string> }> => {
  const seen: Array<string> = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await traefikGet(host);
    const text = describeAnswer(answer);
    if (seen.at(-1) !== text) seen.push(text);
    if (done(answer)) return { ms: Date.now() - since, seen };
    if (Date.now() > deadline) return { ms: undefined, seen };
    await sleep(100);
  }
};

/** Keep asking Traefik in the background and note every change of answer. */
const sampleHost = (host: string, since: number) => {
  const changes: Array<{ ms: number; answer: string }> = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const answer = describeAnswer(await traefikGet(host));
      if (changes.at(-1)?.answer !== answer) changes.push({ ms: Date.now() - since, answer });
      await sleep(100);
    }
  })();
  return {
    changes,
    stop: async (): Promise<void> => {
      running = false;
      await loop;
    },
  };
};

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;

/** Log lines worth quoting, with any IP address other than loopback left out. */
const readLog = async (
  deploymentId: string,
): Promise<{ exchange: Exchange; pulled: string | undefined; failures: ReadonlyArray<string> }> => {
  const exchange = ok(await call("GET", "deployment.readLogs", { deploymentId }));
  const lines = (typeof exchange.body === "string" ? exchange.body : "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => [...line.matchAll(IPV4)].every((match) => match[0] === "127.0.0.1"));
  const pulled = lines.find((line) => line.startsWith("Pulling "))?.slice("Pulling ".length);
  const failures = lines.filter((line) => /❌|error|not found|manifest unknown/i.test(line));
  return { exchange, pulled, failures: failures.slice(0, 4) };
};

// ---------------------------------------------------------------------------
// Set-up and clean-up.

interface App {
  readonly applicationId: string;
  readonly appName: string;
}

/** Swarm service names of every application this run created, checked after clean-up. */
const createdAppNames: Array<string> = [];

const createApp = async (
  environmentId: string,
  name: string,
  dockerImage: string,
  settings: Record<string, unknown>,
): Promise<App> => {
  const created = ok(
    await call("POST", "application.create", {
      name,
      appName: name,
      environmentId,
      description: "deploy probe",
    }),
  );
  const app = {
    applicationId: stringField(created.body, "applicationId"),
    appName: stringField(created.body, "appName"),
  };
  createdAppNames.push(app.appName);
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId: app.applicationId,
      dockerImage,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  if (Object.keys(settings).length > 0) {
    ok(await call("POST", "application.update", { applicationId: app.applicationId, ...settings }));
  }
  return app;
};

/** Drop waiting jobs, let a running one finish, then delete the application. */
const deleteApp = async (applicationId: string): Promise<Exchange> => {
  await call("POST", "application.cleanQueues", { applicationId });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const list = await call("GET", "deployment.all", { applicationId });
    if (!asArray(list.body).some((row) => field(row, "status") === "running")) break;
    await sleep(1_000);
  }
  return call("POST", "application.delete", { applicationId });
};

// Leftovers from a crashed run: every project and tag whose name starts with `alchemy-test-`.
const sweep = async (): Promise<{ projects: number; applications: number; tags: number }> => {
  let projects = 0;
  let applications = 0;
  let tags = 0;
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
        if (typeof applicationId === "string") {
          await deleteApp(applicationId);
          applications++;
        }
      }
    }
    await call("POST", "project.remove", { projectId });
    projects++;
  }
  for (const tag of asArray((await call("GET", "tag.all")).body)) {
    const name = field(tag, "name");
    const tagId = field(tag, "tagId");
    if (typeof name === "string" && name.startsWith(PREFIX) && typeof tagId === "string") {
      await call("POST", "tag.remove", { tagId });
      tags++;
    }
  }
  return { projects, applications, tags };
};

// ---------------------------------------------------------------------------
// Probe 5: the deployment row a deploy creates.

const probe5 = async (app: App): Promise<void> => {
  const { applicationId, appName } = app;
  const before = await listRows(applicationId);
  const beforeFixture = fixture(before.exchange, DEPLOYMENT_KEEP, "before-deploy");

  const title = `${PREFIX}deploy-${suffix()}`;
  const description = `${PREFIX}description-${suffix()}`;
  const sent = Date.now();
  const deploy = ok(
    await call("POST", "application.deploy", { applicationId, title, description }),
  );
  const deployFixture = fixture(deploy, ["$"]);
  const answered = Date.now() - sent;
  const watch = await watchRows({
    applicationId,
    known: new Set(),
    expected: 1,
    since: sent,
    label: "deploy",
  });
  const row = watch.rows[0];
  if (row === undefined) throw new Error("the deploy created no row.");
  const running = await waitForRunningTask(appName, sent);
  const tasksFixture = fixture(running.exchange, TASK_KEEP, "healthy");
  const healthyTask = await inspectTask(running.task, "healthy");

  const kept = row.title === title && row.description === description;
  const seen = watch.firstSeen.get(row.deploymentId);
  const finished = watch.finishedSeen.get(row.deploymentId);

  const redeployTitle = `${PREFIX}redeploy-${suffix()}`;
  const known = await rowIds(applicationId);
  const redeploySent = Date.now();
  const redeploy = ok(
    await call("POST", "application.redeploy", { applicationId, title: redeployTitle }),
  );
  const redeployFixture = fixture(redeploy, ["$"]);
  const redeployWatch = await watchRows({
    applicationId,
    known,
    expected: 1,
    since: redeploySent,
    label: "redeploy",
  });
  const redeployRow = redeployWatch.rows[0];
  await waitForRunningTask(appName, redeploySent);

  const beforeStop = await rowIds(applicationId);
  const stop = ok(await call("POST", "application.stop", { applicationId }));
  const stopFixture = fixture(stop, APPLICATION_KEEP);
  const stopped = ok(await call("GET", "application.one", { applicationId }));
  const stoppedFixture = fixture(stopped, APPLICATION_KEEP, "after-stop");
  const startSent = Date.now();
  const start = ok(await call("POST", "application.start", { applicationId }));
  const startFixture = fixture(start, APPLICATION_KEEP);
  const started = ok(await call("GET", "application.one", { applicationId }));
  const startedFixture = fixture(started, APPLICATION_KEEP, "after-start");
  const startRunning = await waitForRunningTask(appName, startSent);
  await sleep(2_000);
  const afterStart = await listRows(applicationId);
  const afterStartFixture = fixture(afterStart.exchange, DEPLOYMENT_KEEP, "after-start");
  const startRows = afterStart.rows.filter((item) => !beforeStop.has(item.deploymentId)).length;

  rows.push({
    id: "5",
    claim:
      "The `title` and `description` sent with a Docker-source `application.deploy` are on the deployment row it creates, so the provider can recognize its own row.",
    verdict: kept ? "confirmed" : "refuted",
    evidence:
      `Before the deploy \`deployment.all\` listed ${before.rows.length} row(s) (${fx(beforeFixture)}). \`application.deploy\` answered ${deploy.status} with ${deploy.bodyBytes} bytes, so no deployment id (${fx(deployFixture)}). One new row appeared with title ${code(row.title)} and description ${code(row.description)}, ${kept ? "exactly as sent" : `where ${code(title)} and ${code(description)} were sent`} (${watch.fixtures.map(fx).join(", ")}). ` +
      `It was listed with status ${watch.statuses.get(row.deploymentId)?.map(code).join(" then ")}; \`application.one\` showed \`applicationStatus\` ${watch.appStatuses.map((item) => code(item.status)).join(" then ")}. ` +
      `\`application.redeploy\` with a title answered ${describeBody(redeploy)} (${fx(redeployFixture)}) and created one row titled ${code(redeployRow?.title)} with status ${redeployWatch.statuses
        .get(redeployRow?.deploymentId ?? "")
        ?.map(code)
        .join(" then ")} (${redeployWatch.fixtures.map(fx).join(", ")}). ` +
      `\`application.stop\` set \`applicationStatus\` to ${code(field(stopped.body, "applicationStatus"))} and \`application.start\` set it to ${code(field(started.body, "applicationStatus"))}; together they created ${startRows} row(s) (${fx(stopFixture)}, ${fx(stoppedFixture)}, ${fx(startFixture)}, ${fx(startedFixture)}, ${fx(afterStartFixture)}).`,
  });

  timings.push(
    {
      topic: "`application.deploy` answer",
      evidence: `${seconds(answered)} after the request was sent.`,
    },
    {
      topic: "Deploy row first listed",
      evidence: `${seconds(seen)} after the deploy was sent (polling every ${POLL_MS} ms), already with status ${code(watch.statuses.get(row.deploymentId)?.[0])} and \`startedAt\` equal to \`createdAt\`: ${String(row.startedAt === row.createdAt)}.`,
    },
    {
      topic: "Deploy row final",
      evidence: `Listed as ${code(row.status)} ${seconds(finished)} after the deploy was sent. Server time from \`startedAt\` to \`finishedAt\`: ${seconds(between(row.startedAt, row.finishedAt))}.`,
    },
    {
      topic: "Swarm task running after a deploy",
      evidence: `The task the service wants running was \`Running\` ${seconds(running.ms)} after the deploy was sent, so ${seconds(running.ms === undefined || finished === undefined ? undefined : running.ms - finished)} after the row was listed as final. Its \`currentState\` went ${running.seen.map(code).join(", ")} (${fx(tasksFixture)}).`,
    },
    {
      topic: "Redeploy row",
      evidence: `First listed ${seconds(redeployWatch.firstSeen.get(redeployRow?.deploymentId ?? ""))} and final ${seconds(redeployWatch.finishedSeen.get(redeployRow?.deploymentId ?? ""))} after \`application.redeploy\` was sent; server time ${seconds(between(redeployRow?.startedAt, redeployRow?.finishedAt))}.`,
    },
    {
      topic: "`application.start`",
      evidence: `The task was \`Running\` ${seconds(startRunning.ms)} after \`application.start\` was sent.`,
    },
  );

  signals.push({
    topic: "Which version a task runs",
    evidence: `\`docker.getServiceContainersByAppName\` names the task id \`containerId\`, and \`docker.getConfig\` with that id returns the Swarm task. For the running task after the deploy it gave \`Spec.ContainerSpec.Image\` ${code(healthyTask.image)} and \`Spec.ForceUpdate\` ${code(healthyTask.forceUpdate)} (${fx(healthyTask.fixture)}). From source: every Dokploy deploy sets the service's \`ForceUpdate\` to one more than before, and its 3 s check looks for tasks with the new value.`,
  });
  signals.push({
    topic: "`done` comes before the task runs",
    evidence: `The deploy row was listed as \`done\`, and \`applicationStatus\` was \`done\`, while the new task was still ${running.seen
      .filter((word) => word !== "Running")
      .map(code)
      .join(
        " or ",
      )}; it reached \`Running\` ${seconds(running.ms === undefined || finished === undefined ? undefined : running.ms - finished)} later (${fx(tasksFixture)}). From source: \`mechanizeDockerContainer\` updates the service, then waits at most 3 s for the new tasks to leave \`new\`, \`allocated\` and \`pending\`, and only throws when a task is \`pending\` with an error.`,
  });
};

// ---------------------------------------------------------------------------
// Probe 6: domains are served without a deploy.

const probe6 = async (app: App): Promise<void> => {
  const { applicationId } = app;
  const rowsBefore = (await listRows(applicationId)).rows.length;
  const host = `${PREFIX}${suffix()}.invalid`;
  const beforeAnswer = await traefikGet(host);

  const created = Date.now();
  const domain = ok(
    await call("POST", "domain.create", {
      host,
      applicationId,
      port: 80,
      path: "/",
      https: false,
      certificateType: "none",
      domainType: "application",
    }),
  );
  const createFixture = fixture(domain, DOMAIN_KEEP);
  const domainId = stringField(domain.body, "domainId");
  const served = await waitForHost(host, (answer) => answer.status === 200, created);

  const newHost = `${PREFIX}${suffix()}.invalid`;
  const updated = Date.now();
  const update = ok(
    await call("POST", "domain.update", {
      domainId,
      host: newHost,
      port: 80,
      path: "/",
      https: false,
      certificateType: "none",
    }),
  );
  const updateFixture = fixture(update, ["$"]);
  const oneAfterUpdate = ok(await call("GET", "domain.one", { domainId }));
  const oneFixture = fixture(oneAfterUpdate, DOMAIN_KEEP, "after-update");
  const newServed = await waitForHost(newHost, (answer) => answer.status === 200, updated);
  const oldGone = await waitForHost(host, (answer) => answer.status === 404, updated);

  const deleted = Date.now();
  const remove = ok(await call("POST", "domain.delete", { domainId }));
  const deleteFixture = fixture(remove, DOMAIN_KEEP);
  const newGone = await waitForHost(newHost, (answer) => answer.status === 404, deleted);
  const rowsAfter = (await listRows(applicationId)).rows.length;

  const noDeploy = rowsAfter === rowsBefore;
  const allWorked =
    served.ms !== undefined &&
    newServed.ms !== undefined &&
    oldGone.ms !== undefined &&
    newGone.ms !== undefined;
  rows.push({
    id: "6",
    claim:
      "A domain on a running application is served by Traefik as soon as `domain.create` returns, and `domain.update` and `domain.delete` take effect the same way, with no deploy.",
    verdict: allWorked && noDeploy ? "confirmed" : served.ms !== undefined ? "partly" : "refuted",
    evidence:
      `Before \`domain.create\`, Traefik answered ${describeAnswer(beforeAnswer)} for the made-up host. After it (with \`https\` false and \`certificateType\` \`none\`, ${fx(createFixture)}) the host answered ${served.seen.join(", then ")}. ` +
      `\`domain.update\` to a new host answered ${describeBody(update)} (${fx(updateFixture)}, ${fx(oneFixture)}); the new host answered ${newServed.seen.join(", then ")}, and the old host ${oldGone.seen.join(", then ")}. ` +
      `\`domain.delete\` answered with the deleted row (${fx(deleteFixture)}); the host then answered ${newGone.seen.join(", then ")}. ` +
      `The application had ${rowsBefore} deployment row(s) before and ${rowsAfter} after, so ${noDeploy ? "no deploy ran" : "a deploy ran"}.`,
  });
  timings.push(
    {
      topic: "Domain served after `domain.create`",
      evidence: `First 200 ${seconds(served.ms)} after the request was sent (Traefik polled every 100 ms).`,
    },
    {
      topic: "Host change after `domain.update`",
      evidence: `New host 200 after ${seconds(newServed.ms)}, old host 404 after ${seconds(oldGone.ms)}.`,
    },
    {
      topic: "Host gone after `domain.delete`",
      evidence: `404 after ${seconds(newGone.ms)}.`,
    },
  );
};

// ---------------------------------------------------------------------------
// Probe 18: what a queued job deploys, and two deploys back to back.

/** Returns the host of the domain it leaves on the application. */
const probe18 = async (app: App): Promise<string> => {
  const { applicationId, appName } = app;
  // The service runs `alchemy-test-a` from probe 5. Job 1 is to deploy `-b`
  // on the old image; once job 1 has started and job 2 is queued, the
  // application is switched to `-c` on the new image.
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage: WHOAMI_OLD,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  ok(
    await call("POST", "application.update", { applicationId, env: "WHOAMI_NAME=alchemy-test-b" }),
  );
  const host = `${PREFIX}${suffix()}.invalid`;
  ok(
    await call("POST", "domain.create", {
      host,
      applicationId,
      port: 80,
      path: "/",
      https: false,
      certificateType: "none",
      domainType: "application",
    }),
  );
  await waitForHost(host, (answer) => answer.status === 200, Date.now());

  const known = await rowIds(applicationId);
  const sent = Date.now();
  const sampler = sampleHost(host, sent);
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}first` }));
  const first = await waitForNewRow(applicationId, known, sent);
  const secondSent = Date.now() - sent;
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}second` }));
  const queue = ok(await call("GET", "deployment.queueList"));
  const queueFixture = fixture(queue, QUEUE_KEEP, "second-waiting");
  const queueStates = asArray(queue.body)
    .filter((job) => field(job, "data", "applicationId") === applicationId)
    .map((job) => `${String(field(job, "data", "titleLog"))}: ${String(field(job, "state"))}`);
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage: WHOAMI_NEW,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  ok(
    await call("POST", "application.update", { applicationId, env: "WHOAMI_NAME=alchemy-test-c" }),
  );
  const changed = Date.now() - sent;
  const watch = await watchRows({
    applicationId,
    known,
    expected: 2,
    since: sent,
    label: "queued",
  });
  await waitForHost(host, (answer) => answer.name === "alchemy-test-c", sent, 60_000);
  await sampler.stop();

  const [one, two] = watch.rows;
  if (one === undefined || two === undefined)
    throw new Error("the two deploys did not create two rows.");
  const firstLog = await readLog(one.deploymentId);
  const logFixture = fixture(firstLog.exchange, []);
  const secondLog = await readLog(two.deploymentId);
  const twoSeen = watch.firstSeen.get(two.deploymentId);
  // The watch starts after the change, so a first sighting as `running` means job 1 was still running.
  const firstStillRunning = watch.statuses.get(one.deploymentId)?.[0] === "running";
  const servedNames = sampler.changes.map((item) => `${item.answer} at ${seconds(item.ms)}`);
  const readAtStart = firstLog.pulled === WHOAMI_OLD && secondLog.pulled === WHOAMI_NEW;
  const finalName = sampler.changes.at(-1)?.answer;
  const sawB = sampler.changes.some((item) => item.answer === "200 alchemy-test-b");
  const cServed = sampler.changes.find((item) => item.answer === "200 alchemy-test-c")?.ms;
  const twoFinished = watch.finishedSeen.get(two.deploymentId);

  // Two deploys sent back to back, with no change in between.
  const knownBefore = await rowIds(applicationId);
  const pairSent = Date.now();
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}third` }));
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}fourth` }));
  const pairQueue = ok(await call("GET", "deployment.queueList"));
  const pairQueueFixture = fixture(pairQueue, QUEUE_KEEP, "back-to-back");
  const pairStates = asArray(pairQueue.body)
    .filter((job) => field(job, "data", "applicationId") === applicationId)
    .map((job) => `${String(field(job, "data", "titleLog"))}: ${String(field(job, "state"))}`);
  const pair = await watchRows({
    applicationId,
    known: knownBefore,
    expected: 2,
    since: pairSent,
    label: "back-to-back",
  });
  await waitForRunningTask(appName, pairSent);
  const [third, fourth] = pair.rows;
  const serialized =
    third !== undefined &&
    fourth !== undefined &&
    (between(third.finishedAt, fourth.startedAt) ?? -1) >= 0;

  rows.push({
    id: "18",
    claim:
      "A deploy job reads the application's config when the job starts, not when `application.deploy` is called; a second deploy waits for the first.",
    verdict:
      readAtStart && finalName === "200 alchemy-test-c" && serialized
        ? "confirmed"
        : readAtStart
          ? "partly"
          : "refuted",
    evidence:
      `Job 1 (\`${PREFIX}first\`) was listed as ${code(first.row.status)} ${seconds(first.ms)} after it was sent. Deploy 2 (\`${PREFIX}second\`) was sent at ${seconds(secondSent)}, and \`deployment.queueList\` then showed ${queueStates.map(code).join(", ")} (${fx(queueFixture)}). The image and \`WHOAMI_NAME\` were changed at ${seconds(changed)}, while job 1 ${firstStillRunning ? "was still running" : "may already have finished"} and before job 2's row was listed (at ${seconds(twoSeen)}). ` +
      `Job 1's log says it pulled ${code(firstLog.pulled)} and job 2's says ${code(secondLog.pulled)} (${fx(logFixture)}; the log text is not stored). Traefik, asked every 100 ms over a new connection, answered ${servedNames.join(", ")} (${watch.fixtures.map(fx).join(", ")}). So job 2, sent while the application still had the old image and \`alchemy-test-b\`, deployed the image and name set after it was sent: it read the config when it started. Job 1 pulled the image it read when it started, although the config changed while it ran; its \`alchemy-test-b\` was ${sawB ? "served for a while" : "never served, because job 2's update replaced its task before it took traffic"}. ` +
      `Two deploys sent back to back: \`deployment.queueList\` showed ${pairStates.map(code).join(", ")} (${fx(pairQueueFixture)}), and they created ${pair.rows.length} row(s), oldest first ${pair.rows.map((item) => code(item.title)).join(", ")}. The second started ${seconds(between(third?.finishedAt, fourth?.startedAt))} after the first finished, by server time (${pair.fixtures.map(fx).join(", ")}).`,
  });
  timings.push(
    {
      topic: "Queued job",
      evidence: `Job 2's row was first listed ${seconds(twoSeen)} after job 1 was sent, ${seconds(between(one.finishedAt, two.startedAt))} after job 1 finished by server time. Job 1 took ${seconds(between(one.startedAt, one.finishedAt))} and job 2 ${seconds(between(two.startedAt, two.finishedAt))}, server time.`,
    },
    {
      topic: "Back-to-back deploys",
      evidence: `Rows first listed ${pair.rows.map((item) => seconds(pair.firstSeen.get(item.deploymentId))).join(" and ")} after the pair was sent; both final ${seconds(Math.max(...pair.finishedSeen.values()))} after.`,
    },
  );
  signals.push({
    topic: "The old version serves until the new task runs",
    evidence: `Job 2's row was listed \`done\` at ${seconds(twoFinished)}, and Traefik first answered with job 2's name at ${seconds(cServed)}; until then the previous task answered. From source: Dokploy's default \`UpdateConfig\` is \`Parallelism: 1\`, \`Order: "start-first"\`, \`FailureAction: "rollback"\`, so Swarm keeps the old task until the new one runs.`,
  });
  signals.push({
    topic: "A queued deploy has no row",
    evidence: `While job 1 ran, deploy 2 was only in \`deployment.queueList\` (state ${code(queueStates.find((item) => item.includes("second"))?.split(": ")[1])}); its row appeared when it started (${fx(queueFixture)}). From source: rows are made by \`createDeployment\` inside the worker, and the in-memory queue runs one job per application at a time.`,
  });
  return host;
};

// ---------------------------------------------------------------------------
// Deploying an image that exits onto a service that is running.

const rollbackProbe = async (app: App, host: string): Promise<void> => {
  const { applicationId, appName } = app;
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage: EXIT_IMAGE,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  ok(await call("POST", "application.update", { applicationId, command: "false" }));
  const known = await rowIds(applicationId);
  const sent = Date.now();
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}rollback` }));
  const watch = await watchRows({
    applicationId,
    known,
    expected: 1,
    since: sent,
    label: "rollback",
  });
  const row = watch.rows[0];
  const answers: Array<string> = [];
  const states = new Set<string>();
  const errors = new Set<string>();
  let last: { exchange: Exchange; tasks: ReadonlyArray<Task> } | undefined;
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    last = await readTasks(appName);
    for (const task of last.tasks) {
      states.add(`${task.state}/${stateWord(task)}`);
      if (task.error !== "") errors.add(task.error);
    }
    const answer = describeAnswer(await traefikGet(host));
    if (answers.at(-1) !== answer) answers.push(answer);
    await sleep(1_000);
  }
  const tasksFixture =
    last === undefined ? "(none)" : fixture(last.exchange, TASK_KEEP, "rollback");
  const finalTasks = (last?.tasks ?? []).map(
    (task) => `${task.state}/${task.currentState}${task.error === "" ? "" : ` (${task.error})`}`,
  );
  const containers = await call("GET", "docker.getContainersByAppNameMatch", { appName });
  const containersFixture = fixture(
    containers,
    ["$[].name", "$[].state", "$[].status"],
    "rollback",
  );
  const containerStates = asArray(containers.body).map(
    (container) => `${String(field(container, "state"))}: ${String(field(container, "status"))}`,
  );
  const elapsed = Date.now() - sent;
  const runningTask = last?.tasks.find(isRunning);
  const runningFor = runningTask === undefined ? undefined : taskAge(runningTask);
  const oldTask = runningFor !== undefined && runningFor > elapsed;
  const inspected = await inspectTask(runningTask, "rollback");
  const rolledBack = typeof inspected.image === "string" && !inspected.image.startsWith(EXIT_IMAGE);
  const failedTask = await inspectTask(
    last?.tasks.find((task) => stateWord(task) === "Failed"),
    "rollback-failed",
  );
  const one = ok(await call("GET", "application.one", { applicationId }));
  const oneFixture = fixture(one, APPLICATION_KEEP, "rollback");
  signals.push({
    topic: "Image that exits, deployed onto a running service",
    evidence:
      `\`${EXIT_IMAGE}\` with command \`false\` deployed onto the running whoami service: the row went ${watch.statuses
        .get(row?.deploymentId ?? "")
        ?.map(code)
        .join(
          " then ",
        )} in ${seconds(watch.finishedSeen.get(row?.deploymentId ?? ""))} (${watch.fixtures.map(fx).join(", ")}), and \`application.one\` then said \`applicationStatus\` ${code(field(one.body, "applicationStatus"))} and \`dockerImage\` ${code(field(one.body, "dockerImage"))} (${fx(oneFixture)}). ` +
      `Over the next 30 s Traefik answered ${answers.map(code).join(", then ")}; the task states seen were ${[...states].map(code).join(", ")}, with errors ${[...errors].map(code).join(", ") || "none"}. At the end the task list was ${finalTasks.map(code).join(", ")} (${fx(tasksFixture)}) and \`docker ps -a\` showed ${containerStates.map(code).join(", ")} (${fx(containersFixture)}). ` +
      `\`docker.getConfig\` on the task in \`Running\` (${code(runningTask?.currentState)}, ${seconds(elapsed)} after the deploy was sent, so ${oldTask ? "the task from before the deploy" : "a task started after the deploy"}) says it runs ${code(inspected.image)} with \`ForceUpdate\` ${code(inspected.forceUpdate)} (${fx(inspected.fixture)}); the failed task ran ${code(failedTask.image)} with \`ForceUpdate\` ${code(failedTask.forceUpdate)} (${fx(failedTask.fixture)}). ` +
      (rolledBack
        ? "Swarm rolled the service back to its previous spec: the version that runs and answers is the old one, while the row says `done` and `application.one` names the new image. A waiter that accepts any `Running` task would report this deploy as healthy."
        : "The running task runs the deployed image."),
  });
};

// ---------------------------------------------------------------------------
// What a missing image and an immediate exit look like.

const missingImageProbe = async (environmentId: string): Promise<void> => {
  const app = await createApp(environmentId, `${PREFIX}missing`, MISSING_IMAGE, {});
  try {
    const sent = Date.now();
    ok(
      await call("POST", "application.deploy", {
        applicationId: app.applicationId,
        title: `${PREFIX}missing`,
      }),
    );
    const watch = await watchRows({
      applicationId: app.applicationId,
      known: new Set(),
      expected: 1,
      since: sent,
      label: "missing-image",
    });
    const row = watch.rows[0];
    const log = row === undefined ? undefined : await readLog(row.deploymentId);
    const one = ok(await call("GET", "application.one", { applicationId: app.applicationId }));
    const oneFixture = fixture(one, APPLICATION_KEEP, "missing-image");
    const { exchange, tasks } = await readTasks(app.appName);
    const tasksFixture = fixture(exchange, TASK_KEEP, "missing-image");
    signals.push({
      topic: "Image tag that does not exist",
      evidence: `\`${MISSING_IMAGE}\`: the row went ${watch.statuses
        .get(row?.deploymentId ?? "")
        ?.map(code)
        .join(
          " then ",
        )} in ${seconds(watch.finishedSeen.get(row?.deploymentId ?? ""))} with \`errorMessage\` ${code(row?.errorMessage)} (${watch.fixtures.map(fx).join(", ")}); \`applicationStatus\` went ${watch.appStatuses.map((item) => code(item.status)).join(" then ")} (${fx(oneFixture)}). The log ends with ${log?.failures.map(code).join(", ") ?? "nothing"}. \`docker.getServiceContainersByAppName\` listed ${tasks.length} task(s), as the pull fails before any service is made (${fx(tasksFixture)}).`,
    });
  } finally {
    await deleteApp(app.applicationId);
  }
};

const exitProbe = async (environmentId: string, healthy: App): Promise<void> => {
  const app = await createApp(environmentId, `${PREFIX}exit`, EXIT_IMAGE, { command: "false" });
  try {
    const sent = Date.now();
    ok(
      await call("POST", "application.deploy", {
        applicationId: app.applicationId,
        title: `${PREFIX}exit`,
      }),
    );
    const watch = await watchRows({
      applicationId: app.applicationId,
      known: new Set(),
      expected: 1,
      since: sent,
      label: "exit",
    });
    const row = watch.rows[0];
    // Watch the tasks for a while: Swarm restarts a task that exits.
    const states = new Set<string>();
    const errors = new Set<string>();
    let taskCount = 0;
    let wanted = "";
    let last: Exchange | undefined;
    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      const { exchange, tasks } = await readTasks(app.appName);
      last = exchange;
      taskCount = tasks.length;
      for (const task of tasks) {
        states.add(`${task.state}/${stateWord(task)}`);
        if (task.error !== "") errors.add(task.error);
      }
      const current = tasks.find((task) => task.state === "running");
      wanted = current === undefined ? "(none)" : stateWord(current);
      await sleep(1_000);
    }
    const tasksFixture = last === undefined ? "(none)" : fixture(last, TASK_KEEP, "exit");
    const failedTasks = [...states].some((state) => state === "shutdown/Failed");
    const rowsDone = row?.status === "done";
    const one = ok(await call("GET", "application.one", { applicationId: app.applicationId }));
    const oneFixture = fixture(one, APPLICATION_KEEP, "exit");
    const monitoring = await call("GET", "application.readAppMonitoring", { appName: app.appName });
    const monitoringFixture = fixture(monitoring, [], "exit");
    const healthyMonitoring = await call("GET", "application.readAppMonitoring", {
      appName: healthy.appName,
    });
    const healthyMonitoringFixture = fixture(healthyMonitoring, [], "healthy");
    const containers = await call("GET", "docker.getContainersByAppNameMatch", {
      appName: healthy.appName,
    });
    const containersFixture = fixture(
      containers,
      ["$[].name", "$[].state", "$[].status"],
      "healthy",
    );
    signals.push(
      {
        topic: "Image whose command exits at once",
        evidence: `\`${EXIT_IMAGE}\` with command \`false\`: the row went ${watch.statuses
          .get(row?.deploymentId ?? "")
          ?.map(code)
          .join(
            " then ",
          )} in ${seconds(watch.finishedSeen.get(row?.deploymentId ?? ""))} with \`errorMessage\` ${code(row?.errorMessage)} (${watch.fixtures.map(fx).join(", ")}), and \`applicationStatus\` ended ${code(field(one.body, "applicationStatus"))} (${fx(oneFixture)}). Over the next 15 s \`docker.getServiceContainersByAppName\` listed up to ${taskCount} tasks; desired/current states seen: ${[...states].map(code).join(", ")}; errors: ${[...errors].map(code).join(", ") || "none"}. At the end the task the service wants running was ${code(wanted)} (${fx(tasksFixture)}).`,
      },
      {
        topic: "Telling a healthy rollout from a crash loop",
        evidence:
          failedTasks && rowsDone
            ? `Only the Swarm task list tells them apart. The deployment row is \`done\` and \`applicationStatus\` is \`${String(field(one.body, "applicationStatus"))}\` for the crash loop too. A healthy service has a task with desired state \`running\` whose \`currentState\` starts with \`Running\` and stays so (${fx("docker.getServiceContainersByAppName.healthy.json")}); the crash loop piles up tasks with desired state \`shutdown\`, current state \`Failed\` and an \`error\` (${[...errors].map(code).join(", ") || "none"}), while its newest task keeps being replaced (${fx(tasksFixture)}). That holds for a new service; on a service that was already running, Swarm rolls a failing update back (last row), so a \`Running\` task only shows success when it runs the deployed image.`
            : `The crash loop did not show as expected: its row was ${code(row?.status)} and the task states seen were ${[...states].map(code).join(", ")} (${fx(tasksFixture)}).`,
      },
      {
        topic: "Other status reads",
        evidence: `\`application.readAppMonitoring\` answered ${monitoring.status} with ${code(monitoring.body ?? null)} for the crash-looping app (${fx(monitoringFixture)}) and ${healthyMonitoring.status} with a body of type ${healthyMonitoring.body === null ? "null" : typeof healthyMonitoring.body} for the healthy one (${fx(healthyMonitoringFixture)}); it reports resource use of a running container, not rollout state. \`docker.getContainersByAppNameMatch\` (\`docker ps -a\`) answered ${containers.status} with ${asArray(containers.body).length} container(s) for the healthy app (${fx(containersFixture)}). \`docker.getServiceContainersByAppName\` returns an empty task \`error\` as \`""\`, except on the last task it lists, where it is \`Error:\` (${fx(tasksFixture)}, ${fx("docker.getServiceContainersByAppName.healthy.json")}).`,
      },
    );
  } finally {
    await call("POST", "application.stop", { applicationId: app.applicationId });
    await deleteApp(app.applicationId);
  }
};

// ---------------------------------------------------------------------------
// Probe 20: inspecting the Swarm service. Probe 21: a published port.

// No env, no labels, no networks: only what a waiter reads.
const SERVICE_INSPECT_KEEP = [
  "$.Spec.Name",
  "$.Spec.Mode",
  "$.Spec.TaskTemplate.ForceUpdate",
  "$.Spec.TaskTemplate.ContainerSpec.Image",
  "$.Spec.EndpointSpec.Ports",
  "$.PreviousSpec.TaskTemplate.ForceUpdate",
  "$.PreviousSpec.TaskTemplate.ContainerSpec.Image",
  "$.UpdateStatus.State",
  "$.UpdateStatus.Message",
  "$.UpdateStatus.StartedAt",
  "$.UpdateStatus.CompletedAt",
  "$.CreatedAt",
  "$.UpdatedAt",
] as const;

const PROJECT_APPLICATIONS_KEEP = [
  "$.environments[].environmentId",
  "$.environments[].applications[].applicationId",
  "$.environments[].applications[].appName",
  "$.environments[].applications[].name",
] as const;

const PORT_KEEP = [
  "$.portId",
  "$.publishedPort",
  "$.targetPort",
  "$.protocol",
  "$.publishMode",
  "$.applicationId",
] as const;

const APPLICATION_DETAIL_KEEP = [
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
] as const;

interface ServiceView {
  readonly exchange: Exchange;
  /** Whether the answer is a Swarm service named `appName`. */
  readonly exists: boolean;
  readonly forceUpdate: unknown;
  readonly image: unknown;
  readonly mode: unknown;
  readonly updateState: unknown;
}

/** `docker.getConfig` runs `docker inspect` on any name, so the app name reads the service. */
const inspectService = async (appName: string): Promise<ServiceView> => {
  const exchange = ok(await call("GET", "docker.getConfig", { containerId: appName }));
  const spec = field(exchange.body, "Spec");
  const exists = field(spec, "Name") === appName && field(spec, "TaskTemplate") !== undefined;
  return {
    exchange,
    exists,
    // Docker leaves `ForceUpdate` out while it is 0.
    forceUpdate: exists ? (field(spec, "TaskTemplate", "ForceUpdate") ?? 0) : undefined,
    image: field(spec, "TaskTemplate", "ContainerSpec", "Image"),
    mode: field(spec, "Mode"),
    updateState: field(exchange.body, "UpdateStatus", "State"),
  };
};

const describeService = (view: ServiceView): string =>
  view.exists
    ? `ForceUpdate ${code(view.forceUpdate)}, image ${code(view.image)}, mode ${code(view.mode)}, UpdateStatus ${view.updateState === undefined ? "(none)" : code(view.updateState)}`
    : "no service";

/** Inspect the service every second until `done` holds; return every distinct view on the way. */
const watchService = async (
  appName: string,
  done: (view: ServiceView) => boolean,
  since: number,
  timeoutMs = 120_000,
): Promise<{ last: ServiceView; seen: ReadonlyArray<string>; ms: number | undefined }> => {
  const seen: Array<string> = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = await inspectService(appName);
    const text = describeService(view);
    if (seen.at(-1)?.endsWith(text) !== true) seen.push(`${seconds(Date.now() - since)}: ${text}`);
    if (done(view)) return { last: view, seen, ms: Date.now() - since };
    if (Date.now() > deadline) return { last: view, seen, ms: undefined };
    await sleep(1_000);
  }
};

/** Poll a published port until `done` holds. */
const waitForPort = async (
  port: number,
  done: (answer: Answer) => boolean,
  since: number,
  timeoutMs = 60_000,
): Promise<{ ms: number | undefined; seen: ReadonlyArray<string> }> => {
  const seen: Array<string> = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await localGet(port);
    const text = describeAnswer(answer);
    if (seen.at(-1) !== text) seen.push(text);
    if (done(answer)) return { ms: Date.now() - since, seen };
    if (Date.now() > deadline) return { ms: undefined, seen };
    await sleep(200);
  }
};

/** Send a deploy and wait for its row to be final, without writing fixtures. */
const deployAndWait = async (app: App, title: string): Promise<DeploymentRow> => {
  const known = await rowIds(app.applicationId);
  ok(await call("POST", "application.deploy", { applicationId: app.applicationId, title }));
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const row = (await listRows(app.applicationId)).rows.find(
      (item) => !known.has(item.deploymentId),
    );
    if (row !== undefined && TERMINAL.has(row.status)) return row;
    await sleep(POLL_MS);
  }
  throw new Error(`the deploy ${title} did not finish in time.`);
};

const PORT_NAME = "alchemy-test-port";

const serviceProbe = async (environmentId: string): Promise<void> => {
  const missing = ok(
    await call("GET", "docker.getConfig", { containerId: `${PREFIX}no-such-service` }),
  );
  const missingFixture = fixture(missing, ["$"], "service-missing");
  // A made-up secret in the env: the service spec carries the merged env, and
  // no fixture may hold it.
  const app = await createApp(environmentId, `${PREFIX}inspect`, WHOAMI_OLD, {
    env: `WHOAMI_NAME=${PORT_NAME}\nPROBE_SECRET=${makeCanary()}`,
  });
  const { applicationId, appName } = app;
  let portBGone: { ms: number | undefined; seen: ReadonlyArray<string> } | undefined;
  try {
    const before = await inspectService(appName);
    const beforeFixture = fixture(before.exchange, SERVICE_INSPECT_KEEP, "service-before-deploy");
    const created = ok(
      await call("POST", "port.create", {
        applicationId,
        publishedPort: PORT_A,
        targetPort: 80,
        protocol: "tcp",
        publishMode: "ingress",
      }),
    );
    const portCreateFixture = fixture(created, PORT_KEEP);
    const portId = stringField(created.body, "portId");
    const withPort = ok(await call("GET", "application.one", { applicationId }));
    const withPortFixture = fixture(withPort, APPLICATION_DETAIL_KEEP, "with-port");
    // `environment.one` lists applications without `appName`; `project.one` lists it.
    const projectId = stringField(withPort.body, "environment", "projectId");
    const tree = ok(await call("GET", "project.one", { projectId }));
    fixture(tree, PROJECT_APPLICATIONS_KEEP, "with-application");

    // A new service.
    const freshSent = Date.now();
    const freshRow = await deployAndWait(app, `${PREFIX}inspect-fresh`);
    await waitForRunningTask(appName, freshSent);
    const fresh = await inspectService(appName);
    const freshFixture = fixture(fresh.exchange, SERVICE_INSPECT_KEEP, "service-fresh");
    const portA = await waitForPort(PORT_A, (answer) => answer.name === PORT_NAME, freshSent);

    // A normal update: a new image and a new published port.
    const updated = ok(
      await call("POST", "port.update", {
        portId,
        publishedPort: PORT_B,
        targetPort: 80,
        protocol: "tcp",
        publishMode: "ingress",
      }),
    );
    const portUpdateFixture = fixture(updated, PORT_KEEP);
    ok(
      await call("POST", "application.saveDockerProvider", {
        applicationId,
        dockerImage: WHOAMI_NEW,
        username: "",
        password: "",
        registryUrl: "",
      }),
    );
    const updateSent = Date.now();
    const updateRow = await deployAndWait(app, `${PREFIX}inspect-update`);
    const updateFirst = await inspectService(appName);
    const updateFirstFixture = fixture(
      updateFirst.exchange,
      SERVICE_INSPECT_KEEP,
      "service-update-first",
    );
    const update = await watchService(
      appName,
      (view) => view.updateState === "completed",
      updateSent,
    );
    const updateFixture = fixture(update.last.exchange, SERVICE_INSPECT_KEEP, "service-update");
    const portB = await waitForPort(
      PORT_B,
      (answer) => answer.name === PORT_NAME,
      updateSent,
      30_000,
    );
    const portAGone = await waitForPort(PORT_A, (answer) => answer.status !== 200, updateSent);
    // One more deploy with nothing changed.
    const againSent = Date.now();
    const againRow = await deployAndWait(app, `${PREFIX}inspect-again`);
    const portBAgain = await waitForPort(PORT_B, (answer) => answer.name === PORT_NAME, againSent);
    await watchService(appName, (view) => view.updateState === "completed", againSent);

    // The port rows go; the next deploy publishes nothing.
    const deleted = ok(await call("POST", "port.delete", { portId }));
    const portDeleteFixture = fixture(deleted, PORT_KEEP);

    // An image that exits, onto the running service: Swarm rolls it back.
    ok(
      await call("POST", "application.saveDockerProvider", {
        applicationId,
        dockerImage: EXIT_IMAGE,
        username: "",
        password: "",
        registryUrl: "",
      }),
    );
    ok(await call("POST", "application.update", { applicationId, command: "false" }));
    const rollbackSent = Date.now();
    const rollbackRow = await deployAndWait(app, `${PREFIX}inspect-rollback`);
    const rollbackFirst = await inspectService(appName);
    const rollbackFirstFixture = fixture(
      rollbackFirst.exchange,
      SERVICE_INSPECT_KEEP,
      "service-rollback-first",
    );
    // Done once the spec is back to the previous deploy's and Swarm has stopped updating.
    const rollback = await watchService(
      appName,
      (view) =>
        view.forceUpdate !== rollbackFirst.forceUpdate &&
        !["updating", "rollback_started"].includes(String(view.updateState)),
      rollbackSent,
    );
    const rollbackFixture = fixture(
      rollback.last.exchange,
      SERVICE_INSPECT_KEEP,
      "service-rollback",
    );
    const rollbackPort = describeAnswer(await localGet(PORT_B));

    const freshOk = fresh.exists && fresh.forceUpdate === 0 && fresh.image === WHOAMI_OLD;
    const updateOk =
      update.ms !== undefined && update.last.forceUpdate === 1 && update.last.image === WHOAMI_NEW;
    const rollbackOk =
      rollback.ms !== undefined &&
      rollback.last.forceUpdate === Number(update.last.forceUpdate) + 1 &&
      rollbackFirst.forceUpdate === Number(rollback.last.forceUpdate) + 1 &&
      rollback.last.image === WHOAMI_NEW;
    rows.push({
      id: "20",
      claim:
        "`docker.getConfig` called with an application's `appName` returns its Swarm service: `Spec.TaskTemplate.ForceUpdate`, the spec's image, `Spec.Mode` with the replicas, and `UpdateStatus`; after a Swarm rollback the spec's `ForceUpdate` is back at the previous deploy's value.",
      verdict:
        freshOk && updateOk && rollbackOk
          ? "confirmed"
          : freshOk || updateOk
            ? "partly"
            : "refuted",
      evidence:
        `A name that is no Docker object answered ${describeBody(missing)} (${fx(missingFixture)}), and so did the app name before its first deploy: ${describeService(before)} (${fx(beforeFixture)}). ` +
        `After the first deploy (row ${code(freshRow.status)}): ${describeService(fresh)} (${fx(freshFixture)}). ` +
        `After a deploy of a new image (row ${code(updateRow.status)}), the first read gave ${describeService(updateFirst)} (${fx(updateFirstFixture)}); reading every second: ${update.seen.join("; ")} (${fx(updateFixture)}). ` +
        `After a deploy of \`${EXIT_IMAGE}\` with command \`false\` onto it (row ${code(rollbackRow.status)}), the first read gave ${describeService(rollbackFirst)} (${fx(rollbackFirstFixture)}); reading every second: ${rollback.seen.join("; ")} (${fx(rollbackFixture)}). ` +
        (rollbackOk
          ? `Swarm restored the previous spec, \`ForceUpdate\` included, while \`UpdateStatus\` then read ${code(rollback.last.updateState)} with message ${code(field(rollback.last.exchange.body, "UpdateStatus", "Message"))}. So the spec's \`ForceUpdate\` going back down shows the rollback${String(rollback.last.updateState).startsWith("rollback") ? ", and so does `UpdateStatus` in this run" : ", and `UpdateStatus` does not"}. An earlier run on 2026-11-30 saw the same rollback end with \`UpdateStatus\` \`completed\` and message \`update completed\`, so \`UpdateStatus\` alone does not tell a rollback apart.`
          : "The rollback did not show on the service as expected."),
    });
    rows.push({
      id: "21",
      claim:
        "A port published in `ingress` mode answers on the server's `127.0.0.1`, so the tunnel reaches it under the same number, and the deploy after a `port.update` moves it.",
      verdict:
        portA.ms !== undefined && portBAgain.ms !== undefined && portAGone.ms !== undefined
          ? portB.ms !== undefined
            ? "confirmed"
            : "partly"
          : portA.ms !== undefined
            ? "partly"
            : "refuted",
      evidence:
        `\`port.create\` with ${PORT_A} to 80, \`tcp\`, \`ingress\` answered ${describeBody(created)} (${fx(portCreateFixture)}); \`application.one\` then listed it under \`ports\` (${fx(withPortFixture)}). After the first deploy, \`127.0.0.1:${PORT_A}\` answered ${portA.seen.join(", then ")}, the first expected answer ${seconds(portA.ms)} after the deploy was sent. ` +
        `\`port.update\` to ${PORT_B} answered ${describeBody(updated)} (${fx(portUpdateFixture)}). After the next deploy \`127.0.0.1:${PORT_B}\` answered ${portB.seen.join(", then ")} (after ${seconds(portB.ms)}) and \`127.0.0.1:${PORT_A}\` ${portAGone.seen.join(", then ")} (after ${seconds(portAGone.ms)}). ` +
        `Another deploy with nothing changed (row ${code(againRow.status)}): \`127.0.0.1:${PORT_B}\` answered ${portBAgain.seen.join(", then ")} (after ${seconds(portBAgain.ms)} from that deploy). ` +
        `\`port.delete\` answered ${describeBody(deleted)} (${fx(portDeleteFixture)}). The deploy that followed was rolled back, and Swarm's restored spec publishes the port again: \`127.0.0.1:${PORT_B}\` then answered ${rollbackPort}.`,
    });
  } finally {
    await deleteApp(applicationId);
    portBGone = await waitForPort(PORT_B, (answer) => answer.status !== 200, Date.now(), 30_000);
  }
  signals.push({
    topic: "Published port after the application is deleted",
    evidence: `\`127.0.0.1:${PORT_B}\` answered ${portBGone.seen.join(", then ")} after \`application.delete\`, which removes the service.`,
  });
};

/** What each operation the provider uses answers for an id that names nothing. */
const missingIdProbe = async (): Promise<void> => {
  const id = `${PREFIX}missing-id`;
  const port = { publishedPort: PORT_A, targetPort: 80, protocol: "tcp", publishMode: "ingress" };
  const cases: ReadonlyArray<
    readonly [Method, string, Record<string, unknown>, string, ReadonlyArray<string>]
  > = [
    [
      "POST",
      "application.create",
      { name: `${PREFIX}x`, environmentId: id },
      "not-found",
      ERROR_KEEP,
    ],
    [
      "POST",
      "application.update",
      { applicationId: id, description: "x" },
      "not-found",
      ERROR_KEEP,
    ],
    [
      "POST",
      "application.saveDockerProvider",
      { applicationId: id, dockerImage: WHOAMI_OLD, username: "", password: "", registryUrl: "" },
      "not-found",
      ERROR_KEEP,
    ],
    [
      "POST",
      "application.deploy",
      { applicationId: id, title: `${PREFIX}x` },
      "not-found",
      ERROR_KEEP,
    ],
    ["POST", "application.delete", { applicationId: id }, "not-found", ERROR_KEEP],
    ["GET", "deployment.all", { applicationId: id }, "not-found", ERROR_KEEP],
    ["GET", "docker.getServiceContainersByAppName", { appName: id }, "missing", ["$"]],
    ["POST", "port.create", { applicationId: id, ...port }, "missing-application", ERROR_KEEP],
    ["POST", "port.update", { portId: id, ...port }, "not-found", ERROR_KEEP],
    ["POST", "port.delete", { portId: id }, "not-found", ERROR_KEEP],
  ];
  const answers: Array<string> = [];
  for (const [method, operation, input, variant, keep] of cases) {
    const exchange = await call(method, operation, input);
    const name = fixture(exchange, keep, variant);
    const message = field(exchange.body, "message");
    answers.push(
      `\`${operation}\` ${exchange.status}${typeof message === "string" ? ` ${code(message)}` : exchange.emptyBody ? " with an empty body" : ` with ${code(exchange.body)}`} (${fx(name)})`,
    );
  }
  signals.push({ topic: "An id that names nothing", evidence: `${answers.join("; ")}.` });
};

// ---------------------------------------------------------------------------

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

const table = (items: ReadonlyArray<Observation>): Array<string> => [
  "| Topic | Evidence |",
  "|---|---|",
  ...items.map((item) => `| ${cell(item.topic)} | ${cell(item.evidence)} |`),
];

/** Section 4 of the research notes expects every claim in the table to hold. */
const differencesFromNotes = (): Array<Observation> =>
  rows
    .filter((row) => row.verdict !== "confirmed")
    .map((row) => ({
      topic: `Probe ${row.id}`,
      evidence: `The research notes on the deploy queue and deployment rows lead to this claim, and the probe found it ${row.verdict}; see the table above.`,
    }));

const writeResults = (final: {
  projects: number;
  tags: number;
  servicesLeft: number;
  swept: { projects: number; applications: number; tags: number };
}): void => {
  const differences = differencesFromNotes();
  const lines = [
    DEPLOY_HEADING,
    "",
    `Written by \`probes/deploy.ts\` (\`mise exec -- pnpm probes:deploy\`) on ${new Date().toISOString().slice(0, 10)}. It deploys \`${WHOAMI_OLD}\`, \`${WHOAMI_NEW}\`, \`${MISSING_IMAGE}\` and \`${EXIT_IMAGE}\` into applications named \`${PREFIX}*\`, and reaches whoami only through Traefik at \`http://127.0.0.1:${TRAEFIK_PORT}\` with made-up \`.invalid\` hosts. Fixtures are under \`probes/fixtures/deploy/\`. Times are measured from the probe's request unless marked as server time, and depend on the server and the image cache.`,
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...rows.map(
      (row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`,
    ),
    "",
    "### Timings",
    "",
    ...table(timings),
    "",
    "### Signals for a deploy waiter",
    "",
    ...table(signals),
    "",
    "### Differences from the research notes",
    "",
    ...(differences.length === 0 ? ["None found in this run."] : table(differences)),
    "",
    "### Clean-up",
    "",
    `After the run, \`project.all\` returned ${final.projects} project(s) and \`tag.all\` returned ${final.tags} tag(s) (\`project.all.after-cleanup.json\`, \`tag.all.after-cleanup.json\`), and ${final.servicesLeft} of the probe's Swarm services still had tasks. The final sweep for \`${PREFIX}\` leftovers removed ${final.swept.projects} project(s), ${final.swept.applications} application(s) and ${final.swept.tags} tag(s).`,
    "",
  ];
  const { main } = readResults();
  const top = main === "" || main.endsWith("\n\n") ? main : `${main.trimEnd()}\n\n`;
  writeSafe(RESULTS_PATH, safeText(`${top}${lines.join("\n")}`, "RESULTS.md"));
};

const main = async (): Promise<number> => {
  rmSync(DIR, { recursive: true, force: true });
  const leftovers = await sweep();
  if (leftovers.projects + leftovers.tags > 0) {
    console.log(
      `deploy probes: removed ${leftovers.projects} project(s) and ${leftovers.tags} tag(s) left by an earlier run.`,
    );
  }
  let failure: unknown;
  try {
    const project = ok(
      await call("POST", "project.create", {
        name: `${PREFIX}deploy`,
        description: "deploy probes",
      }),
    );
    const environmentId = stringField(project.body, "environment", "environmentId");
    const whoami = await createApp(environmentId, `${PREFIX}whoami`, WHOAMI_OLD, {
      env: "WHOAMI_NAME=alchemy-test-a",
    });
    await probe5(whoami);
    console.log("deploy probes: probe 5 done");
    await probe6(whoami);
    console.log("deploy probes: probe 6 done");
    const host = await probe18(whoami);
    console.log("deploy probes: probe 18 done");
    await missingImageProbe(environmentId);
    await exitProbe(environmentId, whoami);
    await rollbackProbe(whoami, host);
    console.log("deploy probes: failure probes done");
    await serviceProbe(environmentId);
    console.log("deploy probes: probes 20 and 21 done");
    await missingIdProbe();
  } catch (error) {
    failure = error;
  } finally {
    const swept = await sweep();
    const projects = await call("GET", "project.all");
    fixture(projects, ["$[].name"], "after-cleanup");
    const tags = await call("GET", "tag.all");
    fixture(tags, ["$[].name"], "after-cleanup");
    const projectCount = asArray(projects.body).length;
    const tagCount = asArray(tags.body).length;
    let servicesLeft = 0;
    for (const appName of createdAppNames) {
      const { tasks } = await readTasks(appName);
      if (tasks.length > 0) servicesLeft++;
    }
    console.log(
      `deploy probes: after clean-up, ${projectCount} project(s), ${tagCount} tag(s), ${servicesLeft} service(s) with tasks.`,
    );
    if (failure === undefined) {
      writeResults({ projects: projectCount, tags: tagCount, servicesLeft, swept });
    }
    if (projectCount + tagCount + servicesLeft > 0)
      failure ??= new Error("the instance is not empty.");
  }
  if (failure !== undefined) {
    console.error(`deploy probes: ${errorText(failure)}`);
    return 1;
  }
  for (const row of rows) console.log(`deploy probes: ${row.id.padStart(2)} ${row.verdict}`);
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `deploy probes: secret scan of ${scan.files} files under probes/: API key and ${scan.secrets - 1} response token(s) ${scan.withSecret === 0 ? "not found" : `found in ${scan.withSecret} file(s)`}.`,
  );
  return scan.withSecret > 0 ? 1 : 0;
};

process.exitCode = await main();
