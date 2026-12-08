import { createPrivateKey, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Clock, Context, Data, Duration, Effect, Redacted } from "effect";
import { parse as parseYaml } from "yaml";
import * as CertificateApi from "./api/certificate.ts";
import * as DockerApi from "./api/docker.ts";
import * as ServerApi from "./api/server.ts";
import * as SettingsApi from "./api/settings.ts";
import * as UserApi from "./api/user.ts";
import {
  certificatesAlone,
  chainDigestOf,
  covers,
  leafOf,
  parseChain,
  sameDigest,
  served,
  UNKNOWN_CHAIN_SHA256,
  type Leaf,
  type ServedRow,
} from "./internal/CertificateChain.ts";
import { organizationCount, routedHosts, type ServedHost } from "./internal/CertificateCoverage.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { serverPlacement, type ServerPlacement } from "./internal/ServerPlacement.ts";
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
  /**
   * The remote server whose Traefik serves the certificate, such as
   * `server.serverId` of a `Dokploy.Server`. Omitted means the Dokploy
   * host. It cannot change: Dokploy writes the files on the server the
   * certificate was created on and moves no certificate, so a deploy that
   * would move it fails the plan with `CertificateServerChanged`.
   */
  serverId?: string;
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
  /**
   * SHA-256 of the whole chain as sent. Drift detection reads the chain
   * Dokploy holds, and reports `unknown` for one that holds anything but
   * certificates that parse, such as a private key: no digest of it is
   * kept.
   */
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
  /** The remote server whose Traefik serves the certificate. Absent for one on the Dokploy host. */
  serverId?: string;
  /**
   * The id of the server's one Swarm node, as the create found it. Every
   * write and delete goes ahead only while the server still reports it.
   * Absent for a certificate on the Dokploy host.
   */
  nodeId?: string;
  /**
   * Set on a certificate on a remote server from right before a write is
   * sent until its chain file is read back holding the chain sent. While
   * it is set, every deploy writes the pair again, even when the props,
   * state and the row agree, and the write that clears it gets a new
   * `revision`.
   */
  filesUnverified?: true;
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
 * retry claims a certificate by, the SHA-256 of the chain it sent, and on
 * a remote server the server and the node checked for it.
 */
