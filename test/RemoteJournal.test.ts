import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  type Journal,
  type RowEntry,
  cascadeRefusal,
  emptyJournal,
  foreignRegistrationRefusal,
  hostEntriesFor,
  hostEntryRefusal,
  hostPresenceScript,
  hostRemoved,
  hostSweepScript,
  isResolved,
  journalFileName,
  liveIds,
  loadJournal,
  parseJournal,
  parsePresence,
  placementRefusal,
  recoverIntent,
  saveJournal,
  unresolved,
  updateRow,
  withDisruption,
  withHost,
  withRow,
} from "../probes/remote-journal.ts";
import { REMOTE_PREFIX } from "../probes/remote-lib.ts";

const SCOPE = { origin: "http://127.0.0.1:13000", organizationId: "org-1", address: "45.33.0.7" };
const marker = (role: string) => `${REMOTE_PREFIX}abc123-${role}`;
const APP = marker("app");

const journalWith = (...rows: ReadonlyArray<RowEntry>): Journal =>
  rows.reduce((journal, row) => withRow(journal, row), emptyJournal(SCOPE));

const created = (
  kind: RowEntry["kind"],
  role: string,
  id: string,
  extra: Partial<RowEntry> = {},
): RowEntry => ({
  kind,
  marker: marker(role),
  state: "created",
  id,
  ...extra,
});

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the journal file", () => {
  it("is named per panel origin, organization and address", () => {
    const name = journalFileName(SCOPE);
    expect(name).toMatch(/^probe-journal-[0-9a-f]{16}\.json$/);
    expect(journalFileName({ ...SCOPE, origin: "http://127.0.0.1:14000" })).not.toBe(name);
    expect(journalFileName({ ...SCOPE, organizationId: "org-2" })).not.toBe(name);
    expect(journalFileName({ ...SCOPE, address: "45.33.0.8" })).not.toBe(name);
    expect(name).not.toContain(SCOPE.address);
  });

  it("round-trips through a file readable by its owner only, and an absent file is empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "alchemy-test-journal-"));
    dirs.push(dir);
    const path = join(dir, "nested", journalFileName(SCOPE));
    expect(loadJournal(path, SCOPE)).toEqual(emptyJournal(SCOPE));
    const journal = withDisruption(journalWith(created("server", "main", "srv-1")), {
      sshBlock: { at: "2026-12-05T10:00:00.000Z" },
    });
    saveJournal(path, journal);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadJournal(path, SCOPE)).toEqual(journal);
  });

  it("refuses a journal of another scope, or of unknown form", () => {
    const text = JSON.stringify(journalWith(created("server", "main", "srv-1")));
    expect(parseJournal(text, { ...SCOPE, address: "45.33.0.8" })).toEqual({
      refusal: "the journal belongs to another panel, organization or address",
    });
    expect(parseJournal("{", SCOPE)).toEqual({ refusal: "the journal is not JSON" });
    expect(parseJournal(JSON.stringify({ version: 2 }), SCOPE)).toMatchObject({
      refusal: expect.stringMatching(/form/),
    });
    const odd = {
      ...emptyJournal(SCOPE),
      rows: [{ kind: "schedule", marker: "m", state: "created" }],
    };
    expect(parseJournal(JSON.stringify(odd), SCOPE)).toMatchObject({
      refusal: expect.stringMatching(/unknown form/),
    });
    const dir = mkdtempSync(join(tmpdir(), "alchemy-test-journal-"));
    dirs.push(dir);
    const path = join(dir, "journal.json");
    writeFileSync(path, text);
    expect(() => loadJournal(path, { ...SCOPE, organizationId: "org-2" })).toThrow(
      /cannot be used/,
    );
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});

