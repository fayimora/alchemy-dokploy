import { randomUUID } from "node:crypto";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Layer, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as CertificateApi from "../../src/api/certificate.ts";
import * as DomainApi from "../../src/api/domain.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { Application, ApplicationProvider } from "../../src/Application.ts";
import { Certificate, CertificateProvider } from "../../src/Certificate.ts";
import { Compose, ComposeProvider } from "../../src/Compose.ts";
import { Domain, DomainProvider } from "../../src/Domain.ts";
import { served } from "../../src/internal/CertificateChain.ts";
import { Project, ProjectProvider } from "../../src/Project.ts";
import { apiClients, Providers } from "../../src/Providers.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";
import { selfSigned, TlsChecker, waitForChain, type SelfSigned } from "./tls.ts";

// Certificate is not registered in `providers()` yet, so this file builds
// its own collection.
const { test } = liveTest({
  providers: Layer.effect(
    Providers,
    Provider.collection([Project, Application, Compose, Domain, Certificate]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectProvider(),
        ApplicationProvider(),
        ComposeProvider(),
        DomainProvider(),
        CertificateProvider(),
      ),
    ),
    Layer.provideMerge(apiClients()),
  ) as never,
});

const WHOAMI = "traefik/whoami:v1.10";
const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;
const LIVE_TIMEOUT = { timeout: 600_000 };

/** A made-up host that resolves nowhere, inside the test prefix. */
const testHost = () => `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;

const pairOf = (pair: SelfSigned, chain = pair.certificate) => ({
  certificateData: Redacted.make(chain),
  privateKey: Redacted.make(pair.privateKey),
});

/**
 * Remove what this run left, as the shared leftover sweep does not know
 * certificates: each certificate `markers` records, by id, while its name
 * still holds that marker, and any whose leaf names only `host`, this
 * run's random host, such as one a create whose answer was lost made.
 */
const removeLeftovers = (host: string, markers: ReadonlyMap<string, string>) =>
  Effect.gen(function* () {
    const rows = (yield* served()).filter(
      (row) =>
        markers.get(row.certificateId) === row.name ||
        (row.leaf !== undefined &&
          row.leaf.names.length > 0 &&
          row.leaf.names.every((name) => name === host)),
    );
    yield* Effect.forEach(rows, (row) =>
      CertificateApi.remove(row.certificateId).pipe(
        Effect.catchTag("Dokploy.CertificateNotFound", () => Effect.void),
      ),
    );
  });

/** A project with one application, made outside the stack, removed whatever happens. */
const withOutsideApplication = <A, E, R>(body: (applicationId: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}certificate-outside`,
    });
    let applicationId: string | undefined;
    return yield* Effect.gen(function* () {
      const name = `${TEST_PREFIX}certificate-outside-app`;
      const application = yield* ApplicationApi.create({
        name,
        appName: name,
        environmentId: environment.environmentId,
      });
      applicationId = application.applicationId;
      return yield* body(application.applicationId);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (applicationId !== undefined) {
            yield* ApplicationApi.remove(applicationId).pipe(
              Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
            );
          }
          yield* ProjectApi.remove(project.projectId);
        }).pipe(Effect.orDie),
      ),
    );
  });

test.provider(
  "serves a domain with its pair, rotates and renews it, and refuses a delete while a domain is covered",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const host = testHost();
      const first = selfSigned([host]);
      const second = selfSigned([host]);
      const intermediate = selfSigned([`${TEST_PREFIX}intermediate.invalid`]);
      const markers = new Map<string, string>();

      const declared = (pair: ReturnType<typeof pairOf>) =>
        Effect.gen(function* () {
          const project = yield* Project("TlsProject", { name: `${TEST_PREFIX}certificate` });
          const environmentId = project.defaultEnvironmentId;
          yield* TlsChecker(environmentId);
          const application = yield* Application("Web", {
            name: `${TEST_PREFIX}certificate-web`,
            environmentId,
            source: { type: "docker", image: WHOAMI },
            env: { WHOAMI_NAME: `${TEST_PREFIX}certificate` },
            rollout,
          });
          const certificate = yield* Certificate("Tls", pair);
          const domain = yield* Domain("WebDomain", {
            applicationId: application.applicationId,
            host,
            port: 80,
            https: true,
            certificateRevision: certificate.revision,
          });
          return { certificate, domain };
        });

      return yield* Effect.gen(function* () {
        // The new pair is created before the domain that makes Traefik load it.
        const created = yield* stack.deploy(declared(pairOf(first)));
        markers.set(created.certificate.certificateId, created.certificate.markerValue!);
        expect(created.certificate).toMatchObject({
          names: [host],
          fingerprint: first.fingerprint,
          chainSha256: CertificateApi.certificateDataSha256(first.certificate),
        });
        expect(created.domain).toMatchObject({
          https: true,
          certificateType: "none",
          certificateRevision: created.certificate.revision,
        });
        const live = yield* CertificateApi.one(created.certificate.certificateId);
        expect(live.name).toBe(created.certificate.markerValue);
        yield* waitForChain(host, (presented) => presented.chain?.[0] === first.fingerprint);

        // A new pair: the domain is written again in the same deploy.
        const rotated = yield* stack.deploy(declared(pairOf(second)));
        expect(rotated.certificate.certificateId).toBe(created.certificate.certificateId);
        expect(rotated.certificate.revision).not.toBe(created.certificate.revision);
        expect(rotated.domain.certificateRevision).toBe(rotated.certificate.revision);
        yield* waitForChain(host, (presented) => presented.chain?.[0] === second.fingerprint, 30);

        // The same leaf with an intermediate after it: only the chain changes.
        const renewed = yield* stack.deploy(
          declared(pairOf(second, second.certificate + intermediate.certificate)),
        );
        expect(renewed.certificate.fingerprint).toBe(second.fingerprint);
        expect(renewed.certificate.revision).not.toBe(rotated.certificate.revision);
        yield* waitForChain(
          host,
          (presented) =>
            presented.chain?.join() === [second.fingerprint, intermediate.fingerprint].join(),
          30,
        );

        // A domain outside the stack on the covered host, whatever its
        // resolver, keeps the certificate from being deleted.
        yield* withOutsideApplication((applicationId) =>
          Effect.gen(function* () {
            const outside = yield* DomainApi.create({
              applicationId,
              host,
              path: "/",
              port: 80,
              https: false,
              certificateType: "none",
            });
            expect(yield* failure(stack.destroy())).toMatchObject({
              _tag: "Dokploy.CertificateInUse",
              certificateId: created.certificate.certificateId,
              action: "delete",
              domains: [{ domainId: outside.domainId, host }],
            });
            const kept = yield* CertificateApi.one(created.certificate.certificateId);
            expect(kept.certificateDataSha256).toBe(renewed.certificate.chainSha256);
            yield* DomainApi.remove(outside.domainId);
          }),
        );

        yield* stack.destroy();
        expect(yield* failure(CertificateApi.one(created.certificate.certificateId))).toMatchObject(
          {
            _tag: "Dokploy.CertificateNotFound",
          },
        );
      }).pipe(Effect.ensuring(removeLeftovers(host, markers).pipe(Effect.orDie)));
    }),
  LIVE_TIMEOUT,
);