interface CertificateAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly chainSha256: string;
  readonly serverId?: string;
  readonly nodeId?: string;
  readonly filesUnverified?: true;
  /**
   * Set once no create with this token can have reached Dokploy: the
   * server's node read right before the send failed, or Dokploy refused
   * the create's input, which it checks before it inserts a row, and no
   * earlier create with the token was sent. Only then may destroy drop
   * an attempt on a remote server that left no row.
   */
  readonly createUnsent?: true;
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
 * dynamic directory on the Dokploy host, or with `serverId` on a remote
 * server over SSH. That Traefik serves it for every name its leaf covers,
 * by SNI, whatever a domain's `certificateType`. The provider never
 * generates one: pass a pair, such as one from your certificate authority.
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
 * {@link CertificateInUse} when a host the same Traefik routes would be
 * left with no certificate covering it. Only a certificate on the same
 * server counts as cover, and one an Alchemy stack made, or one that has
 * expired or is not valid yet, does not. That read needs an owner's or an
 * admin's API key, a user in only one organization, and a linked domain
 * on every preview deployment ({@link CertificateCoverageUnknown}
 * otherwise). Existing certificates cannot be adopted.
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
  readonly field: "certificateData" | "privateKey" | "serverId";
  /**
   * `parse`: not PEM that parses; `not-certificate`: the chain holds
   * anything but certificate blocks and the whitespace around them, such
   * as a private key, another PEM block or text;
   * `expired`: the leaf has expired;
   * `no-names`: the leaf has no DNS subject alternative name;
   * `key-mismatch`: the private key is not the leaf's; `server-id`: not
   * a server id, a string that is not empty.
   */
  readonly reason:
    | "parse"
    | "not-certificate"
    | "expired"
    | "no-names"
    | "key-mismatch"
    | "server-id";
}> {
  override get message() {
    const why = {
      "server-id": "is not a server id: a string that is not empty",
      parse: "is not a Redacted PEM text that parses",
      "not-certificate":
        "holds something besides certificate blocks and whitespace, such as a private key, another PEM block or text, which Dokploy would write to the chain file",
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
 * - `cloud`: the target is Dokploy Cloud, where this provider does not manage certificates.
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
        return "This provider does not manage certificates on Dokploy Cloud, so nothing was written.";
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
 * - `files`: on a remote server, the certificate's chain file holds
 *   another chain than its row, as after a write that failed part way, or
 *   cannot be read, so the hosts it serves now are unknown. A deploy of
 *   the chain the row holds writes the files again.
 */
export class CertificateCoverageUnknown extends Data.TaggedError(
  "Dokploy.CertificateCoverageUnknown",
)<{
  readonly certificateId: string;
  readonly action: "rotate" | "delete";
  readonly reason: "organizations" | "leaf" | "preview" | "files";
}> {
  override get message() {
    const why = {
      organizations:
        "the API key's user belongs to several Dokploy organizations, which share one Traefik, and the key sees the domains of only one",
      leaf: "the chain Dokploy holds for it does not parse, or it was not listed",
      preview: "a preview deployment links no domain, so the host Traefik routes for it is unknown",
      files:
        "its chain file on its server does not hold the chain Dokploy holds for it, or could not be read there between two reads of the server's recorded Swarm node, so the hosts it serves now are unknown",
    }[this.reason];
    return `Which domains Dokploy certificate ${this.certificateId} serves cannot be known: ${why}. Nothing was changed. Check the domains in the dashboard, then ${this.action === "rotate" ? "change" : "delete"} it there.`;
  }
}

/**
 * The declaration puts the certificate on another server than the one
 * state records, or on the Dokploy host instead of a server, or the
 * reverse, or on a server not known yet. A certificate never moves:
 * Dokploy writes its files on the server it was created on, and its
 * update takes no server. Nothing was changed.
 */
export class CertificateServerChanged extends Data.TaggedError("Dokploy.CertificateServerChanged")<{
  /** The certificate state records, when the create was answered. */
  readonly certificateId: string | undefined;
  /** The server declared, `null` for the Dokploy host, or `undefined` when it is not known yet. */
  readonly serverId: string | null | undefined;
  /** The server state records, or `null` for the Dokploy host. */
  readonly recorded: string | null;
}> {
  override get message() {
    const place = (serverId: string | null | undefined) =>
      serverId === undefined
        ? "a server not known yet"
        : serverId === null
          ? "the Dokploy host"
          : `server ${serverId}`;
    const which = this.certificateId === undefined ? "" : ` ${this.certificateId}`;
    return `Dokploy certificate${which} is on ${place(this.recorded)}, and the declaration puts it on ${place(this.serverId)}. A certificate never moves, so nothing was changed. Set serverId back. To serve its hosts from the other server, declare a new certificate there under another logical id, deploy, then remove this one.`;
  }
}

/**
 * The certificate's row names another server than the one state records,
 * or the Dokploy host instead of a server, or the reverse. Nothing was
 * changed.
 */
export class CertificateNotOnServer extends Data.TaggedError("Dokploy.CertificateNotOnServer")<{
  readonly certificateId: string;
  /** The server state records, or `null` for the Dokploy host. */
  readonly serverId: string | null;
  /** The server the row names, or `null` for the Dokploy host. */
  readonly live: string | null;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy host" : `server ${serverId}`;
    return `Dokploy certificate ${this.certificateId} is on ${place(this.live)}, not on ${place(this.serverId)} as state records, so nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * Dokploy accepted the write of a certificate on a remote server, but its
 * chain file there is not shown to hold the chain sent: the file is
 * missing (`missing`), holds another chain (`mismatch`), or could not be
 * read between two reads of the server's recorded Swarm node
 * (`unverified`). Dokploy writes the files with one shell script over SSH
 * that answers success when only its last step worked. The next deploy
 * writes the pair again.
 */
export class CertificateFilesNotWritten extends Data.TaggedError(
  "Dokploy.CertificateFilesNotWritten",
)<{
  readonly certificateId: string;
  readonly serverId: string;
  readonly reason: "missing" | "mismatch" | "unverified";
}> {
  override get message() {
    const why = {
      missing: "the chain file is missing there",
      mismatch: "the chain file there holds another chain",
      unverified:
        "the chain file could not be read there between two reads of the server's recorded Swarm node",
    }[this.reason];
    return `Dokploy accepted the write of certificate ${this.certificateId} on server ${this.serverId}, but ${why}. Check that Dokploy reaches the server, then deploy again: the pair is written again.`;
  }
}

/**
 * Dokploy has no row for a certificate on a remote server, but its files
 * there are not shown gone, so state keeps it and nothing was changed. A
 * row can go without its files: deleting the server's registration in the
 * dashboard deletes its certificates' rows and leaves their files on the
 * machine.
 *
 * - `server`: the server cannot be read, is no longer registered, cannot
 *   take workloads, or reports another Swarm node than the one recorded.
 * - `present`: the certificate's directory is still in the server's
 *   Traefik directory.
 * - `unproven`: the listing shows nothing in the directory that would hold
 *   the certificate's, which Dokploy also shows for a directory it cannot
 *   read, as when the certificate was the server's only one.
 * - `unverified`: the server's Traefik directory could not be listed
 *   between two reads of its recorded node.
 * - `pending`: a create of it was sent and its answer was lost, and no
 *   row holds its token yet, so it may still make one and write the files.
 */
export class CertificateRemovalUnconfirmed extends Data.TaggedError(
  "Dokploy.CertificateRemovalUnconfirmed",
)<{
  /** The certificate state records, when the create was answered. */
  readonly certificateId: string | undefined;
  readonly serverId: string;
  /** Its folder under Traefik's `dynamic/certificates/`, when known. */
  readonly certificatePath: string | undefined;
  readonly reason: "server" | "present" | "unproven" | "unverified" | "pending";
}> {
  override get message() {
    const which = this.certificateId === undefined ? "" : ` ${this.certificateId}`;
    if (this.reason === "pending") {
      return `A create of the Dokploy certificate on server ${this.serverId} was sent and its answer was lost, and no certificate holds its token yet, so it may still make one there and write its files. State keeps the attempt, and nothing was changed. Once a certificate holds the token, run a deploy, which claims it once its chain file is seen on the server, then destroy it. If you have checked that Dokploy holds no certificate named with the token state records, that no request of the create can still be running, and that the server has no folder for it, \`alchemy state rm <stack>/<stage>/<resource>\` forgets just this resource; it changes state only.`;
    }
    const why = {
      server: `server ${this.serverId} cannot be read, is no longer registered, cannot take workloads, or reports another Swarm node than the one recorded`,
      present: `its directory is still on server ${this.serverId}`,
      unproven: `the listing of the Traefik directory of server ${this.serverId} shows nothing where its directory would be, which Dokploy also shows for a directory it cannot read`,
      unverified: `the Traefik directory of server ${this.serverId} could not be listed between two reads of its recorded Swarm node`,
    }[this.reason];
    const where =
      this.certificatePath === undefined
        ? "the certificate's directory under /etc/dokploy/traefik/dynamic/certificates/"
        : `/etc/dokploy/traefik/dynamic/certificates/${this.certificatePath}`;
    const forget = "`alchemy state rm <stack>/<stage>/<resource>` forgets just this resource";
    return this.reason === "unproven"
      ? `Dokploy has no row for certificate${which}, but its files are not shown gone: ${why}. State keeps it, and nothing was changed. On the machine state records, check that ${where} is gone, and remove it by hand if not. No listing can show that when it was the server's only certificate, so once you have checked, ${forget}; it changes state only.`
      : `Dokploy has no row for certificate${which}, but its files are not shown gone: ${why}. State keeps it, and nothing was changed. On the machine state records, remove ${where} by hand, then run again. If that machine is gone for good, ${forget} as a last resort; it changes state only.`;
  }
}

/**
 * A create of the certificate on a remote server was sent and its answer
 * was lost, and what it made is not settled, so Dokploy may still be
 * writing its files there. Dokploy saves the row, then writes the files
 * over SSH, and answers only after that. Nothing was sent, and state
 * keeps the attempt.
 *
 * - `no-row`: no certificate holds the create's name yet. The create is
 *   never sent again: the first one may still arrive and make one.
 * - `files`: a certificate holds it, but its chain file was not seen on
 *   the server's recorded Swarm node within {@link CertificateCreateWaits},
 *   so its files may still be written after a delete or a write.
 */
export class CertificateCreateUnsettled extends Data.TaggedError(
  "Dokploy.CertificateCreateUnsettled",
)<{
  readonly serverId: string;
  /** The name the create sent, which holds its random token. */
  readonly certificateName: string;
  /** The certificate that holds the name, when one is listed. */
  readonly certificateId: string | undefined;
  readonly reason: "no-row" | "files";
}> {
  override get message() {
    const forget =
      "`alchemy state rm <stack>/<stage>/<resource>` forgets just this resource; it changes state only";
    return this.reason === "no-row"
      ? `A create of a Dokploy certificate named ${this.certificateName} on server ${this.serverId} was sent and its answer was lost, and no certificate holds that name yet. Dokploy may still make it and write its files there, so the create is not sent again, nothing was changed, and state keeps the attempt. Run again once a certificate with that name is listed. If none appears, check the server: once no request of the create can still be running and the server has no folder for it under /etc/dokploy/traefik/dynamic/certificates/, ${forget}.`
      : `A create of Dokploy certificate ${this.certificateId}, named ${this.certificateName}, on server ${this.serverId} was sent and its answer was lost, and its files were not seen written on the server's recorded Swarm node: the Traefik config Dokploy writes last, after the chain and the key, and the chain file. Dokploy may still be writing them there. Nothing was changed, and state keeps the attempt. Run again once the files are written. If they never are, as when Dokploy could not reach the server, check the server: once no request of the create can still be running, delete certificate ${this.certificateId} in the dashboard, check that its folder under /etc/dokploy/traefik/dynamic/certificates/ is gone, then ${forget}.`;
  }
}

/** How long a deploy or a destroy waits to see the files of a create whose answer was lost. */
export interface CertificateCreateWaits {
  readonly limit: Duration.Duration;
  readonly interval: Duration.Duration;
}

/** The waits for the files of a create whose answer was lost: these, unless a test replaces them. */
export const CertificateCreateWaits = Context.Reference<CertificateCreateWaits>(
  "Dokploy/CertificateCreateWaits",
  { defaultValue: () => ({ limit: Duration.minutes(1), interval: Duration.seconds(5) }) },
);

/**
 * Nuke found a certificate this provider created on a remote server, and
 * leaves it: with no state, nuke has no record of the Swarm node that
 * holds its files, so it cannot show them gone on that machine, nor tell
 * which of the machine's chain files the coverage check may trust. Nothing
 * was deleted.
 */
export class CertificateNukeRemoteRefused extends Data.TaggedError(
  "Dokploy.CertificateNukeRemoteRefused",
)<{
  readonly certificateId: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Nuke leaves Dokploy certificate ${this.certificateId} on server ${this.serverId}, and deleted nothing: nuke has no record of the Swarm node that holds its files, so it cannot show them gone on that machine. Destroy it from the stack that created it, or check the server by hand and delete it in the dashboard.`;
  }
}

/**
 * The certificate's row changed while the provider checked a write or a
 * delete of it: its folder or its chain is not what the checks read, or it
 * is gone. Nothing was changed; run again to check it anew.
 */
export class CertificateChangedDuringCheck extends Data.TaggedError(
  "Dokploy.CertificateChangedDuringCheck",
)<{
  readonly certificateId: string;
  /** `certificatePath`, `certificateData`, or `row` when it is gone. */
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy certificate ${this.certificateId} changed while the provider checked it (${this.fields.join(", ")}), so nothing was changed. Run again to check it anew.`;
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
 * The certificate would be written where state cannot record what the
 * write needs first, as in drift repair. Nothing was written.
 *
 * - `create`: it would be created again, and state cannot record its
 *   create token, so a create whose answer is lost could not be found
 *   again.
 * - `write`: it is on a remote server, and state cannot record that its
 *   files are not verified, so a write whose chain file does not read
 *   back could leave the next deploy with nothing to write.
 */
export class CertificateRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.CertificateRepairNeedsDeploy",
)<{
  readonly fqn: string;
  readonly reason: "create" | "write";
}> {
  override get message() {
    return this.reason === "create"
      ? `The Dokploy certificate of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`
      : `The Dokploy certificate of ${this.fqn} is on a remote server and would be written where state cannot first record that its files are not verified yet, as in drift repair, so nothing was written. Run a deploy, which writes it and reads its chain file back.`;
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
  /** The remote server, or `null` for the Dokploy host. */
  readonly serverId: string | null;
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
  yield* checkServerId(props.serverId);
  const chainText = redactedText(props.certificateData);
  const chain = chainText === undefined ? undefined : parseChain(chainText);
  if (chainText === undefined || chain === undefined) {
    return yield* invalid("certificateData", "parse");
  }
  if (!certificatesAlone(chainText)) return yield* invalid("certificateData", "not-certificate");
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
    serverId: props.serverId ?? null,
  } satisfies DesiredCertificate;
});

