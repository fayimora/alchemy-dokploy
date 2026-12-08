import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as Dokploy from "@distilled.cloud/dokploy";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import {
  Cause,
  ConfigProvider,
  Duration,
  Effect,
  Layer,
  Logger,
  Redacted,
  References,
} from "effect";
import * as CertificateApi from "../src/api/certificate.ts";
import {
  Certificate,
  CertificateCreateWaits,
  CertificateProvider,
  checkProps,
  type CertificateAttributes,
  type CertificateProps,
} from "../src/Certificate.ts";
import { Domain, DomainProvider } from "../src/Domain.ts";
import { covers, served } from "../src/internal/CertificateChain.ts";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import {
  certificateConfig,
  certificateFiles,
  CHAIN,
  fakeCertificate,
  lost,
  type Intercept,
} from "./fakeCertificate.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { domainRow } from "./fakeReferences.ts";
import { selfSigned, type SelfSigned } from "./live/tls.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import {
  exported,
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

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
  // Whether a preview read is refused.
  previewsFail: false,
};
const instanceRoutes: Record<string, (body: any, url: URL) => Reply> = {
  "organization.all": () =>
    ok(instance.organizations.map((id) => ({ id, name: id, members: [{ role: "owner" }] }))),
  "previewDeployment.all": (_body, url) => {
    const applicationId = url.searchParams.get("applicationId") ?? "";
    if (instance.previewsFail) {
      return { status: 403, body: { message: "FORBIDDEN", code: "FORBIDDEN" } };
    }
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

// A lost create's files are looked for once, with no wait, unless a test
// sets a limit.
const createWaits = { limit: Duration.zero, interval: Duration.millis(1) };

const layerOf = (dokploy: { readonly layer: Layer.Layer<any> }) =>
  Layer.effect(Providers, Provider.collection([Certificate, Domain])).pipe(
    Layer.provide(Layer.mergeAll(CertificateProvider(), DomainProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
    Layer.provideMerge(Layer.succeed(CertificateCreateWaits, createWaits)),
  );
const layer = () => layerOf(fake);

const { test } = Test.make({ providers: layer() as never });

const reset = () => {
  fake.reset();
  domains.clear();
  instance.organizations = ["org-1"];
  instance.panelHost = null;
  instance.previews.clear();
  instance.previewsFail = false;
  createWaits.limit = Duration.zero;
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

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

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

/**
 * Answer the first file read after the next certificate write with
 * `answer`, as the read of a chain file back after it; the reads before
 * the write, of the chain file it replaces, answer as Dokploy does.
 */
const readBack = (answer: () => Reply) => {
  const sent = fake.writes().length;
  fake.intercepts["settings.readTraefikFile"] = (_body, _url, real) => {
    if (fake.writes().length === sent) return real();
    delete fake.intercepts["settings.readTraefikFile"];
    return answer();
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
    [
      "a chain that holds the private key too",
      pairOf(first, first.certificate + first.privateKey),
      "certificateData",
      "not-certificate",
    ],
    [
      "a chain that holds any block but a certificate",
      pairOf(first, `${first.certificate}-----BEGIN X509 CRL-----\nAAAA\n-----END X509 CRL-----\n`),
      "certificateData",
      "not-certificate",
    ],
    [
      "a chain that holds a block whose label has a hyphen inside",
      pairOf(
        first,
        `${first.certificate}-----BEGIN TEST-DATA-----\nAAAA\n-----END TEST-DATA-----\n`,
      ),
      "certificateData",
      "not-certificate",
    ],
    [
      "a chain followed by part of a private key",
      pairOf(first, `${first.certificate}${keyLine(second)}\n`),
      "certificateData",
      "not-certificate",
    ],
    [
      "a chain after a line of text",
      pairOf(first, `subject=CN = ${HOST}\n${first.certificate}`),
      "certificateData",
      "not-certificate",
    ],
    [
      "a chain that holds a block with no label",
      pairOf(first, `${first.certificate}-----BEGIN-----\nAAAA\n-----END-----\n`),
      "certificateData",
      "not-certificate",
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
      fake.addApplication("a1");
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

  test.provider(
    "refuses the delete of a dropped certificate, and nothing else, while its domain keeps the last revision",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addApplication("a1");
        const { certificate } = yield* stack.deploy(served(pairOf(first)));
        const pinned = Domain("Web", {
          applicationId: "a1",
          host: HOST,
          port: 80,
          https: true,
          certificateRevision: certificate.revision,
        });
        yield* stack.plan(pinned);
        // The coverage check reads the routes from the application.
        fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
        fake.sent.length = 0;
        const error: any = yield* Effect.flip(stack.deploy(pinned));
        expect(JSON.stringify(error)).toContain("Dokploy.CertificateInUse");
        expect(fake.writes()).toEqual([]);
        expect(fake.count("domain.update")).toBe(0);
        expect([...fake.certificates.keys()]).toEqual(["cert1"]);
      }),
  );

  test.provider("detects a chain changed in the dashboard, and no drift on the domain", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addApplication("a1");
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

describe("Certificate on a remote server", () => {
  const SERVER = "srv1";
  const remote = (pair: SelfSigned = first, serverId = SERVER) =>
    Certificate("Tls", { ...pairOf(pair), serverId });
  const local = () => Certificate("Tls", pairOf(first));
  /** The procedures sent, reads of the server and certificate writes only. */
  const steps = () =>
    fake.sent
      .map((call) => call.procedure)
      .filter((procedure) =>
        /^(cluster\.getNodes|settings\.readTraefikFile|certificates\.(create|update|remove))$/.test(
          procedure,
        ),
      );
  /**
   * A row on `serverId` with its files that holds this resource's create
   * token, as one a create sent twice would make. A create on a server is
   * never sent again once its answer was lost, so only someone else can
   * make one.
   */
  const addStray = (stack: ScratchStack, certificateId: string, serverId = SERVER) =>
    Effect.gen(function* () {
      const { attempt } = (yield* recorded(stack))!.attr;
      fake.addCertificate(certificateId, {
        name: `alchemy-create-attempt/v1/${attempt}`,
        certificateData: first.certificate,
        privateKey: first.privateKey,
        serverId,
      });
      fake.writeCertificateFiles(certificateId);
    });
  const chainOf = (certificateId = "cert1") =>
    fake.servers
      .get(SERVER)!
      .files.get(certificateFiles(fake.certificates.get(certificateId)!.certificatePath).chain);

  test.provider(
    "creates on the server after checking its node, records both and reads the chain file back there",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        const certificate = yield* stack.deploy(remote());
        expect(fake.bodies("certificates.create")[0]).toMatchObject({ serverId: SERVER });
        expect(certificate).toMatchObject({ serverId: SERVER, nodeId: "node-a" });
        // The chain file is read before the write that follows the
        // create, which replaces it, and after it.
        expect(steps()).toEqual([
          "cluster.getNodes",
          "cluster.getNodes",
          "certificates.create",
          "cluster.getNodes",
          "cluster.getNodes",
          "settings.readTraefikFile",
          "cluster.getNodes",
          "cluster.getNodes",
          "certificates.update",
          "cluster.getNodes",
          "settings.readTraefikFile",
          "cluster.getNodes",
        ]);
        expect(fake.asked).toContain(
          `settings.readTraefikFile ${SERVER} dynamic/certificates/certificate-cert1/chain.crt`,
        );
        expect(chainOf()).toBe(first.certificate);
        fake.sent.length = 0;
        yield* stack.deploy(remote());
        expect(fake.writes()).toEqual([]);
        // The plan reads the chain file on the recorded node before it
        // accepts that nothing changed.
        expect(steps()).toEqual([
          "cluster.getNodes",
          "cluster.getNodes",
          "settings.readTraefikFile",
          "cluster.getNodes",
        ]);
        fake.sent.length = 0;
        yield* stack.destroy();
        expect(steps()).toEqual(["cluster.getNodes", "certificates.remove"]);
        // With a host routed on the server, the delete reads its own chain
        // file there first.
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", OTHER_HOST)] });
        fake.sent.length = 0;
        yield* stack.destroy();
        expect(steps()).toEqual([
          "cluster.getNodes",
          "cluster.getNodes",
          "settings.readTraefikFile",
          "cluster.getNodes",
          "cluster.getNodes",
          "certificates.remove",
        ]);
        expect(fake.certificates.size).toBe(0);
        expect(fake.servers.get(SERVER)!.files.size).toBe(0);
      }),
  );

  test.provider("sends nothing for a chain that holds the private key", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      const combined = { ...pairOf(first, first.certificate + first.privateKey), serverId: SERVER };
      expect(yield* Effect.flip(stack.deploy(Certificate("Tls", combined)))).toMatchObject({
        _tag: "Dokploy.CertificateInvalidProps",
        field: "certificateData",
        reason: "not-certificate",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "ends no successful read of the chain file with what the file holds, a key included",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        const traced = recordingTracer();
        yield* stack.deploy(remote()).pipe(Effect.withTracer(traced.tracer));
        readBack(() => ok(first.privateKey));
        const error = yield* Effect.flip(
          stack.deploy(remote(second)).pipe(Effect.withTracer(traced.tracer)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.CertificateFilesNotWritten",
          reason: "mismatch",
        });
        const reads = traced.spans.filter(
          (span) => span.name === "Dokploy.settings.readTraefikFile",
        );
        // Before and after each write: the update that follows the
        // create, then the rotation.
        expect(reads.length).toBe(4);
        for (const span of reads) {
          const text = exportedWithValue(span);
          expect(text).not.toContain(keyLine(first));
          expect(text).not.toContain(first.certificate.split("\n")[1]!);
        }
      }),
  );

  test.provider(
    "writes the declared pair again after a failed chain write, even once the row, state and props agree",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        const before = yield* stack.deploy(remote());
        const row = fake.certificates.get("cert1")!;
        const paths = certificateFiles(row.certificatePath);
        // A rotation in the dashboard that Dokploy wrote in full.
        Object.assign(row, { certificateData: second.certificate, privateKey: second.privateKey });
        server.files.set(paths.chain, second.certificate);
        server.files.set(paths.key, second.privateKey);
        // The deploy puts the declared pair back in the row, and the chain
        // write fails.
        server.chainFails = true;
        expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
          _tag: "Dokploy.CertificateFilesNotWritten",
          reason: "mismatch",
        });
        expect(row.certificateData).toBe(first.certificate);
        expect((yield* recorded(stack))!.attr).toMatchObject({
          chainSha256: before.chainSha256,
          filesUnverified: true,
        });
        server.chainFails = false;
        fake.sent.length = 0;
        const after = yield* stack.deploy(remote());
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(server.files.get(paths.chain)).toBe(first.certificate);
        expect(after.filesUnverified).toBeUndefined();
        expect(after.revision).not.toBe(before.revision);
      }),
  );

  test.provider("keeps a write whose request failed unverified until one is verified", (stack) =>
    Effect.gen(function* () {
      reset();
      const server = fake.addCertificateServer(SERVER);
      yield* stack.deploy(remote());
      once("certificates.update", (_body, _url, real) => {
        server.up = false;
        const reply = real();
        server.up = true;
        return reply;
      });
      expect(
        yield* Effect.flip(stack.deploy(remote(second)).pipe(Dokploy.Retry.none)),
      ).toMatchObject({ _tag: "Dokploy.RequestFailed", operation: "certificates.update" });
      expect((yield* recorded(stack))!.attr.filesUnverified).toBe(true);
      fake.sent.length = 0;
      yield* stack.deploy(remote(second));
      expect(fake.writes()).toEqual(["certificates.update"]);
      expect(chainOf()).toBe(second.certificate);
      expect((yield* recorded(stack))!.attr.filesUnverified).toBeUndefined();
    }),
  );

  test.provider(
    "writes the pair again when the chain file no longer holds the row's chain",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        const before = yield* stack.deploy(remote());
        const paths = certificateFiles(fake.certificates.get("cert1")!.certificatePath);
        server.files.set(paths.chain, second.certificate);
        fake.sent.length = 0;
        const after = yield* stack.deploy(remote());
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(chainOf()).toBe(first.certificate);
        expect(after.revision).not.toBe(before.revision);
        // A chain file that cannot be read plans the write too, which then
        // fails on the server before anything is sent.
        server.up = false;
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(remote()).pipe(Dokploy.Retry.none))).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          operation: "cluster.getNodes",
        });
        expect(fake.writes()).toEqual([]);
        server.up = true;
      }),
  );

  test.provider(
    "reports drift only after reading the recorded node and the chain file on the server",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        const action = (result: Drift.DriftResult) =>
          Object.values(result.resources).find((row) => row.fqn === "Tls")?.action;
        fake.asked.length = 0;
        expect(action(yield* detect(stack))).toBe("unchanged");
        expect(fake.asked).toContain(
          `settings.readTraefikFile ${SERVER} dynamic/certificates/certificate-cert1/chain.crt`,
        );
        const paths = certificateFiles(fake.certificates.get("cert1")!.certificatePath);
        server.files.set(paths.chain, second.certificate);
        expect(action(yield* detect(stack))).toBe("drifted");
        // Repair cannot record that the files are unverified before it
        // writes, so it writes nothing and leaves the write to a deploy.
        fake.sent.length = 0;
        const refused: any = yield* Effect.flip(repair(stack));
        expect(refused.cause).toMatchObject({
          _tag: "Dokploy.CertificateRepairNeedsDeploy",
          reason: "write",
        });
        expect(fake.writes()).toEqual([]);
        yield* stack.deploy(remote());
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(chainOf()).toBe(first.certificate);
        server.nodes = ["node-b"];
        const error: any = yield* Effect.flip(detect(stack));
        expect(JSON.stringify(error)).toContain("node-changed");
        server.nodes = ["node-1"];
      }),
  );

  test.provider(
    "leaves a dashboard rotation to the next deploy, which writes the declared pair with a new revision",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        const before = yield* stack.deploy(remote());
        const row = fake.certificates.get("cert1")!;
        Object.assign(row, { certificateData: second.certificate, privateKey: second.privateKey });
        fake.writeCertificateFiles("cert1");
        // Were the repair to write, its chain file read would fail.
        fake.intercepts["settings.readTraefikFile"] = (body, url, real) =>
          fake.writes().includes("certificates.update")
            ? {
                status: 500,
                body: { message: "SSH connection error", code: "INTERNAL_SERVER_ERROR" },
              }
            : real();
        fake.sent.length = 0;
        const refused: any = yield* Effect.flip(repair(stack).pipe(Dokploy.Retry.none));
        expect(refused.cause).toMatchObject({
          _tag: "Dokploy.CertificateRepairNeedsDeploy",
          reason: "write",
        });
        expect(fake.writes()).toEqual([]);
        delete fake.intercepts["settings.readTraefikFile"];
        const after = yield* stack.deploy(remote());
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(after.revision).not.toBe(before.revision);
        expect(server.files.get(certificateFiles(row.certificatePath).chain)).toBe(
          first.certificate,
        );
      }),
  );

  test.provider(
    "deletes nothing while its own chain file cannot be read, and counts it missing only from a listing",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // `cat` exits 1 for a file it cannot read as for one that is gone.
        fake.intercepts["settings.readTraefikFile"] = () => ({
          status: 500,
          body: {
            message: "Remote command failed with exit code 1",
            code: "INTERNAL_SERVER_ERROR",
          },
        });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateCoverageUnknown",
          action: "delete",
          reason: "files",
        });
        // A folder listed with nothing in it proves nothing either.
        const paths = certificateFiles("certificate-cert1");
        server.files.delete(paths.chain);
        server.files.delete(paths.key);
        server.files.delete(paths.config);
        expect(yield* destroyFailure(stack)).toMatchObject({ reason: "files" });
        expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
        // Listed beside the key and the Traefik file, a chain file that is
        // gone serves nothing, so the host has nothing to lose.
        server.files.set(paths.key, first.privateKey);
        server.files.set(paths.config, "tls: {}\n");
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "checks the hosts of the chain file a write replaces when the row already holds the declared chain",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // A rotation in the dashboard saved the row and wrote no file, so
        // the chain file still holds the first chain, which serves HOST.
        Object.assign(fake.certificates.get("cert1")!, {
          certificateData: elsewhere.certificate,
          privateKey: elsewhere.privateKey,
        });
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(remote(elsewhere)))).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          action: "rotate",
          domains: [{ domainId: "d1", host: HOST }],
        });
        expect(fake.writes()).toEqual([]);
        expect(chainOf()).toBe(first.certificate);
        // A chain file that cannot be read keeps the files too.
        once("settings.readTraefikFile", () => ({
          status: 500,
          body: { message: "SSH connection error", code: "INTERNAL_SERVER_ERROR" },
        }));
        expect(
          yield* Effect.flip(stack.deploy(remote(elsewhere)).pipe(Dokploy.Retry.none)),
        ).toMatchObject({ _tag: "Dokploy.CertificateCoverageUnknown", reason: "files" });
        expect(fake.writes()).toEqual([]);
        // Once the host is served elsewhere, the write goes ahead.
        fake.applications.clear();
        yield* stack.deploy(remote(elsewhere));
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(server.files.get(certificateFiles("certificate-cert1").chain)).toBe(
          elsewhere.certificate,
        );
      }),
  );

  test.provider(
    "keeps state for a certificate whose row went with its server's registration",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        // Deleting the registration in the dashboard deletes the row and
        // leaves the files on the machine.
        fake.certificates.clear();
        fake.servers.delete(SERVER);
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateRemovalUnconfirmed",
          certificateId: "cert1",
          serverId: SERVER,
          certificatePath: "certificate-cert1",
          reason: "server",
        });
        expect((yield* recorded(stack))?.attr).toMatchObject({ certificateId: "cert1" });
        expect(server.files.size).toBe(3);
        expect(yield* Effect.flip(stack.plan(remote()))).toMatchObject({
          _tag: "Dokploy.CertificateRemovalUnconfirmed",
          reason: "server",
        });
        fake.servers.set(SERVER, server);
      }),
  );

  test.provider(
    "forgets or replaces a certificate whose row is gone only once its directory is listed gone on the recorded node",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.certificates.clear();
        expect(yield* Effect.flip(stack.plan(remote()))).toMatchObject({
          _tag: "Dokploy.CertificateRemovalUnconfirmed",
          reason: "present",
        });
        const error: any = yield* Effect.flip(detect(stack));
        expect(JSON.stringify(error)).toContain("Dokploy.CertificateRemovalUnconfirmed");
        // With its files gone, the folder that held them lists nothing,
        // which Dokploy's listing also shows for a folder it cannot read.
        server.files.clear();
        const unproven = yield* Effect.flip(stack.plan(remote()));
        expect(unproven).toMatchObject({ reason: "unproven" });
        expect(unproven.message).toContain("alchemy state rm");
        // A listing that cannot be read, that shows no Traefik directory,
        // or that lists a directory without its entries, proves nothing.
        server.files.set("dynamic/certificates/certificate-other/chain.crt", CHAIN);
        once("settings.readDirectories", () => ({
          status: 500,
          body: { message: "SSH connection error", code: "INTERNAL_SERVER_ERROR" },
        }));
        expect(yield* Effect.flip(stack.plan(remote()).pipe(Dokploy.Retry.none))).toMatchObject({
          reason: "unverified",
        });
        server.bare = true;
        expect(yield* Effect.flip(stack.plan(remote()))).toMatchObject({ reason: "unverified" });
        server.bare = false;
        once("settings.readDirectories", () =>
          ok([{ id: "/etc/dokploy/traefik/dynamic", name: "dynamic", type: "directory" }]),
        );
        expect(yield* Effect.flip(stack.plan(remote()))).toMatchObject({ reason: "unverified" });
        server.nodes = ["node-b"];
        expect(yield* Effect.flip(stack.plan(remote()))).toMatchObject({ reason: "server" });
        server.nodes = ["node-1"];
        expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
        // Another folder listed beside where its own would be shows the
        // folder was read.
        const replaced = yield* stack.deploy(remote());
        expect(replaced.certificateId).toBe("cert2");
        fake.certificates.clear();
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateRemovalUnconfirmed",
          certificateId: "cert2",
          reason: "present",
        });
        for (const path of Object.values(certificateFiles("certificate-cert2"))) {
          server.files.delete(path);
        }
        yield* stack.destroy();
        expect((yield* recorded(stack))?.attr).toBeUndefined();
      }),
  );

  test.provider(
    "keeps state when the listing shows nothing where the folder would be, as for one Dokploy cannot read",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.certificates.clear();
        // Dokploy's listing of a folder it cannot read, while the files stay.
        fake.intercepts["settings.readDirectories"] = () =>
          ok([
            {
              id: "/etc/dokploy/traefik/dynamic",
              name: "dynamic",
              type: "directory",
              children: [
                {
                  id: "/etc/dokploy/traefik/dynamic/certificates",
                  name: "certificates",
                  type: "directory",
                  children: [],
                },
              ],
            },
          ]);
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateRemovalUnconfirmed",
          certificateId: "cert1",
          reason: "unproven",
        });
        expect((yield* recorded(stack))?.attr).toMatchObject({ certificateId: "cert1" });
        expect(server.files.size).toBe(3);
      }),
  );

  test.provider(
    "keeps an attempt whose create answer was lost until a deploy claims what it made",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        // The create is still on its way when its answer is lost.
        let arrive: (() => unknown) | undefined;
        once("certificates.create", (_body, _url, real) => {
          arrive = real;
          return lost;
        });
        yield* Effect.flip(stack.deploy(remote()));
        // No row holds its token yet, and the server reports its node: that
        // settles nothing about the create.
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateRemovalUnconfirmed",
          certificateId: undefined,
          serverId: SERVER,
          reason: "pending",
        });
        expect((yield* recorded(stack))?.attr).toMatchObject({ attempt: expect.any(String) });
        arrive!();
        expect(fake.certificates.size).toBe(1);
        expect(server.files.size).toBe(3);
        fake.sent.length = 0;
        const claimed = yield* stack.deploy(remote());
        expect(claimed.certificateId).toBe("cert1");
        expect(fake.writes()).toEqual(["certificates.update"]);
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
        expect(server.files.size).toBe(0);
        expect((yield* recorded(stack))?.attr).toBeUndefined();
      }),
  );

  test.provider(
    "drops an attempt no create of which reached Dokploy, only while its server reports the recorded node",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        // Dokploy checks the input before it inserts a row.
        once("certificates.create", () =>
          refusal("certificates.create", 400, "Input validation failed"),
        );
        expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
          _tag: "Dokploy.CertificateInputRefused",
        });
        expect((yield* recorded(stack))?.attr).toMatchObject({ createUnsent: true });
        fake.servers.delete(SERVER);
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateRemovalUnconfirmed",
          certificateId: undefined,
          reason: "server",
        });
        fake.servers.set(SERVER, server);
        yield* stack.destroy();
        expect((yield* recorded(stack))?.attr).toBeUndefined();
        expect(fake.writes()).toEqual(["certificates.create"]);
      }),
  );

  test.provider(
    "counts a create stopped by its node read as unsent only when no earlier create of its token was sent",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        // The node read right before the create fails: the first read
        // places it, the second would let it go.
        const failSecondNodeRead = () => {
          let reads = 0;
          fake.intercepts["cluster.getNodes"] = (_body, _url, real) =>
            ++reads === 2
              ? {
                  status: 500,
                  body: { message: "SSH connection error", code: "INTERNAL_SERVER_ERROR" },
                }
              : real();
        };
        failSecondNodeRead();
        yield* Effect.flip(stack.deploy(remote()).pipe(Dokploy.Retry.none));
        delete fake.intercepts["cluster.getNodes"];
        expect(fake.writes()).toEqual([]);
        expect((yield* recorded(stack))?.attr).toMatchObject({ createUnsent: true });
        // A create with the token is sent, and its answer is lost.
        once("certificates.create", () => lost);
        yield* Effect.flip(stack.deploy(remote()));
        expect((yield* recorded(stack))?.attr.createUnsent).toBeUndefined();
        // A retry stopped before its send leaves the earlier create pending.
        failSecondNodeRead();
        yield* Effect.flip(stack.deploy(remote()).pipe(Dokploy.Retry.none));
        delete fake.intercepts["cluster.getNodes"];
        expect((yield* recorded(stack))?.attr.createUnsent).toBeUndefined();
        expect(yield* destroyFailure(stack)).toMatchObject({ reason: "pending" });
      }),
  );

  test.provider("refuses an empty serverId before any request", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(stack.deploy(remote(first, "")));
      expect(error).toMatchObject({
        _tag: "Dokploy.CertificateInvalidProps",
        field: "serverId",
        reason: "server-id",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("fails the plan when serverId would move it, either way", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      fake.addCertificateServer("srv2");
      yield* stack.deploy(local());
      expect(yield* Effect.flip(stack.plan(remote()))).toMatchObject({
        _tag: "Dokploy.CertificateServerChanged",
        certificateId: "cert1",
        serverId: SERVER,
        recorded: null,
      });
      yield* stack.destroy();
      yield* stack.deploy(remote());
      fake.sent.length = 0;
      expect(yield* Effect.flip(stack.plan(remote(first, "srv2")))).toMatchObject({
        _tag: "Dokploy.CertificateServerChanged",
        serverId: "srv2",
        recorded: SERVER,
      });
      const back = yield* Effect.flip(stack.deploy(local()));
      expect(back).toMatchObject({
        _tag: "Dokploy.CertificateServerChanged",
        serverId: null,
        recorded: SERVER,
      });
      expect(back.message).toContain("Set serverId back");
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a move of an attempt whose create answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      once("certificates.create", () => lost);
      yield* Effect.flip(stack.deploy(remote()));
      expect((yield* recorded(stack))!.attr).toMatchObject({ serverId: SERVER, nodeId: "node-1" });
      const error = yield* Effect.flip(stack.deploy(local()));
      expect(error).toMatchObject({
        _tag: "Dokploy.CertificateServerChanged",
        certificateId: undefined,
        recorded: SERVER,
      });
      expect(fake.writes()).toEqual(["certificates.create"]);
    }),
  );

  test.provider("creates nothing on a server Dokploy cannot reach", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER, { up: false });
      const error = yield* Effect.flip(stack.deploy(remote()).pipe(Dokploy.Retry.none));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", operation: "cluster.getNodes" });
      expect(fake.writes()).toEqual([]);
      expect((yield* recorded(stack))?.attr).toBeUndefined();
    }),
  );

  test.provider(
    "writes and deletes nothing while the server reports another node, then goes on once it reports the recorded one",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        yield* stack.deploy(remote());
        server.nodes = ["node-b"];
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(remote(second)))).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          serverId: SERVER,
          reason: "node-changed",
        });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          reason: "node-changed",
        });
        expect(fake.writes()).toEqual([]);
        expect(chainOf()).toBe(first.certificate);
        server.nodes = ["node-a"];
        yield* stack.deploy(remote(second));
        expect(chainOf()).toBe(second.certificate);
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider("keeps the row when the server cannot be reached for its delete", (stack) =>
    Effect.gen(function* () {
      reset();
      const server = fake.addCertificateServer(SERVER);
      yield* stack.deploy(remote());
      server.up = false;
      fake.sent.length = 0;
      expect(yield* destroyFailure(stack).pipe(Dokploy.Retry.none)).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "cluster.getNodes",
      });
      expect(fake.writes()).toEqual([]);
      expect(fake.certificates.has("cert1")).toBe(true);
      server.up = true;
      yield* stack.destroy();
      expect(fake.certificates.size).toBe(0);
    }),
  );

  test.provider(
    "fails a write whose chain file the server does not hold, and writes it again on the next deploy",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER, { chainFails: true });
        const missing = yield* Effect.flip(stack.deploy(remote()));
        expect(missing).toMatchObject({
          _tag: "Dokploy.CertificateFilesNotWritten",
          certificateId: "cert1",
          serverId: SERVER,
          reason: "missing",
        });
        expect((yield* recorded(stack))!.attr.markerValue).toBeUndefined();
        server.chainFails = false;
        fake.sent.length = 0;
        const written = yield* stack.deploy(remote());
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(written.markerValue).toBe(markerOf(stack));
        expect(chainOf()).toBe(first.certificate);
      }),
  );

  test.provider(
    "fails a rotation whose chain file holds another chain or cannot be read, keeping the old revision",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        const before = yield* stack.deploy(remote());
        readBack(() => ok(elsewhere.certificate));
        expect(yield* Effect.flip(stack.deploy(remote(second)))).toMatchObject({
          _tag: "Dokploy.CertificateFilesNotWritten",
          reason: "mismatch",
        });
        // The read after the write fails; the one before it does not.
        readBack(() => ({
          status: 500,
          body: {
            message: "SSH connection error: connect ETIMEDOUT",
            code: "INTERNAL_SERVER_ERROR",
          },
        }));
        expect(yield* Effect.flip(stack.deploy(remote(second)))).toMatchObject({
          _tag: "Dokploy.CertificateFilesNotWritten",
          reason: "unverified",
        });
        expect((yield* recorded(stack))!.attr.revision).toBe(before.revision);
        fake.sent.length = 0;
        const after = yield* stack.deploy(remote(second));
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(after.revision).not.toBe(before.revision);
      }),
  );

  test.provider("reads the chain file before a rotation even with no host routed", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      yield* stack.deploy(remote());
      fake.sent.length = 0;
      yield* stack.deploy(remote(second));
      const sent = steps();
      expect(sent.slice(0, sent.indexOf("certificates.update"))).toContain(
        "settings.readTraefikFile",
      );
      expect(chainOf()).toBe(second.certificate);
    }),
  );

  test.provider("judges a rotation by the chain file when the row holds another chain", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      const before = yield* stack.deploy(remote());
      fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
      // A rotation in the dashboard saved the row and wrote no file, so
      // the chain file still holds the first chain, which serves HOST.
      Object.assign(fake.certificates.get("cert1")!, {
        certificateData: elsewhere.certificate,
        privateKey: elsewhere.privateKey,
      });
      fake.sent.length = 0;
      expect(yield* Effect.flip(stack.deploy(remote(intermediate)))).toMatchObject({
        _tag: "Dokploy.CertificateInUse",
        action: "rotate",
        domains: [{ domainId: "d1", host: HOST }],
      });
      expect(fake.writes()).toEqual([]);
      // A chain that covers what the file serves goes ahead.
      const after = yield* stack.deploy(remote(second));
      expect(chainOf()).toBe(second.certificate);
      expect(after.revision).not.toBe(before.revision);
    }),
  );

  test.provider(
    "puts back a row changed in the dashboard while the routed chain file holds the declared chain",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        const before = yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // A dashboard update saved a pair for another host and wrote no file.
        Object.assign(fake.certificates.get("cert1")!, {
          certificateData: elsewhere.certificate,
          privateKey: elsewhere.privateKey,
        });
        fake.sent.length = 0;
        const after = yield* stack.deploy(remote());
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(fake.certificates.get("cert1")!.certificateData).toBe(first.certificate);
        expect(chainOf()).toBe(first.certificate);
        expect(after.chainSha256).toBe(before.chainSha256);
      }),
  );

  test.provider(
    "writes to and deletes no row a failed create made until its chain file is seen on the server",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        once("certificates.create", (_body, _url, real) => {
          server.up = false;
          const reply = real();
          server.up = true;
          return reply;
        });
        expect(yield* Effect.flip(stack.deploy(remote()).pipe(Dokploy.Retry.none))).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          operation: "certificates.create",
        });
        expect(fake.certificates.has("cert1")).toBe(true);
        expect(server.files.size).toBe(0);
        // No answer shows that the create is done writing the files, so
        // the row is neither written to nor deleted while none is seen.
        const unsettled = {
          _tag: "Dokploy.CertificateCreateUnsettled",
          serverId: SERVER,
          certificateName: expect.stringMatching(TOKEN),
          certificateId: "cert1",
          reason: "files",
        };
        const deploy = yield* Effect.flip(stack.deploy(remote()));
        expect(deploy).toMatchObject(unsettled);
        expect(deploy.message).toContain("alchemy state rm");
        expect(yield* destroyFailure(stack)).toMatchObject(unsettled);
        expect(fake.writes()).toEqual(["certificates.create"]);
        expect((yield* recorded(stack))?.attr.certificateId).toBeUndefined();
        // Once its files are written, the next deploy claims it.
        fake.writeCertificateFiles("cert1");
        const certificate = yield* stack.deploy(remote());
        expect(certificate).toMatchObject({ certificateId: "cert1", serverId: SERVER });
        expect(chainOf()).toBe(first.certificate);
      }),
  );

  test.provider(
    "deletes no row a lost create made until its chain file is seen on the server",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        // Dokploy saved the row and has yet to write the files.
        let finish: (() => void) | undefined;
        once("certificates.create", (body) => {
          fake.addCertificate("cert1", body);
          finish = () => fake.writeCertificateFiles("cert1");
          return lost;
        });
        yield* Effect.flip(stack.deploy(remote()));
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateCreateUnsettled",
          certificateId: "cert1",
          reason: "files",
        });
        finish!();
        expect(fake.count("certificates.remove")).toBe(0);
        expect(fake.certificates.size).toBe(1);
        expect(server.files.size).toBe(3);
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
        expect(server.files.size).toBe(0);
      }),
  );

  test.provider("waits a while for the chain file of a lost create", (stack) =>
    Effect.gen(function* () {
      reset();
      const server = fake.addCertificateServer(SERVER);
      once("certificates.create", (body) => {
        fake.addCertificate("cert1", body);
        return lost;
      });
      yield* Effect.flip(stack.deploy(remote()));
      // The files are written once the chain file was looked for once.
      let reads = 0;
      fake.intercepts["settings.readTraefikFile"] = (_body, _url, real) => {
        const reply = real();
        if (++reads === 1) fake.writeCertificateFiles("cert1");
        return reply;
      };
      createWaits.limit = Duration.seconds(10);
      yield* stack.destroy();
      delete fake.intercepts["settings.readTraefikFile"];
      // The config, missing, then the config and the chain.
      expect(reads).toBe(3);
      expect(fake.certificates.size).toBe(0);
      expect(server.files.size).toBe(0);
    }),
  );

  test.provider(
    "writes over no lost create whose chain file is written until its Traefik config is too",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        const paths = certificateFiles("certificate-cert1");
        // Dokploy saved the row and wrote the chain; the key and the
        // config, which its script writes next, are still to come.
        let finish: (() => void) | undefined;
        once("certificates.create", (body) => {
          fake.addCertificate("cert1", body);
          server.files.set(paths.chain, body.certificateData);
          finish = () => {
            server.files.set(paths.key, body.privateKey);
            server.files.set(paths.config, certificateConfig("certificate-cert1"));
          };
          return lost;
        });
        yield* Effect.flip(stack.deploy(remote()));
        const unsettled = {
          _tag: "Dokploy.CertificateCreateUnsettled",
          certificateId: "cert1",
          reason: "files",
        };
        expect(yield* Effect.flip(stack.deploy(remote(second)))).toMatchObject(unsettled);
        expect(yield* destroyFailure(stack)).toMatchObject(unsettled);
        // A config that is not the one for this folder shows nothing.
        for (const config of ["tls: {}\n", certificateConfig("certificate-cert2"), "tls: ["]) {
          server.files.set(paths.config, config);
          expect(yield* Effect.flip(stack.deploy(remote(second)))).toMatchObject(unsettled);
        }
        server.files.delete(paths.config);
        expect(fake.writes()).toEqual(["certificates.create"]);
        expect((yield* recorded(stack))?.attr.certificateId).toBeUndefined();
        finish!();
        yield* stack.deploy(remote(second));
        expect(fake.count("certificates.create")).toBe(1);
        expect(server.files.get(paths.chain) === second.certificate).toBe(true);
        expect(server.files.get(paths.key) === second.privateKey).toBe(true);
        const report = yield* detect(stack);
        expect(Object.values(report.resources).find((row) => row.fqn === "Tls")?.action).toBe(
          "unchanged",
        );
      }),
  );

  test.provider("claims the row of a lost create only on the node its attempt recorded", (stack) =>
    Effect.gen(function* () {
      reset();
      const server = fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
      once("certificates.create", appliedThenLost);
      yield* Effect.flip(stack.deploy(remote()));
      server.nodes = ["node-b"];
      fake.sent.length = 0;
      expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual([]);
      server.nodes = ["node-a"];
      const certificate = yield* stack.deploy(remote());
      expect(certificate).toMatchObject({ certificateId: "cert1", nodeId: "node-a" });
    }),
  );

  test.provider(
    "never sends again a create whose answer was lost, even once another create was answered",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        let arrive: (() => unknown) | undefined;
        once("certificates.create", (_body, _url, real) => {
          arrive = real;
          return lost;
        });
        yield* Effect.flip(stack.deploy(remote()));
        const retry = yield* Effect.flip(stack.deploy(remote()));
        expect(retry).toMatchObject({
          _tag: "Dokploy.CertificateCreateUnsettled",
          serverId: SERVER,
          certificateName: expect.stringMatching(TOKEN),
          certificateId: undefined,
          reason: "no-row",
        });
        expect(retry.message).toContain("alchemy state rm");
        expect(yield* destroyFailure(stack)).toMatchObject({ reason: "pending" });
        arrive!();
        expect(fake.count("certificates.create")).toBe(1);
        expect(server.files.size).toBe(3);
        // Once it arrived, a deploy claims what it made.
        expect((yield* stack.deploy(remote())).certificateId).toBe("cert1");
        expect(fake.count("certificates.create")).toBe(1);
      }),
  );

  test.provider(
    "sends the retry of a create shown unsent only to the node of its attempt",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        once("certificates.create", () =>
          refusal("certificates.create", 400, "Input validation failed"),
        );
        yield* Effect.flip(stack.deploy(remote()));
        server.nodes = ["node-b"];
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          reason: "node-changed",
        });
        expect(fake.writes()).toEqual([]);
        expect((yield* recorded(stack))!.attr).toMatchObject({ nodeId: "node-a" });
        server.nodes = ["node-a"];
        const certificate = yield* stack.deploy(remote());
        expect(certificate).toMatchObject({ certificateId: "cert1", nodeId: "node-a" });
      }),
  );

  test.provider("reads the node again right before the create", (stack) =>
    Effect.gen(function* () {
      reset();
      const server = fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
      // Another machine takes the address once the node was read for the
      // checkpoint.
      once("cluster.getNodes", (_body, _url, real) => {
        const reply = real();
        server.nodes = ["node-b"];
        return reply;
      });
      expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual([]);
      expect((yield* recorded(stack))!.attr).toMatchObject({ nodeId: "node-a" });
      server.nodes = ["node-a"];
      yield* stack.deploy(remote());
    }),
  );

  test.provider("writes and deletes nothing while the row names another server", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      fake.addCertificateServer("srv2");
      yield* stack.deploy(remote());
      fake.certificates.get("cert1")!.serverId = "srv2";
      fake.sent.length = 0;
      expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
        _tag: "Dokploy.CertificateNotOnServer",
        certificateId: "cert1",
        serverId: SERVER,
        live: "srv2",
      });
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.CertificateNotOnServer",
      });
      expect(fake.writes()).toEqual([]);
      fake.certificates.get("cert1")!.serverId = SERVER;
    }),
  );

  test.provider(
    "claims no row a lost create made once Dokploy holds it on another server",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        fake.addCertificateServer("srv2");
        once("certificates.create", appliedThenLost);
        yield* Effect.flip(stack.deploy(remote()));
        fake.certificates.get("cert1")!.serverId = "srv2";
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
          _tag: "Dokploy.CertificateNotOnServer",
          certificateId: "cert1",
          serverId: SERVER,
          live: "srv2",
        });
        expect(fake.writes()).toEqual([]);
        fake.certificates.get("cert1")!.serverId = SERVER;
      }),
  );

  test.provider(
    "deletes no row holding its create token once Dokploy holds it on another server",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        fake.addCertificateServer("srv2");
        yield* stack.deploy(remote());
        yield* addStray(stack, "cert2", "srv2");
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
          _tag: "Dokploy.CertificateNotOnServer",
          certificateId: "cert2",
          live: "srv2",
        });
        expect(fake.writes()).toEqual([]);
        expect(fake.certificates.has("cert2")).toBe(true);
      }),
  );

  test.provider("rotates no certificate Dokploy holds on another server", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      fake.addCertificateServer("srv2");
      yield* stack.deploy(remote());
      fake.certificates.get("cert1")!.serverId = "srv2";
      fake.sent.length = 0;
      expect(yield* Effect.flip(stack.deploy(remote(second)))).toMatchObject({
        _tag: "Dokploy.CertificateNotOnServer",
        live: "srv2",
      });
      expect(fake.writes()).toEqual([]);
      fake.certificates.get("cert1")!.serverId = SERVER;
    }),
  );

  it.effect("moves nothing when reconcile is asked to without a plan", () =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      fake.addCertificate("cert1", { serverId: SERVER });
      const error = yield* Effect.flip(
        Effect.flatMap(hooks, (provider) =>
          provider.reconcile({
            id: "Tls",
            fqn: "Tls",
            instanceId: "i",
            news: pairOf(first),
            output: {
              target: stamp,
              serverId: SERVER,
              nodeId: "node-1",
              certificateId: "cert1",
              certificatePath: "certificate-cert1",
            },
            session: {} as never,
            bindings: [],
          } as never),
        ).pipe(provideAgainst(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.CertificateServerChanged",
        certificateId: "cert1",
        serverId: null,
        recorded: SERVER,
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "counts state with no server as the Dokploy host only while the row names none",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(local());
        fake.certificates.get("cert1")!.serverId = SERVER;
        fake.sent.length = 0;
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateNotOnServer",
          serverId: null,
          live: SERVER,
        });
        expect(fake.writes()).toEqual([]);
        fake.certificates.get("cert1")!.serverId = null;
        yield* stack.destroy();
      }),
  );

  test.provider(
    "counts no certificate on the Dokploy host as cover for a host the server routes",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        fake.addCertificate("cert9", { certificateData: second.certificate });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          certificateId: "cert1",
          domains: [{ domainId: "d1", host: HOST }],
        });
        expect(yield* Effect.flip(stack.deploy(remote(elsewhere)))).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          action: "rotate",
        });
        expect(fake.certificates.has("cert1")).toBe(true);
        // A certificate on the same server keeps the host served, once its
        // chain file there holds its chain.
        fake.addCertificate("cert8", { certificateData: second.certificate, serverId: SERVER });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          domains: [{ domainId: "d1", host: HOST }],
        });
        fake.writeCertificateFiles("cert8");
        yield* stack.destroy();
        expect([...fake.certificates.keys()]).toEqual(["cert9", "cert8"]);
      }),
  );

  test.provider(
    "changes nothing when the row changes while the coverage is read, and checks the node after the last read",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d9", OTHER_HOST)] });
        // The coverage check reads the server's node after the rows.
        const during = (change: () => void) =>
          once("cluster.getNodes", (_body, _url, real) => {
            change();
            return real();
          });
        const row = fake.certificates.get("cert1")!;
        const marker = row.name;
        during(() => (row.name = "operator"));
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateOwnershipChanged",
          certificateId: "cert1",
        });
        row.name = marker;
        during(() => (row.certificatePath = "certificate-other"));
        expect(yield* Effect.flip(stack.deploy(remote(second)))).toMatchObject({
          _tag: "Dokploy.CertificateChangedDuringCheck",
          fields: ["certificatePath"],
        });
        row.certificatePath = "certificate-cert1";
        during(() => (row.certificateData = elsewhere.certificate));
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateChangedDuringCheck",
          fields: ["certificateData"],
        });
        row.certificateData = first.certificate;
        expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
        fake.sent.length = 0;
        yield* stack.destroy();
        const order = fake.sent
          .map((call) => call.procedure)
          .filter((procedure) =>
            /^(certificates\.(one|remove)|cluster\.getNodes)$/.test(procedure),
          );
        // The last read of the row, the node, the delete, and the read
        // that shows it gone.
        expect(order.slice(-4)).toEqual([
          "certificates.one",
          "cluster.getNodes",
          "certificates.remove",
          "certificates.one",
        ]);
      }),
  );

  test.provider("counts two registrations of one machine as one Traefik", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
      fake.addCertificateServer("srv2", { nodes: ["node-a"] });
      yield* stack.deploy(remote());
      fake.addApplication("a1", { serverId: "srv2", domains: [domainRow("d1", HOST)] });
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.CertificateInUse",
        certificateId: "cert1",
        domains: [{ domainId: "d1", host: HOST }],
      });
      expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
      // A certificate on the other registration serves the same Traefik.
      fake.addCertificate("cert9", { certificateData: second.certificate, serverId: "srv2" });
      fake.writeCertificateFiles("cert9");
      yield* stack.destroy();
      expect([...fake.certificates.keys()]).toEqual(["cert9"]);
    }),
  );

  test.provider(
    "counts a fallback on a registration with no routes of its own once its node and file are read",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        fake.addCertificateServer("srv2", { nodes: ["node-a"] });
        fake.addCertificateServer("srv3", { nodes: ["node-b"] });
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // One on another machine serves nothing here, files or not.
        fake.addCertificate("cert8", { certificateData: second.certificate, serverId: "srv3" });
        fake.writeCertificateFiles("cert8");
        // One on an alias of the same machine whose files were never written
        // serves nothing either.
        fake.addCertificate("cert9", { certificateData: second.certificate, serverId: "srv2" });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          domains: [{ domainId: "d1", host: HOST }],
        });
        expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
        fake.writeCertificateFiles("cert9");
        yield* stack.destroy();
        expect([...fake.certificates.keys()].sort()).toEqual(["cert8", "cert9"]);
      }),
  );

  test.provider(
    "keeps no certificate for a host another machine routes, once its node is read",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        const other = fake.addCertificateServer("srv2", { nodes: ["node-b"], up: false });
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: "srv2", domains: [domainRow("d1", HOST)] });
        expect(yield* destroyFailure(stack).pipe(Dokploy.Retry.none)).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          operation: "cluster.getNodes",
        });
        expect(fake.certificates.has("cert1")).toBe(true);
        other.up = true;
        fake.asked.length = 0;
        yield* stack.destroy();
        expect(fake.asked).toContain("cluster.getNodes srv2");
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "counts no fallback on the server whose chain file does not hold its chain",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // A dashboard create whose SSH write failed: a row and no files.
        fake.addCertificate("cert9", { certificateData: second.certificate, serverId: SERVER });
        expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.CertificateInUse" });
        // Files that hold another chain.
        fake.writeCertificateFiles("cert9");
        server.files.set(certificateFiles("certificate-cert9").chain, elsewhere.certificate);
        expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.CertificateInUse" });
        expect(server.files.size).toBe(6);
        server.files.set(certificateFiles("certificate-cert9").chain, second.certificate);
        yield* stack.destroy();
        expect([...fake.certificates.keys()]).toEqual(["cert9"]);
      }),
  );

  test.provider(
    "refuses a change while its chain file holds another chain than its row, and deletes one whose chain file is gone",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // A dashboard rotation saved the row, and its SSH write never ran:
        // the old files still serve the host.
        Object.assign(fake.certificates.get("cert1")!, {
          certificateData: elsewhere.certificate,
          privateKey: elsewhere.privateKey,
        });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateCoverageUnknown",
          certificateId: "cert1",
          action: "delete",
          reason: "files",
        });
        expect(server.files.size).toBe(3);
        // A chain file that is gone serves nothing.
        server.files.delete(certificateFiles("certificate-cert1").chain);
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "counts a certificate whose write is not verified as no cover for a stray",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        once("certificates.create", appliedThenLost);
        yield* Effect.flip(stack.deploy(remote()));
        once("certificates.update", () => lost);
        yield* Effect.flip(stack.deploy(remote()));
        expect((yield* recorded(stack))!.attr).toMatchObject({
          certificateId: "cert1",
          filesUnverified: true,
        });
        yield* addStray(stack, "cert2");
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          certificateId: "cert2",
        });
        expect(fake.certificates.has("cert2")).toBe(true);
        // A deploy verifies its own write, then deletes the stray.
        yield* stack.deploy(remote());
        expect([...fake.certificates.keys()]).toEqual(["cert1"]);
      }),
  );

  test.provider(
    "reads previews only where the certificate may serve, and refuses one that links no domain there",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1");
        instance.previews.set("a1", [null]);
        fake.addApplication("a2", { serverId: SERVER });
        instance.previews.set("a2", [null]);
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateCoverageUnknown",
          reason: "preview",
        });
        // Only the application on the server: a1's preview is routed by
        // the Dokploy host's Traefik.
        expect(fake.count("previewDeployment.all")).toBe(1);
        instance.previews.delete("a2");
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "shows neither the text of a chain file that holds another chain nor its digest",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        const marker = "fake-only-file-marker";
        fake.intercepts["settings.readTraefikFile"] = () => ok(marker);
        const traced = recordingTracer();
        const error = yield* Effect.flip(
          stack.deploy(remote()).pipe(Effect.withTracer(traced.tracer)),
        );
        const text = [
          ...traced.spans.map(exportedWithValue),
          JSON.stringify(error),
          String(error),
        ].join("\n");
        expect(text).not.toContain(marker);
        expect(text).not.toContain(createHash("sha256").update(marker).digest("hex"));
        expect(traced.spans.some((span) => span.name === "Dokploy.settings.readTraefikFile")).toBe(
          true,
        );
      }),
  );

  test.provider(
    "lets a failed preview read go only for a server shown to run another node",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        const other = fake.addCertificateServer("srv2", { nodes: ["node-a"] });
        yield* stack.deploy(remote());
        fake.addApplication("a2", { serverId: "srv2" });
        instance.previewsFail = true;
        // An alias of the certificate's machine may route anything.
        expect(yield* destroyFailure(stack)).toMatchObject({ _tag: "Dokploy.RequestFailed" });
        // So may a server whose node cannot be read.
        other.up = false;
        other.nodes = ["node-b"];
        const unreachable: any = yield* Effect.flip(stack.destroy().pipe(Dokploy.Retry.none));
        expect(Cause.squash(unreachable.failures[0].cause)).toMatchObject({
          _tag: "Dokploy.RequestFailed",
        });
        expect(fake.certificates.size).toBe(1);
        other.up = true;
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "deletes a certificate on the Dokploy host whatever a preview on a server links",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(local());
        fake.addApplication("a2", { serverId: SERVER });
        instance.previews.set("a2", [null]);
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
        expect(fake.count("previewDeployment.all")).toBe(0);
      }),
  );

  test.provider(
    "counts no certificate on a server as cover for a host the Dokploy host routes",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(local());
        fake.addCompose("c1", { domains: [domainRow("d2", HOST)] });
        fake.addCertificate("cert9", { certificateData: second.certificate, serverId: SERVER });
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          domains: [{ domainId: "d2", host: HOST }],
        });
        instance.panelHost = OTHER_HOST;
        fake.composes.get("c1")!.serverId = SERVER;
        yield* stack.destroy();
        expect([...fake.certificates.keys()]).toEqual(["cert9"]);
      }),
  );

  test.provider(
    "keeps no certificate for a host another Traefik routes: the panel's, or a preview on the other host",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        instance.panelHost = HOST;
        fake.addApplication("a1", { domains: [domainRow("d1", HOST)] });
        instance.previews.set("a1", [{ domainId: "pd1", host: HOST }]);
        fake.addApplication("a2", { serverId: SERVER });
        instance.previews.set("a2", [{ domainId: "pd2", host: HOST }]);
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          domains: [{ domainId: "pd2", host: HOST }],
        });
        instance.previews.delete("a2");
        yield* stack.destroy();
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "deletes a row holding its create token on the server only on the recorded node",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        expect((yield* stack.deploy(remote())).certificateId).toBe("cert1");
        yield* addStray(stack, "cert2");
        server.nodes = ["node-b"];
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(remote()))).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          reason: "node-changed",
        });
        expect(fake.writes()).toEqual([]);
        server.nodes = ["node-a"];
        yield* stack.deploy(remote());
        expect(fake.writes()).toEqual(["certificates.remove"]);
        expect([...fake.certificates.keys()]).toEqual(["cert1"]);
      }),
  );

  test.provider(
    "checks the hosts of the chain file a write of a new key encoding replaces, and keeps the revision when it holds the chain",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const server = fake.addCertificateServer(SERVER);
        const original = yield* stack.deploy(remote(elsewhere));
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // Files put back by hand serve HOST, which no other certificate covers.
        const paths = certificateFiles("certificate-cert1");
        server.files.set(paths.chain, first.certificate);
        server.files.set(paths.key, first.privateKey);
        const sec1 = createPrivateKey(elsewhere.privateKey)
          .export({ type: "sec1", format: "pem" })
          .toString();
        const reencoded = Certificate("Tls", {
          ...pairOf(elsewhere),
          privateKey: Redacted.make(sec1),
          serverId: SERVER,
        });
        fake.sent.length = 0;
        expect(yield* Effect.flip(stack.deploy(reencoded))).toMatchObject({
          _tag: "Dokploy.CertificateInUse",
          action: "rotate",
          domains: [{ domainId: "d1", host: HOST }],
        });
        expect(fake.writes()).toEqual([]);
        expect(server.files.get(paths.chain)).toBe(first.certificate);
        // Once nothing routes the host, the write replaces the file, with a
        // new revision.
        fake.applications.clear();
        const replaced = yield* stack.deploy(reencoded);
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(server.files.get(paths.chain)).toBe(elsewhere.certificate);
        expect(replaced.revision).not.toBe(original.revision);
        // A write of the key alone over a file that holds the chain keeps it.
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        fake.sent.length = 0;
        const again = yield* stack.deploy(remote(elsewhere));
        expect(fake.writes()).toEqual(["certificates.update"]);
        expect(again.revision).toBe(replaced.revision);
      }),
  );

  test.provider(
    "tries fallbacks on a registration known to share the Traefik first, and holds back a failed node read of another",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        yield* stack.deploy(remote());
        fake.addApplication("a1", { serverId: SERVER, domains: [domainRow("d1", HOST)] });
        // Listed first, on a registration whose node cannot be read.
        fake.addCertificateServer("srv0", { nodes: ["node-9"], up: false });
        fake.addCertificate("cert8", { certificateData: second.certificate, serverId: "srv0" });
        // With no other cover, the read that failed fails the delete.
        expect(yield* destroyFailure(stack).pipe(Dokploy.Retry.none)).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          operation: "cluster.getNodes",
        });
        expect(fake.writes()).toEqual(["certificates.create", "certificates.update"]);
        // A fallback on the certificate's own server is checked first.
        fake.addCertificate("cert9", { certificateData: second.certificate, serverId: SERVER });
        fake.writeCertificateFiles("cert9");
        fake.asked.length = 0;
        yield* stack.destroy().pipe(Dokploy.Retry.none);
        expect(fake.asked).not.toContain("cluster.getNodes srv0");
        expect([...fake.certificates.keys()].sort()).toEqual(["cert8", "cert9"]);
        // One on an alias of its node, listed after the unreadable one,
        // still covers the host.
        fake.certificates.delete("cert9");
        yield* stack.deploy(remote());
        fake.addCertificateServer("srv2", { nodes: ["node-1"] });
        fake.addCertificate("cert7", { certificateData: second.certificate, serverId: "srv2" });
        fake.writeCertificateFiles("cert7");
        fake.asked.length = 0;
        yield* stack.destroy().pipe(Dokploy.Retry.none);
        expect(fake.asked).toContain("cluster.getNodes srv0");
        expect([...fake.certificates.keys()].sort()).toEqual(["cert7", "cert8"]);
      }),
  );

  test.provider("lets no failed preview read go for a server whose node list is empty", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer(SERVER);
      yield* stack.deploy(remote());
      fake.addCertificateServer("srv2", { nodes: [] });
      fake.addApplication("a2", { serverId: "srv2" });
      instance.previewsFail = true;
      expect(yield* destroyFailure(stack).pipe(Dokploy.Retry.none)).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "previewDeployment.all",
      });
      expect(fake.count("certificates.remove")).toBe(0);
    }),
  );

  test.provider(
    "reads no previews of other applications on a server shown to run another node",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER, { nodes: ["node-a"] });
        fake.addCertificateServer("srv2", { nodes: ["node-b"] });
        yield* stack.deploy(remote());
        fake.addApplication("a2", { serverId: "srv2" });
        fake.addApplication("a3", { serverId: "srv2" });
        instance.previewsFail = true;
        fake.sent.length = 0;
        fake.asked.length = 0;
        yield* stack.destroy().pipe(Dokploy.Retry.none);
        expect(fake.count("previewDeployment.all")).toBe(1);
        expect(fake.asked.filter((asked) => asked === "cluster.getNodes srv2")).toHaveLength(1);
        expect(fake.certificates.size).toBe(0);
      }),
  );

  test.provider(
    "records no digest of a row whose chain holds a key, after a lost create or in drift",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        once("certificates.create", appliedThenLost);
        yield* Effect.flip(stack.deploy(remote()));
        // The key pasted after the chain in the dashboard.
        const pasted = first.certificate + elsewhere.privateKey;
        const digests = [sha256(pasted), sha256(elsewhere.privateKey)];
        fake.certificates.get("cert1")!.certificateData = pasted;
        once("certificates.update", () => lost);
        yield* Effect.flip(stack.deploy(remote()));
        const checkpoint = (yield* recorded(stack))!.attr;
        expect(checkpoint).toMatchObject({
          certificateId: "cert1",
          chainSha256: "unknown",
          filesUnverified: true,
        });
        yield* stack.deploy(remote());
        fake.certificates.get("cert1")!.certificateData = pasted;
        const report = yield* detect(stack);
        for (const text of [
          JSON.stringify(State.encodeState(checkpoint)),
          JSON.stringify(report),
        ]) {
          for (const digest of digests) expect(text).not.toContain(digest);
        }
      }),
  );

  test.provider(
    "records, logs and traces no digest of a row whose chain is followed by part of a key",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        const fragment = keyLine(elsewhere);
        const pasted = `${first.certificate}${fragment}\n`;
        const traced = recordingTracer();
        const { logger, logged } = recordingLogger();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
        once("certificates.create", appliedThenLost);
        yield* Effect.flip(stack.deploy(remote()));
        fake.certificates.get("cert1")!.certificateData = pasted;
        once("certificates.update", () => lost);
        const error = yield* telemetry(Effect.flip(stack.deploy(remote())));
        const checkpoint = (yield* recorded(stack))!.attr;
        expect(checkpoint).toMatchObject({ certificateId: "cert1", chainSha256: "unknown" });
        const rows = yield* telemetry(
          Effect.all([CertificateApi.one("cert1"), CertificateApi.all(), served()]).pipe(
            Effect.provide(fake.layer),
          ),
        );
        yield* stack.deploy(remote());
        fake.certificates.get("cert1")!.certificateData = pasted;
        const report = yield* telemetry(detect(stack));
        expect(traced.spans.some((span) => span.name === "Dokploy.certificates.one")).toBe(true);
        const text = [
          ...traced.spans.map(exportedWithValue),
          ...logged,
          String(error),
          JSON.stringify(error),
          JSON.stringify(rows),
          JSON.stringify(State.encodeState(checkpoint)),
          JSON.stringify(report),
        ].join("\n");
        expect(text).not.toContain(sha256(pasted));
        expect(text).not.toContain(fragment);
      }),
  );

  test.provider(
    "keeps a chain file that holds a chain and another key out of spans, logs, errors and state",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCertificateServer(SERVER);
        const file = first.certificate + elsewhere.privateKey;
        fake.intercepts["settings.readTraefikFile"] = () => ok(file);
        const traced = recordingTracer();
        const { logger, logged } = recordingLogger();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const error = yield* Effect.flip(
          stack.deploy(remote()).pipe(Effect.withTracer(traced.tracer), Effect.provide(debug)),
        );
        const text = [
          ...traced.spans.map(exportedWithValue),
          ...logged,
          String(error),
          JSON.stringify(error),
          JSON.stringify((yield* recorded(stack))?.attr),
        ].join("\n");
        for (const marker of [
          first.certificate.split("\n")[1]!,
          keyLine(elsewhere),
          sha256(file),
          sha256(elsewhere.privateKey),
        ]) {
          expect(text).not.toContain(marker);
        }
        expect(traced.spans.some((span) => span.name === "Dokploy.settings.readTraefikFile")).toBe(
          true,
        );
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

  test.provider(
    "ends no row read with a row's chain text or a digest of it, though another row holds a key there",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        // A row made in the dashboard with the key pasted after the chain,
        // and one with the key and the chain swapped.
        const pasted = elsewhere.certificate + elsewhere.privateKey;
        fake.addCertificate("pasted", { certificateData: pasted });
        fake.addCertificate("swapped", {
          certificateData: second.privateKey,
          privateKey: second.certificate,
        });
        const traced = recordingTracer();
        yield* Effect.all([
          CertificateApi.one("pasted"),
          CertificateApi.one("swapped"),
          CertificateApi.all(),
          served(),
        ]).pipe(Effect.provide(fake.layer), Effect.withTracer(traced.tracer));
        yield* stack.destroy().pipe(Effect.withTracer(traced.tracer));
        const reads = traced.spans.filter((span) =>
          /^Dokploy\.certificates\.(one|all)$/.test(span.name),
        );
        expect(new Set(reads.map((span) => span.name))).toEqual(
          new Set(["Dokploy.certificates.one", "Dokploy.certificates.all"]),
        );
        for (const span of reads) {
          const text = exportedWithValue(span);
          for (const marker of [
            keyLine(elsewhere),
            keyLine(second),
            elsewhere.certificate.split("\n")[1]!,
            first.certificate.split("\n")[1]!,
            sha256(pasted),
            sha256(second.privateKey),
          ]) {
            expect(text).not.toContain(marker);
          }
        }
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

  it.effect("never nukes a certificate on a server, and lists it for a managed destroy", () =>
    Effect.gen(function* () {
      reset();
      fake.addCertificateServer("srv1");
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Tls" };
      fake.addCertificate("c1", {
        name: workloadMarker(owner, "created", "c1"),
        certificateData: first.certificate,
        serverId: "srv1",
      });
      const nukeEnv = { DOKPLOY_NUKE_ORIGIN: stamp.origin };
      const [listed] = yield* provideAgainst(
        fake,
        nukeEnv,
      )(Effect.flatMap(hooks, (provider) => provider.list!()));
      expect(listed).toMatchObject({ certificateId: "c1", serverId: "srv1" });
      expect(listed!.nodeId).toBeUndefined();
      const nuke = Effect.flatMap(hooks, (provider) =>
        provider.delete({
          id: "Tls",
          fqn: "Tls",
          instanceId: "i",
          olds: {} as never,
          output: listed!,
          session: {} as never,
          bindings: [],
          force: true,
        } as never),
      ).pipe(provideAgainst(fake));
      expect(yield* Effect.flip(nuke)).toMatchObject({
        _tag: "Dokploy.CertificateNukeRemoteRefused",
        certificateId: "c1",
        serverId: "srv1",
      });
      expect(fake.writes()).toEqual([]);
      expect([...fake.certificates.keys()]).toEqual(["c1"]);
      // Nor does it read the machine for a row gone since the listing.
      const row = fake.certificates.get("c1")!;
      fake.certificates.clear();
      fake.sent.length = 0;
      expect(yield* Effect.flip(nuke)).toMatchObject({
        _tag: "Dokploy.CertificateNukeRemoteRefused",
      });
      expect(fake.sent.map((call) => call.procedure)).not.toContain("settings.readDirectories");
      fake.certificates.set("c1", row);
      // A listing that names no server still meets the row's.
      const { serverId: _, ...unplaced } = listed!;
      expect(
        yield* Effect.flip(
          Effect.flatMap(hooks, (provider) =>
            provider.delete({
              id: "Tls",
              fqn: "Tls",
              instanceId: "i",
              olds: {} as never,
              output: unplaced,
              session: {} as never,
              bindings: [],
              force: true,
            } as never),
          ).pipe(provideAgainst(fake)),
        ),
      ).toMatchObject({ _tag: "Dokploy.CertificateNukeRemoteRefused", serverId: "srv1" });
      expect(fake.writes()).toEqual([]);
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
