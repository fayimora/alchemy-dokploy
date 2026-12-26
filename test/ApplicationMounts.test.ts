import { describe, expect, it } from "@effect/vitest";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import type {
  Application,
  ApplicationAttributes,
  ApplicationMount,
  ApplicationProps,
} from "../src/Application.ts";
import { checkProps, fingerprintOf } from "../src/Application.ts";
import {
  mountPathProblem,
  mountsComponent,
  planMounts,
  resolveMounts,
  runsMounts,
  type DesiredMount,
  type ManagedMount,
} from "../src/internal/Mounts.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { DOCKER_APP_COLUMNS, type Reply, type Route } from "./fakeDokploy.ts";
import {
  diffArgs,
  instance,
  notFound,
  noteTaker,
  provide,
  providerOf,
  stamp,
} from "./providerHarness.ts";

const owner = { stack: "test-stack", stage: "test", logicalId: "Res" };
const created = workloadMarker(owner, "created", "a1");
const APP = "res-instance-abc123";
const SERVICE_ID = "svc-a1";
const FILES = `/etc/dokploy/applications/${APP}/files`;
const ok = (body: unknown): Reply => ({ status: 200, body });

interface Row {
  mountId: string;
  type: string;
  mountPath: string;
  volumeName: string | null;
  filePath: string | null;
  hostPath: string | null;
  content: string | null;
}

const volumeRow = (change: Partial<Row> = {}): Row => ({
  mountId: "m-data",
  type: "volume",
  mountPath: "/data",
  volumeName: `${APP}-data`,
  filePath: null,
  hostPath: null,
  content: null,
  ...change,
});

const fileRow = (change: Partial<Row> = {}): Row => ({
  mountId: "m-config",
  type: "file",
  mountPath: "/app/config.json",
  volumeName: null,
  filePath: "alchemy-config",
  hostPath: null,
  content: '{"v":1}',
  ...change,
});

/** The application `a1` as `application.one` returns it, with `mounts`. */
const detail = (mounts: ReadonlyArray<Row>) => ({
  applicationId: "a1",
  appName: APP,
  name: "web",
  description: null,
  environmentId: "e1",
  environment: { projectId: "p1", project: { organizationId: "org-1" } },
  applicationStatus: "done",
  sourceType: "docker",
  dockerImage: "traefik/whoami:v1.10",
  username: null,
  registryUrl: null,
  password: null,
  env: "",
  command: null,
  args: null,
  replicas: 1,
  memoryLimit: null,
  memoryReservation: null,
  cpuLimit: null,
  cpuReservation: null,
  labelsSwarm: { [MARKER_LABEL]: created },
  modeSwarm: null,
  endpointSpecSwarm: null,
  shmSize: null,
  logDriverSwarm: null,
  serverId: null,
  ports: [],
  ...DOCKER_APP_COLUMNS,
  createEnvFile: false,
  autoDeploy: false,
  mounts,
});

const props: ApplicationProps = {
  environmentId: "e1",
  name: "web",
  source: { type: "docker", image: "traefik/whoami:v1.10" },
  mounts: {
    data: { type: "volume", mountPath: "/data" },
    config: { type: "file", mountPath: "/app/config.json", content: '{"v":1}' },
  },
};

const limits = { memoryLimit: null, memoryReservation: null, cpuLimit: null, cpuReservation: null };

const managed: ReadonlyArray<ApplicationMount> = [
  { key: "data", mountId: "m-data", type: "volume", mountPath: "/data", volumeName: `${APP}-data` },
  {
    key: "config",
    mountId: "m-config",
    type: "file",
    mountPath: "/app/config.json",
    filePath: "alchemy-config",
  },
];

/** What state records for `a1` after a successful deploy of {@link props}. */
const output: ApplicationAttributes = {
  applicationId: "a1",
  appName: APP,
  name: "web",
  description: null,
  environmentId: "e1",
  projectId: "p1",
  image: "traefik/whoami:v1.10",
  source: { type: "docker" },
  envFile: false,
  command: null,
  args: null,
  replicas: 1,
  resources: limits,
  swarm: {},
  labels: {},
  ports: [],
  mounts: managed,
  rollout: fingerprintOf(
    { image: "traefik/whoami:v1.10", command: null, args: null, replicas: 1, resources: limits },
    "unmanaged",
    [],
    undefined,
    undefined,
    mountsComponent(managed),
  ),
  deploymentId: "d1",
  serviceId: SERVICE_ID,
  markerValue: created,
  target: stamp,
  adopted: false,
  claimed: true,
};

/** Docker's view of the mounts Dokploy deploys for `rows`. */
const dockerMounts = (rows: ReadonlyArray<Row>, shmSize?: string) => {
  const mounts = rows.map((row) =>
    row.type === "volume"
      ? { Type: "volume", Source: row.volumeName, Target: row.mountPath }
      : { Type: "bind", Source: `${FILES}/${row.filePath}`, Target: row.mountPath },
  );
  if (shmSize === undefined) return mounts;
  const shm = {
    Type: "tmpfs",
    Target: "/dev/shm",
    Source: "",
    TmpfsOptions: { SizeBytes: Number(shmSize), Mode: 0o1777 },
  };
  return [...mounts, shm];
};

/**
 * A fake Dokploy whose mounts start as `initial`, with a Swarm of one node,
 * where every deploy succeeds and makes the service mount what the rows
 * hold then. `disk` overrides what a file reads back as. The service
 * first mounts `running`, by default `initial`, or with `gone` does not
 * exist until the first deploy. `lose` removes it until the next deploy,
 * and `detach` takes a path off it, keeping its ID.
 */