/** Fail unless `serverId` is left out or a string that is not empty. */
const checkServerId = (serverId: unknown) =>
  serverId === undefined || (typeof serverId === "string" && serverId !== "")
    ? Effect.void
    : Effect.fail(invalid("serverId", "server-id"));

/** The server state records, or `null` for the Dokploy host. */
const recordedServer = (recorded: Recorded) => recorded.serverId ?? null;

/** Whether state records that no create of the attempt reached Dokploy. */
const createUnsent = (recorded: Recorded) => (recorded as CertificateAttempt).createUnsent === true;

/**
 * Whether state records a create on a remote server whose answer was
 * lost and that may have reached Dokploy: an attempt with no certificate,
 * not shown unsent.
 */
const createPending = (recorded: Recorded) =>
  recorded.serverId !== undefined &&
  recorded.attempt !== undefined &&
  recorded.certificateId === undefined &&
  !createUnsent(recorded);

/**
 * Fail unless the row `row` that a create whose answer was lost made on a
 * remote server ({@link createPending}) is done being written: Dokploy
 * saves the row, then runs one script over SSH that writes the chain
 * file, then the key file, then the Traefik config
 * (`createCertificateFiles` in `P/services/certificate.ts`). A row that
 * is listed may still get its files after a delete or a write, and a
 * chain file alone may still be followed by the create's key, which
 * would then sit next to the chain a later write put there. Waits,
 * within {@link CertificateCreateWaits}, until the config Dokploy writes
 * last reads as the one for this folder, and the chain file then holds
 * a chain, both on the recorded node between two reads of that node
 * ({@link createFinished}), and fails with
 * {@link CertificateCreateUnsettled} (reason `files`) when they never
 * do. The key file is not read: the read would carry the private key. A
 * row on another server fails with {@link CertificateNotOnServer}
 * first, and a server that no longer reports the recorded node with
 * {@link serverPlacement}'s error.
 */
const settleCreate = Effect.fn(function* (
  recorded: Recorded,
  row: {
    readonly certificateId: string;
    readonly certificatePath: string;
    readonly serverId: string | null;
  },
) {
  if (!createPending(recorded)) return;
  const serverId = recorded.serverId!;
  yield* refuseElsewhere(row, serverId);
  const placement = yield* serverPlacement(serverId, recorded.nodeId);
  const waits = yield* CertificateCreateWaits;
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(waits.limit);
  while (!(yield* createFinished(placement, row.certificatePath))) {
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* new CertificateCreateUnsettled({
        serverId,
        certificateName: attemptName(recorded.attempt!),
        certificateId: row.certificateId,
        reason: "files",
      });
    }
    yield* Effect.sleep(waits.interval);
  }
});

/**
 * Fail with {@link CertificateServerChanged} unless `declared`, a
 * `serverId` prop that may not be resolved yet, is the server state
 * records.
 */
const refuseMove = (recorded: Recorded, declared: unknown) => {
  const serverId = !isResolved(declared)
    ? undefined
    : typeof declared === "string"
      ? declared
      : declared === undefined
        ? null
        : undefined;
  return serverId === recordedServer(recorded)
    ? Effect.void
    : Effect.fail(
        new CertificateServerChanged({
          certificateId: recorded.certificateId,
          serverId,
          recorded: recordedServer(recorded),
        }),
      );
};

/** Fail with {@link CertificateNotOnServer} unless the row is on the server state records. */
const refuseElsewhere = (
  row: { readonly certificateId: string; readonly serverId: string | null },
  serverId: string | null,
) =>
  row.serverId === serverId
    ? Effect.void
    : Effect.fail(
        new CertificateNotOnServer({
          certificateId: row.certificateId,
          serverId,
          live: row.serverId,
        }),
      );

/**
 * Check the server right before a write or a delete on it: Dokploy marks
 * it an active deploy server with a key, its Swarm is one ready manager
 * node, and that node is `nodeId` when one was recorded, so its address
 * still reaches the machine the certificate was made on
 * ({@link serverPlacement}). `cluster.getNodes` fails when Dokploy cannot
 * reach the server, so an unreachable one is never taken as usable.
 * `undefined` for the Dokploy host.
 */
