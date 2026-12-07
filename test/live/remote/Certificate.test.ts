import { randomUUID } from "node:crypto";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as CertificateApi from "../../../src/api/certificate.ts";
import { Application, Certificate, Domain, Project } from "../../../src/index.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "../helpers.ts";
import { CHECKER, PYTHON_IMAGE, selfSigned, waitForChain, type SelfSigned } from "../tls.ts";
import { guardRemote, withLedger } from "./fixtures.ts";

// Dokploy.Certificate on the remote test server. Its Traefik serves the
// chain on its HTTPS entry point; a checker on the server, published at
// 127.0.0.1:33081 through the remote tunnel, reports what that Traefik
// presents for a name. The server's Traefik answers plain HTTP at
// 127.0.0.1:33080.

const { test } = liveTest();

const LIVE_TIMEOUT = { timeout: 600_000 };

const WHOAMI = "traefik/whoami:v1.10";
const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;

/** The port a test publishes on the server, through the remote tunnel. */
const REMOTE_PORT = 33081;

/** A made-up host that resolves nowhere, inside the test prefix. */
const testHost = () => `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;

const pairOf = (pair: SelfSigned) => ({
  certificateData: Redacted.make(pair.certificate),
  privateKey: Redacted.make(pair.privateKey),
});

/**
 * On `serverId`: whoami with an HTTPS domain for `host`, the TLS checker,
 * and a certificate `Tls` with `remote` when given. The domain is written
 * again whenever the remote certificate's revision changes. Without
 * `remote` it keeps `revision`, so the route stays valid and the same.
 */
const site = (
  serverId: string,
  host: string,
  tls: { readonly remote: SelfSigned } | { readonly revision: string },
) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteTlsProject", {
      name: `${TEST_PREFIX}remote-certificate`,
    });
    const environmentId = project.defaultEnvironmentId;
    yield* Application("Checker", {
      name: `${TEST_PREFIX}remote-tls-checker`,
      environmentId,
      serverId,
      source: { type: "docker", image: PYTHON_IMAGE },
      command: ["python"],
      args: ["-u", "-c", CHECKER],
      ports: [{ published: REMOTE_PORT, target: 8000 }],
      rollout,
    });
    const web = yield* Application("Web", {
      name: `${TEST_PREFIX}remote-certificate-web`,
      environmentId,
      serverId,
      source: { type: "docker", image: WHOAMI },
      env: { WHOAMI_NAME: `${TEST_PREFIX}remote-certificate` },
      rollout,
    });
    const certificate =
      "remote" in tls ? yield* Certificate("Tls", { ...pairOf(tls.remote), serverId }) : undefined;
    const domain = yield* Domain("WebDomain", {
      applicationId: web.applicationId,
      host,
      port: 80,
      https: true,
      certificateRevision:
        certificate === undefined ? (tls as { revision: string }).revision : certificate.revision,
    });
    return { certificate, domain };
  });

test.provider(
  "serves the chain from the server's Traefik, rotates it there, and keeps the only certificate on the server",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      const { organizationId } = yield* guardResolvedCredentials;
      const host = testHost();
      const first = selfSigned([host]);
      const second = selfSigned([host]);
      const onPanel = selfSigned([host]);
      const presents =
        (pair: SelfSigned) => (presented: { readonly chain?: ReadonlyArray<string> }) =>
          presented.chain?.[0] === pair.fingerprint;
      const gone = (certificateId: string) =>
        Effect.gen(function* () {
          expect(yield* failure(CertificateApi.one(certificateId))).toMatchObject({
            _tag: "Dokploy.CertificateNotFound",
          });
        });

      // The ledger records each certificate's id, folder, server and node
      // as its create answers, and its cleanup removes only what it can
      // show is still that, a folder on the server only once it is listed
      // gone there on the recorded node. A refusal keeps the ledger.
      yield* withLedger(
        "remote-certificate",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          // The certificate is created on the server before the domain that
          // makes its Traefik load it.
          const created = yield* stack.deploy(site(remote.serverId, host, { remote: first }));
          const certificate = created.certificate!;
          expect(certificate).toMatchObject({
            serverId: remote.serverId,
            nodeId: remote.nodeId,
            names: [host],
            fingerprint: first.fingerprint,
          });
          expect(created.domain.certificateRevision).toBe(certificate.revision);
          const live = yield* CertificateApi.one(certificate.certificateId);
          expect(live.serverId).toBe(remote.serverId);
          yield* waitForChain(host, presents(first), 120, REMOTE_PORT);

          // A new pair is written on the server and the domain rewritten.
          const rotated = yield* stack.deploy(site(remote.serverId, host, { remote: second }));
          expect(rotated.certificate!.certificateId).toBe(certificate.certificateId);
          expect(rotated.domain.certificateRevision).toBe(rotated.certificate!.revision);
          yield* waitForChain(host, presents(second), 60, REMOTE_PORT);

          // Moving it to the Dokploy host fails the plan.
          expect(yield* failure(stack.plan(Certificate("Tls", pairOf(second))))).toMatchObject({
            _tag: "Dokploy.CertificateServerChanged",
            certificateId: certificate.certificateId,
            serverId: null,
            recorded: remote.serverId,
          });

          // A certificate for the same host on the Dokploy host does not
          // keep the host served by the server's Traefik. It is made
          // outside the stack, so only its server keeps it from counting as
          // the host's other certificate. The domain keeps the revision it
          // has, so dropping `Tls` changes nothing else, and the delete of
          // `Tls` fails and deletes nothing.
          const panel = yield* CertificateApi.create({
            name: `${TEST_PREFIX}remote-certificate-panel`,
            certificateData: onPanel.certificate,
            privateKey: Redacted.make(onPanel.privateKey),
            organizationId,
          });
          expect(panel.serverId).toBeNull();
          const revision = rotated.certificate!.revision;
          expect(
            yield* failure(stack.deploy(site(remote.serverId, host, { revision }))),
          ).toMatchObject({
            _tag: "Dokploy.CertificateInUse",
            certificateId: certificate.certificateId,
            action: "delete",
            domains: [{ domainId: rotated.domain.domainId, host }],
          });
          const kept = yield* CertificateApi.one(certificate.certificateId);
          expect(kept.certificateDataSha256).toBe(rotated.certificate!.chainSha256);
          yield* waitForChain(host, presents(second), 30, REMOTE_PORT);

          // The managed destroy removes the certificate on the server, and
          // this test the one it made on the Dokploy host, before the
          // ledger's cleanup could.
          yield* stack.destroy();
          yield* gone(certificate.certificateId);
          yield* CertificateApi.remove(panel.certificateId);
          yield* gone(panel.certificateId);
        }),
      );
    }),
  LIVE_TIMEOUT,
);