const fakeApp = (
  initial: ReadonlyArray<Row>,
  extra: Record<string, Route> = {},
  disk?: (row: Row) => string | null,
  service: {
    readonly running?: ReadonlyArray<Row>;
    readonly gone?: boolean;
    readonly shmSize?: string;
  } = {},
) => {
  let rows = initial.map((row) => ({ ...row }));
  let deployed = (service.running ?? initial).map((row) => ({ ...row }));
  let deploys = 0;
  // IDs the rows of an earlier fake hold are not handed out again.
  let next = initial.filter((row) => row.mountId.startsWith("m-new-")).length;
  let lost = service.gone === true;
  // A service a deploy makes again starts at ForceUpdate 0.
  let made = lost ? 1 : 0;
  const forced = () => deploys - made;
  const time = "2026-11-30T02:46:27.570Z";
  const later = "2026-11-30T02:46:28.570Z";
  const fake = instance({
    "application.one": () => ok({ ...detail(rows), shmSize: service.shmSize ?? null }),
    "application.update": ok(true),
    "application.deploy": () => {
      deploys++;
      lost = false;
      deployed = rows.map((row) => ({ ...row }));
      return ok(true);
    },
    "mounts.create": () => {
      const sent = fake.bodies["mounts.create"]!.at(-1) as Row & { serviceId: string };
      const row: Row = {
        mountId: `m-new-${next++}`,
        type: sent.type,
        mountPath: sent.mountPath,
        volumeName: sent.volumeName ?? null,
        filePath: sent.filePath ?? null,
        hostPath: null,
        content: sent.content ?? null,
      };
      rows = [...rows, row];
      return ok({ ...row, serviceType: "application", applicationId: "a1" });
    },
    "mounts.update": () => {
      const sent = fake.bodies["mounts.update"]!.at(-1) as Partial<Row> & { mountId: string };
      rows = rows.map((row) => (row.mountId === sent.mountId ? { ...row, ...sent } : row));
      return ok(rows.find((row) => row.mountId === sent.mountId));
    },
    "mounts.remove": () => {
      const sent = fake.bodies["mounts.remove"]!.at(-1) as { mountId: string };
      const gone = rows.find((row) => row.mountId === sent.mountId);
      rows = rows.filter((row) => row.mountId !== sent.mountId);
      return ok(gone);
    },
    "mounts.readFileContent": (url) => {
      const row = rows.find((item) => item.mountId === url.searchParams.get("mountId"));
      const text = row === undefined ? "" : disk === undefined ? row.content : disk(row);
      return { status: 200, body: JSON.stringify(text), contentType: "application/json" };
    },
    "deployment.all": () => {
      const sent = (fake.bodies["application.deploy"] ?? []) as ReadonlyArray<{
        readonly title: string;
      }>;
      return ok(
        sent.map(({ title }, index) => ({
          deploymentId: `d${index + 2}`,
          title,
          status: "done",
          errorMessage: null,
          createdAt: time,
          startedAt: time,
          finishedAt: time,
        })),
      );
    },
    "deployment.queueList": ok([]),
    "docker.getServiceContainersByAppName": () =>
      ok(
        deploys === 0 || lost
          ? []
          : [
              {
                containerId: `t${deploys}`,
                state: "Running",
                currentState: "Running 1 second ago",
                error: "",
              },
            ],
      ),
    "docker.getConfig": (url) => {
      const asked = url.searchParams.get("containerId") ?? "";
      if (asked.startsWith("t")) {
        return ok({
          ServiceID: SERVICE_ID,
          CreatedAt: later,
          Spec: { ForceUpdate: forced(), ContainerSpec: { Image: "traefik/whoami:v1.10" } },
        });
      }
      if ((asked !== SERVICE_ID && asked !== APP) || lost) {
        return ok({});
      }
      return ok({
        ID: SERVICE_ID,
        Spec: {
          Name: APP,
          Mode: { Replicated: { Replicas: 1 } },
          TaskTemplate: {
            ForceUpdate: forced(),
            ContainerSpec: {
              Image: "traefik/whoami:v1.10",
              Labels: { "dokploy.application.id": "a1" },
              Mounts: dockerMounts(deployed, service.shmSize),
            },
            // Dokploy pins a service with mounts to a manager.
            Placement: { Constraints: deployed.length > 0 ? ["node.role==manager"] : [] },
          },
        },
      });
    },
    "swarm.getNodeApps": ok([{ ID: "dokploy00000", Name: "dokploy" }]),
    "swarm.getNodes": ok([{ ID: "n1", Status: "Ready", Availability: "Active" }]),
    ...extra,
  });
  const lose = () => {
    lost = true;
    made = deploys + 1;
  };
  const detach = (mountPath: string) => {
    deployed = deployed.filter((row) => row.mountPath !== mountPath);
  };
  return { fake, rows: () => rows, deploys: () => deploys, lose, detach };
};

const writes = [
  "application.update",
  "application.deploy",
  "application.delete",
  "mounts.create",
  "mounts.update",
  "mounts.remove",
];

const written = (calls: Record<string, number>) =>
  Object.fromEntries(writes.flatMap((write) => (calls[write] ? [[write, calls[write]]] : [])));

const quick = { timeout: "10 seconds", settle: "1 millis" } as const;

/** The state row the engine keeps for `Res` while a reconcile runs. */
const engineRow = (attr: ApplicationAttributes) => ({
  status: "updating",
  fqn: "Res",
  logicalId: "Res",
  instanceId: "instance",
  namespace: undefined,
  resourceType: "Dokploy.Application",
  props,
  attr,
  providerVersion: 0,
  bindings: [],
  downstream: [],
});

const reconcile = (
  current: ApplicationAttributes | undefined,
  news: ApplicationProps,
  olds: ApplicationProps = props,
) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      news,
      olds,
      output: current,
      session: noteTaker().session,
      bindings: [],
    }),
  );

const diff = (current: ApplicationAttributes, news: object, olds: object = props) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.diff!({ ...diffArgs(current, olds), news: news as never }),
  );

/** The props with the config file's content set to `content`. */
const withContent = (content: string): ApplicationProps => ({
  ...props,
  mounts: {
    ...props.mounts,
    config: { type: "file", mountPath: "/app/config.json", content: Redacted.make(content) },
  },
});

/** Routes under which `a1` is shown gone from environment `e1`. */
const gone: Record<string, Route> = {
  "application.one": notFound("application.one", "Service not found"),
  "environment.one": ok({
    environmentId: "e1",
    name: "production",
    description: null,
    projectId: "p1",
    isDefault: true,
    env: "",
  }),
  "project.one": ok({ environments: [{ environmentId: "e1", applications: [] }] }),
};

const read = (current: ApplicationAttributes, olds: ApplicationProps) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.read!({ id: "Res", fqn: "Res", instanceId: "instance", olds, output: current }),
  );

const desiredOf = (value: ApplicationProps["mounts"]) =>
  Effect.map(checkProps({ ...props, mounts: value }), (desired) =>
    resolveMounts(APP, desired.mounts ?? []),
  );

describe("Application mount props", () => {
  it.effect.each([
    ["a key with capitals", { Data: { type: "volume", mountPath: "/data" } }, "mounts.Data"],
    ["a relative path", { data: { type: "volume", mountPath: "data" } }, "mounts.data.mountPath"],
    ["a .. segment", { data: { type: "volume", mountPath: "/a/../b" } }, "mounts.data.mountPath"],
    [
      "a trailing slash",
      { data: { type: "volume", mountPath: "/data/" } },
      "mounts.data.mountPath",
    ],
    ["the root", { data: { type: "volume", mountPath: "/" } }, "mounts.data.mountPath"],
    ["a comma", { data: { type: "volume", mountPath: "/a,b" } }, "mounts.data.mountPath"],
    [
      "a path twice",
      { a: { type: "volume", mountPath: "/x" }, b: { type: "volume", mountPath: "/x" } },
      "mounts.b.mountPath",
    ],
    [
      "a bad volume name",
      { data: { type: "volume", mountPath: "/data", volumeName: "-x" } },
      "mounts.data.volumeName",
    ],
    [
      "a volume twice",
      {
        a: { type: "volume", mountPath: "/a", volumeName: "vol" },
        b: { type: "volume", mountPath: "/b", volumeName: "vol" },
      },
      "mounts.b.volumeName",
    ],
    ["a bind mount", { host: { type: "bind", mountPath: "/h" } }, "mounts.host.type"],
    [
      "content that is no string",
      { f: { type: "file", mountPath: "/f", content: 1 } },
      "mounts.f.content",
    ],
    [
      "an unknown field",
      { f: { type: "file", mountPath: "/f", content: "", hostPath: "/etc" } },
      "mounts.f.hostPath",
    ],
  ] as const)("refuses %s", ([, mounts, field]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps({ ...props, mounts: mounts as never }));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
    }),
  );

  it("accepts normalized absolute paths only", () => {
    expect(mountPathProblem("/var/lib/data")).toBe(undefined);
    expect(mountPathProblem("/a//b")).toMatch(/normalized/);
    expect(mountPathProblem("/a/./b")).toMatch(/normalized/);
    expect(mountPathProblem("/a b")).toMatch(/whitespace/);
  });

  it.effect("defaults the volume to the app name and key, and keeps content Redacted", () =>
    Effect.gen(function* () {
      const desired = yield* desiredOf(props.mounts);
      expect(desired).toMatchObject([
        { key: "data", type: "volume", volumeName: `${APP}-data` },
        { key: "config", type: "file", filePath: "alchemy-config" },
      ]);
      const file = desired[1] as Extract<DesiredMount, { type: "file" }>;
      expect(Redacted.isRedacted(file.content)).toBe(true);
      expect(JSON.stringify(desired)).not.toContain('{"v":1}');
    }),
  );
});

