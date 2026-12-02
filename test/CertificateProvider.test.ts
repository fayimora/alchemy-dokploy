import { createPrivateKey, randomUUID } from "node:crypto";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Nuke from "alchemy/Nuke";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Layer, Logger, Redacted, References } from "effect";
import * as CertificateApi from "../src/api/certificate.ts";
import { Application, ApplicationProvider } from "../src/Application.ts";
import {
  Certificate,
  CertificateProvider,
  checkProps,
  type CertificateAttributes,
  type CertificateProps,
} from "../src/Certificate.ts";
import { Compose, ComposeProvider } from "../src/Compose.ts";
import { Domain, DomainProvider } from "../src/Domain.ts";
import { covers } from "../src/internal/CertificateChain.ts";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import { CHAIN, fakeCertificate, lost, type Intercept } from "./fakeCertificate.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { domainRow } from "./fakeReferences.ts";
import { selfSigned, type SelfSigned } from "./live/tls.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exported, recordingLogger, recordingTracer, telemetryDebug } from "./telemetry.ts";

// The Certificate provider driven by the Alchemy engine, against a fake
// Dokploy that keeps certificates, with their private keys, and the
// services whose domains a certificate may serve, in memory. The pairs are
// self-signed and made for the run.

const HOST = "app.alchemy-test.invalid";
const OTHER_HOST = "other.alchemy-test.invalid";

// Application domains, for a stack that declares a Domain next to the certificate.
const domains = new Map<string, Record<string, unknown>>();
const domainMissing = (procedure: string) => refusal(procedure, 404, "Domain not found");
const domainRoutes: Record<string, (body: any, url: URL) => Reply> = {
  "domain.byApplicationId": (_body, url) =>
    ok(
      [...domains.values()]
        .filter((row) => row.applicationId === url.searchParams.get("applicationId"))
        .map(({ domainId, host, path }) => ({ domainId, host, path })),
    ),
  "domain.create": (body) => {
    const row = { ...body, domainId: `d${domains.size + 1}`, enabled: true };
    domains.set(row.domainId, row);
    return ok(row);
  },
  "domain.one": (_body, url) => {
    const row = domains.get(url.searchParams.get("domainId") ?? "");
    return row === undefined ? domainMissing("domain.one") : ok(row);
  },
  "domain.update": (body) => {
    const row = domains.get(body.domainId);
    if (row === undefined) return domainMissing("domain.update");
    Object.assign(row, body);
    return ok(row);
  },
  "domain.delete": (body) => {
    const row = domains.get(body.domainId);
    if (row === undefined) return domainMissing("domain.delete");
    domains.delete(body.domainId);
    return ok(row);
  },
};

// The rest of what the instance's Traefik routes, and the user's organizations.
const instance = {
  organizations: ["org-1"],
  panelHost: null as string | null,
  // `null`: a preview deployment that links no domain.
  previews: new Map<string, Array<{ domainId: string; host: string } | null>>(),
};
const instanceRoutes: Record<string, (body: any, url: URL) => Reply> = {
  "organization.all": () =>
    ok(instance.organizations.map((id) => ({ id, name: id, members: [{ role: "owner" }] }))),
  "previewDeployment.all": (_body, url) => {
    const applicationId = url.searchParams.get("applicationId") ?? "";
    if (!fake.applications.has(applicationId)) {
      return refusal("previewDeployment.all", 404, "Service not found");
    }
    return ok(
      (instance.previews.get(applicationId) ?? []).map((domain, index) => ({
        previewDeploymentId: `pv${index}`,
        applicationId,
        domain:
          domain === null
            ? null
            : domainRow(domain.domainId, domain.host, { previewDeploymentId: `pv${index}` }),
      })),
    );
  },
  "settings.getWebServerSettings": () => ok({ id: "instance-1", host: instance.panelHost }),
};

const fake = fakeCertificate({ ...domainRoutes, ...instanceRoutes });

