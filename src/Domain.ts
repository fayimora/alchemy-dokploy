import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Data, Effect, Semaphore } from "effect";
import * as ApplicationApi from "./api/application.ts";
import * as DockerApi from "./api/docker.ts";
import * as DomainApi from "./api/domain.ts";
import type { RequestFailed } from "./api/errors.ts";
import * as SettingsApi from "./api/settings.ts";
import { keptOnDestroy } from "./internal/Adoption.ts";
import { finalClaim, recordedElsewhere, releaseClaim } from "./internal/Claim.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { keyedRouters, routerNames, routersIn, routes, ruleHost } from "./internal/RouteFile.ts";
import { serverPlacement, type ServerPlacement } from "./internal/ServerPlacement.ts";
import {
  checkpointAttributes,
  duringReplacement,
  failGone,
  inFlight,
  recordCreateIntent,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

export interface DomainProps {
  /**
   * The application Traefik routes the host to. It cannot change: a domain
   * never moves to another application, so a deploy that would move it
   * fails the plan with {@link DomainReplacementRefused}. To route the host
   * to another application, declare the domain there under a new logical
   * id.
   */
  applicationId: string;
  /**
   * The host name, for example `app.example.com`. It is stored lowercase,
   * without a trailing dot. Letters, digits, hyphens and dots only.
   */
  host: string;
  /** The path prefix to route. Default `/`; a leading `/` is added when missing. */
  path?: string;
  /** The container port Traefik forwards to, from 1 to 65535. */
  port: number;
  /** Serve over HTTPS too, and redirect HTTP to it. Default `false`. */
  https?: boolean;
  /**
   * Default `none`. `letsencrypt` needs `https: true`, and `https: true`
   * needs `letsencrypt` unless `certificateRevision` is set.
   */
  certificateType?: "none" | "letsencrypt";
  /**
   * The `revision` of the `Certificate` that serves this host. When it
   * changes, the domain is written again with the same values, which
   * rewrites its file in Traefik's dynamic directory: that is what makes
   * Traefik load the new chain. With it set, `https: true` may go with
   * `certificateType: "none"`, since Traefik picks the certificate by SNI.
   */
  certificateRevision?: string;
  /**
   * The id of an existing domain of `applicationId` to adopt. Needs
   * `adopt(true)` on the declaration. The first deploy changes nothing;
   * later deploys apply the other props. Cannot change once deployed.
   */
  domainId?: string;
}

export interface DomainAttributes {
  domainId: string;
  applicationId: string;
  host: string;
  /** The path prefix; `/` routes every path. */
  path: string;
  /** `null` only on an adopted row that has none. */
  port: number | null;
  https: boolean;
  certificateType: DomainApi.CertificateType;
  /** The certificate revision the last write of this domain was for. */
  certificateRevision?: string;
  /** The Dokploy instance and organization the domain lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing domain rather than creating it. */
  adopted: boolean;
  /**
   * Whether the claim is complete. A domain found for adoption is only a
   * candidate until its first deploy succeeds, and destroy never deletes a
   * candidate.
   */
  claimed: boolean;
  /**
   * Set while the route of a domain on a remote server is not confirmed:
   * the next deploy writes the domain again.
   */
  routePending?: true;
  /**
   * On a remote server, where the domain's routers are: recorded by each
   * write, so destroy checks the same file on the same machine.
   */
  routeFile?: DomainRouteFile;
  /**
   * Set when the domain's routers are in the Dokploy host's own Traefik:
   * recorded by each write and claim there, so an update or delete after
   * the application moved to a remote server writes nothing. State with
   * neither this nor `routeFile` predates both and records no placement:
   * an update or delete takes the one the application has then, with the
   * route checks of a remote server when it runs on one, and records it.
   */
  panelRoute?: true;
  /**
   * On a remote server, while a write is not confirmed: the other enabled
   * domains of the application, as its domain rows list them, and any
   * other domain whose routers the route file held before the write, whose
   * routers the file must keep. Recorded before each write or delete;
   * every retry takes them from the rows again, so it requires one an
   * earlier attempt lost until its route is back, or it is removed or
   * disabled.
   */
  siblingRoutes?: ReadonlyArray<DomainSiblingRoute>;
}

/** Another domain of the same application, and the routers it has in the route file. */
export interface DomainSiblingRoute {
  /** Its id, or none for one seen only by its routers in the route file before a write. */
  readonly domainId?: string;
  readonly host: string;
  readonly routers: ReadonlyArray<string>;
}

/** The route file of a domain on a remote server. */
export interface DomainRouteFile {
  readonly serverId: string;
  /** The server's Swarm node when the domain was last written. */
  readonly nodeId: string;
  /** The application's `appName`, which names the file and the routers. */
  readonly appName: string;
  /** The domain's key in its router names. */
  readonly uniqueConfigKey: number;
}

/** Find a domain this stack does not manage, by id. */
export type DomainLookup = { readonly domainId: string };

export type Domain = Resource<
  "Dokploy.Domain",
  DomainProps,
  DomainAttributes,
  never,
  Providers,
  DomainLookup
>;

/**
 * A host, and optionally a path prefix, that Traefik routes to a Dokploy
 * application. Dokploy writes the route as soon as the domain is created
 * or changed, so the application is not redeployed.
 *
 * Domains have no place for an ownership marker, so ownership is the id in
 * state. A domain is never taken over without `adopt(true)` and its
 * `domainId`. Before it makes or changes a route, the provider reads the
 * application's other domains and fails with {@link DomainConflict} when one
 * already has the same host and path, with the host compared as Dokploy
 * writes it into the router's rule, so `127.1` and `127.0.0.1` are one
 * host; deploys in one process do this one at a time per
 * application. Routes of other applications are not checked: two
 * applications with the same host and path both get a Traefik router.
 *
 * A create interrupted before its state was saved leaves a domain this
 * resource cannot prove it made, so the next deploy fails with
 * {@link DomainConflict} naming it. Delete it in the dashboard, or adopt it
 * by `domainId`, and deploy again. A deploy or destroy that drops such a
 * declaration fails the same way while the application has a domain on its
 * route that no other resource records, and keeps the attempt in state
 * until that domain is deleted.
 *
 * Only `host`, `path`, `port`, `https` and `certificateType` are managed.
 * Settings made in the dashboard, such as `stripPath` or a disabled
 * domain, are left alone. A change of `certificateRevision` alone writes
 * the same values again, so Traefik loads a certificate's new chain.
 *
 * No domain moves to another application, an adopted domain is never
 * deleted, and it is never replaced, nor is one declared by `domainId`: the
 * deploy fails with {@link DomainReplacementRefused} instead. The logical id
 * cannot be renamed
 * with `renamedFrom`: the plan fails with {@link DomainRenameUnsupported}
 * and nothing changes.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * yield* Dokploy.Domain("Web", {
 *   applicationId: app.applicationId,
 *   host: "app.example.com",
 *   port: 80,
 *   https: true,
 *   certificateType: "letsencrypt",
 * });
 *
 * // Take over a domain made in the dashboard.
 * yield* Dokploy.Domain("Legacy", {
 *   applicationId: app.applicationId,
 *   domainId: "Xyz123",
 *   host: "legacy.example.com",
 *   port: 80,
 * }).pipe(adopt(true));
 * ```
 */
export const Domain = Resource<Domain>("Dokploy.Domain");

/** The domain props are not valid. Nothing was sent to Dokploy. */
export class InvalidDomainProps extends Data.TaggedError("Dokploy.InvalidDomainProps")<{
  readonly field: "host" | "path" | "port" | "https" | "certificateType";
  /** Why, written by the provider. */
  readonly reason: string;
}> {
  override get message() {
    return `The Dokploy domain ${this.field} ${this.reason}`;
  }
}

/**
 * Another domain of the application already routes the same host and path,
 * so Traefik would get two routers for one rule. Nothing was changed.
 */
export class DomainConflict extends Data.TaggedError("Dokploy.DomainConflict")<{
  readonly applicationId: string;
  /** The domain that already holds the route. */
  readonly domainId: string;
  readonly host: string;
  readonly path: string;
}> {
  override get message() {
    return `Dokploy domain ${this.domainId} of application ${this.applicationId} already routes ${this.host}${this.path === "/" ? "" : this.path}, so nothing was changed. If a deploy of this resource was interrupted, it may have made that domain. Delete it in the dashboard and deploy again, or declare it with domainId ${this.domainId} and adopt(true), which keeps it on destroy.`;
  }
}

/** The domain is not a domain of the application the declaration names. */
export class DomainNotInApplication extends Data.TaggedError("Dokploy.DomainNotInApplication")<{
  readonly domainId: string;
  /** The application declared, or `undefined` when only an application's domain will do. */
  readonly applicationId?: string;
}> {
  override get message() {
    return this.applicationId === undefined
      ? `Dokploy domain ${this.domainId} is not an application's domain.`
      : `Dokploy domain ${this.domainId} is not a domain of application ${this.applicationId}.`;
  }
}

/**
 * An adoption by id never completed, and the declaration no longer names
 * the domain, so the candidate was left unclaimed.
 */
export class DomainAdoptionWithdrawn extends Data.TaggedError("Dokploy.DomainAdoptionWithdrawn")<{
  readonly domainId: string;
}> {
  override get message() {
    return `Adopting Dokploy domain ${this.domainId} never completed, and the declaration no longer names it by domainId, so it was not claimed. To finish the adoption, set domainId to ${this.domainId} again with adopt(true). Otherwise remove the resource from the stack and deploy, which leaves the domain alone, then declare it again.`;
  }
}

/**
 * Another resource in this stack and stage records the domain, even one
 * this deploy deletes, so it was not adopted. Nothing was changed.
 */
export class DomainManagedElsewhere extends Data.TaggedError("Dokploy.DomainManagedElsewhere")<{
  readonly domainId: string;
  /** The fqn of the resource that records it. */
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy domain ${this.domainId} is already managed by ${this.fqn} in this stack, so it was not adopted and nothing was changed. Keep it declared as ${this.fqn}: a logical id cannot move, and removing that declaration deletes a domain the stack created.`;
  }
}

/** The `domainId` prop changed after the domain was deployed. */
export class DomainIdChanged extends Data.TaggedError("Dokploy.DomainIdChanged")<{
  readonly from: string;
  readonly to: string;
}> {
  override get message() {
    return `This resource manages Dokploy domain ${this.from}; it cannot switch to ${this.to}. Declare the other domain under a new logical id.`;
  }
}

/**
 * The deploy would move the domain to another application, which no domain
 * does (`application`), or it would replace a domain that was adopted or
 * is declared by `domainId`, which never takes part in a replacement: the
 * domain no longer exists (`gone`), or a replacement of this resource has
 * not finished (`replacing`). Nothing was changed.
 */
export class DomainReplacementRefused extends Data.TaggedError("Dokploy.DomainReplacementRefused")<{
  readonly domainId: string;
  readonly reason: "application" | "gone" | "replacing";
}> {
  override get message() {
    if (this.reason === "application") {
      return `Dokploy domain ${this.domainId} would move to another application, and a domain never moves, so nothing was changed. Set applicationId back. To route the host to the other application, declare the domain there under a new logical id and remove this declaration: the deploy makes the new domain, then deletes this one unless it was adopted.`;
    }
    const why =
      this.reason === "gone"
        ? "no longer exists"
        : "would be taken over by an unfinished replacement";
    return `Dokploy domain ${this.domainId} ${why}. It was adopted or is declared by domainId, so it is never replaced, and nothing was changed. Make the change by hand in Dokploy, then declare the domain by domainId under a new logical id, or set the props back.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class DomainTypeChanged extends Data.TaggedError("Dokploy.DomainTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("domain", this.fqn, this.recordedType);
  }
}

/**
 * Dokploy saved the domain, but the route file on the application's remote
 * server does not route it as the row says. Dokploy writes that file over
 * SSH, logs a failed write and still answers the request, and reads a file
 * it cannot reach as missing. The next deploy writes the domain again.
 */
export class DomainRouteNotWritten extends Data.TaggedError("Dokploy.DomainRouteNotWritten")<{
  readonly domainId: string;
  readonly host: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy saved domain ${this.domainId}, but the route file on server ${this.serverId} does not route ${this.host} as the domain says. Dokploy writes it over SSH and does not report a failed write. Check that Dokploy can reach the server, then deploy again: the next deploy writes the domain again.`;
  }
}

/**
 * Dokploy could not read the application's route file on its remote server
 * between two reads of the server's Swarm node, so the server may be out
 * of reach, and nothing was written or deleted.
 */
export class DomainServerUnreachable extends Data.TaggedError("Dokploy.DomainServerUnreachable")<{
  readonly host: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy could not show that it reads the route file on server ${this.serverId}, so nothing was written or deleted for ${this.host}. Check that Dokploy can reach the server and that its Swarm node is the one recorded, then run the deploy or destroy again.`;
  }
}

