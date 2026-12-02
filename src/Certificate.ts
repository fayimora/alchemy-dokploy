import { createPrivateKey, randomUUID } from "node:crypto";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Clock, Data, Effect, Redacted } from "effect";
import * as CertificateApi from "./api/certificate.ts";
import * as UserApi from "./api/user.ts";
import {
  covers,
  leafOf,
  parseChain,
  served,
  type Leaf,
  type ServedRow,
} from "./internal/CertificateChain.ts";
import { organizationCount, servedHosts } from "./internal/CertificateCoverage.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { checkpointAttributes, refuseTypeChange, typeChangedMessage } from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Certificate";

export interface CertificateProps {
  /**
   * The certificate chain as PEM: the leaf first, then any intermediates.
   * The leaf must not have expired and must name at least one DNS host in
   * its subject alternative names. Only its SHA-256 is recorded in the
   * attributes; the props sit in state as given.
   */
  certificateData: Redacted.Redacted<string>;
  /**
   * The leaf's private key as PEM. Never read back from Dokploy. It sits
   * in state as given: use a state store approved for secrets.
   */
  privateKey: Redacted.Redacted<string>;
}

export interface CertificateAttributes {
  certificateId: string;
  /** The folder under Traefik's `dynamic/certificates/` that holds the files. */
  certificatePath: string;
  /** The DNS names the leaf serves, lowercase; `*.` covers one label. */
  names: ReadonlyArray<string>;
  /** When the leaf expires, as an ISO timestamp. */
  notAfter: string;
  /** SHA-256 of the leaf's DER, in lowercase hex. */
  fingerprint: string;
  /** SHA-256 of the whole chain as sent. */
  chainSha256: string;
  /**
   * Changes whenever a write changes the chain Dokploy holds. Pass it to
   * every application `Domain` the certificate serves as
   * `certificateRevision`: the domain then rewrites its Traefik file,
   * which is what makes Traefik load the new chain.
   */
  revision: string;
  /** The Dokploy instance and organization the certificate lives in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the row's `name` holds. Destroy and every
   * write go ahead only while it still does.
   */
  markerValue?: string;
  /**
   * The create's random token. The row's `name` holds it until the marker
   * replaces it; state keeps it after that, to find and delete a row that
   * a create whose answer was lost made late.
   */
  attempt?: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * claimed: the token the create puts in `name`, which is the only thing a
 * retry claims a certificate by, and the SHA-256 of the chain it sent.
 */
interface CertificateAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly chainSha256: string;
  readonly certificateId?: string;
  readonly certificatePath?: string;
  readonly markerValue?: undefined;
  readonly revision?: undefined;
}

type Recorded = CertificateAttributes | CertificateAttempt;

type Claimed = Recorded & { readonly certificateId: string; readonly certificatePath: string };

export type Certificate = Resource<
  "Dokploy.Certificate",
  CertificateProps,
  CertificateAttributes,
  never,
  Providers
>;

/**
 * A TLS certificate and its private key, which Dokploy writes to Traefik's
 * dynamic directory on the Dokploy server. Traefik serves it for every
 * name its leaf covers, by SNI, whatever a domain's `certificateType`.
 * The provider never generates one: pass a pair, such as one from your
 * certificate authority.
 *
 * Traefik does not load a new, changed or removed certificate until a
 * file directly in its dynamic directory changes. Pass `revision` to the
 * application domains it serves as `certificateRevision`, so a new chain
 * is followed by a rewrite of their files. Compose domains are labels and
 * write no file.
 *
 * Ownership is the row's `name`, which holds the marker. Before a write
 * that changes the chain, and before a delete, the provider reads the
 * names the live leaf covers, every application, Compose and preview
 * domain of the organization and the panel's host, and fails with
 * {@link CertificateInUse} when a host it covers would be left with no
 * certificate covering it. A certificate an Alchemy stack made, or one
 * that has expired or is not valid yet, does not count as cover. That read needs an owner's
 * or an admin's API key, a user in only one organization, and a linked
 * domain on every preview deployment ({@link CertificateCoverageUnknown}
 * otherwise). Existing certificates
 * cannot be adopted, and none is made on a remote server.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const certificate = yield* Dokploy.Certificate("Wildcard", {
 *   certificateData: Redacted.make(process.env.TLS_CHAIN!),
 *   privateKey: Redacted.make(process.env.TLS_KEY!),
 * });
 * yield* Dokploy.Domain("Web", {
 *   applicationId: app.applicationId,
 *   host: "app.example.com",
 *   port: 80,
 *   https: true,
 *   certificateRevision: certificate.revision,
 * });
 * ```
 */
