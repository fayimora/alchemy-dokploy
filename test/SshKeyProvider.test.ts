import { createPublicKey } from "node:crypto";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Exit, Layer, Logger, Redacted, References } from "effect";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import {
  checkPair,
  SshKey,
  SshKeyProvider,
  type SshKeyAttributes,
  type SshKeyProps,
} from "../src/SshKey.ts";
import { refusal } from "./fakeDokploy.ts";
import {
  BROKEN_GENERATE_VERSIONS,
  fakeSshKey,
  lost,
  PUBLIC_KEY,
  SSH_CANARY,
  type Intercept,
} from "./fakeSshKey.ts";
import { diffArgs, inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import {
  ed25519Pair,
  rsaOpenSshPair,
  rsaPemPair,
  rsaPkcs8Pair,
  rsaReencoded,
  type TestPair,
} from "./sshKeyPair.ts";
import {
  exported,
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// The SshKey provider driven by the Alchemy engine, against a fake Dokploy
// that keeps SSH keys, and the services and servers that use them, in
// memory, and answers every private key with a secret canary.

const instance = { cloud: false };
const fake = fakeSshKey({ "settings.isCloud": () => ok(instance.cloud) });

const layer = () =>
  Layer.effect(Providers, Provider.collection([SshKey])).pipe(
    Layer.provide(SshKeyProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const reset = () => {
  fake.reset();
  instance.cloud = false;
};

const given = (pair: TestPair) => ({
  privateKey: Redacted.make(pair.privateKey),
  publicKey: pair.publicKey,
});

const declare = (props: SshKeyProps = {}) =>
  SshKey("Deploy", { name: "alchemy-test-deploy", ...props });

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Deploy`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Deploy",
    })) as unknown as Row | undefined;
  });

const markerOf = (stack: ScratchStack, sshKeyId = "key1") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: "Deploy" },
    "created",
    sshKeyId,
  );

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The error the delete of `Deploy` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

describe("SshKey create, update and destroy", () => {
  test.provider(
    "generates an ed25519 pair, creates with a token, then writes the marker",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const key = yield* stack.deploy(declare());
        expect(fake.bodies("sshKey.generate")).toEqual([{ type: "ed25519" }]);
        expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
        const [create] = fake.bodies("sshKey.create");
        expect(create).toMatchObject({
          name: "alchemy-test-deploy",
          publicKey: PUBLIC_KEY,
          organizationId: "org-1",
        });
        expect(create.description).toMatch(TOKEN);
        expect(fake.bodies("sshKey.update")).toEqual([
          { sshKeyId: "key1", name: "alchemy-test-deploy", description: markerOf(stack) },
        ]);
        expect(key).toEqual({
          sshKeyId: "key1",
          name: "alchemy-test-deploy",
          publicKey: PUBLIC_KEY,
          target: stamp,
          material: "generated",
          markerValue: markerOf(stack),
          attempt: create.description.split("/").at(-1),
        });
        // Deployed again unchanged, it writes nothing.
        yield* stack.deploy(declare());
        expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
        yield* stack.destroy();
        expect(fake.keys.size).toBe(0);
        expect(fake.count("sshKey.one")).toBe(0);
      }),
  );

  test.provider("generates an RSA pair when asked", (stack) =>
    Effect.gen(function* () {
      reset();
      const key = yield* stack.deploy(declare({ key: { generate: "rsa" } }));
      expect(fake.bodies("sshKey.generate")).toEqual([{ type: "rsa" }]);
      expect(key.publicKey).toMatch(/^ssh-rsa /);
    }),
  );

  test.provider("sends a given pair as it is, without generating one", (stack) =>
    Effect.gen(function* () {
      reset();
      const pair = ed25519Pair();
      const key = yield* stack.deploy(declare({ key: given(pair) }));
      expect(fake.count("sshKey.generate")).toBe(0);
      expect(fake.bodies("sshKey.create")[0]).toMatchObject(pair);
      expect(key.publicKey).toBe(pair.publicKey);
      expect(JSON.stringify(key)).not.toContain(pair.privateKey.split("\n")[1]);
    }),
  );

  test.provider("renames in place", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const renamed = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect(renamed.sshKeyId).toBe("key1");
      expect(fake.keys.get("key1")).toMatchObject({ name: "alchemy-test-renamed" });
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update", "sshKey.update"]);
    }),
  );

  test.provider("writes back a name changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.keys.get("key1")!.name = "changed";
      yield* stack.deploy(declare());
      expect(fake.keys.get("key1")).toMatchObject({ name: "alchemy-test-deploy" });
    }),
  );

  test.provider("writes nothing to a key whose description is not this resource's", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.keys.get("key1")!.description = "theirs";
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.SshKeyOwnershipChanged",
        reason: "description",
      });
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );

  test.provider("writes nothing to a key holding another public key", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.keys.get("key1")!.publicKey = ed25519Pair().publicKey;
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyOwnershipChanged", reason: "publicKey" });
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );

  test.provider("makes a key deleted outside the stack again", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.keys.delete("key1");
      const key = yield* stack.deploy(declare());
      expect(key.sshKeyId).toBe("key2");
      expect(fake.keys.get("key2")).toMatchObject({ description: markerOf(stack, "key2") });
    }),
  );

  test.provider("never reads a 400 from the update as the key being gone", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("sshKey.update", () => refusal("sshKey.update", 400, "Error updating this SSH key"));
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update", "sshKey.update"]);
      expect([...fake.keys.keys()]).toEqual(["key1"]);
    }),
  );

  test.provider("fails a write a read right after does not show", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("sshKey.update", () => ok({ ...fake.keys.get("key1"), privateKey: SSH_CANARY }));
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyWriteNotApplied", fields: ["name"] });
    }),
  );
});

describe("SshKey key material changes", () => {
  for (const [title, before, after] of [
    ["another given pair", () => given(ed25519Pair()), () => given(ed25519Pair())],
    ["another generated type", () => ({ generate: "ed25519" }), () => ({ generate: "rsa" })],
    ["a given pair after a generated one", () => undefined, () => given(rsaPemPair())],
    [
      "a generated pair after a given one",
      () => given(ed25519Pair()),
      () => ({ generate: "ed25519" }),
    ],
  ] as const) {
    test.provider(`replaces the key for ${title}, the new one first`, (stack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* stack.deploy(declare({ key: before() as never }));
        const second = yield* stack.deploy(declare({ key: after() as never }));
        expect(second.sshKeyId).not.toBe(first.sshKeyId);
        expect([...fake.keys.keys()]).toEqual([second.sshKeyId]);
        expect(fake.writes()).toEqual([
          "sshKey.create",
          "sshKey.update",
          "sshKey.create",
          "sshKey.update",
          "sshKey.remove",
        ]);
      }),
    );
  }

  test.provider("keeps the key, and its public key line, for a new comment", (stack) =>
    Effect.gen(function* () {
      reset();
      const pair = ed25519Pair();
      const first = yield* stack.deploy(declare({ key: given(pair) }));
      const commented = { ...pair, publicKey: pair.publicKey.replace(/alchemy-test$/, "ci@host") };
      const second = yield* stack.deploy(declare({ key: given(commented) }));
      expect(second.sshKeyId).toBe(first.sshKeyId);
      expect(second.publicKey).toBe(pair.publicKey);
      expect(fake.keys.get(first.sshKeyId)!.publicKey).toBe(pair.publicKey);
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
      // Deployed again, the new comment still asks for nothing.
      yield* stack.deploy(declare({ key: given(commented) }));
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );

  test.provider("keeps the key for its private key in another encoding", (stack) =>
    Effect.gen(function* () {
      reset();
      const [pem, openSsh] = rsaReencoded();
      expect(openSsh.privateKey).not.toBe(pem.privateKey);
      const first = yield* stack.deploy(declare({ key: given(pem) }));
      const second = yield* stack.deploy(declare({ key: given(openSsh) }));
      expect(second.sshKeyId).toBe(first.sshKeyId);
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );

  test.provider("keeps the key for the same given pair in a new Redacted", (stack) =>
    Effect.gen(function* () {
      reset();
      const pair = ed25519Pair();
      const first = yield* stack.deploy(declare({ key: given(pair) }));
      const second = yield* stack.deploy(
        declare({ key: given(pair), name: "alchemy-test-renamed" }),
      );
      expect(second.sshKeyId).toBe(first.sshKeyId);
    }),
  );

  for (const [title, before, after] of [
    ["another given pair", () => given(ed25519Pair()), () => given(ed25519Pair())],
    ["another generated type", () => ({ generate: "ed25519" }), () => ({ generate: "rsa" })],
    [
      "a generated key of the given pair's type",
      () => given(ed25519Pair()),
      () => ({ generate: "ed25519" }),
    ],
  ] as const) {
    test.provider(`refuses ${title} after a destroy that stopped, and keeps the key`, (stack) =>
      Effect.gen(function* () {
        reset();
        const first = before();
        const key = yield* stack.deploy(declare({ key: first as never }));
        fake.addApplication("a1", { sourceType: "git", customGitSSHKeyId: key.sshKeyId });
        expect((yield* destroyFailure(stack))._tag).toBe("Dokploy.SshKeyInUse");
        expect((yield* recorded(stack))!.status).toBe("deleting");
        const error = yield* Effect.flip(stack.deploy(declare({ key: after() as never })));
        expect(error).toMatchObject({
          _tag: "Dokploy.SshKeyMaterialChanged",
          sshKeyId: key.sshKeyId,
        });
        expect([...fake.keys.keys()]).toEqual([key.sshKeyId]);
        expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
        // Deployed with the key it holds, it resumes.
        const resumed = yield* stack.deploy(declare({ key: first as never }));
        expect(resumed.sshKeyId).toBe(key.sshKeyId);
      }),
    );
  }

  test.provider("keeps the old key while a service outside the stack uses it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.addApplication("a1", { sourceType: "git", customGitSSHKeyId: "key1" });
      const error = yield* Effect.flip(stack.deploy(declare({ key: { generate: "rsa" } })));
      expect(JSON.stringify(error)).toContain("Dokploy.SshKeyInUse");
      expect([...fake.keys.keys()]).toEqual(["key1", "key2"]);
      expect(fake.applications.get("a1")!.customGitSSHKeyId).toBe("key1");
    }),
  );
});

describe("SshKey interruptions", () => {
  test.provider("keeps the token and public key in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      reset();
      const pair = ed25519Pair();
      let held: Row | undefined;
      // The state row as it is while the create request is open.
      once(
        "sshKey.create",
        () =>
          recorded(stack).pipe(
            Effect.provide(stack.state),
            Effect.map((row) => {
              held = row;
              return lost;
            }),
          ) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare({ key: given(pair) })));
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyCreateUnconfirmed" });
      const attr = held!.attr;
      expect(attr).toEqual({
        attempt: attr.attempt,
        target: stamp,
        publicKey: pair.publicKey,
        material: "given",
      });
      expect((yield* recorded(stack))!.attr).toEqual(attr);
      const key = yield* stack.deploy(declare({ key: given(pair) }));
      expect(fake.bodies("sshKey.create").map((body) => body.description)).toEqual([
        `alchemy-create-attempt/v1/${attr.attempt}`,
        `alchemy-create-attempt/v1/${attr.attempt}`,
      ]);
      expect(key.sshKeyId).toBe("key1");
    }),
  );

  test.provider("claims the key a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.create", appliedThenLost);
      const key = yield* stack.deploy(declare());
      expect(key.sshKeyId).toBe("key1");
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
      expect(fake.keys.get("key1")!.description).toBe(markerOf(stack));
    }),
  );

  test.provider("claims the key a lost create made on the next deploy", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.create", (_body, _url, real) => {
        real();
        fake.intercepts["sshKey.all"] = () => refusal("sshKey.all", 400, "Unreadable");
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      delete fake.intercepts["sshKey.all"];
      expect((yield* recorded(stack))!.attr.sshKeyId).toBeUndefined();
      const key = yield* stack.deploy(declare());
      expect(key.sshKeyId).toBe("key1");
      expect(fake.count("sshKey.generate")).toBe(1);
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );

  test.provider("fails a create Dokploy refused, with nothing made", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.create", () => refusal("sshKey.create", 400, "Error creating the SSH key"));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.keys.size).toBe(0);
    }),
  );

  test.provider(
    "never claims or deletes a key holding the token with another public key",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const pair = ed25519Pair();
        once("sshKey.create", () => lost);
        yield* Effect.flip(stack.deploy(declare({ key: given(pair) })));
        const { attempt } = (yield* recorded(stack))!.attr;
        fake.addKey("theirs", {
          description: `alchemy-create-attempt/v1/${attempt}`,
          publicKey: PUBLIC_KEY,
        });
        const key = yield* stack.deploy(declare({ key: given(pair) }));
        expect(key.sshKeyId).toBe("key1");
        // Nor deletes it, on deploy or on destroy.
        expect([...fake.keys.keys()]).toEqual(["theirs", "key1"]);
        yield* stack.destroy();
        expect([...fake.keys.keys()]).toEqual(["theirs"]);
      }),
  );

  test.provider("claims none of two keys holding the token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.create", (_body, _url, real) => {
        real();
        real();
        return lost;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.SshKeyOwnershipAmbiguous",
        sshKeyIds: ["key2", "key1"],
      });
    }),
  );

  test.provider("finishes a key whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const key = yield* stack.deploy(declare());
      expect(key.markerValue).toBe(markerOf(stack));
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );

  test.provider("destroys nothing at the token checkpoint when nothing was made", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
      expect(fake.writes()).toEqual(["sshKey.create"]);
    }),
  );

  test.provider("destroys the key a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.create", (_body, _url, real) => {
        real();
        fake.intercepts["sshKey.all"] = () => refusal("sshKey.all", 400, "Unreadable");
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      delete fake.intercepts["sshKey.all"];
      yield* stack.destroy();
      expect(fake.keys.size).toBe(0);
    }),
  );

  test.provider("destroys a key whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("sshKey.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.keys.size).toBe(0);
    }),
  );

  /**
   * Deploy `Deploy` with a given pair after a first create whose answer
   * was lost, and insert that create's row, which a retry sends again,
   * once the retry has made its own. Returns the props.
   */
  const lateDuplicate = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const props = { key: given(ed25519Pair()) };
      let late: (() => unknown) | undefined;
      once("sshKey.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare(props)));
      const key = yield* stack.deploy(declare(props));
      expect(key.sshKeyId).toBe("key1");
      late!();
      expect(fake.keys.get("key2")).toMatchObject({
        description: fake.bodies("sshKey.create")[0].description,
      });
      fake.sent.length = 0;
      return props;
    });

  test.provider("deletes a key a lost create made after its retry, on the next deploy", (stack) =>
    Effect.gen(function* () {
      reset();
      const props = yield* lateDuplicate(stack);
      yield* stack.deploy(declare(props));
      expect([...fake.keys.keys()]).toEqual(["key1"]);
      expect(fake.writes()).toEqual(["sshKey.remove"]);
    }),
  );

  test.provider("deletes a key a lost create made after its retry, on destroy", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      yield* stack.destroy();
      expect(fake.keys.size).toBe(0);
      expect(fake.writes()).toEqual(["sshKey.remove", "sshKey.remove"]);
    }),
  );

  test.provider("keeps a key a lost create made while a service uses it", (stack) =>
    Effect.gen(function* () {
      reset();
      const props = yield* lateDuplicate(stack);
      fake.addCompose("c1", { sourceType: "git", customGitSSHKeyId: "key2" });
      const error = yield* Effect.flip(stack.deploy(declare(props)));
      expect(error).toMatchObject({
        _tag: "Dokploy.SshKeyInUse",
        sshKeyId: "key2",
        composeIds: ["c1"],
      });
      expect([...fake.keys.keys()]).toEqual(["key1", "key2"]);
    }),
  );

  /**
   * Deploy a generated `Deploy` after a first create whose answer was
   * lost, then insert that create's row, holding the pair the first
   * attempt generated, once the retry, which generates another, has made
   * its own.
   */
  const lateGeneratedDuplicate = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const earlier = ed25519Pair().publicKey;
      once("sshKey.generate", (_body, _url, real) =>
        ok({ ...(real().body as object), publicKey: earlier }),
      );
      let late: (() => unknown) | undefined;
      once("sshKey.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const key = yield* stack.deploy(declare());
      expect(key).toMatchObject({ sshKeyId: "key1", earlierPublicKeys: [earlier] });
      late!();
      expect(fake.keys.get("key2")).toMatchObject({
        publicKey: earlier,
        description: fake.bodies("sshKey.create")[0].description,
      });
      fake.sent.length = 0;
    });

  test.provider(
    "deletes a key an earlier attempt of a generated key made late, on the next deploy",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* lateGeneratedDuplicate(stack);
        yield* stack.deploy(declare());
        expect([...fake.keys.keys()]).toEqual(["key1"]);
        expect(fake.writes()).toEqual(["sshKey.remove"]);
      }),
  );

  test.provider("keeps the public keys of the last ten earlier attempts", (stack) =>
    Effect.gen(function* () {
      reset();
      const generated: Array<string> = [];
      fake.intercepts["sshKey.generate"] = (_body, _url, real) => {
        generated.push(ed25519Pair().publicKey);
        return ok({ ...(real().body as object), publicKey: generated.at(-1) });
      };
      fake.intercepts["sshKey.create"] = () => lost;
      for (let attempt = 0; attempt < 12; attempt++) {
        yield* Effect.flip(stack.deploy(declare()));
      }
      const { attr } = (yield* recorded(stack))!;
      expect(attr.publicKey).toBe(generated[11]);
      expect(attr.earlierPublicKeys).toEqual(generated.slice(1, 11).reverse());
    }),
  );

  test.provider(
    "deletes a key an earlier attempt of a generated key made late, on destroy",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* lateGeneratedDuplicate(stack);
        yield* stack.destroy();
        expect(fake.keys.size).toBe(0);
      }),
  );

  test.provider("destroys nothing recorded on another target", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const state = yield* yield* State.State;
      const row = (yield* recorded(stack))!;
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Deploy",
        value: {
          ...row,
          attr: { ...row.attr, target: { ...stamp, organizationId: "org-2" } },
        } as never,
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "organizationId" });
      expect(fake.keys.size).toBe(1);
    }),
  );
});

describe("SshKey drift repair", () => {
  /** Drift repair of `stack`, with the providers the deploys use. */
  const repair = (stack: ScratchStack) =>
    Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  /** Drift detection of `stack`, with the providers the deploys use. */
  const detect = (stack: ScratchStack) =>
    Drift.detect({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  test.provider("sees a name changed in the dashboard, and writes it back", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      expect((yield* detect(stack)).resources.Deploy?.action).toBe("unchanged");
      fake.keys.get("key1")!.name = "changed";
      const drift = yield* detect(stack);
      expect(drift.resources.Deploy).toMatchObject({
        action: "drifted",
        attr: { name: "changed" },
      });
      expect((yield* repair(stack)).resources.Deploy?.action).toBe("repaired");
      expect(fake.keys.get("key1")).toMatchObject({ name: "alchemy-test-deploy" });
    }),
  );

  for (const [change, reason] of [
    [(row: Record<string, unknown>) => (row.description = "theirs"), "description"],
    [(row: Record<string, unknown>) => (row.publicKey = ed25519Pair().publicKey), "publicKey"],
  ] as const) {
    test.provider(`fails on a key whose ${reason} is not this resource's`, (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        change(fake.keys.get("key1")!);
        const error: any = yield* Effect.flip(detect(stack));
        expect(error._tag).toBe("DriftResourceError");
        expect(error.cause).toMatchObject({ _tag: "Dokploy.SshKeyOwnershipChanged", reason });
      }),
    );
  }

  test.provider("creates nothing it cannot record, so a deploy makes one key", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.keys.delete("key1");
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.SshKeyRepairNeedsDeploy" });
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
      const key = yield* stack.deploy(declare());
      expect(key.sshKeyId).toBe("key2");
    }),
  );
});