/**
 * The domain's application no longer runs where the domain's route was
 * written: on another server, on the Dokploy host, on a server after the
 * route was written on the Dokploy host, or under another `appName`.
 * Dokploy's transfer keeps the application id, so a domain named by its
 * application's id would follow it. Before a write or delete nothing was
 * written; after one (`written`), its route could not be checked.
 */
export class DomainApplicationMoved extends Data.TaggedError("Dokploy.DomainApplicationMoved")<{
  readonly applicationId: string;
  readonly host: string;
  /** The server the route was written on, or `null` for the Dokploy host. */
  readonly serverId: string | null;
  /** The application's `appName` where the route was written, which names its route file. */
  readonly appName: string;
  /** The server the application runs on now, or `null` for the Dokploy host. */
  readonly live: string | null;
  readonly written: boolean;
}> {
  override get message() {
    const now = this.live === null ? "the Dokploy host" : `server ${this.live}`;
    const where =
      this.serverId === null
        ? "on the Dokploy host"
        : `as ${this.appName} on server ${this.serverId}`;
    const file =
      this.serverId === null
        ? `${this.appName}.yml in the Dokploy host's dynamic Traefik directory`
        : `/etc/dokploy/traefik/dynamic/${this.appName}.yml on server ${this.serverId}`;
    const done = this.written
      ? "This deploy wrote the domain before it saw the move, so its route could not be checked."
      : "Nothing was written or deleted.";
    return `Dokploy application ${this.applicationId} of domain ${this.host} now runs on ${now}, or under another app name, not ${where}, where the domain's route is. ${done} A domain does not follow its application to another server. Move the application back and run the deploy or destroy again, or check ${file} and declare the domain again under a new logical id.`;
  }
}