// Application and Compose are there for the order nuke deletes in.
const layerOf = (dokploy: { readonly layer: Layer.Layer<any> }) =>
  Layer.effect(Providers, Provider.collection([Certificate, Domain, Application, Compose])).pipe(
    Layer.provide(
      Layer.mergeAll(
        CertificateProvider(),
        DomainProvider(),
        ApplicationProvider(),
        ComposeProvider(),
      ),
    ),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
  );
const layer = () => layerOf(fake);

const { test } = Test.make({ providers: layer() as never });

const reset = () => {
  fake.reset();
  domains.clear();
  instance.organizations = ["org-1"];
  instance.panelHost = null;
  instance.previews.clear();
};

const first = selfSigned([HOST]);
const second = selfSigned([HOST]);
const elsewhere = selfSigned([OTHER_HOST]);
const intermediate = selfSigned(["alchemy-test-intermediate.invalid"]);
const expired = selfSigned([HOST], { notAfter: new Date(Date.now() - 60_000) });
const tomorrow = selfSigned([HOST], { notBefore: new Date(Date.now() + 86_400_000) });

const pairOf = (pair: SelfSigned, chain = pair.certificate): CertificateProps => ({
  certificateData: Redacted.make(chain),
  privateKey: Redacted.make(pair.privateKey),
});

const declare = (pair: CertificateProps = pairOf(first)) => Certificate("Tls", pair);

/** A line of a private key's PEM body: it must appear nowhere but in requests. */
const keyLine = (pair: SelfSigned) => pair.privateKey.split("\n")[1]!;

type Row = { readonly status: string; readonly attr: any };