/** The public key blob of a fresh Ed25519 pair. */
const otherEd25519Blob = () => Buffer.from(ed25519Pair().publicKey.split(" ")[1]!, "base64");

describe("SshKey refusals before any write", () => {
  for (const [title, key, field] of [
    [
      "a public key that is not the private key's",
      () => given({ ...ed25519Pair(), publicKey: ed25519Pair().publicKey }),
      "key.publicKey",
    ],
    [
      "an RSA public key that is not the private key's",
      () => given({ ...rsaOpenSshPair(), publicKey: rsaPemPair().publicKey }),
      "key.publicKey",
    ],
    [
      "a PEM public key that is not the private key's",
      () => given({ ...rsaPemPair(), publicKey: rsaPemPair().publicKey }),
      "key.publicKey",
    ],
    [
      "a public key line of another type",
      () => {
        const pair = rsaOpenSshPair();
        return given({ ...pair, publicKey: pair.publicKey.replace("ssh-rsa", "ssh-ed25519") });
      },
      "key.publicKey",
    ],
    [
      "an Ed25519 key whose private part repeats another public key",
      () => {
        const other = Buffer.from(ed25519Pair().publicKey.split(" ")[1]!, "base64").subarray(19);
        const pair = ed25519Pair({ innerPublic: other });
        return given({
          ...pair,
          publicKey: `ssh-ed25519 ${Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), other]).toString("base64")}`,
        });
      },
      "key.privateKey",
    ],
    [
      "an Ed25519 key whose header holds another public key",
      () => given(ed25519Pair({ headerBlob: otherEd25519Blob() })),
      "key.privateKey",
    ],
    [
      "an Ed25519 key whose secret ends with another public key",
      () => given(ed25519Pair({ secretPublic: otherEd25519Blob().subarray(19) })),
      "key.privateKey",
    ],
    [
      "an OpenSSH RSA key whose private exponent is another key's",
      () => given(rsaOpenSshPair({ foreign: ["d"] })),
      "key.privateKey",
    ],
    [
      "an OpenSSH RSA key whose primes are another key's",
      () => given(rsaOpenSshPair({ foreign: ["p", "q", "qi"] })),
      "key.privateKey",
    ],
    [
      "a PKCS#1 RSA key whose private exponent is another key's",
      () => given(rsaPemPair({ foreign: ["d"] })),
      "key.privateKey",
    ],
    ...(["dp", "dq"] as const).map(
      (exponent) =>
        [
          `a PKCS#1 RSA key whose CRT exponent ${exponent} is another key's`,
          () => given(rsaPemPair({ foreign: [exponent] })),
          "key.privateKey",
        ] as const,
    ),
    [
      "an OpenSSH key whose padding is not 1, 2, 3",
      () => given(ed25519Pair({ zeroPadding: true })),
      "key.privateKey",
    ],
    [
      "an OpenSSH key with bytes after its private part",
      () => given(ed25519Pair({ trailing: Buffer.from([0, 0, 0, 0]) })),
      "key.privateKey",
    ],
    [
      "an ECDSA public key",
      () => given({ ...ed25519Pair(), publicKey: "ecdsa-sha2-nistp256 AAAAE2VjZHNh alchemy-test" }),
      "key.publicKey",
    ],
    [
      "a public key line with a second line",
      () => {
        const pair = ed25519Pair();
        return given({ ...pair, publicKey: `${pair.publicKey}\nssh-ed25519 AAAA` });
      },
      "key.publicKey",
    ],
    [
      "a public key line whose comment is on a second line",
      () => {
        const pair = ed25519Pair();
        return given({
          ...pair,
          publicKey: pair.publicKey.replace(/ alchemy-test$/, "\nalchemy-test"),
        });
      },
      "key.publicKey",
    ],
    ...(["\u2028", "\u2029"] as const).map(
      (separator) =>
        [
          `a public key line whose comment holds U+${separator.charCodeAt(0).toString(16)}`,
          () => {
            const pair = ed25519Pair();
            return given({ ...pair, publicKey: `${pair.publicKey}${separator}ci` });
          },
          "key.publicKey",
        ] as const,
    ),
    [
      "a public key whose base64 field has padding its length does not need",
      () => {
        const pair = ed25519Pair();
        return given({
          ...pair,
          publicKey: pair.publicKey.replace(" alchemy-test", "= alchemy-test"),
        });
      },
      "key.publicKey",
    ],
    [
      "a public key line longer than any key's",
      () => {
        const pair = ed25519Pair();
        return given({ ...pair, publicKey: `${pair.publicKey} ${"x".repeat(20_000)}` });
      },
      "key.publicKey",
    ],
    ["a PKCS#8 private key", () => given(rsaPkcs8Pair()), "key.privateKey"],
    [
      "a private key with CRLF line ends",
      () => {
        const pair = ed25519Pair();
        return given({ ...pair, privateKey: pair.privateKey.replaceAll("\n", "\r\n") });
      },
      "key.privateKey",
    ],
    ...(
      [
        ["an OpenSSH", ed25519Pair, "OPENSSH"],
        ["a PKCS#1", rsaPemPair, "RSA"],
      ] as const
    ).map(
      ([format, make, label]) =>
        [
          `${format} private key whose footer is joined to its last line`,
          () => {
            const pair = make();
            return given({
              ...pair,
              privateKey: pair.privateKey.replace(`\n-----END ${label}`, `-----END ${label}`),
            });
          },
          "key.privateKey",
        ] as const,
    ),
    [
      "a private key encrypted with a passphrase",
      () => given(ed25519Pair({ cipher: "aes256-ctr" })),
      "key.privateKey",
    ],
    ["a private key that is not Redacted", () => ed25519Pair(), "key.privateKey"],
    ["an unknown generated type", () => ({ generate: "ecdsa" }), "key"],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const error = yield* Effect.flip(stack.deploy(declare({ key: key() as never })));
        expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInvalidProps", field });
        expect(fake.sent.filter((call) => call.procedure.startsWith("sshKey."))).toEqual([]);
      }),
    );
  }

  test.provider("refuses an empty name", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(stack.deploy(declare({ name: " " })));
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInvalidProps", field: "name" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a member's API key", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.serviceState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyUnsupported", reason: "role" });
      expect(fake.count("sshKey.generate")).toBe(0);
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses Dokploy Cloud", (stack) =>
    Effect.gen(function* () {
      reset();
      instance.cloud = true;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyUnsupported", reason: "cloud" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses to adopt a key", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addKey("theirs");
      const error = yield* Effect.flip(
        stack.deploy(SshKey("Deploy", { sshKeyId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses an sshKeyId added to a key it created", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.deploy(
          SshKey("Deploy", { name: "alchemy-test-deploy", sshKeyId: "theirs" } as never),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );

  test.provider("refuses a given pair at plan, before replacing the key", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const pair = ed25519Pair();
      const error = yield* Effect.flip(
        stack.deploy(declare({ key: given({ ...pair, publicKey: ed25519Pair().publicKey }) })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInvalidProps", field: "key.publicKey" });
      expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
    }),
  );
});

describe("SshKey refusals at plan", () => {
  for (const [title, key, field] of [
    [
      "a private key that is not Redacted",
      (pair: TestPair) => ({ privateKey: pair.privateKey, publicKey: pair.publicKey }),
      "key.privateKey",
    ],
    [
      "a private key given as the public key",
      (pair: TestPair) => given({ ...pair, publicKey: pair.privateKey }),
      "key.publicKey",
    ],
    [
      "a pair whose public key is another key's",
      (pair: TestPair) => given({ ...pair, publicKey: ed25519Pair().publicKey }),
      "key.publicKey",
    ],
  ] as const) {
    for (const existing of [false, true]) {
      test.provider(
        `refuses ${title} in the plan ${existing ? "of a key that exists" : "of a new key"}, and shows no private key`,
        (stack) =>
          Effect.gen(function* () {
            reset();
            if (existing) yield* stack.deploy(declare());
            const before = yield* recorded(stack);
            fake.sent.length = 0;
            const pair = ed25519Pair();
            const canary = pair.privateKey.split("\n")[1]!;
            const { logger, logged } = recordingLogger();
            const error = yield* Effect.flip(stack.plan(declare({ key: key(pair) as never }))).pipe(
              Effect.provide(
                Layer.mergeAll(
                  Logger.layer([logger]),
                  Layer.succeed(References.MinimumLogLevel, "Debug"),
                ),
              ),
            );
            expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInvalidProps", field });
            const after = yield* recorded(stack);
            expect(after).toEqual(before);
            for (const text of [
              JSON.stringify(error),
              String(error.message),
              JSON.stringify(after === undefined ? null : State.encodeState(after)),
              ...logged,
            ]) {
              expect(text).not.toContain(canary);
            }
            expect(fake.sent.filter((call) => call.procedure.startsWith("sshKey."))).toEqual([]);
          }),
      );
    }
  }

  for (const [title, key, field] of [
    [
      "a private key that is not Redacted",
      (pair: TestPair) => ({ privateKey: pair.privateKey, publicKey: pair.publicKey }),
      "key.privateKey",
    ],
    [
      "a private key given as the public key",
      (pair: TestPair) => given({ ...pair, publicKey: pair.privateKey }),
      "key.publicKey",
    ],
  ] as const) {
    test.provider(
      `refuses ${title} of a new key whose name waits on another resource, and shows no private key`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const pair = ed25519Pair();
          const canary = pair.privateKey.split("\n")[1]!;
          // The name is an output of a key this plan creates too.
          const deferred = (material: unknown) =>
            Effect.gen(function* () {
              const upstream = yield* SshKey("Upstream", { name: "alchemy-test-upstream" });
              return yield* SshKey("Deploy", { name: upstream.name, key: material as never });
            });
          const planned = yield* stack.plan(deferred(given(pair)));
          expect(JSON.stringify(planned)).toContain("Deploy");
          const { logger, logged } = recordingLogger();
          const exit = yield* Effect.exit(stack.plan(deferred(key(pair)))).pipe(
            Effect.provide(
              Layer.mergeAll(
                Logger.layer([logger]),
                Layer.succeed(References.MinimumLogLevel, "Debug"),
              ),
            ),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
          expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInvalidProps", field });
          for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
            expect(text).not.toContain(canary);
          }
          expect(yield* recorded(stack)).toBeUndefined();
          expect(fake.sent.filter((call) => call.procedure.startsWith("sshKey."))).toEqual([]);
        }),
    );
  }

  test.provider(
    "refuses a private key that is not Redacted in props given as an Effect, keeping it out of the plan and state",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const pair = ed25519Pair();
        const canary = pair.privateKey.split("\n")[1]!;
        // The props are an Effect, and the name an output of a key this plan
        // creates too.
        const deferred = Effect.gen(function* () {
          const upstream = yield* SshKey("Upstream", { name: "alchemy-test-upstream" });
          return yield* SshKey(
            "Deploy",
            Effect.succeed({
              name: upstream.name,
              key: { privateKey: pair.privateKey, publicKey: pair.publicKey },
            }) as never,
          );
        });
        const runs: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
          stack.plan(deferred),
          stack.deploy(deferred),
        ];
        for (const run of runs) {
          const exit = yield* Effect.exit(run);
          expect(Exit.isFailure(exit)).toBe(true);
          const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
          expect(error).toMatchObject({
            _tag: "Dokploy.SshKeyInvalidProps",
            field: "key.privateKey",
          });
          expect(JSON.stringify(error) + String(error.message)).not.toContain(canary);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(fake.sent.filter((call) => call.procedure.startsWith("sshKey."))).toEqual([]);
      }),
  );

  test.provider(
    "refuses a private key that is not Redacted given to the constructor yielding SshKey gives",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const pair = ed25519Pair();
        const canary = pair.privateKey.split("\n")[1]!;
        const exit = yield* Effect.exit(
          stack.plan(
            Effect.gen(function* () {
              const upstream = yield* SshKey("Upstream", { name: "alchemy-test-upstream" });
              const declare = yield* SshKey;
              return yield* declare("Deploy", {
                name: upstream.name,
                key: { privateKey: pair.privateKey, publicKey: pair.publicKey } as never,
              });
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
        expect(error).toMatchObject({
          _tag: "Dokploy.SshKeyInvalidProps",
          field: "key.privateKey",
        });
        expect(JSON.stringify(error) + String(error.message)).not.toContain(canary);
      }),
  );

  test.provider("plans and destroys past a create recorded with props it refused", (stack) =>
    Effect.gen(function* () {
      reset();
      const state = yield* yield* State.State;
      // A create whose props resolved only at apply, and were refused there.
      const refusedCreate = state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Deploy",
        value: {
          status: "creating",
          fqn: "Deploy",
          logicalId: "Deploy",
          instanceId: "instance-refused",
          resourceType: "Dokploy.SshKey",
          props: { name: "alchemy-test-deploy", key: { privateKey: "x", publicKey: "x" } },
          attr: undefined,
          providerVersion: 0,
          bindings: [],
          downstream: [],
        } as never,
      });
      yield* refusedCreate;
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
      yield* refusedCreate;
      const key = yield* stack.deploy(declare());
      expect(key.sshKeyId).toBe("key1");
    }),
  );

  for (const [title, olds, key, field] of [
    ["a generated type", undefined, { generate: Effect.succeed("ed25519") }, "key.generate"],
    ["a key", { generate: "rsa" }, Effect.succeed({ generate: "rsa" }), "key"],
  ] as const) {
    it.effect(`refuses to replace a generated key for ${title} not known at plan`, () =>
      Effect.gen(function* () {
        reset();
        const error = yield* Effect.flip(
          Effect.flatMap(hooks, (provider) =>
            provider.diff!({
              ...diffArgs(existingKey, { name: "alchemy-test-deploy", key }),
              olds: { name: "alchemy-test-deploy", key: olds } as never,
            } as never),
          ).pipe(provide),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInvalidProps", field });
      }),
    );
  }

  for (const [title, olds, key] of [
    [
      "a generated key for a given pair not known at plan",
      undefined,
      { privateKey: Effect.succeed(""), publicKey: Effect.succeed("") },
    ],
    [
      "a given pair for a key not known at plan",
      { privateKey: Redacted.make(""), publicKey: PUBLIC_KEY },
      Effect.succeed({ generate: "ed25519" }),
    ],
  ] as const) {
    it.effect(`plans to replace ${title}`, () =>
      Effect.gen(function* () {
        reset();
        const diff = yield* Effect.flatMap(hooks, (provider) =>
          provider.diff!({
            ...diffArgs(existingKey, { name: "alchemy-test-deploy", key }),
            olds: { name: "alchemy-test-deploy", key: olds } as never,
          } as never),
        ).pipe(provide);
        expect(diff).toEqual({ action: "replace" });
      }),
    );
  }

  for (const [title, key, field] of [
    [
      "a private key that is not Redacted beside a public key not known yet",
      (pair: TestPair) => ({ privateKey: pair.privateKey, publicKey: Effect.succeed("") }),
      "key.privateKey",
    ],
    [
      "a private key given as the public key beside a private key not known yet",
      (pair: TestPair) => ({ privateKey: Effect.succeed(""), publicKey: pair.privateKey }),
      "key.publicKey",
    ],
  ] as const) {
    it.effect(`refuses ${title} at plan`, () =>
      Effect.gen(function* () {
        reset();
        const pair = ed25519Pair();
        const error = yield* Effect.flip(
          Effect.flatMap(hooks, (provider) =>
            provider.diff!({
              ...diffArgs(existingKey, { name: "alchemy-test-deploy", key: key(pair) }),
              olds: { name: "alchemy-test-deploy" } as never,
            } as never),
          ).pipe(provide),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInvalidProps", field });
        expect(JSON.stringify(error)).not.toContain(pair.privateKey.split("\n")[1]);
      }),
    );
  }
});

describe("SshKey pair check", () => {
  it.effect.each([
    ["an OpenSSH Ed25519 pair", ed25519Pair],
    ["an OpenSSH RSA pair", rsaOpenSshPair],
    ["a PKCS#1 RSA pair", rsaPemPair],
  ] as const)("accepts %s", ([, make]) =>
    Effect.gen(function* () {
      const pair = make();
      yield* checkPair(pair.privateKey, pair.publicKey);
      // The comment of the public key line is free, and one line end may follow.
      yield* checkPair(pair.privateKey, pair.publicKey.replace(/ alchemy-test$/, ""));
      yield* checkPair(pair.privateKey, `${pair.publicKey}\n`);
    }),
  );

  it.effect.each([
    [
      "a private key longer than any key's",
      () => {
        const body = `${"A".repeat(70)}\n`.repeat(60_000);
        return {
          ...ed25519Pair(),
          privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}-----END OPENSSH PRIVATE KEY-----\n`,
        };
      },
      "is longer than 16384 characters",
    ],
    [
      "an RSA key longer than 16384 bits",
      () => rsaOpenSshPair({ parts: { n: Buffer.alloc(2049, 0x7f) } }),
      "larger than 16384 bits",
    ],
    [
      "an RSA key whose private exponent is longer than its modulus",
      () => rsaOpenSshPair({ parts: { d: Buffer.alloc(257, 0x7f) } }),
      "larger than 16384 bits",
    ],
  ] as const)("refuses %s quickly, before reading it", ([, make, reason]) =>
    Effect.gen(function* () {
      const pair = make();
      const started = performance.now();
      const error = yield* Effect.flip(checkPair(pair.privateKey, pair.publicKey));
      expect(performance.now() - started).toBeLessThan(100);
      expect(error.field).toBe("key.privateKey");
      expect(error.reason).toContain(reason);
    }),
  );

  it.effect("names no key material when it refuses", () =>
    Effect.gen(function* () {
      const pair = ed25519Pair();
      const other = ed25519Pair();
      const error = yield* Effect.flip(checkPair(pair.privateKey, other.publicKey));
      for (const text of [JSON.stringify(error), error.message]) {
        expect(text).not.toContain(pair.privateKey.split("\n")[1]);
        expect(text).not.toContain(other.publicKey.split(" ")[1]);
      }
    }),
  );
});

describe("SshKey generation where Dokploy's sshKey.generate fails", () => {
  for (const version of BROKEN_GENERATE_VERSIONS) {
    for (const type of ["ed25519", "rsa"] as const) {
      test.provider(`makes an ${type} pair in memory on ${version}, as Dokploy does`, (stack) =>
        Effect.gen(function* () {
          reset();
          fake.setVersion(version);
          const key = yield* stack.deploy(declare({ key: { generate: type } }));
          expect(fake.count("sshKey.generate")).toBe(0);
          expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
          const [create] = fake.bodies("sshKey.create");
          const { privateKey, publicKey } = create as { privateKey: string; publicKey: string };
          // Dokploy's own check of the pair, and the provider's.
          yield* checkPair(privateKey, publicKey);
          const sshType = `ssh-${type}`;
          expect(publicKey).toMatch(new RegExp(`^${sshType} [A-Za-z0-9+/]+=* dokploy$`));
          expect(privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n")).toBe(true);
          const blob = Buffer.from(publicKey.split(" ")[1]!, "base64");
          const wire = (offset: number) =>
            blob.subarray(offset + 4, offset + 4 + blob.readUInt32BE(offset));
          const name = wire(0);
          if (type === "rsa") {
            const e = wire(4 + name.length);
            const n = wire(8 + name.length + e.length);
            const details = createPublicKey({
              key: { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") },
              format: "jwk",
            }).asymmetricKeyDetails;
            expect(details).toMatchObject({ modulusLength: 4096, publicExponent: 65537n });
          } else {
            expect(wire(4 + name.length).length).toBe(32);
          }
          expect(key).toMatchObject({ publicKey, material: "generated", sshKeyId: "key1" });
          // The private key is in no state row.
          const secret = privateKey.trimEnd().split("\n").slice(2, -2);
          expect(secret.length).toBeGreaterThan(0);
          const row = JSON.stringify(State.encodeState((yield* recorded(stack))!.attr));
          for (const line of secret) expect(row).not.toContain(line);
        }),
      );
    }

    test.provider(`sends a given pair as it is on ${version}, without generating one`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.setVersion(version);
        const pair = ed25519Pair();
        yield* stack.deploy(declare({ key: given(pair) }));
        expect(fake.count("sshKey.generate")).toBe(0);
        expect(fake.bodies("sshKey.create")[0]).toMatchObject(pair);
      }),
    );
  }

  test.provider("makes a new pair on every create", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.setVersion("v0.31.10");
      const first = yield* stack.deploy(declare());
      fake.keys.delete(first.sshKeyId);
      const second = yield* stack.deploy(declare());
      const [one, two] = fake.bodies("sshKey.create");
      expect(second.publicKey).not.toBe(first.publicKey);
      expect(two.privateKey).not.toBe(one.privateKey);
    }),
  );

  for (const version of [
    "v0.31.4",
    "v0.31.5",
    "v0.31.6",
    "v0.31.7",
    "v0.31.8",
    "v0.31.11",
    "v0.31.12",
  ]) {
    test.provider(`asks Dokploy for the pair on ${version}`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.setVersion(version);
        const key = yield* stack.deploy(declare({ key: { generate: "rsa" } }));
        expect(fake.bodies("sshKey.generate")).toEqual([{ type: "rsa" }]);
        expect(fake.bodies("sshKey.create")[0].privateKey).toContain(SSH_CANARY);
        expect(key.publicKey).toBe(PUBLIC_KEY.replace("ed25519", "rsa"));
      }),
    );
  }

  test.provider("keeps a pair it made out of state, errors, logs and spans", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.setVersion("v0.31.9");
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const debug = Layer.mergeAll(
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
      once("sshKey.update", () => lost);
      const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
      const checkpoint = (yield* recorded(stack))!.attr;
      const key = yield* telemetry(stack.deploy(declare()));
      yield* telemetry(stack.destroy());
      const [create] = fake.bodies("sshKey.create");
      const secret = String(create.privateKey).trimEnd().split("\n").slice(2, -2);
      expect(secret.length).toBeGreaterThan(0);
      for (const text of [
        JSON.stringify(State.encodeState(key)),
        JSON.stringify(State.encodeState(checkpoint)),
        JSON.stringify(lostError),
        String(lostError.message),
        ...logged,
        ...traced.spans.map(exportedWithValue),
      ]) {
        for (const line of secret) expect(text).not.toContain(line);
      }
      expect(traced.spans.length).toBeGreaterThan(0);
      expect(fake.count("sshKey.generate")).toBe(0);
    }),
  );
});

describe("SshKey destroy", () => {
  for (const [title, add, ids] of [
    [
      "an application",
      () => fake.addApplication("a1", { sourceType: "git", customGitSSHKeyId: "key1" }),
      { applicationIds: ["a1"], composeIds: [], serverIds: [] },
    ],
    [
      "a Compose service",
      () => fake.addCompose("c1", { sourceType: "git", customGitSSHKeyId: "key1" }),
      { applicationIds: [], composeIds: ["c1"], serverIds: [] },
    ],
    [
      "a server",
      () => fake.addServer("s1", "key1"),
      { applicationIds: [], composeIds: [], serverIds: ["s1"] },
    ],
  ] as const) {
    test.provider(`refuses while ${title} uses the key, and deletes it once none does`, (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        add();
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({ _tag: "Dokploy.SshKeyInUse", sshKeyId: "key1", ...ids });
        expect(fake.keys.has("key1")).toBe(true);
        expect(fake.writes()).toEqual(["sshKey.create", "sshKey.update"]);
        fake.reset();
        fake.addKey("key1", { description: markerOf(stack), publicKey: PUBLIC_KEY });
        yield* stack.destroy();
        expect(fake.keys.size).toBe(0);
      }),
    );
  }

  test.provider("refuses a member's API key, which cannot see every user of the key", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.serviceState.role = "member";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.ReferenceInventoryIncomplete", reason: "role" });
      expect(fake.keys.has("key1")).toBe(true);
    }),
  );

  test.provider("deletes nothing whose description is not this resource's marker", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.keys.get("key1")!.description = "theirs";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.SshKeyOwnershipChanged",
        reason: "description",
      });
      expect(fake.keys.has("key1")).toBe(true);
    }),
  );

  test.provider("deletes nothing holding another public key", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.keys.get("key1")!.publicKey = ed25519Pair().publicKey;
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyOwnershipChanged", reason: "publicKey" });
      expect(fake.keys.has("key1")).toBe(true);
    }),
  );

  test.provider("fails when the key is still there after the delete", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("sshKey.remove", () => ok({ ...fake.keys.get("key1") }));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyDeleteUnconfirmed", sshKeyId: "key1" });
    }),
  );

  test.provider("counts a 404 from the delete as gone once the list agrees", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("sshKey.remove", (_body, _url, real) => {
        real();
        return refusal("sshKey.remove", 404, "SSH Key not found");
      });
      yield* stack.destroy();
      expect(fake.keys.size).toBe(0);
    }),
  );
});

describe("SshKey secrets", () => {
  test.provider("keeps private keys out of state, errors, logs and spans", (stack) =>
    Effect.gen(function* () {
      reset();
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const debug = Layer.mergeAll(
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
      once("sshKey.update", () => lost);
      const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
      const checkpoint = (yield* recorded(stack))!.attr;
      const key = yield* telemetry(stack.deploy(declare()));
      once("sshKey.update", () => ok({ ...fake.keys.get("key1") }));
      const notApplied = yield* telemetry(
        Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" }))),
      );
      expect(notApplied._tag).toBe("Dokploy.SshKeyWriteNotApplied");
      fake.addApplication("a1", { sourceType: "git", customGitSSHKeyId: "key1" });
      const inUse = yield* telemetry(destroyFailure(stack));
      expect(inUse._tag).toBe("Dokploy.SshKeyInUse");
      fake.applications.clear();
      yield* telemetry(stack.destroy());
      expect(fake.bodies("sshKey.create")[0].privateKey).toContain(SSH_CANARY);
      for (const text of [
        JSON.stringify(State.encodeState(key)),
        JSON.stringify(State.encodeState(checkpoint)),
        ...[lostError, notApplied, inUse].flatMap((error) => [
          JSON.stringify(error),
          String(error.message),
        ]),
        ...logged,
        ...traced.spans.map(exported),
      ]) {
        expect(text).not.toContain(SSH_CANARY);
      }
      expect(traced.spans.length).toBeGreaterThan(0);
      expect(fake.count("sshKey.one")).toBe(0);
    }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing.

const hooks = providerOf<SshKey>("Dokploy.SshKey");

/** The attributes of a generated key this resource made. */
const existingKey: SshKeyAttributes = {
  sshKeyId: "key1",
  name: "alchemy-test-deploy",
  publicKey: PUBLIC_KEY,
  target: stamp,
  markerValue: workloadMarker(
    { stack: "nuke", stage: "test", logicalId: "Res" },
    "created",
    "key1",
  ),
};

/** Run a hook as the engine runs it, against the fake, with no state. */
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

describe("SshKey hooks", () => {
  it.effect("fails a write to a key gone since the plan as gone", () =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flatMap(hooks, (provider) =>
        provider.reconcile({
          ...diffArgs(existingKey, { name: existingKey.name }),
          bindings: [],
          session: undefined as never,
        }),
      ).pipe(provide, Effect.flip);
      expect(error).toMatchObject({ _tag: "Dokploy.ObjectGone", object: "ssh-key", id: "key1" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect("lists only keys a stack created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Deploy" };
      fake.addKey("k1", { description: workloadMarker(owner, "created", "k1") });
      fake.addKey("k2", { description: workloadMarker(owner, "created", "k1") });
      fake.addKey("k3", { description: null });
      fake.addKey("k4", { description: workloadMarker(owner, "adopted", "k4") });
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      const refused = yield* Effect.flip(provide(listing));
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* listing.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide,
      );
      expect(listed.map((item: SshKeyAttributes) => item.sshKeyId)).toEqual(["k1"]);
      expect(JSON.stringify(listed)).not.toContain(SSH_CANARY);
      // Nuke deletes what it listed while the row still holds that marker
      // and nothing uses it.
      const nuke = (output: SshKeyAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Deploy",
            fqn: "Deploy",
            instanceId: "i",
            olds: {} as never,
            output,
            session: {} as never,
            bindings: [],
            force: true,
          } as never),
        ).pipe(provide);
      const other = yield* Effect.flip(nuke({ ...listed[0]!, markerValue: "theirs" }));
      expect(other).toMatchObject({
        _tag: "Dokploy.SshKeyOwnershipChanged",
        reason: "description",
      });
      fake.addServer("s1", "k1");
      const used = yield* Effect.flip(nuke(listed[0]!));
      expect(used).toMatchObject({ _tag: "Dokploy.SshKeyInUse", serverIds: ["s1"] });
      fake.servers.clear();
      yield* nuke(listed[0]!);
      expect([...fake.keys.keys()]).toEqual(["k2", "k3", "k4"]);
    }),
  );
});
