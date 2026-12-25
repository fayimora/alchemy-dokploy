import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as CertificateApi from "../src/api/certificate.ts";
import { CERT_CANARY, CHAIN, fakeCertificate } from "./fakeCertificate.ts";
import { failAgainst, fixtureReply } from "./fakeDokploy.ts";
import { selfSigned } from "./live/tls.ts";
import { secretTrail } from "./secretTrail.ts";

// Against the fake of `fakeCertificate.ts`, which answers as the probes of
// `probes/fixtures/deps-a/certificate/` show, private keys included.

const fake = fakeCertificate();
const run = <A, E>(call: Effect.Effect<A, E, any>) =>
  Effect.provide(call, fake.layer) as Effect.Effect<A, E>;
const fixture = (name: string) => fixtureReply(`deps-a/certificate/${name}`);

const SHA = CertificateApi.certificateDataSha256(CHAIN);
const real = selfSigned(["api.alchemy-test.invalid"]);

const pair = {
  name: "alchemy-test-cert",
  certificateData: CHAIN,
  privateKey: Redacted.make(`-----BEGIN PRIVATE KEY-----\n${CERT_CANARY}`),
  organizationId: "org-1",
};

describe("certificates", () => {
  it.effect(
    "creates a certificate Dokploy never renews, and decodes the chain as its SHA-256",
    () =>
      Effect.gen(function* () {
        fake.reset();
        const sent = { ...pair, certificateData: real.certificate };
        const row = yield* run(CertificateApi.create(sent));
        expect(fake.bodies("certificates.create")).toEqual([
          { ...sent, privateKey: Redacted.value(pair.privateKey), autoRenew: false },
        ]);
        expect(row).toEqual({
          certificateId: "cert1",
          name: "alchemy-test-cert",
          certificatePath: "certificate-cert1",
          serverId: null,
          certificateDataSha256: CertificateApi.certificateDataSha256(real.certificate),
          chainDigest: expect.anything(),
        });
        expect(Redacted.value(row.chainDigest)).toBe(row.certificateDataSha256);
        // Dokploy v0.32.0 answers a row without `autoRenew`.
        const { autoRenew, ...stored } = fake.certificates.get("cert1")!;
        expect(autoRenew).toBe(false);
        fake.certificates.set("cert1", stored as typeof stored & { autoRenew: never });
        expect(yield* run(CertificateApi.one("cert1"))).toEqual(row);
      }),
  );

  it.effect(
    "keeps no digest but one for comparing of a chain that holds anything but certificates that parse",
    () =>
      Effect.gen(function* () {
        fake.reset();
        const fragment = real.privateKey.split("\n")[1]!;
        const texts = [
          CHAIN,
          real.certificate + real.privateKey,
          real.privateKey,
          "",
          `${real.certificate}${fragment}\n`,
          `${fragment}\n${real.certificate}`,
          `${real.certificate}${fragment}\n${real.certificate}`,
        ];
        for (const [index, certificateData] of texts.entries()) {
          fake.addCertificate(`c${index}`, { certificateData });
        }
        const rows = yield* run(CertificateApi.all());
        expect(rows.map((row) => row.certificateDataSha256)).toEqual(texts.map(() => "unknown"));
        expect(rows.map((row) => Redacted.value(row.chainDigest))).toEqual(
          texts.map(CertificateApi.certificateDataSha256),
        );
        expect(JSON.stringify(rows)).not.toContain(SHA);
      }),
  );

  it.effect("keeps the digest of certificate blocks with only whitespace around them", () =>
    Effect.gen(function* () {
      fake.reset();
      const chain = `\n${real.certificate}\r\n \t${real.certificate}\n\n`;
      fake.addCertificate("c1", { certificateData: chain });
      expect((yield* run(CertificateApi.one("c1"))).certificateDataSha256).toBe(
        CertificateApi.certificateDataSha256(chain),
      );
    }),
  );

  it("hashes the chain as hex SHA-256", () => {
    expect(CertificateApi.certificateDataSha256("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it.effect("reads one and all without the private key", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addCertificate("c1");
      const one = yield* run(CertificateApi.one("c1"));
      const all = yield* run(CertificateApi.all());
      expect(Redacted.value(one.chainDigest)).toBe(SHA);
      expect(all).toEqual([one]);
      expect(JSON.stringify([one, all])).not.toContain(CERT_CANARY);
    }),
  );

  it.effect("sends the pair with every update", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addCertificate("c1");
      const next = real.certificate;
      const row = yield* run(
        CertificateApi.update({
          certificateId: "c1",
          name: "renamed",
          certificateData: next,
          privateKey: Redacted.make(CERT_CANARY),
        }),
      );
      expect(fake.bodies("certificates.update")).toEqual([
        { certificateId: "c1", name: "renamed", certificateData: next, privateKey: CERT_CANARY },
      ]);
      expect(row.certificateDataSha256).toBe(CertificateApi.certificateDataSha256(next));
    }),
  );

  it.effect.each([
    ["certificates.one", "certificates.one.after-remove", CertificateApi.one("gone")],
    ["certificates.remove", "certificates.remove.not-found", CertificateApi.remove("gone")],
  ] as const)("reads %s's 404 as CertificateNotFound", ([procedure, name, call]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(procedure, fixture(name), call);
      expect(error).toMatchObject({ _tag: "Dokploy.CertificateNotFound", certificateId: "gone" });
    }),
  );

  it.effect("reads a missing certificate's update as CertificateNotFound", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        run(
          CertificateApi.update({
            certificateId: "gone",
            name: "n",
            certificateData: CHAIN,
            privateKey: Redacted.make("k"),
          }),
        ),
      );
      expect(error._tag).toBe("Dokploy.CertificateNotFound");
    }),
  );

  it.effect("reads a refused create as CertificateInputRefused", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "certificates.create",
        fixture("certificates.create.missing-fields"),
        CertificateApi.create(pair),
      );
      expect(error._tag).toBe("Dokploy.CertificateInputRefused");
    }),
  );

  it.effect("removes a certificate", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addCertificate("c1");
      yield* run(CertificateApi.remove("c1"));
      expect(fake.certificates.size).toBe(0);
    }),
  );

  it.effect("leaves no private key in results, logs or spans", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addCertificate("c1");
      const trail = yield* secretTrail(fake.layer, [
        CertificateApi.create(pair),
        CertificateApi.one("c1"),
        CertificateApi.all(),
        CertificateApi.update({ ...pair, certificateId: "c1" }),
        CertificateApi.remove("c1"),
      ]);
      expect(trail.exits).toEqual(["Success", "Success", "Success", "Success", "Success"]);
      expect(trail.text).not.toContain(CERT_CANARY);
    }),
  );
});