describe("planMounts", () => {
  const liveRow = (row: Row) => ({
    ...row,
    content: row.content === null ? null : Redacted.make(row.content),
  });

  it.effect(
    "keeps matching rows, updates a moved path and new content, and removes dropped keys",
    () =>
      Effect.gen(function* () {
        const desired = yield* desiredOf({
          data: { type: "volume", mountPath: "/var/data" },
          config: { type: "file", mountPath: "/app/config.json", content: '{"v":2}' },
        });
        const extra: ManagedMount = {
          key: "old",
          mountId: "m-old",
          type: "volume",
          mountPath: "/old",
          volumeName: "old",
        };
        const plan = planMounts(
          "a1",
          desired,
          [...managed, extra],
          [
            volumeRow(),
            fileRow(),
            volumeRow({ mountId: "m-old", mountPath: "/old", volumeName: "old" }),
          ].map(liveRow),
        );
        expect(plan).toMatchObject({
          keep: [],
          create: [],
          remove: [extra],
          siblings: [],
        });
        const updates = (
          plan as { update: ReadonlyArray<{ mountPath?: string; content?: unknown }> }
        ).update;
        expect(updates.map((change) => change.mountPath)).toEqual(["/var/data", undefined]);
        expect(Redacted.value(updates[1]!.content as Redacted.Redacted<string>)).toBe('{"v":2}');
      }),
  );

  it.effect("makes a recorded row that is gone again, on the same volume", () =>
    Effect.gen(function* () {
      const desired = yield* desiredOf(props.mounts);
      const plan = planMounts("a1", desired, managed, [fileRow()].map(liveRow));
      expect(plan).toMatchObject({ create: [{ key: "data", volumeName: `${APP}-data` }] });
    }),
  );

  it.effect.each([
    ["a declared path", volumeRow({ mountId: "x", volumeName: "other" })],
    ["a declared volume", volumeRow({ mountId: "x", mountPath: "/elsewhere" })],
    ["a declared file", fileRow({ mountId: "x", mountPath: "/elsewhere" })],
  ] as const)("refuses an unrecorded row on %s", ([, row]) =>
    Effect.gen(function* () {
      const desired = yield* desiredOf(props.mounts);
      const plan = planMounts("a1", desired, [], [liveRow(row)]);
      expect(plan).toMatchObject({ _tag: "Dokploy.ApplicationMountConflict", mountId: "x" });
    }),
  );

  it.effect.each([
    ["the same name", "alchemy-config"],
    ["a ./ alias", "./alchemy-config"],
    ["a trailing slash", "alchemy-config/"],
    ["a .. alias", "x/../alchemy-config"],
  ] as const)("refuses an unrecorded row whose file is a managed one under %s", ([, filePath]) =>
    Effect.gen(function* () {
      const sibling = liveRow(fileRow({ mountId: "x", mountPath: "/elsewhere", filePath }));
      const live = [volumeRow(), fileRow()].map(liveRow);
      // Rewriting the file and deleting it with a dropped key would both change theirs.
      const kept = yield* desiredOf(props.mounts);
      const dropped = yield* desiredOf({ data: props.mounts!.data! });
      for (const desired of [kept, dropped]) {
        expect(planMounts("a1", desired, managed, [...live, sibling])).toMatchObject({
          _tag: "Dokploy.ApplicationMountConflict",
          mountId: "x",
        });
      }
      // Props that omit mounts write and delete nothing.
      expect(planMounts("a1", undefined, managed, [...live, sibling])).toMatchObject({
        remove: [],
        siblings: ["/elsewhere"],
      });
    }),
  );

  it.effect("keeps an unrecorded file mount that shares no managed file", () =>
    Effect.gen(function* () {
      const desired = yield* desiredOf({ data: props.mounts!.data! });
      const sibling = fileRow({ mountId: "x", mountPath: "/elsewhere", filePath: "theirs" });
      const plan = planMounts(
        "a1",
        desired,
        managed,
        [volumeRow(), fileRow(), sibling].map(liveRow),
      );
      expect(plan).toMatchObject({ remove: [managed[1]], siblings: ["/elsewhere"] });
    }),
  );

  it("refuses an unrecorded row on an unsettled path even when the props leave mounts alone", () => {
    const plan = planMounts("a1", undefined, [], [liveRow(volumeRow())], ["/data"]);
    expect(plan).toMatchObject({ _tag: "Dokploy.ApplicationMountConflict", mountPath: "/data" });
    expect(planMounts("a1", undefined, [], [liveRow(volumeRow())])).toMatchObject({
      siblings: ["/data"],
      create: [],
    });
  });

  it("refuses a recorded row changed in the dashboard even when the props leave mounts alone", () => {
    const swapped = [liveRow(volumeRow({ volumeName: "someone-else" })), liveRow(fileRow())];
    expect(planMounts("a1", undefined, managed, swapped)).toMatchObject({
      _tag: "Dokploy.ApplicationMountChanged",
      key: "data",
      reason: "live",
    });
    expect(planMounts("a1", undefined, managed, [volumeRow(), fileRow()].map(liveRow))).toEqual({
      keep: [],
      update: [],
      create: [],
      remove: [],
      siblings: [],
    });
  });

  it.effect("refuses a key whose volume or type changes, and a row changed in the dashboard", () =>
    Effect.gen(function* () {
      const live = [volumeRow(), fileRow()].map(liveRow);
      const renamed = yield* desiredOf({
        data: { type: "volume", mountPath: "/data", volumeName: "fresh" },
      });
      expect(planMounts("a1", renamed, managed, live)).toMatchObject({
        _tag: "Dokploy.ApplicationMountChanged",
        key: "data",
        reason: "volumeName",
      });
      const retyped = yield* desiredOf({ data: { type: "file", mountPath: "/data", content: "" } });
      expect(planMounts("a1", retyped, managed, live)).toMatchObject({ reason: "type" });
      const desired = yield* desiredOf(props.mounts);
      const swapped = [liveRow(volumeRow({ volumeName: "someone-else" })), live[1]!];
      expect(planMounts("a1", desired, managed, swapped)).toMatchObject({
        key: "data",
        reason: "live",
      });
    }),
  );
});

describe("runsMounts", () => {
  const check = {
    appName: APP,
    present: managed,
    absent: ["/gone"],
  };
  const mounts = [
    { type: "volume", source: `${APP}-data`, target: "/data" },
    { type: "bind", source: `${FILES}/alchemy-config`, target: "/app/config.json" },
  ];

  it("passes when each mount runs and nothing is on an absent path", () => {
    expect(runsMounts(check, mounts)).toBe(true);
  });

  it.each([
    ["another volume", [{ ...mounts[0]!, source: "other" }, mounts[1]!]],
    ["a subpath of the volume", [{ ...mounts[0]!, subpath: "x" }, mounts[1]!]],
    ["another file", [mounts[0]!, { ...mounts[1]!, source: "/etc/passwd" }]],
    [
      "the file's path under another folder",
      [mounts[0]!, { ...mounts[1]!, source: `/mnt/copy${FILES}/alchemy-config` }],
    ],
    ["a mount on an absent path", [...mounts, { type: "bind", source: "/x", target: "/gone" }]],
  ])("fails with %s", (_, running) => {
    expect(runsMounts(check, running)).toBe(false);
  });
});