const recheck = (serverId: string | null | undefined, nodeId: string | undefined) =>
  serverId === null || serverId === undefined
    ? Effect.succeed(undefined)
    : serverPlacement(serverId, nodeId);

/**
 * Fail with {@link CertificateRemovalUnconfirmed} unless a certificate on a
 * remote server that Dokploy has no row for is shown to have no files
 * left: the server still reports the recorded node, and its Traefik
 * directory, listed between two reads of that node, has no directory
 * `certificatePath` while the directory that would hold it lists
 * something else ({@link SettingsApi.certificateListing}). A missing row proves only that Dokploy's database
 * has none: deleting a server's registration deletes its certificates'
 * rows and leaves their files (`P/db/schema/certificate.ts`,
 * `P/services/server.ts`). Without a path, as for a create whose answer
 * was lost and that left no row, the server must still be registered and
 * report the recorded node: a row then went only through
 * `certificates.remove`, which deletes the files first. Nothing to check
 * on the Dokploy host, where nothing deletes a row but that delete.
 */
const confirmRemoved = Effect.fn(function* (
  recorded: Recorded,
  certificatePath: string | undefined,
) {
  const { serverId } = recorded;
  if (serverId === undefined) return;
  const unconfirmed = (reason: CertificateRemovalUnconfirmed["reason"]) =>
    new CertificateRemovalUnconfirmed({
      certificateId: recorded.certificateId,
      serverId,
      certificatePath,
      reason,
    });
  const placement = yield* serverPlacement(serverId, recorded.nodeId).pipe(
    Effect.mapError(() => unconfirmed("server")),
  );
  if (certificatePath === undefined) return;
  const listed = yield* DockerApi.bracketed(
    placement,
    SettingsApi.certificateListing(serverId, certificatePath).pipe(
      Effect.map((listing) => listing.folder),
      Effect.orElseSucceed(() => "unknown" as const),
    ),
  );
  if (listed === "absent") return;
  return yield* unconfirmed(listed === "present" || listed === "unproven" ? listed : "unverified");
});

/**
 * Read the row `seen` again once the checks a write or a delete was
 * decided on are done, and fail unless it still holds what they read:
 * the same name, the ownership witness, the same folder and server, and
 * the same chain, whose leaf the coverage check judged. A name that
 * changed fails with {@link CertificateOwnershipChanged}, a server with
 * {@link CertificateNotOnServer}, anything else with
 * {@link CertificateChangedDuringCheck}. The caller then checks the node
 * and sends.
 */
const reread = Effect.fn(function* (seen: {
  readonly certificateId: string;
  readonly name: string;
  readonly certificatePath: string;
  readonly serverId: string | null;
  readonly chainDigest: Redacted.Redacted<string>;
}) {
  const { certificateId } = seen;
  const again = yield* findCertificate(certificateId);
  if (again === undefined) {
    return yield* new CertificateChangedDuringCheck({ certificateId, fields: ["row"] });
  }
  if (again.name !== seen.name) return yield* new CertificateOwnershipChanged({ certificateId });
  yield* refuseElsewhere(again, seen.serverId);
  const fields = [
    ...(again.certificatePath === seen.certificatePath ? [] : ["certificatePath"]),
    ...(sameDigest(again.chainDigest, seen.chainDigest) ? [] : ["certificateData"]),
  ];
  if (fields.length > 0) return yield* new CertificateChangedDuringCheck({ certificateId, fields });
});

/** Where Dokploy writes a certificate's chain, as a path in the Traefik directory. */
const chainFile = (certificatePath: string) => `dynamic/certificates/${certificatePath}/chain.crt`;

/** Where Dokploy writes a certificate's Traefik config, last of its files, as a path in the Traefik directory. */
const configFile = (certificatePath: string) =>
  `dynamic/certificates/${certificatePath}/certificate.yml`;

/** Where Dokploy keeps the certificates of a remote server (`paths(true).CERTIFICATES_PATH`). */
const REMOTE_CERTIFICATES = "/etc/dokploy/traefik/dynamic/certificates";

/**
 * Whether `text` is the Traefik config Dokploy writes for the certificate
 * at `certificatePath` on a remote server: one pair of files, the chain
 * and the key in that folder (`createCertificateFiles` in
 * `P/services/certificate.ts`).
 */
const configOf = (text: string | null, certificatePath: string) => {
  if (text === null) return false;
  const folder = `${REMOTE_CERTIFICATES}/${certificatePath}`;
  try {
    return isDeepStrictEqual(parseYaml(text), {
      tls: {
        certificates: [{ certFile: `${folder}/chain.crt`, keyFile: `${folder}/privkey.key` }],
      },
    });
  } catch {
    return false;
  }
};

/**
 * Whether the script of a create on a remote server ran to its end on the
 * node `placement` records: between two reads of that node, the Traefik
 * config, which the script writes after the chain and the key, reads as
 * the one for this folder, and then the chain file holds something. The
 * folder is new to each row, so nothing but the create's script or a
 * later write of the same row wrote either. A read that fails, or any
 * other config, shows nothing.
 */
const createFinished = (placement: ServerPlacement, certificatePath: string) =>
  DockerApi.bracketed(
    placement,
    Effect.gen(function* () {
      const config = yield* SettingsApi.traefikFileNarrowed(
        placement.serverId,
        configFile(certificatePath),
        (text) => configOf(text, certificatePath),
      );
      if (!config) return false;
      return yield* SettingsApi.traefikFileNarrowed(
        placement.serverId,
        chainFile(certificatePath),
        (text) => text !== null,
      );
    }).pipe(Effect.orElseSucceed(() => false)),
  ).pipe(Effect.map((finished) => finished === true));

/**
 * The SHA-256 of the chain file of the certificate at `certificatePath` on
 * the server `placement` names, read by server and path between two reads
 * of the server's node: `null` when `cat` fails or the file is empty,
 * neither of which shows the file holds a chain, and `undefined` when the
 * read proves nothing. {@link chainOnDisk} tells a missing file apart. The
 * text is hashed inside the read's span, so no span holds what the file
 * holds.
 */
const chainFileSha256 = (placement: ServerPlacement, certificatePath: string) =>
  DockerApi.bracketed(
    placement,
    SettingsApi.traefikFileSha256(placement.serverId, chainFile(certificatePath)).pipe(
      Effect.catchTag("Dokploy.TraefikFileNotRead", () => Effect.succeed(null)),
      // A read that failed otherwise proves nothing either way.
      Effect.orElseSucceed(() => undefined),
    ),
  );

/**
 * What the chain file of a certificate on a remote server holds, read on
 * the recorded node: its SHA-256, for comparing only, since the file
 * may hold anything ({@link chainDigestOf}), and the DNS names of its
 * leaf, or `undefined` names for a chain that does not parse (`held`);
 * no chain file (`missing`); or nothing shown (`unknown`).
 */
type ChainOnDisk =
  | {
      readonly _tag: "held";
      readonly digest: Redacted.Redacted<string>;
      readonly names: ReadonlyArray<string> | undefined;
    }
  | { readonly _tag: "missing" }
  | { readonly _tag: "unknown" };