describe("journal changes", () => {
  it("records an intent, then its id, and uses each marker once", () => {
    let journal = journalWith({
      kind: "application",
      marker: APP,
      state: "intent",
      serverId: "srv-1",
    });
    expect(() => withRow(journal, { kind: "application", marker: APP, state: "intent" })).toThrow(
      /already/,
    );
    journal = updateRow(journal, APP, { state: "created", id: "app-1" });
    expect(journal.rows[0]).toEqual({
      kind: "application",
      marker: APP,
      state: "created",
      id: "app-1",
      serverId: "srv-1",
    });
    expect(liveIds(journal, "application")).toEqual(["app-1"]);
    expect(() => updateRow(journal, marker("other"), { state: "removed" })).toThrow(
      /not in the journal/,
    );
  });

  it("adds host entries once, and marks only the named ones removed", () => {
    const entries = hostEntriesFor("postgres", `${marker("pg")}-aB3dE9`);
    let journal = withHost(emptyJournal(SCOPE), entries);
    journal = withHost(journal, entries);
    expect(journal.host).toHaveLength(2);
    journal = hostRemoved(journal, [entries[0] ?? { kind: "service", name: "" }]);
    expect(unresolved(journal).host).toEqual([{ ...entries[1], state: "pending" }]);
  });

  it("sets and clears disruptions, and is resolved only with nothing left", () => {
    let journal = journalWith(created("server", "main", "srv-1"));
    expect(isResolved(journal)).toBe(false);
    journal = updateRow(journal, marker("main"), { state: "removed" });
    expect(isResolved(journal)).toBe(true);
    journal = withDisruption(journal, { traefikStop: { serverId: "srv-1", at: "t" } });
    expect(unresolved(journal).disruptions).toEqual(["traefikStop"]);
    journal = withDisruption(journal, { traefikStop: undefined });
    expect(journal.disruptions).toEqual({});
    expect(isResolved(journal)).toBe(true);
  });
});

describe("recoverIntent", () => {
  const entry: RowEntry = { kind: "application", marker: APP, state: "intent" };

  it("takes over the one row named with the marker", () => {
    expect(
      recoverIntent(entry, [
        { id: "app-1", name: APP },
        { id: "app-2", name: "prod" },
      ]),
    ).toEqual({
      action: "adopt",
      id: "app-1",
    });
  });

  it("treats no such row as never created, and takes over none of several", () => {
    expect(recoverIntent(entry, [{ id: "app-2", name: "prod" }])).toEqual({ action: "absent" });
    expect(
      recoverIntent(entry, [
        { id: "app-1", name: APP },
        { id: "app-3", name: APP },
      ]),
    ).toMatchObject({
      action: "refuse",
    });
  });

  it("does not take over a row whose name only starts like the marker", () => {
    expect(
      recoverIntent(entry, [
        { id: "app-9", name: `${APP}-copy` },
        { id: "app-8", name: REMOTE_PREFIX },
      ]),
    ).toEqual({
      action: "absent",
    });
  });
});

describe("cascadeRefusal", () => {
  const journal = journalWith(
    created("application", "app", "app-1"),
    created("compose", "compose", "cmp-1"),
  );

  it("allows a row nothing depends on", () => {
    expect(cascadeRefusal("the project", [], journal)).toBeUndefined();
  });

  it("refuses a row holding anything this script did not journal", () => {
    expect(
      cascadeRefusal(
        "the project",
        [
          { kind: "applications", id: "app-1" },
          { kind: "mysql", id: "my-1" },
        ],
        journal,
      ),
    ).toMatch(/holds 1 row\(s\) this script did not create \(mysql\)/);
  });

  it("waits while its own rows still depend on it", () => {
    expect(cascadeRefusal("the project", [{ kind: "compose", id: "cmp-1" }], journal)).toMatch(
      /not removed yet/,
    );
  });
});

describe("placementRefusal", () => {
  const server = created("server", "main", "srv-1");
  const app = created("application", "app", "app-1", { serverId: "srv-1", environmentId: "env-1" });
  const journal = journalWith(server, app);

  it("allows a workload still on the journaled server and environment", () => {
    expect(
      placementRefusal(app, { serverId: "srv-1", environmentId: "env-1" }, journal),
    ).toBeUndefined();
  });

  it("refuses a workload moved to another server or environment, or on a server not created here", () => {
    expect(placementRefusal(app, { serverId: "srv-2", environmentId: "env-1" }, journal)).toMatch(
      /another server/,
    );
    expect(placementRefusal(app, { serverId: null, environmentId: "env-1" }, journal)).toMatch(
      /another server/,
    );
    expect(placementRefusal(app, { serverId: "srv-1", environmentId: "env-2" }, journal)).toMatch(
      /another environment/,
    );
    const foreign = journalWith(app);
    expect(placementRefusal(app, { serverId: "srv-1", environmentId: "env-1" }, foreign)).toMatch(
      /not one this script created/,
    );
  });
});