/**
 * A domain on a remote server was deleted or disabled, but its routers
 * could not be shown gone from the route file on that server: the file
 * still holds one of them (`routed`), it could not be read between two
 * reads of the server's Swarm node (`unverified`), or the application ran
 * on another server by the time the file was read after the delete
 * (`moved`). Dokploy deletes the row before the
 * routers and does not report a failed write, so the host may still be
 * served. State keeps the domain, and the next destroy or deploy checks
 * again.
 */
export class DomainRouteRemovalUnconfirmed extends Data.TaggedError(
  "Dokploy.DomainRouteRemovalUnconfirmed",
)<{
  readonly domainId: string;
  readonly host: string;
  readonly serverId: string;
  readonly appName: string;
  readonly uniqueConfigKey: number;
  readonly reason: "routed" | "unverified" | "moved";
}> {
  override get message() {
    const why = {
      routed: "the file still holds its routers",
      unverified: "the file could not be read while the server's Swarm node was listed",
      moved: "the application now runs on another server",
    }[this.reason];
    const [web, websecure] = routerNames(this.appName, this.uniqueConfigKey);
    return `Domain ${this.domainId} (${this.host}) may still be routed by server ${this.serverId}: ${why}. Check that /etc/dokploy/traefik/dynamic/${this.appName}.yml on the server has no router ${web} or ${websecure}, removing them if it does, then run the destroy or deploy again, which checks again.`;
  }
}

/**
 * The route file of an application on a remote server lacks the routers
 * of other enabled domains of the application: before a write or delete,
 * so nothing was sent, or after one (`written`), which left it without
 * them. Dokploy reads the file over SSH, takes a failed read for an empty
 * file, and writes the result back.
 */
export class DomainRoutesLost extends Data.TaggedError("Dokploy.DomainRoutesLost")<{
  readonly applicationId: string;
  readonly serverId: string;
  /** The hosts of the domains whose routers are gone. */
  readonly hosts: ReadonlyArray<string>;
  readonly written: boolean;
}> {
  override get message() {
    const hosts = this.hosts.join(", ");
    const what = this.written
      ? `A domain write or delete of application ${this.applicationId} left the route file on server ${this.serverId} without the routes of ${hosts}.`
      : `The route file of application ${this.applicationId} on server ${this.serverId} lacks the routes of ${hosts}, so no domain write or delete was sent: Dokploy rewrites that file from what it reads.`;
    return `${what} Dokploy reads that file over SSH and writes it back empty after a failed read. Save each of those domains again in the dashboard, or disable and re-enable it there, to write its route back; a deploy of one of them refuses while another still lacks its routes. Until then, or until it is removed or disabled, every retry of this domain fails naming it again.`;
  }
}

/**
 * Drift repair would write a domain on a remote server, where a failed
 * route write could not be recorded for the next run to retry. Nothing was
 * written.
 */
export class DomainRepairNeedsDeploy extends Data.TaggedError("Dokploy.DomainRepairNeedsDeploy")<{
  readonly host: string;
}> {
  override get message() {
    return `Drift repair does not write domain ${this.host}, whose route is on a remote server: a failed route write could not be recorded there. Nothing was written. Run a deploy, which writes the domain and checks its route.`;
  }
}

/**
 * The API key may not read the application of a domain, or on a remote
 * server its route file. Managing a domain needs both reads: the first
 * tells where the route is written, the second shows it there. Refused
 * before a write, nothing was written; refused after one (`written`),
 * the write or delete went out and its route could not be checked.
 */
export class DomainReadRefused extends Data.TaggedError("Dokploy.DomainReadRefused")<{
  readonly applicationId: string;
  readonly operation:
    | "application.one"
    | "application.readTraefikConfig"
    | "settings.readTraefikFile";
  readonly written: boolean;
}> {
  override get message() {
    const what =
      this.operation === "application.one"
        ? "read the application (the service read permission)"
        : "read its Traefik route file (the Traefik files read permission)";
    const done = this.written
      ? "The domain was written or deleted before the refusal, so its route could not be checked; state keeps it to check again."
      : "Nothing was written.";
    return `Dokploy refused ${this.operation} for application ${this.applicationId}. Managing a domain needs the API key to ${what}. ${done} Grant it, then run the deploy or destroy again.`;
  }
}

/**
 * The declaration claims former logical ids with `renamedFrom`, and a
 * Dokploy domain cannot move to another logical id. Refused before the
 * engine moves any state, so nothing was changed.
 */
export class DomainRenameUnsupported extends Data.TaggedError("Dokploy.DomainRenameUnsupported")<{
  readonly fqn: string;
  /** The former fqns `renamedFrom` claims. */
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("domain", this.fqn, this.formerFqns);
  }
}

// Dokploy's own host rule (`VALID_HOSTNAME_REGEX`, Dokploy v0.31.4): RFC 1123
// labels of letters, digits and hyphens, no underscores.
const HOST =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

