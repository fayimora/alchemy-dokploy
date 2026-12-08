import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Duration, Effect, Layer, Redacted } from "effect";
import { Certificate, CertificateCreateWaits, CertificateProvider } from "../src/Certificate.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fakeCertificate, lost } from "./fakeCertificate.ts";
import { selfSigned } from "./live/tls.ts";
import { ok } from "./recordingDokploy.ts";

const fake = fakeCertificate({
  "previewDeployment.all": () => ok([]),
  "organization.all": () => ok([{ id: "org-1" }]),
  "settings.getWebServerSettings": () => ok({ id: "instance-1", host: null }),
});
const layer = Layer.effect(Providers, Provider.collection([Certificate])).pipe(
  Layer.provide(CertificateProvider()),
  Layer.provideMerge(Target.layer),
  Layer.provideMerge(fake.layer),
  Layer.provideMerge(
    Layer.succeed(CertificateCreateWaits, { limit: Duration.zero, interval: Duration.millis(1) }),
  ),
);
const { test } = Test.make({ providers: layer as never });
const pair = () => selfSigned(["unit.verify.invalid"]);
const remote = (p: ReturnType<typeof pair>) =>
  Certificate("Tls", {
    serverId: "srv",
    certificateData: Redacted.make(p.certificate),
    privateKey: Redacted.make(p.privateKey),
  });

test.provider(
  "refuses a remote rotation when the chain file could not be read, with no host routed",
  (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addCertificateServer("srv");
      yield* stack.deploy(remote(pair()));
      fake.sent.length = 0;
      let reads = 0;
      // Placement succeeds; the node check that opens the chain file read
      // fails once, so what the file holds is not known.
      fake.intercepts["cluster.getNodes"] = (_b, _u, real) => (++reads === 2 ? lost : real());
      const result = yield* Effect.result(stack.deploy(remote(pair())));
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.CertificateCoverageUnknown", reason: "files" },
      });
      expect(fake.sent.map((call) => call.procedure)).not.toContain("certificates.update");
    }),
);