describe("Application mounts reconcile", () => {
  it.live("creates the volume and file, checks the file, deploys and verifies the mounts", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([]);
      const fresh = {
        ...output,
        mounts: undefined,
        rollout: { ...output.rollout!, mounts: undefined },
      };
      const result = yield* reconcile(fresh, { ...props, rollout: quick }).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "mounts.create": 2, "application.deploy": 1 });
      expect(fake.bodies["mounts.create"]).toEqual([
        {
          serviceId: "a1",
          serviceType: "application",
          type: "volume",
          mountPath: "/data",
          volumeName: `${APP}-data`,
        },
        {
          serviceId: "a1",
          serviceType: "application",
          type: "file",
          mountPath: "/app/config.json",
          filePath: "alchemy-config",
          content: '{"v":1}',
        },
      ]);
      expect(fake.calls["mounts.readFileContent"]).toBe(1);
      expect(result.mounts).toEqual([
        {
          key: "data",
          mountId: "m-new-0",
          type: "volume",
          mountPath: "/data",
          volumeName: `${APP}-data`,
        },
        {
          key: "config",
          mountId: "m-new-1",
          type: "file",
          mountPath: "/app/config.json",
          filePath: "alchemy-config",
        },
      ]);
      expect(result.mountsUnsettled).toBe(undefined);
      expect(result.rollout?.mounts).toEqual(mountsComponent(result.mounts!));
      expect(JSON.stringify(result)).not.toContain('{"v":1}');
    }),
  );

  it.effect("writes nothing and deploys nothing when the mounts and files match", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()]);
      const result = yield* reconcile(output, props).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
      expect(fake.calls["mounts.readFileContent"]).toBe(1);
      expect(result.mounts).toEqual(managed);
    }),
  );

  it.live("writes new content in place, reads it back, and deploys so a restart reads it", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()]);
      const { notes, session } = noteTaker();
      const result = yield* Effect.flatMap(
        providerOf<Application>("Dokploy.Application"),
        (provider) =>
          provider.reconcile({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            news: { ...withContent('{"v":2}'), rollout: quick },
            olds: props,
            output,
            session,
            bindings: [],
          }),
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "mounts.update": 1, "application.deploy": 1 });
      expect(fake.bodies["mounts.update"]).toEqual([{ mountId: "m-config", content: '{"v":2}' }]);
      expect(result.deploymentId).not.toBe(output.deploymentId);
      expect(result.rolloutPending).toBe(undefined);
      expect(result.rollout).toEqual(output.rollout);
      expect(JSON.stringify([result, notes])).not.toContain('{"v":2}');
    }),
  );

  it.live(
    "records the rollout pending before new content, and deploys after an interrupted one",
    () =>
      Effect.gen(function* () {
        const news = {
          ...withContent('{"v":2}'),
          rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
        } satisfies ApplicationProps;
        // The fake never lists the deploy, so the rollout fails after the write.
        const { fake } = fakeApp([volumeRow(), fileRow()], { "deployment.all": ok([]) });
        const attr = yield* Effect.gen(function* () {
          yield* Effect.flip(reconcile(output, news));
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
          return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
        }).pipe(provide(fake, { Res: engineRow(output) }));
        expect(written(fake.calls)).toEqual({ "mounts.update": 1, "application.deploy": 1 });
        expect(attr.rolloutPending).toBe(true);
        expect(attr.rollout).toEqual(output.rollout);
        expect(JSON.stringify(attr)).not.toContain('{"v":2}');

        // The row and file already hold the content, and the props are the
        // same: only the pending rollout says the container has not read it.
        const again = fakeApp([volumeRow(), fileRow({ content: '{"v":2}' })]);
        const retry = { ...news, rollout: quick };
        expect(yield* diff(attr, retry, retry).pipe(provide(again.fake))).toEqual({
          action: "update",
        });
        const result = yield* reconcile(attr, retry, retry).pipe(provide(again.fake));
        expect(written(again.fake.calls)).toEqual({ "application.deploy": 1 });
        expect(result.rolloutPending).toBe(undefined);
      }),
  );

  it.live(
    "deploys new content the dashboard already wrote, and keeps it pending until it succeeds",
    () =>
      Effect.gen(function* () {
        const news = {
          ...withContent('{"v":2}'),
          rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
        } satisfies ApplicationProps;
        const already = [volumeRow(), fileRow({ content: '{"v":2}' })];
        // The fake never lists the deploy, so the rollout fails.
        const { fake } = fakeApp(already, { "deployment.all": ok([]) });
        const { attr, error } = yield* Effect.gen(function* () {
          const error = yield* Effect.flip(reconcile(output, news));
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
          return { attr: (row as unknown as { readonly attr: ApplicationAttributes }).attr, error };
        }).pipe(provide(fake, { Res: engineRow(output) }));
        expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
        expect(attr.rolloutPending).toBe(true);
        expect(JSON.stringify([attr, error.message])).not.toContain('{"v":2}');

        const again = fakeApp(already);
        const retry = { ...news, rollout: quick };
        const result = yield* reconcile(attr, retry, retry).pipe(provide(again.fake));
        expect(written(again.fake.calls)).toEqual({ "application.deploy": 1 });
        expect(result.rolloutPending).toBe(undefined);
        expect(JSON.stringify(result)).not.toContain('{"v":2}');
      }),
  );

  it.live("deploys new content the dashboard already wrote, though nothing is written", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow({ content: '{"v":2}' })]);
      const news = { ...withContent('{"v":2}'), rollout: quick };
      const result = yield* reconcile(output, news).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
      expect(result.deploymentId).not.toBe(output.deploymentId);
      expect(JSON.stringify(result)).not.toContain('{"v":2}');
    }),
  );

  it.effect("writes the content again when the file on the server differs from the row", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()], {}, () => "tampered");
      const error = yield* Effect.flip(reconcile(output, props).pipe(provide(fake)));
      // The fake's disk keeps the other content, so the read back fails.
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationMountContentUnverified",
        key: "config",
        mountId: "m-config",
      });
      expect(written(fake.calls)).toEqual({ "mounts.update": 1 });
      expect(error.message).not.toContain("tampered");
      expect(error.message).not.toContain('{"v":1}');
    }),
  );

  it.live(
    "removes a dropped mount, keeps its volume, and checks the service no longer mounts it",
    () =>
      Effect.gen(function* () {
        const { fake, rows } = fakeApp([volumeRow(), fileRow()]);
        const { config: _, ...rest } = props.mounts!;
        const result = yield* reconcile(output, { ...props, mounts: rest, rollout: quick }).pipe(
          provide(fake),
        );
        expect(written(fake.calls)).toEqual({ "mounts.remove": 1, "application.deploy": 1 });
        expect(rows()).toEqual([volumeRow()]);
        expect(result.mounts).toEqual([managed[0]]);
        expect(fake.calls["dockerVolume.removeVolume"]).toBe(undefined);
      }),
  );

  it.effect.each([
    ["an unmanaged mount on a declared path", [volumeRow({ mountId: "x", volumeName: "theirs" })]],
    ["a managed volume swapped in the dashboard", [volumeRow({ volumeName: "theirs" }), fileRow()]],
  ] as const)("refuses %s before any write", ([, live]) =>
    Effect.gen(function* () {
      const { fake } = fakeApp(live);
      const error = yield* Effect.flip(
        reconcile(output, { ...props, description: "new" }).pipe(provide(fake)),
      );
      expect(error._tag).toMatch(/^Dokploy\.ApplicationMount(Conflict|Changed)$/);
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses a new volume name for a key before any write", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()]);
      const news: ApplicationProps = {
        ...props,
        mounts: {
          ...props.mounts,
          data: { type: "volume", mountPath: "/data", volumeName: "fresh" },
        },
      };
      const error = yield* Effect.flip(reconcile(output, news).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationMountChanged",
        reason: "volumeName",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses mounts on a Swarm of more than one node before any write", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([], {
        "swarm.getNodes": ok([
          { ID: "n1", Status: "Ready", Availability: "Active" },
          { ID: "n2", Status: "Ready", Availability: "Active" },
        ]),
      });
      const error = yield* Effect.flip(
        reconcile({ ...output, mounts: undefined }, props).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationMountsNeedSingleNode", nodes: 2 });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("leaves the mounts alone and reads no file when the props omit them", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow({ mountId: "theirs" })]);
      const { mounts: _, ...rest } = props;
      const result = yield* reconcile(output, rest).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
      expect(fake.calls["mounts.readFileContent"]).toBe(undefined);
      expect(result.mounts).toEqual(managed);
    }),
  );

  it.effect(
    "refuses a deploy of recorded mounts the props omit on a Swarm of more than one node",
    () =>
      Effect.gen(function* () {
        const { fake } = fakeApp([volumeRow(), fileRow()], {
          "swarm.getNodes": ok([
            { ID: "n1", Status: "Ready", Availability: "Active" },
            { ID: "n2", Status: "Ready", Availability: "Active" },
          ]),
        });
        const { mounts: _, ...rest } = props;
        const error = yield* Effect.flip(
          reconcile(output, { ...rest, replicas: 2 }).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationMountsNeedSingleNode",
          nodes: 2,
        });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.effect("refuses a deploy of a recorded volume swapped in the dashboard when omitted", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow({ volumeName: "theirs" }), fileRow()]);
      const { mounts: _, ...rest } = props;
      const error = yield* Effect.flip(
        reconcile(output, { ...rest, replicas: 2 }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationMountChanged", key: "data" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect(
    "records the paths of an interrupted create as unsettled, and refuses a row left there",
    () =>
      Effect.gen(function* () {
        const fresh = { ...output, mounts: undefined };
        const { fake } = fakeApp([], {
          "mounts.create": () => ({ status: 500, body: { message: "boom" } }),
        });
        const attr = yield* Effect.gen(function* () {
          yield* Effect.flip(reconcile(fresh, props));
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
          return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
        }).pipe(provide(fake, { Res: engineRow(fresh) }));
        expect(written(fake.calls)).toEqual({ "mounts.create": 1 });
        expect(attr.mountsUnsettled).toEqual(["/data", "/app/config.json"]);
        expect(attr.rolloutPending).toBe(true);

        // The lost create may have made the row; nothing proves it is ours.
        const { mounts: _, ...rest } = props;
        const left = fakeApp([volumeRow({ mountId: "maybe-ours" })]);
        const error = yield* Effect.flip(reconcile(attr, rest).pipe(provide(left.fake)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationMountConflict",
          mountId: "maybe-ours",
        });
        expect(written(left.fake.calls)).toEqual({});
      }),
  );
});

