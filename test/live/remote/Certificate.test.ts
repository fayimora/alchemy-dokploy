import { randomUUID } from "node:crypto";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as CertificateApi from "../../../src/api/certificate.ts";
import { Application, Certificate, Domain, Project } from "../../../src/index.ts";
import { served } from "../../../src/internal/CertificateChain.ts";
import { leftoverCertificates } from "../certificateLeftovers.ts";
import { failure, liveTest, TEST_PREFIX } from "../helpers.ts";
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

/** Remove the certificates this run left (see {@link leftoverCertificates}). */
const removeLeftovers = (host: string, markers: ReadonlyMap<string, string>) =>
  Effect.gen(function* () {
    const rows = leftoverCertificates(yield* served(), host, markers);
    yield* Effect.forEach(rows, (row) =>
      CertificateApi.remove(row.certificateId).pipe(
        Effect.catchTag("Dokploy.CertificateNotFound", () => Effect.void),
      ),
    );
  });

/**
 * On `serverId`: whoami with an HTTPS domain for `host`, the TLS checker,
 * a certificate `Tls` with `remote` when given, and one `Panel` on the
 * Dokploy host with `panel` when given. The domain is written again
 * whenever the remote certificate's revision changes.
 */
const site = (
  serverId: string,
  host: string,
  pairs: { readonly remote?: SelfSigned; readonly panel?: SelfSigned },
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
      pairs.remote === undefined
        ? undefined
        : yield* Certificate("Tls", { ...pairOf(pairs.remote), serverId });
    const panel =
      pairs.panel === undefined ? undefined : yield* Certificate("Panel", pairOf(pairs.panel));
    const domain = yield* Domain("WebDomain", {
      applicationId: web.applicationId,
      host,
      port: 80,
      https: true,
      ...(certificate === undefined ? {} : { certificateRevision: certificate.revision }),
    });
    return { certificate, panel, domain };
  });

test.provider(
  "serves the chain from the server's Traefik, rotates it there, and keeps the only certificate on the server",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      const host = testHost();
      const first = selfSigned([host]);
      const second = selfSigned([host]);
      const onPanel = selfSigned([host]);
      const markers = new Map<string, string>();
      const presents =
        (pair: SelfSigned) => (presented: { readonly chain?: ReadonlyArray<string> }) =>
          presented.chain?.[0] === pair.fingerprint;

      yield* withLedger(
        "remote-certificate",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          // The certificate is created on the server before the domain that
          // makes its Traefik load it.
          const created = yield* stack.deploy(site(remote.serverId, host, { remote: first }));
          const certificate = created.certificate!;
          markers.set(certificate.certificateId, certificate.markerValue!);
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
          // keep the host served by the server's Traefik: the deploy that
          // drops the only one on the server fails and deletes nothing.
          const both = yield* stack.deploy(
            site(remote.serverId, host, { remote: second, panel: onPanel }),
          );
          markers.set(both.panel!.certificateId, both.panel!.markerValue!);
          expect(both.panel!.serverId).toBeUndefined();
          expect(
            yield* failure(stack.deploy(site(remote.serverId, host, { panel: onPanel }))),
          ).toMatchObject({
            _tag: "Dokploy.CertificateInUse",
            certificateId: certificate.certificateId,
            action: "delete",
            domains: [{ domainId: both.domain.domainId, host }],
          });
          const kept = yield* CertificateApi.one(certificate.certificateId);
          expect(kept.certificateDataSha256).toBe(rotated.certificate!.chainSha256);
          yield* waitForChain(host, presents(second), 30, REMOTE_PORT);
        }),
      ).pipe(Effect.ensuring(removeLeftovers(host, markers).pipe(Effect.orDie)));

      expect(yield* failure(CertificateApi.one([...markers.keys()][0]!))).toMatchObject({
        _tag: "Dokploy.CertificateNotFound",
      });
    }),
  LIVE_TIMEOUT,
);
