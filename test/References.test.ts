import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as ServerApi from "../src/api/server.ts";
import * as References from "../src/internal/References.ts";
import { against, fixtureReply } from "./fakeDokploy.ts";
import { domainRow, fakeReferences, SERVICE_CANARY } from "./fakeReferences.ts";

// What uses SSH keys, registries, Git connections and domains, read across
// the organization against the fake of `fakeReferences.ts`, whose answers
// carry the services' env and pull password and the servers' metrics token.

const fake = fakeReferences();
const read = () =>
  Effect.provide(References.readInventory(), fake.layer) as Effect.Effect<
    References.Inventory,
    unknown
  >;

describe("reference inventory", () => {
  it.effect("finds the services and servers that use a key, a registry or a connection", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addApplication("a1", { sourceType: "git", customGitSSHKeyId: "k1", registryId: "r1" });
      fake.addApplication("a2", { sourceType: "gitea", giteaId: "g1", buildRegistryId: "r1" });
      fake.addCompose("c1", { sourceType: "git", customGitSSHKeyId: "k1" });
      fake.addCompose("c2", { sourceType: "gitlab", gitlabId: "l1" });
      fake.addServer("s1", "k1");
      fake.addServer("s2", "k2");
      const inventory = yield* read();
      expect(References.sshKeyUsers(inventory, "k1")).toEqual([
        { kind: "application", id: "a1" },
        { kind: "compose", id: "c1" },
        { kind: "server", id: "s1" },
      ]);
      expect(References.sshKeyUsers(inventory, "k3")).toEqual([]);
      expect(References.registryUsers(inventory, "r1")).toEqual([
        { kind: "application", id: "a1" },
        { kind: "application", id: "a2" },
      ]);
      expect(References.gitConnectionUsers(inventory, "gitea", "g1")).toEqual([
        { kind: "application", id: "a2" },
      ]);
      expect(References.gitConnectionUsers(inventory, "gitlab", "l1")).toEqual([
        { kind: "compose", id: "c2" },
      ]);
      expect(References.gitConnectionUsers(inventory, "gitlab", "g1")).toEqual([]);
      expect(JSON.stringify(inventory)).not.toContain(SERVICE_CANARY);
    }),
  );

  it.effect("reads the reference columns as the recorded answers name them", () =>
    Effect.gen(function* () {
      fake.reset();
      // The probes kept only these columns; the fake fills in the rest.
      const sample = (name: string) => fixtureReply(name).body as Record<string, any>;
      const gitea = sample("deps-b/references/application.one.gitea.before");
      const registry = sample("deps-a/registry/application.one.with-registry-id");
      const composeGitea = sample("deps-b/references/compose.one.gitea.before");
      const composeGitlab = sample("deps-b/references/compose.one.gitlab.before");
      const { registry: _, ...registryColumns } = registry;
      fake.addApplication(gitea.applicationId, gitea);
      fake.addApplication(registry.applicationId, registryColumns);
      fake.addCompose(composeGitea.composeId, composeGitea);
      fake.addCompose(composeGitlab.composeId, composeGitlab);
      const inventory = yield* read();
      // The probe pointed both services at one Gitea connection.
      expect(References.gitConnectionUsers(inventory, "gitea", gitea.giteaId)).toEqual([
        { kind: "application", id: gitea.applicationId },
        { kind: "compose", id: composeGitea.composeId },
      ]);
      expect(References.gitConnectionUsers(inventory, "gitlab", composeGitlab.gitlabId)).toEqual([
        { kind: "compose", id: composeGitlab.composeId },
      ]);
      expect(References.registryUsers(inventory, registry.registryId)).toEqual([
        { kind: "application", id: registry.applicationId },
      ]);
    }),
  );

  it.effect("decodes the recorded server list to ids, without the metrics token", () =>
    Effect.gen(function* () {
      const reply = fixtureReply("deps-a/server/server.all");
      const [server] = reply.body as Array<Record<string, any>>;
      server!.metricsConfig.server.token = SERVICE_CANARY;
      const servers = yield* against("server.all", reply, ServerApi.all());
      expect(servers).toEqual([{ serverId: server!.serverId, sshKeyId: server!.sshKeyId }]);
    }),
  );

  it.effect("lists every domain with the service it routes to", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addApplication("a1", { domains: [domainRow("d1", "app.alchemy-test.invalid")] });
      fake.addCompose("c1", {
        domains: [domainRow("d2", "web.alchemy-test.invalid", { https: true })],
      });
      const domains = References.domains(yield* read());
      expect(domains).toEqual([
        {
          domainId: "d1",
          host: "app.alchemy-test.invalid",
          https: false,
          certificateType: "none",
          service: { kind: "application", id: "a1" },
        },
        {
          domainId: "d2",
          host: "web.alchemy-test.invalid",
          https: true,
          certificateType: "none",
          service: { kind: "compose", id: "c1" },
        },
      ]);
    }),
  );

  it.effect("skips a service deleted after the project list was read", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addApplication("a1", { customGitSSHKeyId: "k1" });
      fake.addCompose("c1", { customGitSSHKeyId: "k1" });
      fake.intercepts["project.all"] = (_body, _url, real) => {
        const listed = real();
        fake.applications.delete("a1");
        fake.composes.delete("c1");
        return listed;
      };
      const inventory = yield* read();
      expect(inventory.applications).toEqual([]);
      expect(inventory.compose).toEqual([]);
    }),
  );

  it.effect("refuses a member's key before reading any project", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.serviceState.role = "member";
      const error = yield* Effect.flip(read());
      expect(error).toMatchObject({ _tag: "Dokploy.ReferenceInventoryIncomplete", reason: "role" });
      expect(fake.count("project.all")).toBe(0);
    }),
  );

  it.effect.each(["owner", "admin"])("reads with an %s's key", (role) =>
    Effect.gen(function* () {
      fake.reset();
      fake.serviceState.role = role;
      fake.addApplication("a1");
      expect((yield* read()).applications).toHaveLength(1);
    }),
  );
});