describe("host entries", () => {
  const appName = `${marker("app")}-aB3dE9`;

  it("name exactly what each row leaves, by Dokploy's paths", () => {
    expect(hostEntriesFor("application", appName)).toEqual([
      { kind: "service", name: appName },
      { kind: "path", name: `/etc/dokploy/applications/${appName}` },
      { kind: "path", name: `/etc/dokploy/logs/${appName}` },
      { kind: "path", name: `/etc/dokploy/traefik/dynamic/${appName}.yml` },
    ]);
    expect(hostEntriesFor("postgres", appName)).toContainEqual({
      kind: "volume",
      name: `${appName}-data`,
    });
    expect(hostEntriesFor("backup", "backup-parse-online-bus-x7Yz")).toEqual([
      { kind: "path", name: "/etc/dokploy/logs/backup-parse-online-bus-x7Yz" },
    ]);
  });

  it("refuse names of any other form", () => {
    expect(
      hostEntryRefusal({ kind: "path", name: `/etc/dokploy/logs/${appName}` }),
    ).toBeUndefined();
    expect(hostEntryRefusal({ kind: "user", name: "alchemy-test-nosudo-abc123" })).toBeUndefined();
    for (const entry of [
      { kind: "path", name: "/etc/dokploy/logs/prod-app" },
      { kind: "path", name: `/etc/dokploy/logs/${REMOTE_PREFIX}*` },
      { kind: "path", name: `/etc/dokploy/logs/${REMOTE_PREFIX}../x` },
      { kind: "path", name: `/etc/dokploy/${appName}` },
      { kind: "path", name: `/etc/dokploy/schedules/${appName}` },
      { kind: "service", name: "dokploy-traefik" },
      { kind: "volume", name: `${appName}'; rm -rf /; '` },
      { kind: "user", name: "root" },
      { kind: "user", name: "alchemy-test-nosudo" + "-x".repeat(20) },
    ] as const) {
      expect(hostEntryRefusal(entry), entry.name).toBeDefined();
    }
  });

  it("sweep exactly the named entries, then check each is gone", () => {
    const entries = [
      ...hostEntriesFor("compose", appName),
      { kind: "user" as const, name: "alchemy-test-nosudo-abc123" },
    ];
    const script = hostSweepScript(entries);
    expect(script).not.toMatch(/\*|grep/);
    expect(script).toContain(`rm -rf -- '/etc/dokploy/compose/${appName}'`);
    expect(script).toContain(`label=com.docker.compose.project=${appName}`);
    expect(script).toContain("userdel --remove 'alchemy-test-nosudo-abc123'");
    expect(script).toContain(`[ -e '/etc/dokploy/logs/${appName}' ] && left=1`);
    expect(script.trim().endsWith('exit "$left"')).toBe(true);
    expect(() => hostSweepScript([{ kind: "service", name: "prod-api" }])).toThrow(
      /refusing to sweep/,
    );
  });

  it("read presence line by line, and refuse output of another form", () => {
    const entries = hostEntriesFor("application", appName);
    expect(hostPresenceScript(entries).split("\n")).toHaveLength(entries.length);
    expect(parsePresence("1\n0\n1\n1\n", 4)).toEqual([true, false, true, true]);
    expect(parsePresence("1\n0\n", 4)).toBeUndefined();
    expect(parsePresence("1\nyes\n1\n1", 4)).toBeUndefined();
    expect(parsePresence("", 0)).toEqual([]);
    expect(() => hostPresenceScript([{ kind: "path", name: "/etc/passwd" }])).toThrow(
      /refusing to read/,
    );
  });
});

describe("foreignRegistrationRefusal", () => {
  const journal = journalWith(created("server", "main", "srv-1"));

  it("allows only this run's rows at the remote's address", () => {
    const servers = [
      { serverId: "srv-1", ipAddress: SCOPE.address },
      { serverId: "srv-9", ipAddress: "45.33.0.99" },
      null,
    ];
    expect(foreignRegistrationRefusal(servers, SCOPE.address, journal)).toBeUndefined();
  });

  it("refuses any other row at that address", () => {
    const servers = [
      { serverId: "srv-1", ipAddress: SCOPE.address },
      { serverId: "srv-2", ipAddress: SCOPE.address },
    ];
    expect(foreignRegistrationRefusal(servers, SCOPE.address, journal)).toMatch(/1 server row/);
    expect(foreignRegistrationRefusal(servers, SCOPE.address, emptyJournal(SCOPE))).toMatch(
      /2 server row/,
    );
  });
});