/** The state row of `Tls`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Tls",
    })) as unknown as Row | undefined;
  });

const markerOf = (stack: ScratchStack, certificateId = "cert1") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: "Tls" },
    "created",
    certificateId,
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

/** The error the delete of a resource failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

describe("Certificate props", () => {
  it.live.each([
    [
      "a chain that does not parse",
      { certificateData: Redacted.make("not pem") },
      "certificateData",
      "parse",
    ],
    [
      "a plain string chain",
      { certificateData: first.certificate as never },
      "certificateData",
      "parse",
    ],
    ["a leaf with no DNS name", pairOf(selfSigned([])), "certificateData", "no-names"],
    [
      "an expired leaf",
      pairOf(selfSigned([HOST], { notAfter: new Date(Date.now() - 60_000) })),
      "certificateData",
      "expired",
    ],
    [
      "a key that does not parse",
      { privateKey: Redacted.make("not a key") },
      "privateKey",
      "parse",
    ],
    [
      "another leaf's key",
      { privateKey: Redacted.make(second.privateKey) },
      "privateKey",
      "key-mismatch",
    ],
  ] as const)("refuses %s, naming no value", ([, change, field, reason]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkProps({ ...pairOf(first), ...change }));
      expect(error).toMatchObject({ _tag: "Dokploy.CertificateInvalidProps", field, reason });
      expect(error.message).not.toContain(keyLine(second));
      expect(error.message).not.toContain(keyLine(first));
    }),
  );

  it.live("reads the leaf of a chain, intermediates after it", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(
        pairOf(first, first.certificate + intermediate.certificate),
      );
      expect(desired.leaf).toMatchObject({ names: [HOST], fingerprint: first.fingerprint });
      expect(desired.chainSha256).toBe(
        CertificateApi.certificateDataSha256(first.certificate + intermediate.certificate),
      );
    }),
  );

  it("covers a host by an equal name, or by a wildcard one label up", () => {
    expect(covers([HOST], "App.Alchemy-Test.invalid.")).toBe(true);
    expect(covers(["*.alchemy-test.invalid"], HOST)).toBe(true);
    expect(covers(["*.alchemy-test.invalid"], "alchemy-test.invalid")).toBe(false);
    expect(covers(["*.alchemy-test.invalid"], "a.b.alchemy-test.invalid")).toBe(false);
    expect(covers([HOST], OTHER_HOST)).toBe(false);
  });

  test.provider("refuses invalid props and adoption before any request", (stack) =>
    Effect.gen(function* () {
      reset();
      const invalid = yield* Effect.flip(
        stack.deploy(declare({ ...pairOf(first), privateKey: Redacted.make(second.privateKey) })),
      );
      expect(invalid).toMatchObject({ reason: "key-mismatch" });
      const adopted = yield* Effect.flip(
        stack.deploy(Certificate("Tls", { ...pairOf(first), certificateId: "c9" } as never)),
      );
      expect(adopted).toMatchObject({ _tag: "Dokploy.CertificateUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual([]);
    }),
  );
});

describe("Certificate create, update and destroy", () => {
  test.provider("creates with a token, then writes the marker and the pair", (stack) =>
    Effect.gen(function* () {
      reset();
      const certificate = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
      const [create] = fake.bodies("certificates.create");
      expect(create).toMatchObject({
        certificateData: first.certificate,
        privateKey: first.privateKey,
        autoRenew: false,
        organizationId: "org-1",
      });
      expect(create.name).toMatch(TOKEN);
      expect(create).not.toHaveProperty("serverId");
      expect(fake.bodies("certificates.update")).toEqual([
        {
          certificateId: "cert1",
          name: markerOf(stack),
          certificateData: first.certificate,
          privateKey: first.privateKey,
        },
      ]);
      expect(certificate).toMatchObject({
        certificateId: "cert1",
        certificatePath: "certificate-cert1",
        names: [HOST],
        fingerprint: first.fingerprint,
        chainSha256: CertificateApi.certificateDataSha256(first.certificate),
        target: stamp,
        markerValue: markerOf(stack),
        attempt: create.name.slice("alchemy-create-attempt/v1/".length),
      });
      expect(JSON.stringify(State.encodeState(certificate))).not.toContain(keyLine(first));
      fake.sent.length = 0;
      const again = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual([]);
      expect(again.revision).toBe(certificate.revision);
    }),
  );

  test.provider("rotates after reading the domains it covers, with a new revision", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(declare());
      fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
      fake.sent.length = 0;
      const after = yield* stack.deploy(declare(pairOf(second)));
      expect(fake.writes()).toEqual(["certificates.update"]);
      expect(fake.count("application.one")).toBe(1);
      expect(fake.certificates.get("cert1")!.certificateData).toBe(second.certificate);
      expect(after.fingerprint).toBe(second.fingerprint);
      expect(after.revision).not.toBe(before.revision);
    }),
  );

  test.provider("renews the chain alone with a new revision", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(declare());
      fake.sent.length = 0;
      const renewed = first.certificate + intermediate.certificate;
      const after = yield* stack.deploy(declare(pairOf(first, renewed)));
      expect(fake.writes()).toEqual(["certificates.update"]);
      expect(after.fingerprint).toBe(first.fingerprint);
      expect(after.chainSha256).toBe(CertificateApi.certificateDataSha256(renewed));
      expect(after.revision).not.toBe(before.revision);
    }),
  );

  test.provider("sends the pair when only the private key's encoding changes", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(declare());
      const sec1 = createPrivateKey(first.privateKey)
        .export({ type: "sec1", format: "pem" })
        .toString();
      const reencoded = { ...pairOf(first), privateKey: Redacted.make(sec1) };
      fake.sent.length = 0;
      const after = yield* stack.deploy(declare(reencoded));
      expect(fake.writes()).toEqual(["certificates.update"]);
      expect(fake.certificates.get("cert1")!.privateKey).toBe(sec1);
      expect(after.revision).toBe(before.revision);
      fake.sent.length = 0;
      yield* stack.deploy(declare(reencoded));
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "refuses a rotation that leaves a covered domain uncovered, whatever its resolver",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.addCompose("c1", { domains: [domainRow("d2", HOST, { https: false })] });
        fake.sent.length = 0;
        const error = yield* Effect.flip(stack.deploy(declare(pairOf(elsewhere))));
        expect(error).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          certificateId: "cert1",
          action: "rotate",
          domains: [{ domainId: "d2", host: HOST }],
        });
        expect(fake.writes()).toEqual([]);
        expect(fake.certificates.get("cert1")!.certificateData).toBe(first.certificate);
        // Another certificate that covers the host keeps it served.
        fake.addCertificate("cert9", { certificateData: second.certificate });
        const rotated = yield* stack.deploy(declare(pairOf(elsewhere)));
        expect(rotated.names).toEqual([OTHER_HOST]);
      }),
  );

  test.provider("refuses a rotation when the domains cannot be read", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.sent.length = 0;
      fake.intercepts["project.all"] = () => refusal("project.all", 400, "Unreadable");
      const error = yield* Effect.flip(stack.deploy(declare(pairOf(second))));
      expect(error._tag).toBe("Dokploy.RequestFailed");
      expect(fake.writes()).toEqual([]);
      delete fake.intercepts["project.all"];
    }),
  );

  test.provider("refuses a delete while a domain it covers has no other certificate", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.CertificateInUse",
        action: "delete",
        domains: [{ domainId: "d1", host: HOST }],
      });
      expect(fake.certificates.has("cert1")).toBe(true);
      fake.applications.get("a1")!.domains = [domainRow("d1", OTHER_HOST)];
      yield* stack.destroy();
      expect(fake.certificates.size).toBe(0);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider(
    "refuses a rotation or a delete when the user is in several organizations",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        instance.organizations = ["org-1", "org-2"];
        fake.sent.length = 0;
        const rotation = yield* Effect.flip(stack.deploy(declare(pairOf(second))));
        expect(rotation).toMatchObject({
          _tag: "Dokploy.CertificateCoverageUnknown",
          certificateId: "cert1",
          action: "rotate",
          reason: "organizations",
        });
        const deletion = yield* destroyFailure(stack);
        expect(deletion).toMatchObject({ action: "delete", reason: "organizations" });
        expect(fake.writes()).toEqual([]);
        instance.organizations = ["org-1"];
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider("refuses a delete while it serves a preview domain or the panel's host", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.addApplication("a1");
      instance.previews.set("a1", [{ domainId: "pd1", host: HOST }]);
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.CertificateInUse",
        domains: [{ domainId: "pd1", host: HOST }],
      });
      instance.previews.clear();
      instance.panelHost = HOST;
      const panel = yield* destroyFailure(stack);
      expect(panel).toMatchObject({
        _tag: "Dokploy.CertificateInUse",
        domains: [{ domainId: null, host: HOST }],
      });
      expect(panel.message).toContain(`${HOST} (the Dokploy panel)`);
      expect(fake.certificates.has("cert1")).toBe(true);
      instance.panelHost = null;
      yield* stack.destroy();
      expect(fake.certificates.size).toBe(0);
    }),
  );

  test.provider(
    "refuses a rotation or a delete while a preview deployment links no domain",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.addApplication("a1");
        instance.previews.set("a1", [null]);
        fake.sent.length = 0;
        const rotation = yield* Effect.flip(stack.deploy(declare(pairOf(second))));
        expect(rotation).toMatchObject({
          _tag: "Dokploy.CertificateCoverageUnknown",
          certificateId: "cert1",
          action: "rotate",
          reason: "preview",
        });
        const deletion = yield* destroyFailure(stack);
        expect(deletion).toMatchObject({ action: "delete", reason: "preview" });
        expect(fake.writes()).toEqual([]);
        expect(fake.certificates.get("cert1")!.certificateData).toBe(first.certificate);
        instance.previews.clear();
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "counts no certificate an Alchemy stack made as cover, so one destroy keeps both",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(
          Effect.gen(function* () {
            yield* Certificate("Tls", pairOf(first));
            yield* Certificate("Spare", pairOf(second));
          }),
        );
        fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
        const error = yield* destroyFailure(stack);
        expect(error).toMatchObject({ _tag: "Dokploy.CertificateInUse", action: "delete" });
        expect(fake.certificates.size).toBe(2);
        fake.applications.clear();
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider("refuses a delete when its live chain does not parse", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.certificates.get("cert1")!.certificateData = CHAIN;
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.CertificateCoverageUnknown",
        action: "delete",
        reason: "leaf",
      });
      expect(fake.certificates.has("cert1")).toBe(true);
      fake.certificates.get("cert1")!.certificateData = first.certificate;
      yield* stack.destroy();
    }),
  );

  test.provider(
    "counts no expired certificate, nor one valid only from tomorrow, nor one a create left, as cover",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.addCertificate("cert9", { certificateData: expired.certificate });
        fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          domains: [{ domainId: "d1", host: HOST }],
        });
        fake.certificates.delete("cert9");
        fake.addCertificate("cert7", { certificateData: tomorrow.certificate });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          domains: [{ domainId: "d1", host: HOST }],
        });
        fake.certificates.delete("cert7");
        fake.addCertificate("cert8", {
          name: `alchemy-create-attempt/v1/${randomUUID()}`,
          certificateData: second.certificate,
        });
        expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.CertificateInUse" });
        expect(fake.certificates.has("cert1")).toBe(true);
        fake.applications.clear();
        yield* stack.destroy();
      }),
  );

  test.provider("fails a delete Dokploy answers but does not apply", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("certificates.remove", () => ok(true));
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.CertificateDeleteUnconfirmed" });
      yield* stack.destroy();
      expect(fake.certificates.size).toBe(0);
    }),
  );

  test.provider("refuses a member's key before any write, and its delete", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.serviceState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.CertificateUnsupported", reason: "role" });
      expect(fake.writes()).toEqual([]);
      fake.serviceState.role = "admin";
      yield* stack.deploy(declare());
      fake.serviceState.role = "member";
      const refused = yield* destroyFailure(stack);
      expect(refused).toMatchObject({ _tag: "Dokploy.ReferenceInventoryIncomplete" });
      expect(fake.certificates.has("cert1")).toBe(true);
      fake.serviceState.role = "owner";
    }),
  );

  test.provider("writes a chain changed in the dashboard back, with a new revision", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(declare());
      fake.certificates.get("cert1")!.certificateData = second.certificate;
      fake.sent.length = 0;
      const after = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["certificates.update"]);
      expect(fake.certificates.get("cert1")!.certificateData).toBe(first.certificate);
      expect(after.revision).not.toBe(before.revision);
    }),
  );

  test.provider("changes nothing on a row renamed in the dashboard", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.certificates.get("cert1")!.name = "alchemy-test-renamed";
      fake.sent.length = 0;
      const error = yield* Effect.flip(stack.deploy(declare(pairOf(second))));
      expect(error).toMatchObject({ _tag: "Dokploy.CertificateOwnershipChanged" });
      const refused = yield* destroyFailure(stack);
      expect(refused).toMatchObject({ _tag: "Dokploy.CertificateOwnershipChanged" });
      expect(fake.writes()).toEqual([]);
      fake.certificates.get("cert1")!.name = markerOf(stack);
    }),
  );

  test.provider("fails a write Dokploy answers but does not apply", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("certificates.update", (body, url, real) => {
        const reply = real();
        fake.certificates.get("cert1")!.certificateData = first.certificate;
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare(pairOf(second))));
      expect(error).toMatchObject({
        _tag: "Dokploy.CertificateWriteNotApplied",
        fields: ["certificateData"],
      });
    }),
  );

  test.provider("makes a certificate deleted in the dashboard again", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.certificates.delete("cert1");
      const again = yield* stack.deploy(declare());
      expect(again.certificateId).toBe("cert2");
    }),
  );
});

describe("Certificate interrupted creates and writes", () => {
  test.provider("destroys nothing at the token checkpoint when nothing was made", (stack) =>
    Effect.gen(function* () {
      reset();
      once("certificates.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const attempt = (yield* recorded(stack))!.attr;
      expect(attempt).toEqual({
        attempt: expect.any(String),
        target: stamp,
        chainSha256: CertificateApi.certificateDataSha256(first.certificate),
      });
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
      expect(fake.writes()).toEqual(["certificates.create"]);
    }),
  );

  test.provider("claims the certificate a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("certificates.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* recorded(stack))!.attr.certificateId).toBeUndefined();
      const certificate = yield* stack.deploy(declare());
      expect(certificate.certificateId).toBe("cert1");
      expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
    }),
  );

  test.provider("destroys the certificate a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("certificates.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.certificates.size).toBe(0);
    }),
  );

  /** A first create whose answer was lost lands only after the retry made its own. */
  const lateDuplicate = (stack: ScratchStack) =>
    Effect.gen(function* () {
      let late: (() => unknown) | undefined;
      once("certificates.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* stack.deploy(declare())).certificateId).toBe("cert1");
      late!();
      expect(fake.certificates.get("cert2")!.name).toBe(fake.bodies("certificates.create")[0].name);
      fake.sent.length = 0;
    });

  test.provider("deletes a certificate a lost create made late, on the next deploy", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
      yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["certificates.remove"]);
      expect([...fake.certificates.keys()]).toEqual(["cert1"]);
    }),
  );

  test.provider(
    "keeps a certificate a lost create made late while it alone serves a domain",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* lateDuplicate(stack);
        fake.certificates.get("cert1")!.certificateData = elsewhere.certificate;
        fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          certificateId: "cert2",
          action: "delete",
        });
        expect(fake.writes()).toEqual([]);
        fake.applications.clear();
      }),
  );

  test.provider("deletes a certificate a lost create made late, on destroy", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      yield* stack.destroy();
      expect(fake.certificates.size).toBe(0);
      expect(fake.writes()).toEqual(["certificates.remove", "certificates.remove"]);
    }),
  );

  test.provider("claims none of several certificates holding its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("certificates.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const name = fake.bodies("certificates.create")[0].name;
      fake.addCertificate("c7", { name });
      fake.addCertificate("c8", { name });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.CertificateOwnershipAmbiguous",
        certificateIds: ["c7", "c8"],
      });
    }),
  );

  test.provider("finishes a certificate whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("certificates.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const certificate = yield* stack.deploy(declare());
      expect(certificate.markerValue).toBe(markerOf(stack));
      expect(fake.writes()).toEqual([
        "certificates.create",
        "certificates.update",
        "certificates.update",
      ]);
    }),
  );

  test.provider("writes a rotation whose answer was lost again, with a new revision", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(declare());
      once("certificates.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare(pairOf(second))));
      expect((yield* recorded(stack))!.attr.revision).toBe(before.revision);
      fake.sent.length = 0;
      const after = yield* stack.deploy(declare(pairOf(second)));
      expect(fake.writes()).toEqual(["certificates.update"]);
      expect(after.revision).not.toBe(before.revision);
    }),
  );
});