const UNKNOWN_CHAIN: ChainOnDisk = { _tag: "unknown" };

/**
 * {@link ChainOnDisk} for the certificate at `certificatePath` on the
 * server `placement` names, read between two reads of its node. The text
 * is reduced to its SHA-256 and its leaf's names inside the read's span.
 * `cat` exits 1 for a file that is missing and for one it cannot read,
 * and an empty file reads as `null`, so either is `missing` only while a
 * listing of the server's Traefik directory, in the same bracket, shows
 * the certificate's folder read without a chain file, or the folder gone
 * with the folder that would hold it read ({@link SettingsApi.certificateListing}).
 */
const chainOnDisk = (placement: ServerPlacement, certificatePath: string) =>
  DockerApi.bracketed(
    placement,
    Effect.gen(function* () {
      const read = yield* SettingsApi.traefikFileNarrowed(
        placement.serverId,
        chainFile(certificatePath),
        (text): ChainOnDisk | null => {
          if (text === null) return null;
          const leaf = parseChain(text)?.[0];
          return {
            _tag: "held",
            digest: chainDigestOf(text),
            names: leaf === undefined ? undefined : leafOf(leaf).names,
          };
        },
      ).pipe(Effect.catchTag("Dokploy.TraefikFileNotRead", () => Effect.succeed(null)));
      if (read !== null) return read;
      const listing = yield* SettingsApi.certificateListing(placement.serverId, certificatePath);
      return listing.chain === "absent" ? ({ _tag: "missing" } as const) : UNKNOWN_CHAIN;
    }).pipe(Effect.orElseSucceed(() => UNKNOWN_CHAIN)),
  ).pipe(Effect.map((found) => found ?? UNKNOWN_CHAIN));

/**
 * Fail with {@link CertificateFilesNotWritten} unless the chain file of the
 * certificate on the server `placement` names holds the chain whose
 * SHA-256 is `chainSha256`. Dokploy writes the chain, the key and the
 * Traefik config with one shell script over SSH, and answers success when
 * its last command, the config, worked (`createCertificateFiles` in
 * `P/services/certificate.ts`, `execAsyncRemote`), so a failed chain write
 * can answer success. The file is read by server and path between two
 * reads of the server's node; `cat` failing reads as no file. The key
 * file is not read back: the read would carry the private key.
 */
const verifyChainFile = Effect.fn(function* (
  certificateId: string,
  certificatePath: string,
  chainSha256: string,
  placement: ServerPlacement,
) {
  const found = yield* chainFileSha256(placement, certificatePath);
  const reason =
    found === undefined
      ? ("unverified" as const)
      : found === null
        ? ("missing" as const)
        : found !== chainSha256
          ? ("mismatch" as const)
          : undefined;
  if (reason !== undefined) {
    return yield* new CertificateFilesNotWritten({
      certificateId,
      serverId: placement.serverId,
      reason,
    });
  }
});

/**
 * Whether the chain file of the certificate `row` on the server
 * `serverId` holds the chain Dokploy holds for it, read on the node
 * `nodeId`. With `strict`, a server that does not report that node, or
 * cannot be read, fails as {@link recheck} fails; otherwise it reads as
 * `false`, so the plan asks for a write that then checks the server.
 */