// Dokploy's path rule. The path goes into the Traefik rule unescaped.
const PATH = /^(\/[^`\s$]*)?$/;

/** A host as Traefik matches it: lowercase, without a trailing dot. */
export const canonicalHost = (host: string): string => host.toLowerCase().replace(/\.$/, "");

/** A path prefix starting with `/`; none, or an empty one, is `/`. */
export const canonicalPath = (path: string | null | undefined): string =>
  path === null || path === undefined || path === ""
    ? "/"
    : path.startsWith("/")
      ? path
      : `/${path}`;

const invalid = (field: InvalidDomainProps["field"], reason: string) =>
  Effect.fail(new InvalidDomainProps({ field, reason }));

/**
 * The routing fields the props ask for, in canonical form, or
 * {@link InvalidDomainProps} for the first prop Dokploy would refuse or
 * this provider does not support.
 */
export const desiredDomain = (
  props: Pick<
    DomainProps,
    "host" | "path" | "port" | "https" | "certificateType" | "certificateRevision"
  >,
): Effect.Effect<DomainApi.DomainTuple, InvalidDomainProps> => {
  const host = typeof props.host === "string" ? canonicalHost(props.host) : "";
  if (!HOST.test(host)) {
    return invalid(
      "host",
      "must be a host name of letters, digits, hyphens and dots, such as app.example.com, with no spaces or underscores.",
    );
  }
  const path = canonicalPath(props.path);
  if (!PATH.test(path)) {
    return invalid("path", "must not contain spaces, backticks or $.");
  }
  if (!Number.isInteger(props.port) || props.port < 1 || props.port > 65535) {
    return invalid("port", "must be a whole number from 1 to 65535.");
  }
  const https = props.https ?? false;
  const certificateType = props.certificateType ?? "none";
  if (certificateType !== "none" && certificateType !== "letsencrypt") {
    return invalid("certificateType", "must be none or letsencrypt.");
  }
  if (https && certificateType === "none" && props.certificateRevision === undefined) {
    return invalid(
      "certificateType",
      "must be letsencrypt when https is true, unless certificateRevision names the certificate that serves the host.",
    );
  }
  if (!https && certificateType === "letsencrypt") {
    return invalid("https", "must be true when certificateType is letsencrypt.");
  }
  return Effect.succeed({ host, path, port: props.port, https, certificateType });
};

/**
 * The host a router's rule matches: the one Dokploy writes into it
 * ({@link ruleHost}), from the host in canonical form. Two spellings Dokploy
 * writes as one rule, such as `127.1` and `127.0.0.1`, are one host.
 */
const routedHost = (host: string): string => ruleHost(canonicalHost(host));

/**
 * The first of `routes`, other than `ownId`, that routes the same host and
 * path as `route`, compared as Traefik's rules match them, or `undefined`.
 */
export const findConflict = (
  routes: ReadonlyArray<DomainApi.DomainRoute>,
  route: { readonly host: string; readonly path: string },
  ownId?: string,
): DomainApi.DomainRoute | undefined =>
  routes.find(
    (other) =>
      other.domainId !== ownId &&
      routedHost(other.host) === routedHost(route.host) &&
      canonicalPath(other.path) === canonicalPath(route.path),
  );

const sameTuple = (live: DomainApi.DomainRow, desired: DomainApi.DomainTuple) =>
  live.host === desired.host &&
  canonicalPath(live.path) === desired.path &&
  live.port === desired.port &&
  live.https === desired.https &&
  live.certificateType === desired.certificateType;

/** Whether the attributes a reconcile returned record `desired`. */
const acknowledged = (output: DomainAttributes, desired: DomainApi.DomainTuple) =>
  output.host === desired.host &&
  output.path === desired.path &&
  output.port === desired.port &&
  output.https === desired.https &&
  output.certificateType === desired.certificateType;

const conflictWith = (
  applicationId: string,
  desired: DomainApi.DomainTuple,
  conflict: DomainApi.DomainRoute,
) =>
  new DomainConflict({
    applicationId,
    domainId: conflict.domainId,
    host: desired.host,
    path: desired.path,
  });

const routeLocks = new Map<string, Semaphore.Semaphore>();

/**
 * Run `self` holding the in-process lock for the routes of one
 * application, so that two domains of it never both pass the conflict
 * check before either is written. Deploys in other processes are not
 * locked out.
 */
const withRouteLock =
  (origin: string, applicationId: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const key = JSON.stringify([origin, applicationId]);
      let lock = routeLocks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        routeLocks.set(key, lock);
      }
      return lock.withPermits(1)(self);
    });

/** Whether a failed request is Dokploy refusing the API key the permission. */
const refused = (error: { readonly _tag: string }): error is RequestFailed =>
  error._tag === "Dokploy.RequestFailed" &&
  ["Unauthorized", "Forbidden"].includes((error as RequestFailed).reason);

/** `self`, failing with {@link DomainReadRefused} when Dokploy refuses it the permission. */
const permitted =
  (applicationId: string, operation: DomainReadRefused["operation"], written = false) =>
  <A, E extends { readonly _tag: string }, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.catchIf(refused, () =>
        Effect.fail(new DomainReadRefused({ applicationId, operation, written })),
      ),
    );

/**
 * Fail with {@link DomainApplicationMoved} unless `application` runs on the
 * server and under the `appName` a route was written for, or, for a route
 * on the Dokploy host (`serverId` `null`), on the Dokploy host.
 */
const checkRouteIdentity = (
  application: ApplicationApi.ApplicationServer,
  route: { readonly serverId: string | null; readonly appName: string },
  host: string,
  written: boolean,
) =>
  application.serverId === route.serverId &&
  (route.serverId === null || application.appName === route.appName)
    ? Effect.void
    : Effect.fail(
        new DomainApplicationMoved({
          applicationId: application.applicationId,
          host,
          serverId: route.serverId,
          appName: route.appName,
          live: application.serverId,
          written,
        }),
      );

/**
 * Where the route of a domain state records is: its `routeFile` on a
 * remote server, the Dokploy host for one recorded there, or `undefined`
 * for state that predates both records. Such state is not proof of either:
 * earlier versions wrote a domain wherever its application ran.
 */
const recordedRoute = (output: DomainAttributes, appName: string) =>
  output.routeFile ?? (output.panelRoute === true ? { serverId: null, appName } : undefined);

/**
 * Where the domain's application runs. On a remote server, with the
 * placement of the server once it is checked as an application's is: one
 * ready manager node, the recorded one when a route was recorded. The
 * route of a domain state records (`recorded`) must still be where the
 * application runs, on a server or on the Dokploy host, so a domain whose
 * application moved writes nothing and reads nothing of the server. State
 * that records no placement takes the one the application has now. A
 * refused read is never taken for the Dokploy host.
 */
const placeApplication = Effect.fn(function* (
  applicationId: string,
  recorded: DomainAttributes | undefined,
  host: string,
) {
  const application = yield* ApplicationApi.serverOf(applicationId).pipe(
    permitted(applicationId, "application.one"),
  );
  const route = recorded === undefined ? undefined : recordedRoute(recorded, application.appName);
  if (route !== undefined) yield* checkRouteIdentity(application, route, host, false);
  const placement =
    application.serverId === null
      ? undefined
      : yield* serverPlacement(application.serverId, recorded?.routeFile?.nodeId);
  return { application, placement };
});

/**
 * The application's route file on its server, read between two reads of
 * the server's Swarm node: its text, `null` for no file, or `undefined`
 * when the node was not listed both times in time. Dokploy answers `null`
 * for a missing file and for a failed SSH read alike
 * (`remote/main/application.readTraefikConfig.cut-one.json`), so `null`
 * means no file only inside the bracket. Dokploy reads the file of the
 * server the application runs on at that moment, so the application is
 * read again after the file, and one that moved fails with
 * {@link DomainApplicationMoved}.
 */
const readRouteFile = (
  application: ApplicationApi.ApplicationServer,
  placement: ServerPlacement,
  host: string,
  written: boolean,
) =>
  DockerApi.bracketed(
    placement,
    Effect.gen(function* () {
      const { applicationId } = application;
      const text = yield* ApplicationApi.readTraefikConfig(applicationId).pipe(
        permitted(applicationId, "application.readTraefikConfig", written),
      );
      const now = yield* ApplicationApi.serverOf(applicationId).pipe(
        permitted(applicationId, "application.one", written),
      );
      yield* checkRouteIdentity(
        now,
        { serverId: placement.serverId, appName: application.appName },
        host,
        written,
      );
      return text;
    }),
  );

/** The route file before a write on a remote server, or {@link DomainServerUnreachable}. */
const routeFileBefore = Effect.fn(function* (
  application: ApplicationApi.ApplicationServer,
  placement: ServerPlacement,
  host: string,
) {
  const before = yield* readRouteFile(application, placement, host, false);
  if (before === undefined) {
    return yield* new DomainServerUnreachable({ host, serverId: placement.serverId });
  }
  return before;
});

/** Whether a route file read inside the bracket holds neither of a domain's routers. */
const withdrawn = (text: string | null | undefined, appName: string, key: number) => {
  if (text === undefined) return false;
  const names = routersIn(text);
  return names !== undefined && routerNames(appName, key).every((name) => !names.has(name));
};

/** Where state records a domain's route: on the Dokploy host, or its route file on a remote server. */
type RoutePlacement = { routeFile?: DomainRouteFile; panelRoute?: true };

/** What state records of where the route of a domain written or claimed is. */
const routeFileOf = (
  application: ApplicationApi.ApplicationServer,
  placement: ServerPlacement | undefined,
  written: DomainApi.DomainRow,
): RoutePlacement =>
  placement === undefined
    ? { panelRoute: true }
    : written.uniqueConfigKey === undefined
      ? {}
      : {
          routeFile: {
            serverId: placement.serverId,
            nodeId: placement.nodeId,
            appName: application.appName,
            uniqueConfigKey: written.uniqueConfigKey,
          },
        };

/** Where state records the route, kept by a reconcile or read that writes nothing. */
const keptRouteFile = (output: DomainAttributes): RoutePlacement => ({
  ...(output.routeFile === undefined ? {} : { routeFile: output.routeFile }),
  ...(output.panelRoute === true ? { panelRoute: true as const } : {}),
});

/** The sibling routes state records while a write is not confirmed, kept by a read. */
const keptSiblings = (
  output: DomainAttributes,
): { siblingRoutes?: ReadonlyArray<DomainSiblingRoute> } =>
  output.siblingRoutes === undefined ? {} : { siblingRoutes: output.siblingRoutes };

/**
 * The other domains of the application whose routers the route file must
 * hold before and after a write or delete: each enabled one the
 * application's domain rows list, with every router Dokploy writes for it
 * (`createRouterConfig` in `P/utils/traefik/domain.ts`). A disabled domain
 * has no routers. Taken from the rows, not from a read of the file, which
 * Dokploy answers as empty when it fails.
 */
const requiredSiblings = (
  appName: string,
  ownId: string | undefined,
  others: ReadonlyArray<DomainApi.DomainRoute>,
): ReadonlyArray<DomainSiblingRoute> =>
  others.flatMap((other) => {
    if (other.domainId === ownId || other.enabled === false) return [];
    if (other.uniqueConfigKey === undefined) return [];
    const [web, websecure] = routerNames(appName, other.uniqueConfigKey);
    const routers = other.https === true && !other.customEntrypoint ? [web, websecure] : [web];
    return [{ domainId: other.domainId, host: other.host, routers }];
  });

/**
 * The other domains whose routers the route file `text`, read before a
 * write or delete, holds and `listed` does not name: one committed after
 * the rows were listed, or whose row is gone while its routers stay. Each
 * is taken by its key, other than the domain's own (`ownKey`), with every
 * router of that key in the file and the host of its rule.
 */
const siblingsInFile = (
  text: string | null,
  appName: string,
  ownKey: number | undefined,
  listed: ReadonlyArray<DomainSiblingRoute>,
): ReadonlyArray<DomainSiblingRoute> => {
  const named = new Set(listed.flatMap((sibling) => sibling.routers));
  return [...keyedRouters(text, appName)].flatMap(([key, { routers, host }]) =>
    key === ownKey || routerNames(appName, key).some((name) => named.has(name))
      ? []
      : [{ host: host ?? routers[0]!, routers }],
  );
};

/**
 * Fail with {@link DomainRoutesLost} unless the route file `text`, read
 * inside the bracket before a write or delete or after one (`written`),
 * holds every router of `expected`. Dokploy writes the file back without
 * the other routes after a failed read of it (`loadOrCreateConfigRemote`
 * in `P/utils/traefik/application.ts`), and removes it whole when its own
 * delete then leaves no router (`deleteDomain` in
 * `P/utils/traefik/domain.ts`). On a router missing the rows are listed
 * once more. Before a write, the check is then made again with the
 * domains that listing requires, which are returned. After a write, a
 * domain missing is kept only while that listing still has an enabled
 * domain, other than `ownId`, with one of its routers. Either way one
 * deleted or disabled meanwhile, by another deploy or in the dashboard,
 * has no routers to keep.
 */
const requireSiblings = Effect.fn(function* (
  application: ApplicationApi.ApplicationServer,
  serverId: string,
  ownId: string | undefined,
  text: string | null,
  expected: ReadonlyArray<DomainSiblingRoute>,
  written: boolean,
) {
  const { applicationId, appName } = application;
  const has = routersIn(text);
  const missing = (siblings: ReadonlyArray<DomainSiblingRoute>) =>
    siblings.filter(
      (sibling) => has === undefined || !sibling.routers.every((name) => has.has(name)),
    );
  let lost = missing(expected);
  if (lost.length === 0) return expected;
  const fresh = requiredSiblings(appName, ownId, yield* DomainApi.byApplicationId(applicationId));
  if (written) {
    const enabled = new Set(fresh.flatMap((sibling) => sibling.routers));
    lost = lost.filter((sibling) => sibling.routers.some((name) => enabled.has(name)));
  } else {
    lost = missing(fresh);
  }
  if (lost.length === 0) return written ? expected : fresh;
  return yield* new DomainRoutesLost({
    applicationId,
    serverId,
    hosts: lost.map((one) => one.host),
    written,
  });
});

/**
 * The other domains whose routers the route file must keep through a
 * write or delete of the domain `own` on a remote server: the enabled
 * ones `others` lists, or a fresh listing when the file lacks a router of
 * one, and those the file read before it holds ({@link siblingsInFile}).
 * Fails with {@link DomainServerUnreachable} when the file could not be
 * read, and with {@link DomainRoutesLost}, before anything is sent, when
 * it lacks a router of a domain the fresh listing has enabled.
 */
const routeFileKeeping = Effect.fn(function* (
  application: ApplicationApi.ApplicationServer,
  placement: ServerPlacement,
  host: string,
  own: { readonly domainId?: string; readonly uniqueConfigKey?: number },
  others: ReadonlyArray<DomainApi.DomainRoute>,
) {
  const { appName } = application;
  const before = yield* routeFileBefore(application, placement, host);
  const listed = yield* requireSiblings(
    application,
    placement.serverId,
    own.domainId,
    before,
    requiredSiblings(appName, own.domainId, others),
    false,
  );
  return [...listed, ...siblingsInFile(before, appName, own.uniqueConfigKey, listed)];
});

/**
 * After a write of a domain on a remote server, fail unless the route
 * file, read inside the bracket, routes `written` exactly as Dokploy
 * writes it, or holds neither of its routers when it is disabled, and
 * still holds the routers of each domain `expected` names. Dokploy
 * catches a failed write of the file over SSH and answers the request
 * anyway (`remote/main/domain.create.ssh-cut.json`).
 */
const confirmRoute = Effect.fn(function* (
  application: ApplicationApi.ApplicationServer,
  placement: ServerPlacement,
  written: DomainApi.DomainRow,
  expected: ReadonlyArray<DomainSiblingRoute>,
) {
  const { appName } = application;
  const { serverId } = placement;
  const after = yield* readRouteFile(application, placement, written.host, true);
  const key = written.uniqueConfigKey;
  const notWritten = new DomainRouteNotWritten({
    domainId: written.domainId,
    host: written.host,
    serverId,
  });
  if (key === undefined) return yield* notWritten;
  if (written.enabled) {
    const routed =
      typeof after === "string" &&
      routes(after, {
        appName,
        uniqueConfigKey: key,
        host: written.host,
        path: written.path,
        port: written.port,
        https: written.https,
        certificateType: written.certificateType,
        customEntrypoint: written.customEntrypoint || null,
        middlewares: written.middlewares ?? [],
      });
    if (!routed) return yield* notWritten;
  } else if (!withdrawn(after, appName, key)) {
    return yield* new DomainRouteRemovalUnconfirmed({
      domainId: written.domainId,
      host: written.host,
      serverId,
      appName,
      uniqueConfigKey: key,
      reason: after === undefined ? "unverified" : "routed",
    });
  }
  yield* requireSiblings(application, serverId, written.domainId, after ?? null, expected, true);
});

const findDomain = (domainId: string) =>
  DomainApi.one(domainId).pipe(Effect.catchTag("Dokploy.DomainNotFound", () => Effect.undefined));

const toAttributes = (
  live: DomainApi.DomainRow,
  observed: {
    readonly applicationId: string;
    readonly target: TargetStamp;
    readonly adopted: boolean;
    readonly claimed: boolean;
  },
): DomainAttributes => ({
  domainId: live.domainId,
  applicationId: observed.applicationId,
  host: live.host,
  path: canonicalPath(live.path),
  port: live.port,
  https: live.https,
  certificateType: live.certificateType,
  target: observed.target,
  adopted: observed.adopted,
  claimed: observed.claimed,
});

/**
 * Whether the domain exists, with a reported absence confirmed by the
 * application's domain list. A missing application has none: its domains
 * went with it.
 */
const domainExists = (output: DomainAttributes) =>
  confirmedExists(
    "domain",
    output.target,
    output.domainId,
    Effect.map(findDomain(output.domainId), (live) => live !== undefined),
    DomainApi.byApplicationId(output.applicationId).pipe(
      Effect.map((routes) => routes.some((route) => route.domainId === output.domainId)),
      Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed(false)),
    ),
  );

/**
 * The fqn of another resource in this stack and stage that records the
 * domain on this target, in any generation it still replaces, or
 * `undefined`. A row this deploy deletes counts: deleting it deletes the
 * domain.
 */
const managedElsewhere = (fqn: string, domainId: string, stamp: TargetStamp) =>
  recordedElsewhere<DomainAttributes>(
    "Dokploy.Domain",
    fqn,
    stamp,
    (attr) => attr.domainId === domainId,
  );

/**
 * Why a reconcile with no output may not create a domain the props name by
 * id: the domain is missing, belongs to another application, or a
 * replacement read it and left it alone.
 */
const refuseNamedCreate = Effect.fn(function* (domainId: string, applicationId: string) {
  const live = yield* findDomain(domainId);
  if (live === undefined) return yield* new DomainApi.DomainNotFound({ domainId });
  if (live.applicationId !== applicationId) {
    return yield* new DomainNotInApplication({ domainId, applicationId });
  }
  return yield* new DomainReplacementRefused({ domainId, reason: "replacing" });
});

/**
 * Fail with {@link DomainConflict} when the application of an attempt the
 * state records, with no domain id, has a domain on the attempt's route
 * that no other resource in this stack and stage records: the attempt's
 * create may have made it. Its row then stays, so the route is not left
 * behind with no state, until the domain is deleted in Dokploy.
 */
const refuseAbandonedRoute = Effect.fn(function* (
  fqn: string,
  olds: DomainProps,
  stamp: TargetStamp,
) {
  // Read before the routes: another resource's domain goes from Dokploy
  // before its row goes from state.
  const others = new Set<string>();
  yield* recordedElsewhere<DomainAttributes>("Dokploy.Domain", fqn, stamp, (attr) => {
    others.add(attr.domainId);
    return false;
  });
  const routes = yield* DomainApi.byApplicationId(olds.applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed([])),
  );
  const route = { host: canonicalHost(olds.host), path: canonicalPath(olds.path) };
  const candidate = findConflict(
    routes.filter((other) => !others.has(other.domainId)),
    route,
  );
  if (candidate !== undefined) {
    return yield* new DomainConflict({
      applicationId: olds.applicationId,
      domainId: candidate.domainId,
      ...route,
    });
  }
});

export const DomainProvider = () =>
  Provider.succeed(Domain, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["domainId", "applicationId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new DomainRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Domain", DomainTypeChanged);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const domainId = (news as { readonly domainId?: unknown }).domainId;
      // A domain adopted or named by id is not this stack's to replace.
      const pinned = output.adopted || domainId !== undefined;
      const refuse = (reason: DomainReplacementRefused["reason"]) =>
        new DomainReplacementRefused({ domainId: output.domainId, reason });
      // A string is a resolved id; an unresolved one is checked in reconcile.
      if (typeof domainId === "string" && domainId !== output.domainId) {
        return yield* new DomainIdChanged({ from: output.domainId, to: domainId });
      }
      const applicationId = (news as { readonly applicationId?: unknown }).applicationId;
      const known = isResolved(applicationId);
      const moved = known && applicationId !== output.applicationId;
      if (moved) {
        // A candidate found by id on another application was never this stack's.
        if (output.claimed !== true && typeof applicationId === "string") {
          return yield* new DomainNotInApplication({ domainId: output.domainId, applicationId });
        }
        if (pinned) return yield* refuse("application");
      }
      // The domain id is stable, so a domain that is gone is replaced, not
      // recreated by an update; there is nothing left to delete first. Every
      // diff in this deploy plan gets the same answer.
      if (!(yield* domainExists(output))) {
        if (pinned) return yield* refuse("gone");
        return { action: "replace" as const };
      }
      // A domain never moves to another application: Dokploy cannot move
      // one in place, and a replacement would delete a working route before
      // its new one could be made.
      if (moved) return yield* refuse("application");
      // An application id not known yet may still be the same one: reconcile
      // goes ahead only if it is.
      if (!known) return { action: "update" as const };
      if (!isResolved(news)) return undefined;
      const desired = yield* desiredDomain(news);
      // A route on a remote server is written only by a deploy, never by
      // drift repair, so a row changed in the dashboard is written back
      // here.
      if (output.routeFile !== undefined) {
        const live = yield* findDomain(output.domainId);
        if (live !== undefined && !sameTuple(live, desired)) return { action: "update" as const };
      }
      // Compare with what the last reconcile observed: an adoption records
      // the live domain.
      const changed =
        desired.host !== output.host ||
        desired.path !== output.path ||
        desired.port !== output.port ||
        desired.https !== output.https ||
        desired.certificateType !== output.certificateType ||
        news.certificateRevision !== output.certificateRevision ||
        output.routePending === true;
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new DomainRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Domain", DomainTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findDomain(output.domainId);
        if (live === undefined) return undefined;
        // The revision the last write was for, and a route still to
        // confirm, are only in state.
        return {
          ...toAttributes(live, output),
          ...(output.certificateRevision === undefined
            ? {}
            : { certificateRevision: output.certificateRevision }),
          ...(output.routePending === true ? { routePending: true as const } : {}),
          ...keptRouteFile(output),
          ...keptSiblings(output),
        };
      }
      // A domain has no marker, so nothing proves who made a domain the
      // state does not record, even one with these exact props: an
      // interrupted create of this resource looks the same as a domain
      // someone added in the dashboard. Reconcile then reports it as a
      // conflict. Only a domain named by id is offered for adoption.
      if (olds?.domainId === undefined) {
        // With no declaration left there is no reconcile: the engine reads
        // the attempt the state records only to drop it.
        if (
          olds !== undefined &&
          (yield* Stack).resources[fqn] === undefined &&
          (yield* stateRow(fqn, "Dokploy.Domain")) !== undefined
        ) {
          yield* refuseAbandonedRoute(fqn, olds, stamp);
        }
        return undefined;
      }
      // A replacement never takes over an existing domain; its reconcile
      // then fails on the id instead.
      if (yield* duringReplacement(fqn, "Dokploy.Domain", previous)) return undefined;
      const owner = yield* managedElsewhere(fqn, olds.domainId, stamp);
      if (owner !== undefined) {
        return yield* new DomainManagedElsewhere({ domainId: olds.domainId, fqn: owner });
      }
      const recorded = (yield* stateRow(fqn, "Dokploy.Domain")) !== undefined;
      const live = yield* findDomain(olds.domainId);
      // A fresh declaration cannot create a domain it names by id, so a
      // missing one, or one of another application, fails the deploy plan
      // before anything is applied. For an attempt the state records, as a
      // destroy recovers it, there is just nothing to act on.
      if (live === undefined) {
        if (recorded) return undefined;
        return yield* new DomainApi.DomainNotFound({ domainId: olds.domainId });
      }
      if (live.applicationId !== olds.applicationId) {
        if (recorded) return undefined;
        return yield* new DomainNotInApplication({
          domainId: olds.domainId,
          applicationId: olds.applicationId,
        });
      }
      // Only a candidate: reconcile claims it without a write, and destroy
      // never acts on a candidate.
      return Unowned(
        toAttributes(live, {
          applicationId: olds.applicationId,
          target: stamp,
          adopted: true,
          claimed: false,
        }),
      );
    }),

    lookup: Effect.fn(function* ({ domainId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* findDomain(domainId);
      if (live === undefined) return undefined;
      if (live.applicationId === null) return yield* new DomainNotInApplication({ domainId });
      return toAttributes(live, {
        applicationId: live.applicationId,
        target: stamp,
        adopted: false,
        claimed: false,
      });
    }),

    /**
     * Always empty: a domain has no place for an ownership marker, so an
     * account-wide scan cannot tell this provider's domains from anyone
     * else's. Account-wide scans cannot find domains.
     */
    list: () => Effect.succeed([]),

    // Domains go before the applications and Services that hold them.
    nuke: { dependsOn: ["Dokploy.Application", "Dokploy.Service"] },

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new DomainRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Domain", DomainTypeChanged);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* desiredDomain(news);
      const { applicationId } = news;
      // The ids cannot change in place. Checked against the resolved props
      // before anything is read or written.
      if (output !== undefined) {
        if (news.domainId !== undefined && news.domainId !== output.domainId) {
          return yield* new DomainIdChanged({ from: output.domainId, to: news.domainId });
        }
        // A domain never moves; the plan refused a move it could see.
        if (applicationId !== output.applicationId) {
          return yield* new DomainReplacementRefused({
            domainId: output.domainId,
            reason: "application",
          });
        }
        // A candidate found by id is claimed only while the declaration
        // still names it. The engine does not pass the adoption policy to
        // reconcile, so naming the id is all that can be checked.
        if (output.claimed !== true && output.adopted && news.domainId === undefined) {
          return yield* new DomainAdoptionWithdrawn({ domainId: output.domainId });
        }
      }
      const observed = { applicationId, target: stamp, claimed: true };
      // A certificate revision is recorded only once a write for it
      // succeeded, so a failed write is sent again on the next deploy.
      const revision =
        news.certificateRevision === undefined
          ? {}
          : { certificateRevision: news.certificateRevision };

      return yield* withRouteLock(
        stamp.origin,
        applicationId,
      )(
        Effect.gen(function* () {
          if (output === undefined) {
            if (news.domainId !== undefined) {
              return yield* refuseNamedCreate(news.domainId, applicationId);
            }
            const others = yield* DomainApi.byApplicationId(applicationId);
            const conflict = findConflict(others, desired);
            if (conflict !== undefined) {
              return yield* conflictWith(applicationId, desired, conflict);
            }
            const { application, placement } = yield* placeApplication(
              applicationId,
              undefined,
              desired.host,
            );
            // On a remote server a failed route write must be recorded for
            // the next deploy, and the server must answer before the write.
            if (placement !== undefined && !(yield* inFlight(fqn, "Dokploy.Domain", instanceId))) {
              return yield* new DomainRepairNeedsDeploy({ host: desired.host });
            }
            let expected: ReadonlyArray<DomainSiblingRoute> = [];
            if (placement !== undefined) {
              expected = yield* routeFileKeeping(application, placement, desired.host, {}, others);
              // A create whose answer is lost leaves no domain id to record
              // attributes for, so the routes it must keep are recorded with
              // the attempt before it is sent.
              yield* recordCreateIntent(fqn, "Dokploy.Domain", instanceId, {
                siblingRoutes: expected,
              });
            }
            yield* target.assertWritable;
            const created = yield* DomainApi.create({ applicationId, ...desired });
            const attributes = {
              ...toAttributes(created, { ...observed, adopted: false }),
              ...revision,
              ...routeFileOf(application, placement, created),
            };
            if (placement !== undefined) {
              // A route not confirmed yet is written again on the next deploy.
              yield* checkpointAttributes(fqn, "Dokploy.Domain", instanceId, {
                ...attributes,
                routePending: true,
                ...(expected.length === 0 ? {} : { siblingRoutes: expected }),
              });
              yield* confirmRoute(application, placement, created, expected);
            }
            return attributes;
          }

          const live = yield* findDomain(output.domainId);
          if (live === undefined) {
            const gone = new ObjectGone({
              object: "domain",
              id: output.domainId,
              replaceable: !output.adopted && news.domainId === undefined,
            });
            return yield* failGone(fqn, "Dokploy.Domain", instanceId, gone);
          }
          if (live.applicationId !== applicationId) {
            return yield* new DomainNotInApplication({ domainId: live.domainId, applicationId });
          }
          // The first reconcile of an adoption changes nothing; a retry
          // does the same, and so does any state without `claimed: true`.
          // Later deploys apply the props, because `diff` compares them with
          // what this reconcile records. A row that already has the props is
          // sent again unless state acknowledges them: Dokploy saves the
          // row before it writes the Traefik route, so a failed update can
          // leave the row changed and the route not.
          if (output.claimed !== true) {
            // Another declaration may have claimed the same domain in this
            // deploy since the plan offered it to both.
            const holder = yield* finalClaim<DomainAttributes>(
              "Dokploy.Domain",
              fqn,
              stamp,
              live.domainId,
              (attr) => attr.domainId,
            );
            if (holder !== undefined) {
              return yield* new DomainManagedElsewhere({ domainId: live.domainId, fqn: holder });
            }
            // On a remote server the claim records where the route is, on
            // a server and node it checked, so every later deploy compares
            // the live row and checks the route there.
            const { application, placement } = yield* placeApplication(
              applicationId,
              undefined,
              live.host,
            );
            return {
              ...toAttributes(live, { ...observed, adopted: output.adopted }),
              ...routeFileOf(application, placement, live),
            };
          }
          // A new certificate revision alone sends the same values again:
          // that rewrite is what makes Traefik load the new chain.
          if (
            sameTuple(live, desired) &&
            acknowledged(output, desired) &&
            output.certificateRevision === news.certificateRevision &&
            output.routePending !== true
          ) {
            return {
              ...toAttributes(live, { ...observed, adopted: output.adopted }),
              ...revision,
              ...keptRouteFile(output),
            };
          }
          const others = yield* DomainApi.byApplicationId(applicationId);
          const conflict = findConflict(others, desired, live.domainId);
          if (conflict !== undefined) {
            return yield* conflictWith(applicationId, desired, conflict);
          }
          const { application, placement } = yield* placeApplication(
            applicationId,
            output,
            desired.host,
          );
          let expected: ReadonlyArray<DomainSiblingRoute> = [];
          if (placement !== undefined) {
            // Drift repair cannot record a write whose route is not
            // confirmed, so it writes nothing.
            if (!(yield* inFlight(fqn, "Dokploy.Domain", instanceId))) {
              return yield* new DomainRepairNeedsDeploy({ host: desired.host });
            }
            expected = yield* routeFileKeeping(application, placement, desired.host, live, others);
            // State says the route is pending before the write, with the
            // routes it must keep, so a write whose route is not confirmed
            // is sent again, and checked again, on the next deploy.
            yield* checkpointAttributes(fqn, "Dokploy.Domain", instanceId, {
              ...output,
              routePending: true,
              ...routeFileOf(application, placement, live),
              ...(expected.length === 0 ? {} : { siblingRoutes: expected }),
            });
          }
          yield* target.assertWritable;
          const updated = yield* DomainApi.update({ domainId: live.domainId, ...desired });
          if (placement !== undefined) {
            yield* confirmRoute(application, placement, updated, expected);
          }
          return {
            ...toAttributes(updated, { ...observed, adopted: output.adopted }),
            ...revision,
            ...routeFileOf(application, placement, updated),
          };
        }),
      );
    }),

    delete: Effect.fn(function* ({ fqn, instanceId, output, session }) {
      yield* refuseTypeChange(fqn, "Dokploy.Domain", DomainTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      yield* releaseClaim("Dokploy.Domain", fqn, output.target, output.domainId);
      const kept = keptOnDestroy(output);
      if (kept === "unclaimed") {
        yield* session.note(`Left domain ${output.host} alone: its adoption never completed.`);
        return;
      }
      if (kept === "adopted") {
        yield* session.note(`Kept adopted domain ${output.host}.`);
        return;
      }
      yield* target.assertDeletable;
      return yield* withRouteLock(
        output.target.origin,
        output.applicationId,
      )(deleteDomain(fqn, instanceId, output));
    }),
  });

/**
 * Delete a domain state records, holding the lock for its application's
 * routes, so that a delete never reads or checks the route file while a
 * deploy in this process writes another domain of the application.
 */
const deleteDomain = Effect.fn(function* (
  fqn: string,
  instanceId: string,
  output: DomainAttributes,
) {
  // The target matched, and Dokploy looks a domain up on the whole
  // instance, so "not found" means it is gone, as when its application
  // was deleted first and took its domains with it.
  const remove = DomainApi.remove(output.domainId).pipe(
    Effect.catchTag("Dokploy.DomainNotFound", () => Effect.void),
  );
  const application = yield* ApplicationApi.serverOf(output.applicationId).pipe(
    permitted(output.applicationId, "application.one"),
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );
  const route = output.routeFile;
  if (route === undefined) {
    if (application === undefined) return yield* remove;
    if (output.panelRoute === true || application.serverId === null) {
      // The route is on the Dokploy host. Once the application runs on a
      // remote server, Dokploy would remove the routers there over SSH
      // and report no failure, so the domain is not deleted.
      yield* checkRouteIdentity(
        application,
        { serverId: null, appName: application.appName },
        output.host,
        false,
      );
      if (output.panelRoute !== true) {
        yield* checkpointAttributes(fqn, "Dokploy.Domain", instanceId, {
          ...output,
          panelRoute: true,
        });
      }
      return yield* remove;
    }
    // State that records no placement, of an application on a remote
    // server: the route is checked there as for a recorded one, on the
    // server's node now, and recorded before the delete.
    const placement = yield* serverPlacement(application.serverId, undefined);
    const others = yield* DomainApi.byApplicationId(output.applicationId);
    const key = others.find((other) => other.domainId === output.domainId)?.uniqueConfigKey;
    // No row, or no key, names no routers to show gone.
    if (key === undefined) return yield* remove;
    return yield* deleteOnServer(fqn, instanceId, output, application, placement, others, {
      serverId: placement.serverId,
      nodeId: placement.nodeId,
      appName: application.appName,
      uniqueConfigKey: key,
    });
  }
  if (application === undefined) {
    // Dokploy deleted the domain with its application, and removes the
    // file over SSH without reporting a failure, so the file is read
    // by server and path on the recorded node.
    yield* remove;
    const placement = DockerApi.onServer(route.serverId, route.nodeId) as ServerPlacement;
    const after = yield* DockerApi.bracketed(
      placement,
      SettingsApi.readTraefikFile(route.serverId, `dynamic/${route.appName}.yml`).pipe(
        Effect.catchTag("Dokploy.TraefikFileNotRead", () => Effect.succeed(null)),
        permitted(output.applicationId, "settings.readTraefikFile", true),
        // A read that failed otherwise proves nothing either way.
        Effect.catchTag("Dokploy.RequestFailed", () => Effect.undefined),
      ),
    );
    if (!withdrawn(after, route.appName, route.uniqueConfigKey)) {
      return yield* unconfirmedRemoval(
        output,
        route,
        after === undefined ? "unverified" : "routed",
      );
    }
    return;
  }
  // A domain whose application moved deletes nothing.
  yield* checkRouteIdentity(application, route, output.host, false);
  const placement = DockerApi.onServer(route.serverId, route.nodeId) as ServerPlacement;
  const others = yield* DomainApi.byApplicationId(output.applicationId);
  return yield* deleteOnServer(fqn, instanceId, output, application, placement, others, route);
});

/**
 * On a remote server Dokploy deletes the row before the routers and does
 * not report a failed write, so the routers are shown gone from the file
 * on the machine they were written on, inside the bracket.
 */
const unconfirmedRemoval = (
  output: DomainAttributes,
  route: DomainRouteFile,
  reason: DomainRouteRemovalUnconfirmed["reason"],
) =>
  new DomainRouteRemovalUnconfirmed({
    domainId: output.domainId,
    host: output.host,
    serverId: route.serverId,
    appName: route.appName,
    uniqueConfigKey: route.uniqueConfigKey,
    reason,
  });

/**
 * Delete a domain whose route is `route`, on the server `placement` names,
 * of an application that runs there: only while the route file holds the
 * routers of the other enabled domains (`others`), and recording the route
 * and those routers first, then showing its routers gone and theirs kept,
 * even when an earlier destroy already deleted the row.
 */
const deleteOnServer = Effect.fn(function* (
  fqn: string,
  instanceId: string,
  output: DomainAttributes,
  application: ApplicationApi.ApplicationServer,
  placement: ServerPlacement,
  others: ReadonlyArray<DomainApi.DomainRoute>,
  route: DomainRouteFile,
) {
  // A delete that would start from, or leave, a file without another
  // enabled domain's routers fails, and every retry checks again.
  const expected = yield* routeFileKeeping(
    application,
    placement,
    output.host,
    { domainId: output.domainId, uniqueConfigKey: route.uniqueConfigKey },
    others,
  );
  yield* checkpointAttributes(fqn, "Dokploy.Domain", instanceId, {
    ...output,
    routeFile: route,
    ...(expected.length === 0 ? {} : { siblingRoutes: expected }),
  });
  yield* DomainApi.remove(output.domainId).pipe(
    Effect.catchTag("Dokploy.DomainNotFound", () => Effect.void),
  );
  const after = yield* readRouteFile(application, placement, output.host, true).pipe(
    Effect.catchTag("Dokploy.DomainApplicationMoved", () =>
      Effect.fail(unconfirmedRemoval(output, route, "moved")),
    ),
  );
  if (after === undefined || !withdrawn(after, route.appName, route.uniqueConfigKey)) {
    return yield* unconfirmedRemoval(output, route, after === undefined ? "unverified" : "routed");
  }
  yield* requireSiblings(application, route.serverId, output.domainId, after, expected, true);
});