/** Run a drift pass over the state of `stack`, as the CLI does. */
const drift = (run: typeof Drift.detect | typeof Drift.repair) => (stack: ScratchStack) =>
  run({ name: stack.name, stage: stack.stage }).pipe(
    Effect.provide(stack.state),
    Effect.provide(layer()),
    Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
    Effect.provideService(Stage, stack.stage),
    inPlan,
  );
const repair = drift(Drift.repair);
const detect = drift(Drift.detect);

describe("Certificate drift repair", () => {
  test.provider("creates nothing it cannot record, so a deploy makes one certificate", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.certificates.delete("cert1");
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.CertificateRepairNeedsDeploy" });
      expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
      expect((yield* stack.deploy(declare())).certificateId).toBe("cert2");
    }),
  );
});

describe("Certificate and the domains it serves", () => {
  const served = (pair: CertificateProps) =>
    Effect.gen(function* () {
      const certificate = yield* Certificate("Tls", pair);
      const domain = yield* Domain("Web", {
        applicationId: "a1",
        host: HOST,
        port: 80,
        https: true,
        certificateRevision: certificate.revision,
      });
      return { certificate, domain };
    });

  test.provider("rewrites the domain after the certificate in the same deploy", (stack) =>
    Effect.gen(function* () {
      reset();
      const before = yield* stack.deploy(served(pairOf(first)));
      expect(before.domain).toMatchObject({
        https: true,
        certificateType: "none",
        certificateRevision: before.certificate.revision,
      });
      fake.sent.length = 0;
      yield* stack.deploy(served(pairOf(first)));
      expect(fake.count("domain.update")).toBe(0);
      const after = yield* stack.deploy(
        served(pairOf(first, first.certificate + intermediate.certificate)),
      );
      const writes = fake.sent
        .map((call) => call.procedure)
        .filter((procedure) => /^(certificates|domain)\.(create|update|delete)$/.test(procedure));
      expect(writes).toEqual(["certificates.update", "domain.update"]);
      expect(fake.bodies("domain.update")).toEqual([
        { domainId: "d1", host: HOST, path: "/", port: 80, https: true, certificateType: "none" },
      ]);
      expect(after.domain.certificateRevision).toBe(after.certificate.revision);
      yield* stack.destroy();
      expect(domains.size).toBe(0);
      expect(fake.certificates.size).toBe(0);
    }),
  );

  test.provider("detects a chain changed in the dashboard, and no drift on the domain", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(served(pairOf(first)));
      const actions = (result: Drift.DriftResult) =>
        Object.fromEntries(Object.values(result.resources).map((row) => [row.fqn, row.action]));
      expect(actions(yield* detect(stack))).toEqual({ Tls: "unchanged", Web: "unchanged" });
      fake.certificates.get("cert1")!.certificateData = second.certificate;
      expect(actions(yield* detect(stack))).toEqual({ Tls: "drifted", Web: "unchanged" });
      fake.sent.length = 0;
      yield* repair(stack);
      expect(fake.writes()).toEqual(["certificates.update"]);
      expect(fake.certificates.get("cert1")!.certificateData).toBe(first.certificate);
      expect(fake.count("domain.update")).toBe(0);
    }),
  );
});