export const Certificate = Resource<Certificate>(TYPE);

/** A prop is not a certificate this provider can store. Nothing was sent. */
export class CertificateInvalidProps extends Data.TaggedError("Dokploy.CertificateInvalidProps")<{
  readonly field: "certificateData" | "privateKey";
  /**
   * `parse`: not PEM that parses; `expired`: the leaf has expired;
   * `no-names`: the leaf has no DNS subject alternative name;
   * `key-mismatch`: the private key is not the leaf's.
   */
  readonly reason: "parse" | "expired" | "no-names" | "key-mismatch";
}> {
  override get message() {
    const why = {
      parse: "is not a Redacted PEM text that parses",
      expired: "has a leaf that has expired",
      "no-names":
        "has a leaf with no DNS subject alternative name, so Traefik would serve it for no host",
      "key-mismatch": "is not the private key of the leaf certificate",
    }[this.reason];
    return `The ${this.field} prop of a Dokploy Certificate ${why}. Nothing was written.`;
  }
}

/**
 * The certificate asks for something this provider does not do. Nothing
 * was written.
 *
 * - `adoption`: a `certificateId` prop; existing certificates cannot be adopted.
 * - `cloud`: the target is Dokploy Cloud, which keeps certificates on remote servers.
 * - `role`: the API key is not an owner's or an admin's, so the domains
 *   a certificate serves could not be read before a rotation or a delete.
 */
export class CertificateUnsupported extends Data.TaggedError("Dokploy.CertificateUnsupported")<{
  readonly reason: "adoption" | "cloud" | "role";
  readonly id: string | undefined;
}> {
  override get message() {
    switch (this.reason) {
      case "adoption":
        return `Adopting an existing Dokploy certificate${this.id === undefined ? "" : ` (${this.id})`} is not supported, so nothing was written. Remove certificateId to create a new one.`;
      case "cloud":
        return "Dokploy Cloud keeps certificates on remote servers, which this provider does not support, so nothing was written.";
      case "role":
        return "A Dokploy Certificate needs an owner's or an admin's API key, which can read every domain a certificate serves, so nothing was written.";
    }
  }
}

