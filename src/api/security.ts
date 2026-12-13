import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Redacted, Schema } from "effect";
import { Ignored, mutation, onlyDokployDenials, query, whenNotFound } from "./operation.ts";

// Dokploy stores a BasicAuth password as sent and returns it in plain text
// from `security.one`, `application.one` and `security.delete`
// (`extras/security.one.json`, `extras/application.one.with-security.json`,
// `extras/security.delete.json`). Reads decode it straight into
// `Redacted`; writes whose answer holds it decode to nothing.

/** No BasicAuth row with this id exists. */
export class SecurityNotFound extends Data.TaggedError("Dokploy.SecurityNotFound")<{
  readonly securityId: string;
}> {
  override get message() {
    return `Dokploy has no BasicAuth entry ${this.securityId}.`;
  }
}

/** A BasicAuth row, with its password in `Redacted`. Fixture: `extras/security.one.json`. */
export const SecurityRow = Schema.Struct({
  securityId: Schema.String,
  applicationId: Schema.String,
  username: Schema.String,
  password: Schema.RedactedFromValue(Schema.String),
});
export type SecurityRow = typeof SecurityRow.Type;

export interface Credentials {
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
}

// `security.one`, `security.update` and `security.delete` look the row up
// by id first, so a missing id is a 404 "Security not found"
// (`extras/security.*.not-found.json`). The lookup is not scoped to the
// organization, so the 404 means the row is gone.
const missing = (securityId: string) =>
  whenNotFound(/^Security not found$/, () => new SecurityNotFound({ securityId }));

/**
 * Add a BasicAuth user to an application's `auth-<appName>` middleware.
 * Dokploy answers `true` with no id (`extras/security.create.json`): the
 * new row is found through `application.one`. Sent once, never retried. A
 * username the application already has fails on Dokploy's unique key, with a
 * message that may quote the password; only the error tag is kept. A 401
 * or 403 counts as Dokploy's denial, which rolls the row back, only as its
 * JSON error of this procedure ({@link onlyDokployDenials}): a proxy's page
 * leaves the create open.
 */
export const create = (input: Credentials & { readonly applicationId: string }) =>
  Dokploy.security
    .createSecurity({ ...input, password: Redacted.value(input.password) })
    .pipe(onlyDokployDenials("security.create"), mutation("security.create", Schema.Literal(true)));

export const one = (securityId: string) =>
  Dokploy.security
    .getSecurity({ securityId })
    .pipe(query("security.one", SecurityRow, missing(securityId)));

/**
 * Replace a row's username and password. Dokploy removes the old username
 * from the middleware, then adds the new one, and answers with an empty
 * body (`extras/security.update.json`). A 401 or 403 counts as Dokploy's
 * denial, which ends the update, only as its JSON error of this procedure
 * ({@link onlyDokployDenials}): a proxy's page leaves a rename open.
 */
export const update = (input: Credentials & { readonly securityId: string }) =>
  Dokploy.security
    .updateSecurity({ ...input, password: Redacted.value(input.password) })
    .pipe(
      onlyDokployDenials("security.update"),
      mutation("security.update", Ignored, missing(input.securityId)),
    );

/**
 * Delete a row and remove its username from the middleware. Dokploy
 * answers the deleted row, password included, so the answer is not read.
 */
export const remove = (securityId: string) =>
  Dokploy.security
    .deleteSecurity({ securityId })
    .pipe(mutation("security.delete", Ignored, missing(securityId)));