describe("Certificate secrets", () => {
  test.provider("keeps the private key out of state, errors, logs and spans", (stack) =>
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
      once("certificates.update", () => lost);
      const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
      const checkpoint = (yield* recorded(stack))!.attr;
      const certificate = yield* telemetry(stack.deploy(declare()));
      const mismatch = yield* telemetry(
        Effect.flip(
          stack.deploy(declare({ ...pairOf(second), privateKey: Redacted.make(first.privateKey) })),
        ),
      );
      fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
      const inUse = yield* telemetry(Effect.flip(stack.deploy(declare(pairOf(elsewhere)))));
      expect(inUse._tag).toBe("Dokploy.CertificateInUse");
      fake.applications.clear();
      yield* telemetry(stack.deploy(declare(pairOf(second))));
      yield* telemetry(stack.destroy());
      for (const text of [
        JSON.stringify(State.encodeState(certificate)),
        JSON.stringify(State.encodeState(checkpoint)),
        ...[lostError, mismatch, inUse].flatMap((error) => [
          JSON.stringify(error),
          String(error.message),
        ]),
        ...logged,
        ...traced.spans.map(exported),
      ]) {
        for (const pair of [first, second, elsewhere]) expect(text).not.toContain(keyLine(pair));
      }
      expect(traced.spans.length).toBeGreaterThan(0);
    }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing and a Dokploy Cloud target.

const hooks = providerOf<Certificate>("Dokploy.Certificate");

/** Run a hook as the engine runs it, against `dokploy`, with no state. */
const provideAgainst =
  (dokploy: { readonly layer: Layer.Layer<any> }, env: Record<string, string> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(layerOf(dokploy)),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
      Effect.provideService(State.State, State.InMemoryService({} as never)),
      Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
      Effect.provideService(Stage, "test"),
    );

describe("Certificate hooks", () => {
  it.effect("lists only certificates a stack created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Tls" };
      fake.addCertificate("c1", {
        name: workloadMarker(owner, "created", "c1"),
        certificateData: first.certificate,
      });
      fake.addCertificate("c2", { name: workloadMarker(owner, "created", "c1") });
      fake.addCertificate("c3", { name: workloadMarker(owner, "adopted", "c3") });
      fake.addCertificate("c4", { name: "alchemy-test-dashboard" });
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      const refused = yield* Effect.flip(provideAgainst(fake)(listing));
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* provideAgainst(fake, { DOKPLOY_NUKE_ORIGIN: stamp.origin })(listing);
      expect(listed).toEqual([
        expect.objectContaining({
          certificateId: "c1",
          names: [HOST],
          fingerprint: first.fingerprint,
          markerValue: workloadMarker(owner, "created", "c1"),
        }),
      ]);
      const nuke = (output: CertificateAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Tls",
            fqn: "Tls",
            instanceId: "i",
            olds: {} as never,
            output,
            session: {} as never,
            bindings: [],
            force: true,
          } as never),
        ).pipe(provideAgainst(fake));
      const renamed = yield* Effect.flip(nuke({ ...listed[0]!, markerValue: "alchemy-test-x" }));
      expect(renamed._tag).toBe("Dokploy.CertificateOwnershipChanged");
      // Renamed in the dashboard after the listing.
      fake.certificates.get("c1")!.name = "alchemy-test-renamed";
      const changed = yield* Effect.flip(nuke(listed[0]!));
      expect(changed._tag).toBe("Dokploy.CertificateOwnershipChanged");
      fake.certificates.get("c1")!.name = listed[0]!.markerValue!;
      fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
      const inUse = yield* Effect.flip(nuke(listed[0]!));
      expect(inUse._tag).toBe("Dokploy.CertificateInUse");
      fake.applications.clear();
      yield* nuke(listed[0]!);
      expect([...fake.certificates.keys()]).toEqual(["c2", "c3", "c4"]);
    }),
  );

  it.effect("is deleted by nuke after the applications and Compose services it serves", () =>
    Effect.gen(function* () {
      reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Tls" };
      fake.addCertificate("c1", {
        name: workloadMarker(owner, "created", "c1"),
        certificateData: first.certificate,
      });
      fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
      fake.addCompose("c1", { domains: [domainRow("d2", HOST)] });
      const { certificate, application, compose, context } = yield* Effect.gen(function* () {
        return {
          certificate: yield* hooks,
          application: yield* providerOf<Application>("Dokploy.Application"),
          compose: yield* providerOf<Compose>("Dokploy.Compose"),
          context: yield* Effect.context<never>(),
        };
      }).pipe(provideAgainst(fake, { DOKPLOY_NUKE_ORIGIN: stamp.origin }));
      const [listed] = yield* certificate.list!().pipe(Effect.provide(context));
      // The services' own deletes are theirs to test: here they drop the
      // service, and its domains with it, as Dokploy does.
      const service = (providerId: string, provider: object, drop: () => void) => ({
        key: providerId,
        providerId,
        displayName: providerId,
        attributes: {},
        provider: { ...provider, delete: () => Effect.sync(drop) } as never,
      });
      const result = yield* Nuke.destroy({
        targets: [
          {
            key: "Dokploy.Certificate",
            providerId: "Dokploy.Certificate",
            displayName: "c1",
            attributes: listed as never,
            provider: certificate as never,
          },
          service("Dokploy.Application", application, () => fake.applications.delete("a1")),
          service("Dokploy.Compose", compose, () => fake.composes.delete("c1")),
        ],
        context,
        strategy: { type: "coordinated" },
      });
      expect(result.failed).toEqual([]);
      expect(result.deleted.map((deleted) => deleted.providerId).at(-1)).toBe(
        "Dokploy.Certificate",
      );
      expect(fake.certificates.size).toBe(0);
    }),
  );

  it.effect("refuses Dokploy Cloud before any write", () =>
    Effect.gen(function* () {
      const cloud = fakeCertificate({
        "settings.isCloud": ok(true),
        "settings.getWebServerSettings": ok(null),
      });
      const error = yield* Effect.flip(
        Effect.flatMap(hooks, (provider) =>
          provider.reconcile({
            id: "Tls",
            fqn: "Tls",
            instanceId: "i",
            news: pairOf(first),
            output: undefined,
            session: {} as never,
            bindings: [],
          } as never),
        ).pipe(provideAgainst(cloud)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.CertificateUnsupported", reason: "cloud" });
      expect(cloud.writes()).toEqual([]);
    }),
  );
});