describe("Application mounts after an interrupted first mount", () => {
  // A run made the first mounts and stopped before its deploy: the service
  // still mounts nothing and runs Dokploy's placement for no mounts.
  const pending: ApplicationAttributes = {
    ...output,
    rollout: { ...output.rollout!, mounts: undefined },
    rolloutPending: true,
  };
  const twoNodes = {
    "swarm.getNodes": ok([
      { ID: "n1", Status: "Ready", Availability: "Active" },
      { ID: "n2", Status: "Ready", Availability: "Active" },
    ]),
  };

  it.live.each([undefined, "67108864"])(
    "deploys the pending mounts with shmSize %s, pinning the service to the manager",
    (shmSize) =>
      Effect.gen(function* () {
        const { fake } = fakeApp([volumeRow(), fileRow()], {}, undefined, {
          running: [],
          ...(shmSize === undefined ? {} : { shmSize }),
        });
        const result = yield* reconcile(pending, { ...props, rollout: quick }).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
        expect(result.rolloutPending).toBe(undefined);
        expect(result.rollout?.mounts).toEqual(mountsComponent(managed));
      }),
  );

  it.live("deploys a retry that drops the pending mounts", () =>
    Effect.gen(function* () {
      const { fake, rows } = fakeApp([volumeRow(), fileRow()], {}, undefined, { running: [] });
      const result = yield* reconcile(pending, { ...props, mounts: {}, rollout: quick }).pipe(
        provide(fake),
      );
      expect(written(fake.calls)).toEqual({ "mounts.remove": 2, "application.deploy": 1 });
      expect(rows()).toEqual([]);
      expect(result.mounts).toEqual([]);
    }),
  );

  const theirs = fileRow({ mountId: "theirs", mountPath: "/x", filePath: "x" });
  it.effect.each([
    ["no rollout is pending", { ...pending, rolloutPending: undefined }, [], props],
    ["the last rollout deployed mounts", { ...pending, rollout: output.rollout }, [], props],
    ["a mount state does not record is live", pending, [theirs], props],
  ] as const)("refuses the placement when %s", ([, current, extra, news]) =>
    Effect.gen(function* () {
      const live = [volumeRow(), fileRow(), ...extra];
      const { fake } = fakeApp(live, {}, undefined, { running: [] });
      const error = yield* Effect.flip(
        reconcile(current, { ...news, replicas: 2 }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "placement" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses a retry that drops the pending mounts on a Swarm of two nodes", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()], twoNodes, undefined, { running: [] });
      const error = yield* Effect.flip(
        reconcile(pending, { ...props, mounts: {} }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationMountsNeedSingleNode", nodes: 2 });
      expect(written(fake.calls)).toEqual({});
    }),
  );
});

describe("Application mounts when the service is gone", () => {
  const DATA = APP + "-data";
  // A deploy is due, as after one that stopped part way.
  const pending: ApplicationAttributes = { ...output, rolloutPending: true };
  const volumes = (...names: ReadonlyArray<string>) => ({
    "dockerVolume.getVolumes": ok(names.map((Name) => ({ Name }))),
  });
  const { mounts: _, ...omitted } = props;
  const withCache: ApplicationProps = {
    ...props,
    mounts: { ...props.mounts, cache: { type: "volume", mountPath: "/cache" } },
  };

  it.effect.each([
    ["the volume listing is empty", props, volumes()],
    ["the props omit mounts", omitted, volumes(APP + "-other")],
  ] as const)("refuses to deploy on a new volume when %s", ([, news, extra]) =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()], extra, undefined, { gone: true });
      const error = yield* Effect.flip(reconcile(pending, news).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationMountVolumeMissing",
        key: "data",
        volumeName: DATA,
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live.each([
    ["the deployed volume is listed", props],
    ["a new volume is not listed yet", withCache],
  ] as const)("deploys when %s", ([, news]) =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()], volumes(DATA), undefined, { gone: true });
      const result = yield* reconcile(pending, { ...news, rollout: quick }).pipe(provide(fake));
      expect(fake.calls["application.deploy"]).toBe(1);
      // Once before any write, and again on the rollout's baseline.
      expect(fake.calls["dockerVolume.getVolumes"]).toBe(2);
      expect(result.rolloutPending).toBe(undefined);
    }),
  );

  it.live(
    "records the volumes an omitted retry deployed, and refuses a deploy after their loss",
    () =>
      Effect.gen(function* () {
        // A first mount whose deploy failed: the last rollout mounted nothing.
        const first: ApplicationAttributes = {
          ...pending,
          rollout: { ...output.rollout!, mounts: undefined },
        };
        const retry = fakeApp([volumeRow(), fileRow()], {}, undefined, { running: [] });
        const retried = yield* reconcile(first, { ...omitted, rollout: quick }, omitted).pipe(
          provide(retry.fake),
        );
        expect(written(retry.fake.calls)).toEqual({ "application.deploy": 1 });
        expect(retried.rollout?.mounts).toEqual(mountsComponent(managed));
        expect(retried.mounts).toEqual(managed);

        // Omitting the mounts again deploys nothing.
        const same = fakeApp([volumeRow(), fileRow()]);
        yield* reconcile(retried, omitted, omitted).pipe(provide(same.fake));
        expect(written(same.fake.calls)).toEqual({});

        const lost = fakeApp([volumeRow(), fileRow()], volumes(), undefined, { gone: true });
        const error = yield* Effect.flip(
          reconcile(
            retried,
            { ...omitted, source: { type: "docker", image: "traefik/whoami:v1.11" } },
            omitted,
          ).pipe(provide(lost.fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationMountVolumeMissing",
          key: "data",
          volumeName: DATA,
        });
        expect(written(lost.fake.calls)).toEqual({});
      }),
  );

  it.live.each([
    ["refuses the deploy when the volume is missing", volumes(), 0],
    ["deploys when the volume is listed", volumes(DATA), 1],
  ] as const)(
    "checks a service found before the writes and gone at the rollout's baseline: %s",
    ([, extra, sent]) =>
      Effect.gen(function* () {
        const app = fakeApp([volumeRow(), fileRow()], {
          ...extra,
          "application.update": () => {
            app.lose();
            return ok(true);
          },
        });
        const result = yield* Effect.exit(
          reconcile(pending, { ...props, name: "web2", rollout: quick }).pipe(provide(app.fake)),
        );
        expect(app.fake.calls["application.update"]).toBe(1);
        expect(app.fake.calls["dockerVolume.getVolumes"]).toBe(1);
        expect(app.fake.calls["application.deploy"] ?? 0).toBe(sent);
        if (sent === 0) {
          expect(result).toMatchObject({
            _tag: "Failure",
            cause: {
              reasons: [{ error: { _tag: "Dokploy.ApplicationMountVolumeMissing", key: "data" } }],
            },
          });
        } else expect(result._tag).toBe("Success");
      }),
  );

  it.live.each([
    ["refuses the second deploy when the new volume is missing", volumes(DATA), 1, "cache"],
    ["deploys twice when both volumes are listed", volumes(DATA, APP + "-cache"), 2, undefined],
  ] as const)(
    "checks the volumes the first port round verified when the service is gone at the second: %s",
    ([, extra, sent, missing]) =>
      Effect.gen(function* () {
        let lostAfterFirst = false;
        const app = fakeApp([volumeRow(), fileRow()], {
          ...extra,
          // The check after the first round's success reads the row once.
          "application.one": () => {
            if (app.deploys() === 1 && !lostAfterFirst) {
              lostAfterFirst = true;
              app.lose();
            }
            return ok(detail(app.rows()));
          },
        });
        const result = yield* Effect.exit(
          reconcile({ ...pending, portsPending: true }, { ...withCache, rollout: quick }).pipe(
            provide(app.fake),
          ),
        );
        expect(lostAfterFirst).toBe(true);
        expect(app.fake.calls["application.deploy"]).toBe(sent);
        if (missing !== undefined) {
          expect(result).toMatchObject({
            _tag: "Failure",
            cause: {
              reasons: [{ error: { _tag: "Dokploy.ApplicationMountVolumeMissing", key: missing } }],
            },
          });
        } else expect(result._tag).toBe("Success");
      }),
  );

  it.live.each([
    ["refuses the second deploy when the new volume is missing", volumes(DATA), 1, "cache"],
    ["deploys twice when the new volume is listed", volumes(DATA, APP + "-cache"), 2, undefined],
  ] as const)(
    "checks a new volume the first port round verified when the same service drops it: %s",
    ([, extra, sent, missing]) =>
      Effect.gen(function* () {
        let detachedAfterFirst = false;
        const app = fakeApp([volumeRow(), fileRow()], {
          ...extra,
          // As a rollback after the first round's success, on the same service.
          "application.one": () => {
            if (app.deploys() === 1 && !detachedAfterFirst) {
              detachedAfterFirst = true;
              app.detach("/cache");
            }
            return ok(detail(app.rows()));
          },
        });
        const result = yield* Effect.exit(
          reconcile({ ...pending, portsPending: true }, { ...withCache, rollout: quick }).pipe(
            provide(app.fake),
          ),
        );
        expect(detachedAfterFirst).toBe(true);
        expect(app.fake.calls["application.deploy"]).toBe(sent);
        if (missing !== undefined) {
          expect(result).toMatchObject({
            _tag: "Failure",
            cause: {
              reasons: [{ error: { _tag: "Dokploy.ApplicationMountVolumeMissing", key: missing } }],
            },
          });
        } else expect(result._tag).toBe("Success");
      }),
  );

  const CACHE = APP + "-cache";
  // Declared again with one more new volume, which no rollout mounted yet.
  const withLogs: ApplicationProps = {
    ...withCache,
    mounts: { ...withCache.mounts, logs: { type: "volume", mountPath: "/logs" } },
  };
  it.live.each([
    ["refuses a declared retry when the new volume is missing", withLogs, volumes(DATA), "cache"],
    [
      "refuses a retry that omits mounts when the new volume is missing",
      omitted,
      volumes(DATA),
      "cache",
    ],
    [
      "deploys a declared retry once the new volume is back",
      withLogs,
      volumes(DATA, CACHE),
      undefined,
    ],
    [
      "deploys a retry that omits mounts once the new volume is back",
      omitted,
      volumes(DATA, CACHE),
      undefined,
    ],
  ] as const)(
    "keeps the volumes the first port round verified for a retry after the second failed: %s",
    ([, news, extra, missing]) =>
      Effect.gen(function* () {
        const start: ApplicationAttributes = { ...pending, portsPending: true };
        let lostAfterFirst = false;
        const first = fakeApp([volumeRow(), fileRow()], {
          ...volumes(DATA),
          "application.one": () => {
            if (first.deploys() === 1 && !lostAfterFirst) {
              lostAfterFirst = true;
              first.lose();
            }
            return ok(detail(first.rows()));
          },
        });
        const saved = yield* Effect.gen(function* () {
          const error = yield* Effect.flip(reconcile(start, { ...withCache, rollout: quick }));
          expect(error).toMatchObject({
            _tag: "Dokploy.ApplicationMountVolumeMissing",
            key: "cache",
          });
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
          return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
        }).pipe(provide(first.fake, { Res: engineRow(start) }));
        expect(first.fake.calls["application.deploy"]).toBe(1);
        // The round that succeeded is recorded; the rollout stays pending,
        // and `rollout` still names the last one that finished.
        expect(saved).toMatchObject({
          rolloutPending: true,
          portsPending: true,
          rollout: output.rollout,
        });
        expect([...(saved.volumesVerified ?? [])].sort()).toEqual([CACHE, DATA].sort());

        // The service is still gone on the retry.
        const retry = fakeApp(first.rows(), extra, undefined, { gone: true });
        const result = yield* Effect.exit(
          reconcile(saved, { ...news, rollout: quick }, withCache).pipe(provide(retry.fake)),
        );
        if (missing !== undefined) {
          expect(result).toMatchObject({
            _tag: "Failure",
            cause: {
              reasons: [{ error: { _tag: "Dokploy.ApplicationMountVolumeMissing", key: missing } }],
            },
          });
          expect(written(retry.fake.calls)).toEqual({});
        } else {
          expect(result).toMatchObject({ _tag: "Success" });
          expect(retry.fake.calls["application.deploy"]).toBeGreaterThan(0);
          if (result._tag === "Success") {
            expect(result.value.volumesVerified).toBe(undefined);
            expect(result.value.rolloutPending).toBe(undefined);
            expect(result.value.rollout?.mounts?.some((entry) => entry.includes(CACHE))).toBe(true);
          }
        }
      }),
  );

  describe("a deployed volume whose row was deleted", () => {
    const files: ApplicationProps["mounts"] = { config: props.mounts!.config! };
    const configOnly = mountsComponent([managed[1]!]);
    // An unrelated rollout that omits mounts, after the volume's row was
    // deleted in the dashboard, leaves the volume off the service.
    const detach = Effect.gen(function* () {
      const app = fakeApp([fileRow()], {}, undefined, { running: [volumeRow(), fileRow()] });
      const result = yield* reconcile(
        { ...output, rolloutPending: true },
        { ...omitted, rollout: quick },
        omitted,
      ).pipe(provide(app.fake));
      expect(written(app.fake.calls)).toEqual({ "application.deploy": 1 });
      return result;
    });

    it.live("keeps the volume known through omitted, no-op and metadata reconciles", () =>
      Effect.gen(function* () {
        const detached = yield* detach;
        expect(detached.rollout?.mounts).toEqual(configOnly);
        expect(detached.mounts).toEqual(managed);
        expect(detached.volumesDetached).toEqual([DATA]);

        // Omitting the mounts again deploys nothing and forgets nothing.
        const same = fakeApp([fileRow()], {}, undefined, { running: [fileRow()] });
        const again = yield* reconcile(detached, omitted, omitted).pipe(provide(same.fake));
        expect(written(same.fake.calls)).toEqual({});
        expect(again.volumesDetached).toEqual([DATA]);

        const renamed = fakeApp([fileRow()], {}, undefined, { running: [fileRow()] });
        const metadata = yield* reconcile(again, { ...omitted, name: "web2" }, omitted).pipe(
          provide(renamed.fake),
        );
        expect(written(renamed.fake.calls)).toEqual({ "application.update": 1 });
        expect(metadata.volumesDetached).toEqual([DATA]);
        expect(metadata.rollout).toEqual(detached.rollout);
      }),
    );

    it.live.each([
      ["the service is gone too", { gone: true }],
      ["the service no longer mounts it", { running: [fileRow()] }],
    ] as const)("refuses to mount the volume again when it is missing and %s", ([, service]) =>
      Effect.gen(function* () {
        const detached = yield* detach;
        const lost = fakeApp([fileRow()], volumes(), undefined, service);
        const error = yield* Effect.flip(
          reconcile(detached, { ...props, rollout: quick }, omitted).pipe(provide(lost.fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationMountVolumeMissing",
          key: "data",
          volumeName: DATA,
        });
        expect(written(lost.fake.calls)).toEqual({});
      }),
    );

    it.live("refuses after an interrupted omitted rollout left the volume off the service", () =>
      Effect.gen(function* () {
        // The deploy succeeded but the reconcile stopped before recording it.
        const lost = fakeApp([fileRow()], volumes(), undefined, { running: [fileRow()] });
        const error = yield* Effect.flip(
          reconcile(
            { ...output, rolloutPending: true },
            { ...props, rollout: quick },
            omitted,
          ).pipe(provide(lost.fake)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationMountVolumeMissing", key: "data" });
        expect(written(lost.fake.calls)).toEqual({});
      }),
    );

    it.live("mounts the volume again once it is listed", () =>
      Effect.gen(function* () {
        const detached = yield* detach;
        const back = fakeApp([fileRow()], volumes(DATA), undefined, { running: [fileRow()] });
        const result = yield* reconcile(detached, { ...props, rollout: quick }, omitted).pipe(
          provide(back.fake),
        );
        expect(written(back.fake.calls)).toEqual({ "mounts.create": 1, "application.deploy": 1 });
        // Once before any write, and again on the rollout's baseline.
        expect(back.fake.calls["dockerVolume.getVolumes"]).toBe(2);
        expect(result.rollout?.mounts?.some((entry) => entry.includes(DATA))).toBe(true);
        expect(result.volumesDetached).toBe(undefined);
      }),
    );

    it.live("forgets the volume once the props drop its key", () =>
      Effect.gen(function* () {
        const detached = yield* detach;
        const drop = fakeApp([fileRow()], {}, undefined, { running: [fileRow()] });
        const released = yield* reconcile(detached, { ...props, mounts: files }, props).pipe(
          provide(drop.fake),
        );
        expect(written(drop.fake.calls)).toEqual({});
        expect(released.mounts).toEqual([managed[1]]);
        expect(released.volumesDetached).toBe(undefined);

        // Declared again, it is a new mount, which no rollout mounted.
        const fresh = fakeApp([fileRow()], volumes(), undefined, { running: [fileRow()] });
        const result = yield* reconcile(released, { ...props, rollout: quick }).pipe(
          provide(fresh.fake),
        );
        expect(written(fresh.fake.calls)).toEqual({ "mounts.create": 1, "application.deploy": 1 });
        expect(fresh.fake.calls["dockerVolume.getVolumes"]).toBe(undefined);
        expect(result.rollout?.mounts?.some((entry) => entry.includes(DATA))).toBe(true);
      }),
    );

    describe("restored by a run that makes another mount first", () => {
      const CACHE = APP + "-cache";
      // A new key ordered before the gone one, so it is created first.
      const cacheFirst: ApplicationProps = {
        ...props,
        mounts: { cache: { type: "volume", mountPath: "/cache" }, ...props.mounts },
      };
      const { data: _, ...withoutData } = cacheFirst.mounts!;
      const dataOf = (mounts: ReadonlyArray<ApplicationMount> | undefined) =>
        (mounts ?? []).filter((mount) => mount.key === "data");

      // The run stops after the cache mount's checkpoint, before data is
      // made again; the retry omits mounts and succeeds.
      const interrupted = (start: ApplicationAttributes, service: { readonly gone?: boolean }) =>
        Effect.gen(function* () {
          const first = fakeApp(
            [fileRow()],
            {
              ...volumes(DATA),
              "application.one": () =>
                first.fake.calls["mounts.create"] === 1
                  ? notFound("application.one", "Service not found")
                  : ok(detail(first.rows())),
            },
            undefined,
            { running: [fileRow()], ...service },
          );
          const saved = yield* Effect.gen(function* () {
            const exit = yield* Effect.exit(reconcile(start, { ...cacheFirst, rollout: quick }));
            expect(exit._tag).toBe("Failure");
            const state = yield* yield* State.State;
            const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
            return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
          }).pipe(provide(first.fake, { Res: engineRow(start) }));
          expect(written(first.fake.calls)).toEqual({ "mounts.create": 1 });

          const retry = fakeApp(first.rows(), {}, undefined, { running: [fileRow()], ...service });
          const retried = yield* reconcile(saved, { ...omitted, rollout: quick }, cacheFirst).pipe(
            provide(retry.fake),
          );
          expect(written(retry.fake.calls)).toEqual({ "application.deploy": 1 });
          return { saved, retried, rows: retry.rows() };
        });

      it.live("keeps the volume known through the checkpoint and an omitted retry", () =>
        Effect.gen(function* () {
          const { saved, retried, rows } = yield* interrupted(yield* detach, {});
          // The checkpoint still records data, with the gone row's ID.
          expect(dataOf(saved.mounts)).toEqual([managed[0]]);
          expect(saved.volumesDetached).toEqual([DATA]);
          expect(retried.volumesDetached).toEqual([DATA]);
          expect(retried.rollout?.mounts?.some((entry) => entry.includes(DATA))).toBe(false);

          // Declared again after the volume is lost, it is refused.
          const lost = fakeApp(rows, volumes(CACHE), undefined, { running: rows });
          const error = yield* Effect.flip(
            reconcile(retried, { ...cacheFirst, rollout: quick }, omitted).pipe(provide(lost.fake)),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.ApplicationMountVolumeMissing",
            key: "data",
            volumeName: DATA,
          });
          expect(written(lost.fake.calls)).toEqual({});

          // Once listed again, data is made on a new row, which replaces
          // the gone one in state.
          const back = fakeApp(rows, volumes(DATA, CACHE), undefined, { running: rows });
          const restored = yield* reconcile(
            retried,
            { ...cacheFirst, rollout: quick },
            omitted,
          ).pipe(provide(back.fake));
          expect(written(back.fake.calls)).toEqual({ "mounts.create": 1, "application.deploy": 1 });
          const ids = (restored.mounts ?? []).map((mount) => mount.mountId);
          expect(new Set(ids).size).toBe(ids.length);
          expect(dataOf(restored.mounts)).toEqual([{ ...managed[0]!, mountId: "m-new-1" }]);
          expect(restored.rollout?.mounts?.some((entry) => entry.includes(DATA))).toBe(true);
          expect(restored.volumesDetached).toBe(undefined);
        }),
      );

      it.live("forgets the volume once the props drop its key", () =>
        Effect.gen(function* () {
          const { retried, rows } = yield* interrupted(yield* detach, {});
          const drop = fakeApp(rows, {}, undefined, { running: rows });
          const released = yield* reconcile(
            retried,
            { ...props, mounts: withoutData, rollout: quick },
            omitted,
          ).pipe(provide(drop.fake));
          // The file's content is not known from the omitted props, so it deploys.
          expect(written(drop.fake.calls)).toEqual({ "application.deploy": 1 });
          expect(dataOf(released.mounts)).toEqual([]);
          expect(released.volumesDetached).toBe(undefined);

          // Declared again, it is a new mount, which no rollout mounted.
          const fresh = fakeApp(rows, volumes(), undefined, { running: rows });
          const result = yield* reconcile(released, { ...cacheFirst, rollout: quick }).pipe(
            provide(fresh.fake),
          );
          expect(fresh.fake.calls["dockerVolume.getVolumes"]).toBe(undefined);
          expect(result.rollout?.mounts?.some((entry) => entry.includes(DATA))).toBe(true);
          expect(written(fresh.fake.calls)).toEqual({
            "mounts.create": 1,
            "application.deploy": 1,
          });
        }),
      );

      it.live("knows no volume when the application was never deployed", () =>
        Effect.gen(function* () {
          const start: ApplicationAttributes = {
            ...output,
            rollout: { ...output.rollout!, mounts: undefined },
            rolloutPending: true,
            neverDeployed: true,
          };
          const { saved, retried, rows } = yield* interrupted(start, { gone: true });
          expect(dataOf(saved.mounts)).toEqual([managed[0]]);
          expect(saved.volumesDetached).toBe(undefined);
          expect(retried.volumesDetached).toBe(undefined);

          // Nothing ever mounted data, so an empty listing does not stop it.
          const fresh = fakeApp(rows, volumes(), undefined, { running: rows });
          const result = yield* reconcile(retried, { ...cacheFirst, rollout: quick }, omitted).pipe(
            provide(fresh.fake),
          );
          expect(written(fresh.fake.calls)).toEqual({
            "mounts.create": 1,
            "application.deploy": 1,
          });
          expect(result.rollout?.mounts?.some((entry) => entry.includes(DATA))).toBe(true);
        }),
      );
    });
  });
});

describe("Application mounts diff", () => {
  it.effect("finds no change for the same mounts and content", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()]);
      expect(yield* diff(output, props).pipe(provide(fake))).toBe(undefined);
    }),
  );

  it.effect.each([
    ["new content", { config: { type: "file", mountPath: "/app/config.json", content: "x" } }],
    ["a moved volume", { data: { type: "volume", mountPath: "/var/data" } }],
    ["a new key", { cache: { type: "volume", mountPath: "/cache" } }],
  ] as const)("updates for %s", ([, change]) =>
    Effect.gen(function* () {
      const { fake } = fakeApp([volumeRow(), fileRow()]);
      const news = { ...props, mounts: { ...props.mounts, ...change } };
      expect(yield* diff(output, news).pipe(provide(fake))).toEqual({ action: "update" });
    }),
  );

  it.effect.each([
    ["a file changed on the server", [volumeRow(), fileRow()], () => "tampered"],
    ["a managed row gone", [fileRow()], undefined],
    [
      "a managed row moved in the dashboard",
      [volumeRow({ mountPath: "/x" }), fileRow()],
      undefined,
    ],
    ["a managed volume swapped", [volumeRow({ volumeName: "theirs" }), fileRow()], undefined],
    [
      "an unmanaged row on a declared path",
      [
        volumeRow(),
        fileRow(),
        volumeRow({ mountId: "x", mountPath: "/app/config.json", volumeName: "theirs" }),
      ],
      undefined,
    ],
  ] as const)("updates unchanged props for %s", ([, live, disk]) =>
    Effect.gen(function* () {
      const { fake } = fakeApp(live, {}, disk);
      expect(yield* diff(output, props).pipe(provide(fake))).toEqual({ action: "update" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("updates props that omit mounts when a recorded volume was swapped", () =>
    Effect.gen(function* () {
      const { mounts: _, ...rest } = props;
      const { fake } = fakeApp([volumeRow({ volumeName: "theirs" }), fileRow()]);
      expect(yield* diff(output, rest, rest).pipe(provide(fake))).toEqual({ action: "update" });
      const same = fakeApp([volumeRow(), fileRow()]);
      expect(yield* diff(output, rest, rest).pipe(provide(same.fake))).toBe(undefined);
      expect(same.fake.calls["mounts.readFileContent"]).toBe(undefined);
    }),
  );
});

describe("Application mounts replacement", () => {
  const { mounts: _, ...omitted } = props;
  const files: ApplicationProps["mounts"] = { config: props.mounts!.config! };
  const fileOnly: ApplicationAttributes = {
    ...output,
    mounts: [managed[1]!],
  };

  it.effect.each([
    ["recorded volumes", output, props],
    ["recorded volumes the props omit", output, omitted],
    [
      "a volume an interrupted deploy may have made",
      { ...fileOnly, mountsUnsettled: ["/data"] },
      { ...props, mounts: files },
    ],
    ["a volume the props declare", fileOnly, props],
  ] as const)("refuses to replace a gone application with %s", ([, current, news]) =>
    Effect.gen(function* () {
      const { fake } = fakeApp([], gone);
      const error = yield* Effect.flip(diff(current, news).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationReplacementRefused",
        applicationId: "a1",
        reason: "gone-with-volumes",
      });
      // Drift repair reads the gone application from its stored props.
      const read_ = yield* Effect.flip(read(current, news).pipe(provide(fake)));
      expect(read_).toMatchObject({ reason: "gone-with-volumes" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses to replace a gone application whose mounts are not known yet", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([], gone);
      const news = { ...props, mounts: Effect.succeed(props.mounts) };
      const error = yield* Effect.flip(diff(fileOnly, news).pipe(provide(fake)));
      expect(error).toMatchObject({ reason: "gone-mounts-unknown" });
    }),
  );

  it.effect("replaces a gone application that only had files", () =>
    Effect.gen(function* () {
      const { fake } = fakeApp([], gone);
      expect(yield* diff(fileOnly, { ...props, mounts: files }).pipe(provide(fake))).toEqual({
        action: "replace",
      });
    }),
  );

  it.effect.each([
    ["drift repair", { ...engineRow(output), status: "created" }],
    [
      "a replacement",
      {
        ...engineRow({ ...fileOnly, applicationId: "a0" }),
        status: "replacing",
        instanceId: "instance",
        attr: undefined,
        old: { ...engineRow(output), status: "created", instanceId: "old" },
      },
    ],
  ] as const)("creates nothing in %s of a gone application with volumes", ([, row]) =>
    Effect.gen(function* () {
      const { fake } = fakeApp([], { ...gone, "project.all": ok([]) });
      const { mounts: _, ...rest } = props;
      const error = yield* Effect.flip(
        reconcile(undefined, rest).pipe(provide(fake, { Res: row })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationReplacementRefused",
        applicationId: "a1",
        reason: "gone-with-volumes",
      });
      expect(fake.calls["application.create"]).toBe(undefined);
      expect(written(fake.calls)).toEqual({});
    }),
  );
});

describe("Application mounts destroy", () => {
  it.effect("deletes the application and no mount or volume", () =>
    Effect.gen(function* () {
      let gone = false;
      const { fake } = fakeApp([volumeRow(), fileRow()], {
        "application.one": () =>
          gone
            ? {
                status: 404,
                body: {
                  message: "Service not found",
                  code: "NOT_FOUND",
                  data: { code: "NOT_FOUND", httpStatus: 404, path: "application.one" },
                },
              }
            : ok(detail([volumeRow(), fileRow()])),
        "application.delete": () => {
          gone = true;
          return ok({ applicationId: "a1", name: "web" });
        },
        "docker.getServiceContainersByAppName": ok([]),
      });
      yield* Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          olds: props,
          output,
          session: noteTaker().session,
          bindings: [],
        }),
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
      expect(fake.calls["dockerVolume.removeVolume"]).toBe(undefined);
    }),
  );
});
