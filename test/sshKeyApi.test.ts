import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as SshKeyApi from "../src/api/sshKey.ts";
import { failAgainst, fakeDokploy, fixtureReply, refusal } from "./fakeDokploy.ts";
import { fakeSshKey, PUBLIC_KEY, SSH_CANARY } from "./fakeSshKey.ts";
import { secretTrail } from "./secretTrail.ts";
import { exportedWithValue, recordingTracer } from "./telemetry.ts";

// Against the fake of `fakeSshKey.ts`, which answers as the probes of
// `probes/fixtures/deps-a/ssh-key/` show, private keys included.

const fake = fakeSshKey();
const run = <A, E>(call: Effect.Effect<A, E, any>) =>
  Effect.provide(call, fake.layer) as Effect.Effect<A, E>;
const fixture = (name: string) => fixtureReply(`deps-a/ssh-key/${name}`);

const pair = {
  name: "alchemy-test-key",
  description: "alchemy-test-marker",
  privateKey: Redacted.make(`-----BEGIN OPENSSH PRIVATE KEY-----\n${SSH_CANARY}`),
  publicKey: PUBLIC_KEY,
  organizationId: "org-1",
};

describe("sshKey", () => {
  it.effect("creates from an empty answer and finds the row without its private key", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(SshKeyApi.create(pair));
      expect(created).toBeUndefined();
      expect(fake.bodies("sshKey.create")).toEqual([
        { ...pair, privateKey: Redacted.value(pair.privateKey) },
      ]);
      const rows = yield* run(SshKeyApi.all());
      expect(rows).toEqual([
        {
          sshKeyId: "key1",
          name: "alchemy-test-key",
          description: "alchemy-test-marker",
          publicKey: PUBLIC_KEY,
        },
      ]);
    }),
  );

  it.effect("discards the v0.31.11 create row before the span ends", () =>
    Effect.gen(function* () {
      const reply = fakeDokploy({
        "sshKey.create": {
          status: 200,
          body: { ...pair, sshKeyId: "new-key", privateKey: "" },
        },
      });
      const traced = recordingTracer();
      const created = yield* SshKeyApi.create(pair).pipe(
        Effect.withTracer(traced.tracer),
        Effect.provide(reply.layer),
      );
      expect(created).toBeUndefined();
      expect(reply.calls["sshKey.create"]).toBe(1);
      expect(traced.spans.map((span) => span.name)).toContain("Dokploy.sshKey.create");
      expect(traced.spans.map(exportedWithValue).join("\n")).not.toContain("new-key");
    }),
  );

  it.effect.each(["sshKey.create.bad-public-key", "sshKey.create.missing-fields"])(
    "reads %s as SshKeyInputRefused",
    (name) =>
      Effect.gen(function* () {
        const error = yield* failAgainst("sshKey.create", fixture(name), SshKeyApi.create(pair));
        expect(error._tag).toBe("Dokploy.SshKeyInputRefused");
      }),
  );

  it.effect("updates the name and description and drops the private key from the answer", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addKey("k1");
      const row = yield* run(
        SshKeyApi.update({ sshKeyId: "k1", name: "renamed", description: "marker" }),
      );
      expect(row).toEqual({
        sshKeyId: "k1",
        name: "renamed",
        description: "marker",
        publicKey: PUBLIC_KEY,
      });
      expect(JSON.stringify(row)).not.toContain(SSH_CANARY);
    }),
  );

  it.effect("never reads an update's 400 as a missing key, and sends it once", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        run(SshKeyApi.update({ sshKeyId: "gone", name: "n", description: "d" })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.count("sshKey.update")).toBe(1);
      const recorded = yield* failAgainst(
        "sshKey.update",
        fixture("sshKey.update.not-found"),
        SshKeyApi.update({ sshKeyId: "gone", name: "n", description: "d" }),
      );
      expect(recorded._tag).toBe("Dokploy.RequestFailed");
    }),
  );

  it.effect("removes a key in use, which Dokploy unlinks from its users", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addKey("k1");
      fake.addApplication("a1", { sourceType: "git", customGitSSHKeyId: "k1" });
      fake.addServer("s1", "k1");
      const row = yield* run(SshKeyApi.remove("k1"));
      expect(row.sshKeyId).toBe("k1");
      expect(JSON.stringify(row)).not.toContain(SSH_CANARY);
      expect(fake.applications.get("a1")!.customGitSSHKeyId).toBeNull();
      expect(fake.servers.get("s1")!.sshKeyId).toBeNull();
    }),
  );

  it.effect("reports a cloud server blocking deletion, not a missing key", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "sshKey.remove",
        refusal(
          "sshKey.remove",
          400,
          "This SSH key is used by a cloud server and cannot be deleted.",
        ),
        SshKeyApi.remove("k1"),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "BadRequest",
        description: "a cloud server still uses the SSH key",
      });
    }),
  );

  it.effect("reads a missing key's removal as SshKeyNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "sshKey.remove",
        fixture("sshKey.remove.not-found"),
        SshKeyApi.remove("gone"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyNotFound", sshKeyId: "gone" });
    }),
  );

  it.effect("generates a pair whose private key stays redacted", () =>
    Effect.gen(function* () {
      fake.reset();
      const generated = yield* run(SshKeyApi.generate("ed25519"));
      expect(generated.publicKey).toMatch(/^ssh-ed25519 /);
      expect(Redacted.value(generated.privateKey)).toContain(SSH_CANARY);
      expect(JSON.stringify(generated)).not.toContain(SSH_CANARY);
      expect(String(generated.privateKey)).not.toContain(SSH_CANARY);
    }),
  );

  it.effect("leaves no private key in results, logs or spans, and never calls sshKey.one", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addKey("k1");
      fake.addKey("k2");
      const trail = yield* secretTrail(fake.layer, [
        SshKeyApi.create(pair),
        SshKeyApi.all(),
        SshKeyApi.update({ sshKeyId: "k1", name: "n", description: "d" }),
        SshKeyApi.remove("k2"),
        SshKeyApi.generate("rsa"),
      ]);
      expect(trail.exits).toEqual(["Success", "Success", "Success", "Success", "Success"]);
      expect(trail.text).not.toContain(SSH_CANARY);
      expect(trail.spans).toEqual(
        expect.arrayContaining(["Dokploy.sshKey.create", "Dokploy.sshKey.generate"]),
      );
      expect(fake.count("sshKey.one")).toBe(0);
    }),
  );
});