/** More than one certificate holds this resource's create token, so none is claimed. */
export class CertificateOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.CertificateOwnershipAmbiguous",
)<{
  readonly certificateIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy certificates hold this resource's create token: ${this.certificateIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/** The row's name no longer holds this resource's marker or create token. Nothing was changed. */
export class CertificateOwnershipChanged extends Data.TaggedError(
  "Dokploy.CertificateOwnershipChanged",
)<{
  readonly certificateId: string;
}> {
  override get message() {
    return `Dokploy certificate ${this.certificateId} is not shown to be this resource's: its name no longer holds this resource's marker. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * Dokploy accepted the write, but a read right after it does not hold
 * every declared field. The next deploy writes it again.
 */
export class CertificateWriteNotApplied extends Data.TaggedError(
  "Dokploy.CertificateWriteNotApplied",
)<{
  readonly certificateId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of certificate ${this.certificateId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * A rotation or a delete would leave these domains with no certificate
 * covering their host: the live leaf covers them, and neither the new
 * leaf nor another certificate of the organization that can serve them
 * does. Nothing was changed.
 */
export class CertificateInUse extends Data.TaggedError("Dokploy.CertificateInUse")<{
  readonly certificateId: string;
  readonly action: "rotate" | "delete";
  /** Each host with its domain's id; `null` for the panel's own host. */
  readonly domains: ReadonlyArray<{ readonly domainId: string | null; readonly host: string }>;
}> {
  override get message() {
    const list = this.domains
      .map((domain) => `${domain.host} (${domain.domainId ?? "the Dokploy panel"})`)
      .join(", ");
    const what =
      this.action === "rotate"
        ? "The new certificate would not cover"
        : "Deleting it would leave uncovered";
    return `Dokploy certificate ${this.certificateId} serves domains no other certificate covers. ${what}: ${list}. Nothing was changed. Move or delete those domains, or add a certificate that covers them, and deploy again.`;
  }
}

/**
 * Which domains a rotation or a delete would leave uncovered cannot be
 * known, so nothing was changed.
 *
 * - `organizations`: the API key's user belongs to several organizations.
 *   They share the Traefik of the Dokploy server, and Dokploy shows a key
 *   only the domains of its active organization.
 * - `leaf`: the certificate's live chain does not parse, or it was not
 *   listed, so the hosts it serves now are unknown.
 * - `preview`: a preview deployment links no domain, so the host Traefik
 *   routes for it is unknown.
 */
export class CertificateCoverageUnknown extends Data.TaggedError(
  "Dokploy.CertificateCoverageUnknown",
)<{
  readonly certificateId: string;
  readonly action: "rotate" | "delete";
  readonly reason: "organizations" | "leaf" | "preview";
}> {
  override get message() {
    const why = {
      organizations:
        "the API key's user belongs to several Dokploy organizations, which share one Traefik, and the key sees the domains of only one",
      leaf: "the chain Dokploy holds for it does not parse, or it was not listed",
      preview: "a preview deployment links no domain, so the host Traefik routes for it is unknown",
    }[this.reason];
    return `Which domains Dokploy certificate ${this.certificateId} serves cannot be known: ${why}. Nothing was changed. Check the domains in the dashboard, then ${this.action === "rotate" ? "change" : "delete"} it there.`;
  }
}

/** Dokploy answered the delete, but the certificate is still there. */
export class CertificateDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.CertificateDeleteUnconfirmed",
)<{
  readonly certificateId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of certificate ${this.certificateId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The certificate would be created where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost could
 * not be found again. Nothing was written.
 */
export class CertificateRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.CertificateRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy certificate of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class CertificateTypeChanged extends Data.TaggedError("Dokploy.CertificateTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Certificate", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class CertificateRenameUnsupported extends Data.TaggedError(
  "Dokploy.CertificateRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Certificate", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with what the leaf says. */
export interface DesiredCertificate {
  readonly certificateData: Redacted.Redacted<string>;
  readonly privateKey: Redacted.Redacted<string>;
  readonly leaf: Leaf;
  readonly chainSha256: string;
}

const invalid = (
  field: CertificateInvalidProps["field"],
  reason: CertificateInvalidProps["reason"],
) => new CertificateInvalidProps({ field, reason });

const redactedText = (value: unknown): string | undefined =>
  Redacted.isRedacted(value) && typeof Redacted.value(value) === "string"
    ? (Redacted.value(value) as string)
    : undefined;

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and a reason and never a value.
 */
export const checkProps = Effect.fn(function* (props: CertificateProps) {
  const certificateId = (props as { readonly certificateId?: unknown }).certificateId;
  if (certificateId !== undefined) {
    return yield* new CertificateUnsupported({
      reason: "adoption",
      id: typeof certificateId === "string" ? certificateId : undefined,
    });
  }
  const chainText = redactedText(props.certificateData);
  const chain = chainText === undefined ? undefined : parseChain(chainText);
  if (chainText === undefined || chain === undefined) {
    return yield* invalid("certificateData", "parse");
  }
  const leaf = leafOf(chain[0]!);
  if (leaf.names.length === 0) return yield* invalid("certificateData", "no-names");
  if (Date.parse(leaf.notAfter) <= (yield* Clock.currentTimeMillis)) {
    return yield* invalid("certificateData", "expired");
  }
  const keyText = redactedText(props.privateKey);
  const key = (() => {
    try {
      return keyText === undefined ? undefined : createPrivateKey(keyText);
    } catch {
      return undefined;
    }
  })();
  if (key === undefined) return yield* invalid("privateKey", "parse");
  if (!chain[0]!.checkPrivateKey(key)) return yield* invalid("privateKey", "key-mismatch");
  return {
    certificateData: props.certificateData,
    privateKey: props.privateKey,
    leaf,
    chainSha256: CertificateApi.certificateDataSha256(chainText),
  } satisfies DesiredCertificate;
});

const ATTEMPT_PREFIX = "alchemy-create-attempt/v1/";

/** The name a create sends: a random token only this attempt knows. */
const attemptName = (token: string) => `${ATTEMPT_PREFIX}${token}`;

/**
 * Whether the row's name is this resource's witness: the marker state
 * recorded, or, before the marker was recorded, the create's token or the
 * marker a write whose answer was lost left.
 */
const witnessed = (name: string, recorded: Recorded, expected: string) =>
  recorded.markerValue !== undefined
    ? recorded.markerValue === expected && name === expected
    : name === expected ||
      (recorded.attempt !== undefined && name === attemptName(recorded.attempt));

/** The fields of the declared write the row does not hold. */
const unapplied = (row: CertificateApi.CertificateRow, name: string, chainSha256: string) => {
  const fields: Array<string> = [];
  if (row.name !== name) fields.push("name");
  if (row.certificateDataSha256 !== chainSha256) fields.push("certificateData");
  if (row.serverId !== null) fields.push("serverId");
  return fields;
};

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

const findCertificate = (certificateId: string) =>
  CertificateApi.one(certificateId).pipe(
    Effect.catchTag("Dokploy.CertificateNotFound", () => Effect.undefined),
  );

/**
 * The certificate's row, or `undefined` when it is gone, read from the
 * organization's list, which has no 404 to misread. Kept for the rest of
 * the deploy plan and its apply, so every diff of it gets the same answer.
 */
const listedRow = (recorded: Claimed) =>
  CertificateApi.all().pipe(
    Effect.map((rows) => rows.find((row) => row.certificateId === recorded.certificateId)),
    cached(
      JSON.stringify([
        "listed",
        "certificate",
        recorded.target.origin,
        recorded.target.organizationId,
        recorded.target.instanceId,
        recorded.certificateId,
      ]),
    ),
  );

/** Fail unless the target is self-hosted and the API key is an owner's or an admin's. */
const admit = Effect.fn(function* (stamp: TargetStamp) {
  if (stamp.instanceId === undefined) {
    return yield* new CertificateUnsupported({ reason: "cloud", id: undefined });
  }
  const membership = yield* UserApi.get();
  if (membership.role !== "owner" && membership.role !== "admin") {
    return yield* new CertificateUnsupported({ reason: "role", id: undefined });
  }
});

/** The certificates that hold the create's token: the one an interrupted create made. */
const tokenRows = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return [];
  const name = attemptName(recorded.attempt);
  return (yield* CertificateApi.all()).filter((row) => row.name === name);
});

const findAttempt = Effect.fn(function* (recorded: Recorded) {
  const found = yield* tokenRows(recorded);
  if (found.length > 1) {
    return yield* new CertificateOwnershipAmbiguous({
      certificateIds: found.map((row) => row.certificateId),
    });
  }
  return found[0];
});

/**
 * Whether another certificate can be counted on to keep serving a host:
 * it is on the Dokploy server, its leaf parses and is valid now, and no
 * Alchemy run may delete it, as it may one whose name holds a marker or a
 * create token. A token row may also be one whose files Dokploy never
 * wrote.
 */
const fallback = (row: ServedRow, now: number, stays: string | undefined) =>
  row.serverId === null &&
  row.leaf !== undefined &&
  Date.parse(row.leaf.validFrom) <= now &&
  Date.parse(row.leaf.notAfter) > now &&
  (row.certificateId === stays ||
    (decodeMarker(row.name) === undefined && !row.name.startsWith(ATTEMPT_PREFIX)));

/**
 * Fail with {@link CertificateInUse} when changing the chain of
 * `certificateId` to one whose leaf covers `kept` (none, for a delete)
 * would leave a host Traefik routes for the organization with no
 * certificate covering it. Reads the leaves Dokploy holds now and every
 * application, Compose and preview domain and the panel's host, whatever
 * its HTTPS setting or resolver: Traefik serves a certificate by SNI
 * alone. Only a {@link fallback} counts as another certificate, and
 * `stays`, the certificate a stray is deleted next to, counts too.
 *
 * Fails with {@link CertificateCoverageUnknown} when the user belongs to
 * several organizations, whose domains this key cannot read, when the
 * live leaf is unknown, or when a preview deployment links no domain.
 */
const checkCoverage = Effect.fn(function* (
  certificateId: string,
  kept: ReadonlyArray<string>,
  action: CertificateInUse["action"],
  stays?: string,
) {
  if ((yield* organizationCount()) > 1) {
    return yield* new CertificateCoverageUnknown({
      certificateId,
      action,
      reason: "organizations",
    });
  }
  const rows = yield* served();
  const own = rows.find((row) => row.certificateId === certificateId)?.leaf;
  if (own === undefined) {
    return yield* new CertificateCoverageUnknown({ certificateId, action, reason: "leaf" });
  }
  const now = yield* Clock.currentTimeMillis;
  const others = rows
    .filter((row) => row.certificateId !== certificateId && fallback(row, now, stays))
    .flatMap((row) => row.leaf!.names);
  const hosts = yield* servedHosts().pipe(
    Effect.catchTag("Dokploy.PreviewDomainUnlinked", () =>
      Effect.fail(new CertificateCoverageUnknown({ certificateId, action, reason: "preview" })),
    ),
  );
  const losing = hosts.filter(
    (domain) =>
      covers(own.names, domain.host) && !covers(kept, domain.host) && !covers(others, domain.host),
  );
  if (losing.length > 0) {
    return yield* new CertificateInUse({
      certificateId,
      action,
      domains: losing.map(({ domainId, host }) => ({ domainId, host })),
    });
  }
});

/**
 * The certificates other than `own` that a create of this resource whose
 * answer was lost made after its retry claimed its own: they still hold
 * its token in `name`.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string) {
  return (yield* tokenRows(recorded))
    .filter((row) => row.certificateId !== own)
    .map((row) => row.certificateId);
});

/** Delete the certificate and read it gone. */
const removeCertificate = Effect.fn(function* (certificateId: string) {
  yield* CertificateApi.remove(certificateId).pipe(
    Effect.catchTag("Dokploy.CertificateNotFound", () => Effect.void),
  );
  if ((yield* findCertificate(certificateId)) !== undefined) {
    return yield* new CertificateDeleteUnconfirmed({ certificateId });
  }
});

/**
 * Delete each of {@link strays}, each only while no domain would lose its
 * certificate; `own`, which this resource keeps until it checks its own
 * delete, counts as cover.
 */
const removeStrays = Effect.fn(function* (recorded: Recorded, own: string) {
  const certificateIds = yield* strays(recorded, own);
  if (certificateIds.length > 0) yield* (yield* Target).assertDeletable;
  for (const certificateId of certificateIds) {
    yield* checkCoverage(certificateId, [], "delete", own);
    yield* removeCertificate(certificateId);
  }
});

/**
 * Bring the certificate to the props: read it and check the witness, then,
 * unless it already holds them and state records them, write the marker
 * and the pair and read it back. A write that changes the chain runs the
 * coverage check first and gets a new `revision`. A private key that is
 * not the one last written, such as the same key in another encoding, is
 * sent too: Dokploy never answers it, so only the props can show it.
 */
const converge = Effect.fn(function* (input: {
  readonly current: Claimed;
  readonly desired: DesiredCertificate;
  readonly owner: Owner;
  readonly keyChanged: boolean;
}) {
  const { current, desired } = input;
  const { certificateId } = current;
  const target = yield* Target;
  const expected = workloadMarker(input.owner, "created", certificateId);
  const readLive = Effect.flatMap(findCertificate(certificateId), (live) =>
    live === undefined
      ? Effect.fail(new CertificateApi.CertificateNotFound({ certificateId }))
      : Effect.succeed(live),
  );
  const live = yield* readLive;
  if (!witnessed(live.name, current, expected)) {
    return yield* new CertificateOwnershipChanged({ certificateId });
  }
  const rotating = live.certificateDataSha256 !== desired.chainSha256;
  // State that does not record the declared chain and the marker, as
  // after a write whose answer was lost, always writes: Dokploy saves the
  // row before it writes the files.
  const chainChanged = rotating || current.chainSha256 !== desired.chainSha256;
  if (
    chainChanged ||
    input.keyChanged ||
    current.markerValue === undefined ||
    unapplied(live, expected, desired.chainSha256).length > 0
  ) {
    if (rotating) yield* checkCoverage(certificateId, desired.leaf.names, "rotate");
    yield* target.assertWritable;
    yield* CertificateApi.update({
      certificateId,
      name: expected,
      certificateData: Redacted.value(desired.certificateData),
      privateKey: desired.privateKey,
    });
    const fields = unapplied(yield* readLive, expected, desired.chainSha256);
    if (fields.length > 0) return yield* new CertificateWriteNotApplied({ certificateId, fields });
  }
  return {
    certificateId,
    certificatePath: live.certificatePath,
    names: desired.leaf.names,
    notAfter: desired.leaf.notAfter,
    fingerprint: desired.leaf.fingerprint,
    chainSha256: desired.chainSha256,
    revision: chainChanged || current.revision === undefined ? randomUUID() : current.revision,
    target: current.target,
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
  } satisfies CertificateAttributes;
});

export const CertificateProvider = () =>
  Provider.succeed(Certificate, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["certificateId", "certificatePath"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new CertificateRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, CertificateTypeChanged);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (isResolved(news)) yield* checkProps(news as CertificateProps);
      if (recorded.certificateId === undefined) return undefined;
      const claimed = recorded as Claimed;
      // The id is stable, so a certificate that is gone is replaced, not
      // recreated by an update; there is nothing left to delete first.
      if ((yield* listedRow(claimed)) === undefined) return { action: "replace" as const };
      const live = yield* findCertificate(claimed.certificateId);
      if (
        live === undefined ||
        unapplied(live, recorded.markerValue ?? "", recorded.chainSha256).length > 0 ||
        (yield* strays(recorded, claimed.certificateId)).length > 0
      ) {
        return { action: "update" as const };
      }
      // Otherwise the engine compares the props, the Redacted values included.
      return undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new CertificateRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, CertificateTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.certificateId === undefined) return output;
        // The chain Dokploy holds, so drift detection sees a changed one;
        // the rest, the ownership witness included, is what state records.
        const live = yield* listedRow(recorded as Claimed);
        return live === undefined
          ? undefined
          : { ...(output as CertificateAttributes), chainSha256: live.certificateDataSha256 };
      }
      const certificateId = (olds as { readonly certificateId?: unknown } | undefined)
        ?.certificateId;
      if (certificateId !== undefined) {
        return yield* new CertificateUnsupported({
          reason: "adoption",
          id: typeof certificateId === "string" ? certificateId : undefined,
        });
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no certificate is claimed by its name.
      return undefined;
    }),

    /**
     * Every certificate an Alchemy stack created on the target, from any
     * stack and stage: those whose name is a `created` marker naming the
     * certificate's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the
     * origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      return (yield* served()).flatMap((row) => {
        const marker = decodeMarker(row.name);
        if (marker?.origin !== "created" || marker.projectId !== row.certificateId) return [];
        return [
          {
            certificateId: row.certificateId,
            certificatePath: row.certificatePath,
            names: row.leaf?.names ?? [],
            notAfter: row.leaf?.notAfter ?? "",
            fingerprint: row.leaf?.fingerprint ?? "",
            chainSha256: row.certificateDataSha256,
            // Unknown: only the stack that wrote the chain knows its revision.
            revision: "",
            target: stamp,
            markerValue: row.name,
          } satisfies CertificateAttributes,
        ];
      });
    }),

    // Certificates go after the domains they serve; `Domain` names this
    // type in its own `dependsOn`.
    reconcile: Effect.fn(function* ({ fqn, instanceId, news, olds, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new CertificateRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, CertificateTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      yield* admit(stamp);
      const owner = yield* currentOwner(fqn);
      let current =
        recorded?.certificateId === undefined || recorded.certificatePath === undefined
          ? undefined
          : (recorded as Claimed);
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          current = {
            attempt: recorded.attempt!,
            target: stamp,
            chainSha256: found.certificateDataSha256,
            certificateId: found.certificateId,
            certificatePath: found.certificatePath,
          };
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID();
        const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
        yield* target.assertWritable;
        if (
          !(yield* checkpoint({ attempt: token, target: stamp, chainSha256: desired.chainSha256 }))
        ) {
          return yield* new CertificateRepairNeedsDeploy({ fqn });
        }
        const created = yield* CertificateApi.create({
          name: attemptName(token),
          certificateData: Redacted.value(desired.certificateData),
          privateKey: desired.privateKey,
          organizationId: stamp.organizationId,
        });
        current = {
          attempt: token,
          target: stamp,
          chainSha256: created.certificateDataSha256,
          certificateId: created.certificateId,
          certificatePath: created.certificatePath,
        };
        yield* checkpoint(current);
      }
      yield* removeStrays(current, current.certificateId);
      const keyChanged =
        olds !== undefined && redactedText(olds.privateKey) !== redactedText(news.privateKey);
      return yield* converge({ current, desired, owner, keyChanged });
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, CertificateTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const certificateId = recorded.certificateId ?? (yield* findAttempt(recorded))?.certificateId;
      if (certificateId === undefined) return;
      yield* removeStrays(recorded, certificateId);
      const live = yield* findCertificate(certificateId);
      if (live === undefined) return;
      if (force === true) {
        // Nuke passes what `list` saw: a created marker naming this id.
        const listed =
          recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
        if (
          listed?.origin !== "created" ||
          listed.projectId !== certificateId ||
          live.name !== recorded.markerValue
        ) {
          return yield* new CertificateOwnershipChanged({ certificateId });
        }
      } else {
        const expected = workloadMarker(yield* currentOwner(fqn), "created", certificateId);
        if (!witnessed(live.name, recorded, expected)) {
          return yield* new CertificateOwnershipChanged({ certificateId });
        }
      }
      yield* checkCoverage(certificateId, [], "delete");
      yield* target.assertDeletable;
      yield* removeCertificate(certificateId);
    }),
  });
