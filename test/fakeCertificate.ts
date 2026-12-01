import { readFileSync } from "node:fs";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { fakeServices, intercepted, lost, type Intercept } from "./fakeReferences.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps certificates in memory, and answers as
// Dokploy v0.31.4 does (`probes/fixtures/deps-a/certificate/`,
// `routers/certificate.ts`). Every answer but `remove`'s carries the row
// with its private key; seeded rows hold {@link CERT_CANARY} there. Every
// request is recorded.

export const CERT_CANARY = "alchemy-test-cert-canary-a07d";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../probes/fixtures/deps-a/certificate/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).sample;

/** A certificate as Dokploy stores it, private key included. */
export type CertificateRecord = Record<string, any> & {
  certificateId: string;
  name: string;
  certificateData: string;
  privateKey: string;
};

const ROW = fixture("certificates.one");

/** A chain made up for tests; Dokploy does not parse it. */
export const CHAIN = "-----BEGIN CERTIFICATE-----\nalchemy-test-chain\n-----END CERTIFICATE-----\n";

export const fakeCertificate = (routes: Record<string, Route> = {}) => {
  const services = fakeServices();
  const certificates = new Map<string, CertificateRecord>();
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0 };

  const missing = (procedure: string) => refusal(procedure, 404, "Certificate not found");

  const add = (certificateId: string, change: Partial<CertificateRecord> = {}) => {
    const row = {
      ...ROW,
      certificateId,
      name: `alchemy-test-${certificateId}`,
      certificateData: CHAIN,
      privateKey: CERT_CANARY,
      certificatePath: `certificate-${certificateId}`,
      autoRenew: false,
      organizationId: "org-1",
      serverId: null,
      ...change,
    };
    certificates.set(certificateId, row);
    return row;
  };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    ...services.routes,
    "certificates.create": (body) =>
      ["name", "certificateData", "privateKey", "organizationId"].some(
        (field) => typeof body[field] !== "string",
      )
        ? refusal("certificates.create", 400, "Input validation failed")
        : ok({ ...add(`cert${++state.ids}`, body) }),
    "certificates.one": (_body, url) => {
      const row = certificates.get(url.searchParams.get("certificateId") ?? "");
      return row === undefined ? missing("certificates.one") : ok({ ...row });
    },
    "certificates.all": () =>
      ok([...certificates.values()].map((row) => ({ ...row, server: null }))),
    "certificates.update": (body) => {
      const row = certificates.get(body.certificateId);
      if (row === undefined) return missing("certificates.update");
      Object.assign(row, body);
      return ok({ ...row });
    },
    "certificates.remove": (body) => {
      if (!certificates.delete(body.certificateId)) return missing("certificates.remove");
      return ok(true);
    },
  };

  const fake = recordingDokploy({ ...intercepted(real, intercepts), ...routes });
  /** Every request that changes a certificate, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) => /^certificates\.(create|update|remove)$/.test(call.procedure))
      .map((call) => call.procedure);
  const reset = () => {
    services.reset();
    certificates.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    state.ids = 0;
  };
  return { ...fake, ...services, certificates, intercepts, writes, addCertificate: add, reset };
};

export type FakeCertificate = ReturnType<typeof fakeCertificate>;