const filesHold = (
  serverId: string,
  nodeId: string | undefined,
  row: { readonly certificatePath: string; readonly chainDigest: Redacted.Redacted<string> },
  options: { readonly strict: boolean },
) => {
  const check = Effect.gen(function* () {
    const placement = yield* serverPlacement(serverId, nodeId);
    return sameDigest(row.chainDigest, yield* chainFileSha256(placement, row.certificatePath));
  });
  return options.strict ? check : check.pipe(Effect.orElseSucceed(() => false));
};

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
const unapplied = (
  row: CertificateApi.CertificateRow,
  name: string,
  chainSha256: string,
  serverId: string | null,
) => {
  const fields: Array<string> = [];
  if (row.name !== name) fields.push("name");
  if (
    row.certificateDataSha256 === UNKNOWN_CHAIN_SHA256 ||
    row.certificateDataSha256 !== chainSha256
  ) {
    fields.push("certificateData");
  }
  if (row.serverId !== serverId) fields.push("serverId");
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
 * Whether another certificate can be counted on to keep serving a host
 * the Traefik of `servers` routes (`null` for the Dokploy host's): it is
 * on one of them, its leaf parses and is valid now, and no Alchemy run
 * may delete it, as it may one whose name holds a marker or a create
 * token. A token row may also be one whose files Dokploy never wrote.
 * `stays`, the certificate a stray is deleted next to, counts whatever
 * its name.
 */
const fallback = (
  row: ServedRow,
  now: number,
  stays: string | undefined,
  servers: ReadonlySet<string | null>,
) =>
  servers.has(row.serverId) &&
  row.leaf !== undefined &&
  Date.parse(row.leaf.validFrom) <= now &&
  Date.parse(row.leaf.notAfter) > now &&
  (row.certificateId === stays ||
    (decodeMarker(row.name) === undefined && !row.name.startsWith(ATTEMPT_PREFIX)));

/** Where a certificate is: the server state records, `null` for the Dokploy host, and its node. */
interface Where {
  readonly serverId: string | null;
  readonly nodeId: string | undefined;
}

const whereOf = (recorded: Recorded): Where => ({
  serverId: recordedServer(recorded),
  nodeId: recorded.nodeId,
});

/**
 * Fail with {@link CertificateInUse} when changing the chain of
 * `certificateId`, at `where`, to one whose leaf covers `kept` (none,
 * for a delete) would leave a host the same Traefik routes for the
 * organization with no certificate covering it. Reads the leaves Dokploy
 * holds now and every application, Compose and preview domain placed
 * where the certificate is, and on the Dokploy host the panel's host,
 * whatever its HTTPS setting or resolver: Traefik serves a certificate by
 * SNI alone. A host another Traefik routes is not this certificate's to
 * keep or lose. Only a {@link fallback} on the same Traefik counts as
 * another certificate.
 *
 * On a remote server, the same Traefik is the recorded Swarm node: a
 * host another registration of the same machine routes counts, and so
 * does a certificate on such a registration, as `cluster.getNodes` of
 * each registration that routes a host the change could leave uncovered
 * shows. A node read that fails fails the check. The leaves come from
 * Dokploy's rows, which it saves before it writes the files, so the
 * certificate's own chain file must hold its row's chain on the recorded
 * node, or be shown missing, when it serves nothing
 * ({@link chainOnDisk}); and a fallback counts only while its chain file
 * there holds its row's chain.
 *
 * With `writing`, the SHA-256 of a chain about to be written over a
 * certificate on a remote server, whatever its row holds, the hosts
 * judged are those of the chain the file holds now, which the write
 * replaces, and nothing is checked when the file already holds that
 * chain or is shown missing.
 *
 * Fails with {@link CertificateCoverageUnknown} when the user belongs to
 * several organizations, whose domains this key cannot read, when the
 * live leaf is unknown, when a preview deployment on the same Traefik
 * links no domain, or when the certificate's own chain file on its server
 * holds another chain than the row, cannot be read, or does not parse.
 */
const checkCoverage = Effect.fn(function* (
  certificateId: string,
  where: Where,
  kept: ReadonlyArray<string>,
  action: CertificateInUse["action"],
  options: {
    /** A certificate that counts as cover whatever its name; see {@link fallback}. */
    readonly stays?: string;
    readonly writing?: string;
    /** The certificate's chain file, read on the recorded node right before; read here otherwise. */
    readonly disk?: ChainOnDisk;
  } = {},
) {
  const { stays, writing } = options;
  if ((yield* organizationCount()) > 1) {
    return yield* new CertificateCoverageUnknown({
      certificateId,
      action,
      reason: "organizations",
    });
  }
  const rows = yield* served();
  const ownRow = rows.find((row) => row.certificateId === certificateId);
  if (ownRow === undefined || (writing === undefined && ownRow.leaf === undefined)) {
    return yield* new CertificateCoverageUnknown({ certificateId, action, reason: "leaf" });
  }
  const { serverId } = where;
  if (writing !== undefined && serverId === null) return;
  // The certificate's placement, read once, and only when something needs it.
  let placed: ServerPlacement | undefined;
  const place = (server: string) =>
    Effect.gen(function* () {
      placed ??= yield* serverPlacement(server, where.nodeId);
      return placed;
    });
  // A server whose previews could not be read counts only once it is
  // shown to run another node than the certificate's: one node id at
  // least, none of them the recorded one. An empty list shows nothing.
  const elsewhere = (other: string) =>
    serverId === null || other === serverId
      ? Effect.succeed(false)
      : Effect.gen(function* () {
          const { nodeId } = yield* place(serverId);
          const nodes = yield* ServerApi.nodes(other).pipe(
            Effect.orElseSucceed((): ReadonlyArray<{ readonly ID: string }> => []),
          );
          return nodes.length > 0 && !nodes.some((node) => node.ID === nodeId);
        });
  const routed = yield* routedHosts(serverId !== null, elsewhere);
  // Nothing routed where the certificate may serve leaves nothing to lose.
  if (routed.hosts.length === 0 && routed.unlinked.length === 0) return;
  const placement = serverId === null ? undefined : yield* place(serverId);
  let names = ownRow.leaf?.names ?? [];
  if (placement !== undefined) {
    // The row's leaf is what Traefik serves only while the chain file
    // holds the row's chain; one shown gone serves nothing, and one that
    // cannot be read may serve anything.
    const disk = options.disk ?? (yield* chainOnDisk(placement, ownRow.certificatePath));
    if (disk._tag === "missing") return;
    const unknown = new CertificateCoverageUnknown({ certificateId, action, reason: "files" });
    if (disk._tag === "unknown") return yield* unknown;
    if (writing === undefined) {
      if (!sameDigest(ownRow.chainDigest, disk.digest)) return yield* unknown;
    } else {
      // The write leaves a file that already holds its chain as it is.
      if (sameDigest(disk.digest, writing)) return;
      if (disk.names === undefined) return yield* unknown;
      names = disk.names;
    }
  }
  const candidates = routed.hosts.filter(
    (domain) => covers(names, domain.host) && !covers(kept, domain.host),
  );
  // The registrations that share the certificate's Traefik.
  const servers = new Set<string | null>([serverId]);
  if (placement !== undefined) {
    const others = new Set(
      [...candidates.map((domain) => domain.serverId), ...routed.unlinked].filter(
        (other): other is string => other !== null && other !== serverId,
      ),
    );
    for (const other of others) {
      const nodes = yield* ServerApi.nodes(other);
      if (nodes.some((node) => node.ID === placement.nodeId)) servers.add(other);
    }
  }
  if (routed.unlinked.some((other) => servers.has(other))) {
    return yield* new CertificateCoverageUnknown({ certificateId, action, reason: "preview" });
  }
  const now = yield* Clock.currentTimeMillis;
  const all = new Set<string | null>([...servers, ...rows.map((row) => row.serverId)]);
  // Fallbacks on a registration known to share the Traefik come first, so
  // a node read of another registration is needed only when they cover
  // nothing.
  const eligible = rows
    .filter((row) => row.certificateId !== certificateId && fallback(row, now, stays, all))
    .sort(
      (one, other) => Number(!servers.has(one.serverId)) - Number(!servers.has(other.serverId)),
    );
  // A registration with a fallback but no routes of its own may share the
  // Traefik too; its node is read only for a fallback that covers a host
  // that would otherwise lose its certificate. A read that fails counts
  // as no cover, and fails the check only when a host is left without a
  // verified one.
  const sharing = new Map<string, boolean>();
  let unread: Effect.Error<ReturnType<typeof ServerApi.nodes>> | undefined;
  const shares = (row: ServedRow) =>
    Effect.gen(function* () {
      if (servers.has(row.serverId)) return true;
      if (placement === undefined || row.serverId === null) return false;
      const known = sharing.get(row.serverId);
      if (known !== undefined) return known;
      const nodes = yield* Effect.result(ServerApi.nodes(row.serverId));
      if (nodes._tag === "Failure") unread ??= nodes.failure;
      const same =
        nodes._tag === "Success" && nodes.success.some((node) => node.ID === placement.nodeId);
      sharing.set(row.serverId, same);
      return same;
    });
  // On a remote server, each fallback counts only once its chain file on
  // the recorded node holds its row's chain; each is read at most once.
  const verified = new Map<string, boolean>();
  const holds = (row: ServedRow) =>
    Effect.gen(function* () {
      if (placement === undefined || row.serverId === null) return true;
      const known = verified.get(row.certificateId);
      if (known !== undefined) return known;
      const found = yield* chainFileSha256(
        DockerApi.onServer(row.serverId, placement.nodeId) as ServerPlacement,
        row.certificatePath,
      );
      const held = sameDigest(row.chainDigest, found);
      verified.set(row.certificateId, held);
      return held;
    });
  const losing: Array<ServedHost> = [];
  for (const domain of candidates.filter((candidate) => servers.has(candidate.serverId))) {
    let covered = false;
    for (const row of eligible) {
      if (covers(row.leaf!.names, domain.host) && (yield* shares(row)) && (yield* holds(row))) {
        covered = true;
        break;
      }
    }
    if (!covered) losing.push(domain);
  }
  if (losing.length > 0 && unread !== undefined) return yield* unread;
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
  return (yield* tokenRows(recorded)).filter((row) => row.certificateId !== own);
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
 * Whether the certificate state records counts as the cover of the strays
 * it is deleted next to: on a remote server only once a write of it was
 * verified, since one whose write is not, such as the create this deploy
 * has just sent, serves nothing proven.
 */
const ownCounts = (recorded: Recorded) =>
  recorded.serverId === undefined ||
  (recorded.markerValue !== undefined && recorded.filesUnverified !== true);

/**
 * Delete each of {@link strays}, each only while it is on the server state
 * records, no domain would lose its certificate, and right before its
 * delete the server still reports the recorded node; `own`, which this
 * resource keeps until it checks its own delete, counts as cover, but on
 * a remote server only once a write of it was verified.
 */
const removeStrays = Effect.fn(function* (recorded: Recorded, own: string) {
  const rows = yield* strays(recorded, own);
  if (rows.length > 0) yield* (yield* Target).assertDeletable;
  const serverId = recordedServer(recorded);
  const stays = ownCounts(recorded) ? own : undefined;
  for (const row of rows) {
    yield* refuseElsewhere(row, serverId);
    yield* checkCoverage(row.certificateId, whereOf(recorded), [], "delete", { stays });
    yield* reread(row);
    yield* recheck(serverId, recorded.nodeId);
    yield* removeCertificate(row.certificateId);
  }
});

/**
 * Bring the certificate to the props: read it and check the witness and
 * its server, then, unless it already holds them and state records them,
 * write the marker and the pair and read it back. A write that changes
 * the chain runs the coverage check first and gets a new `revision`. A
 * private key that is not the one last written, such as the same key in
 * another encoding, is sent too: Dokploy never answers it, so only the
 * props can show it. On a remote server the chain file is read on the
 * recorded node before any write, whose pair replaces it: unless it holds
 * the declared chain, the hosts of what it holds are checked and the
 * write gets a new `revision`. The server and its recorded node are
 * checked right before the write, and the chain file is read back there
 * after it.
 */
const converge = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly current: Claimed;
  readonly desired: DesiredCertificate;
  readonly owner: Owner;
  readonly keyChanged: boolean;
  /** Record attributes in state before a write is sent; false where it cannot, as in drift repair. */
  readonly checkpoint: (attr: Recorded) => ReturnType<typeof checkpointAttributes>;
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
  const serverId = recordedServer(current);
  yield* refuseElsewhere(live, serverId);
  const rotating = live.certificateDataSha256 !== desired.chainSha256;
  // State that does not record the declared chain and the marker, as
  // after a write whose answer was lost, always writes: Dokploy saves the
  // row before it writes the files.
  const chainChanged = rotating || current.chainSha256 !== desired.chainSha256;
  let nodeId = current.nodeId;
  const needed =
    chainChanged ||
    input.keyChanged ||
    current.markerValue === undefined ||
    current.filesUnverified === true ||
    unapplied(live, expected, desired.chainSha256, serverId).length > 0;
  // On a remote server, a row that agrees with state proves nothing about
  // the files: Dokploy saves the row before it writes them.
  const stale =
    !needed &&
    serverId !== null &&
    !(yield* filesHold(serverId, current.nodeId, live, { strict: true }));
  // Whether the write replaces a chain file not shown to hold the declared chain.
  let replaces = false;
  if (needed || stale) {
    if (serverId !== null) {
      // Traefik serves what the chain file holds, not what the row does:
      // the two differ after a write that failed part way, a dashboard
      // rotation whose files were never written, or files put back by
      // hand. Every write sends the pair, so even one for a new key
      // encoding replaces what the file holds. Whether or not the row
      // holds the declared chain, the file is read on the recorded node
      // first: unless it holds the declared chain, the hosts of what it
      // holds are checked, and the write gets a new revision.
      const disk = yield* chainOnDisk(
        yield* serverPlacement(serverId, current.nodeId),
        live.certificatePath,
      );
      // A file that could not be read may hold any chain, and with no host
      // routed the coverage check below would not read it again.
      if (disk._tag === "unknown") {
        return yield* new CertificateCoverageUnknown({
          certificateId,
          action: "rotate",
          reason: "files",
        });
      }
      if (disk._tag !== "held" || !sameDigest(disk.digest, desired.chainSha256)) {
        replaces = true;
        yield* checkCoverage(certificateId, whereOf(current), desired.leaf.names, "rotate", {
          writing: desired.chainSha256,
          disk,
        });
      }
    } else if (rotating) {
      yield* checkCoverage(certificateId, whereOf(current), desired.leaf.names, "rotate");
    }
    yield* target.assertWritable;
    // A remote write is sent only once state records that its files are
    // not verified; a write that fails after it then leaves that mark for
    // the next deploy.
    if (serverId !== null && !(yield* input.checkpoint({ ...current, filesUnverified: true }))) {
      return yield* new CertificateRepairNeedsDeploy({ fqn: input.fqn, reason: "write" });
    }
    yield* reread(live);
    const placement = yield* recheck(serverId, current.nodeId);
    yield* CertificateApi.update({
      certificateId,
      name: expected,
      certificateData: Redacted.value(desired.certificateData),
      privateKey: desired.privateKey,
    });
    const fields = unapplied(yield* readLive, expected, desired.chainSha256, serverId);
    if (fields.length > 0) return yield* new CertificateWriteNotApplied({ certificateId, fields });
    if (placement !== undefined) {
      yield* verifyChainFile(certificateId, live.certificatePath, desired.chainSha256, placement);
      nodeId = placement.nodeId;
    }
  }
  return {
    certificateId,
    certificatePath: live.certificatePath,
    names: desired.leaf.names,
    notAfter: desired.leaf.notAfter,
    fingerprint: desired.leaf.fingerprint,
    chainSha256: desired.chainSha256,
    revision:
      chainChanged ||
      stale ||
      replaces ||
      current.filesUnverified === true ||
      current.revision === undefined
        ? randomUUID()
        : current.revision,
    target: current.target,
    ...(serverId === null ? {} : { serverId }),
    ...(nodeId === undefined ? {} : { nodeId }),
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
  } satisfies CertificateAttributes;
});

export const CertificateProvider = () =>
  Provider.succeed(Certificate, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["certificateId", "certificatePath"],

    diff: Effect.fn(function* ({ fqn, news, olds, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new CertificateRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, CertificateTypeChanged);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (isResolved(news)) yield* checkProps(news as CertificateProps);
      // A certificate never moves to another server, nor to one not known
      // yet: Dokploy's update takes no server.
      const declared = (news as { readonly serverId?: unknown }).serverId;
      if (isResolved(declared)) yield* checkServerId(declared);
      yield* refuseMove(recorded, declared);
      if (recorded.certificateId === undefined) return undefined;
      const claimed = recorded as Claimed;
      // The id is stable, so a certificate that is gone is replaced, not
      // recreated by an update; there is nothing left to delete first.
      if ((yield* listedRow(claimed)) === undefined) {
        // On a remote server, only once its files are shown gone too.
        yield* confirmRemoved(claimed, claimed.certificatePath);
        return { action: "replace" as const };
      }
      const live = yield* findCertificate(claimed.certificateId);
      if (
        live === undefined ||
        unapplied(live, recorded.markerValue ?? "", recorded.chainSha256, recordedServer(recorded))
          .length > 0 ||
        (yield* strays(recorded, claimed.certificateId)).length > 0 ||
        recorded.filesUnverified === true
      ) {
        return { action: "update" as const };
      }
      // On a remote server, the files must hold what the row does on the
      // recorded node; otherwise the deploy writes them again, after it
      // checks the server. Changed props write them anyway.
      const pair = (props: unknown) => {
        const { certificateData, privateKey } = (props ?? {}) as Partial<CertificateProps>;
        return [redactedText(certificateData), redactedText(privateKey)].join("\n");
      };
      if (
        recorded.serverId !== undefined &&
        isResolved(news) &&
        pair(news) === pair(olds) &&
        !(yield* filesHold(recorded.serverId, recorded.nodeId, live, { strict: false }))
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
        if (live === undefined) {
          yield* confirmRemoved(recorded, recorded.certificatePath);
          return undefined;
        }
        const observed = {
          ...(output as CertificateAttributes),
          chainSha256: live.certificateDataSha256,
        };
        // On a remote server, only while the server still reports the
        // recorded node, and the chain file there holds the chain the row
        // does, is the certificate what state records.
        if (recorded.serverId === undefined) return observed;
        const held = yield* filesHold(recorded.serverId, recorded.nodeId, live, { strict: true });
        return held ? observed : { ...observed, filesUnverified: true as const };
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
            // The node is unknown too: a delete checks the server's one node.
            ...(row.serverId === null ? {} : { serverId: row.serverId }),
            markerValue: row.name,
          } satisfies CertificateAttributes,
        ];
      });
    }),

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
      if (recorded !== undefined) yield* refuseMove(recorded, news.serverId);
      yield* admit(stamp);
      const owner = yield* currentOwner(fqn);
      const server = desired.serverId === null ? {} : { serverId: desired.serverId };
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      let current =
        recorded?.certificateId === undefined || recorded.certificatePath === undefined
          ? undefined
          : (recorded as Claimed);
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found === undefined && createPending(recorded)) {
          // The create whose answer was lost may still arrive, so it is
          // never sent again on a remote server.
          return yield* new CertificateCreateUnsettled({
            serverId: recorded.serverId!,
            certificateName: attemptName(recorded.attempt!),
            certificateId: undefined,
            reason: "no-row",
          });
        }
        if (found !== undefined) {
          yield* settleCreate(recorded, found);
          // Converge refuses the row unless Dokploy holds it on the server
          // the attempt was sent to, and writes only on the recorded node.
          current = {
            attempt: recorded.attempt!,
            target: stamp,
            chainSha256: found.certificateDataSha256,
            ...server,
            ...(recorded.nodeId === undefined ? {} : { nodeId: recorded.nodeId }),
            certificateId: found.certificateId,
            certificatePath: found.certificatePath,
          };
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name. On a
        // remote server, state records the server and the node checked
        // for the create with it. A retry of an attempt keeps its node:
        // the earlier create may have reached that machine, so a server
        // that now reports another fails, and a fresh declaration is the
        // way to place it elsewhere. The node is read again right before
        // the create.
        const token = recorded?.attempt ?? randomUUID();
        // Whether no create with this token can have reached Dokploy yet.
        const unsentSoFar = recorded?.attempt === undefined || createUnsent(recorded);
        yield* target.assertWritable;
        const placement = yield* recheck(desired.serverId, recorded?.nodeId);
        const placed = {
          ...server,
          ...(placement === undefined ? {} : { nodeId: placement.nodeId }),
        };
        const attempt: CertificateAttempt = {
          attempt: token,
          target: stamp,
          chainSha256: desired.chainSha256,
          ...placed,
        };
        if (!(yield* checkpoint(attempt))) {
          return yield* new CertificateRepairNeedsDeploy({ fqn, reason: "create" });
        }
        // A create shown not to reach Dokploy, with none sent before it,
        // lets destroy drop the attempt.
        const notSent = <E>(error: E) =>
          Effect.gen(function* () {
            if (unsentSoFar) yield* checkpoint({ ...attempt, createUnsent: true });
            return yield* Effect.fail(error);
          });
        yield* Effect.asVoid(recheck(desired.serverId, placement?.nodeId)).pipe(
          Effect.catch(notSent),
        );
        const created = yield* CertificateApi.create({
          name: attemptName(token),
          certificateData: Redacted.value(desired.certificateData),
          privateKey: desired.privateKey,
          organizationId: stamp.organizationId,
          ...server,
        }).pipe(Effect.catchTag("Dokploy.CertificateInputRefused", notSent));
        current = {
          attempt: token,
          target: stamp,
          chainSha256: created.certificateDataSha256,
          ...placed,
          certificateId: created.certificateId,
          certificatePath: created.certificatePath,
        };
        yield* checkpoint(current);
      }
      // A certificate on a remote server counts as the cover of the strays
      // it is deleted next to only once a write of it was verified, so
      // until then they go after it is written.
      const counts = ownCounts(current);
      if (counts) yield* removeStrays(current, current.certificateId);
      const keyChanged =
        olds !== undefined && redactedText(olds.privateKey) !== redactedText(news.privateKey);
      const converged = yield* converge({
        fqn,
        current,
        desired,
        owner,
        keyChanged,
        checkpoint,
      });
      if (!counts) {
        yield* checkpoint(converged);
        yield* removeStrays(converged, converged.certificateId);
      }
      return converged;
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, CertificateTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      // Nuke has no state, so no record of the node that holds a remote
      // certificate's files: it deletes only on the Dokploy host, and
      // sends nothing for one `list` saw on a server.
      if (
        force === true &&
        recorded.serverId !== undefined &&
        recorded.certificateId !== undefined
      ) {
        return yield* new CertificateNukeRemoteRefused({
          certificateId: recorded.certificateId,
          serverId: recorded.serverId,
        });
      }
      const found = recorded.certificateId === undefined ? yield* findAttempt(recorded) : undefined;
      if (found !== undefined) yield* settleCreate(recorded, found);
      const certificateId = recorded.certificateId ?? found?.certificateId;
      const certificatePath = recorded.certificatePath ?? found?.certificatePath;
      if (certificateId === undefined) {
        // On a remote server, a create whose answer was lost may still
        // make its row and write its files there after this, and no read
        // can show it will not. Its attempt stays for a deploy to claim
        // or send again, unless no create of it reached Dokploy.
        if (recorded.serverId !== undefined && !createUnsent(recorded)) {
          return yield* new CertificateRemovalUnconfirmed({
            certificateId: undefined,
            serverId: recorded.serverId,
            certificatePath: undefined,
            reason: "pending",
          });
        }
        return yield* confirmRemoved(recorded, undefined);
      }
      yield* removeStrays(recorded, certificateId);
      const live = yield* findCertificate(certificateId);
      // Dokploy deletes the files before the row, and fails the delete when
      // the files could not be deleted, so on the Dokploy host a row that
      // is gone has no files. On a remote server they are shown gone.
      if (live === undefined) return yield* confirmRemoved(recorded, certificatePath);
      const serverId = recordedServer(recorded);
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
        // Also when the row names a server `list` did not see.
        if (live.serverId !== null) {
          return yield* new CertificateNukeRemoteRefused({
            certificateId,
            serverId: live.serverId,
          });
        }
      } else {
        const expected = workloadMarker(yield* currentOwner(fqn), "created", certificateId);
        if (!witnessed(live.name, recorded, expected)) {
          return yield* new CertificateOwnershipChanged({ certificateId });
        }
      }
      yield* refuseElsewhere(live, serverId);
      yield* checkCoverage(certificateId, whereOf(recorded), [], "delete");
      yield* target.assertDeletable;
      yield* reread(live);
      yield* recheck(serverId, recorded.nodeId);
      yield* removeCertificate(certificateId);
    }),
  });
