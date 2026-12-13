import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Schema } from "effect";
import { mutation, onlyDokployDenials, query, whenNotFound } from "./operation.ts";

/** No redirect with this id exists. */
export class RedirectNotFound extends Data.TaggedError("Dokploy.RedirectNotFound")<{
  readonly redirectId: string;
}> {
  override get message() {
    return `Dokploy has no redirect ${this.redirectId}.`;
  }
}

/**
 * A redirect row. Fixtures: `extras/redirects.one.json`,
 * `extras/redirects.update.json`, `extras/redirects.delete.json`, and the
 * `redirects` of `extras/application.one.with-redirect.json`.
 */
export const RedirectRow = Schema.Struct({
  redirectId: Schema.String,
  applicationId: Schema.String,
  regex: Schema.String,
  replacement: Schema.String,
  permanent: Schema.Boolean,
  /** Names the Traefik middleware, `redirect-<appName>-<uniqueConfigKey>`. */
  uniqueConfigKey: Schema.Number,
});
export type RedirectRow = typeof RedirectRow.Type;

/** What a redirect does; `redirects.update` requires every part. */
export interface RedirectTuple {
  readonly regex: string;
  readonly replacement: string;
  readonly permanent: boolean;
}

// `redirects.one`, `redirects.update` and `redirects.delete` look the row
// up by id before anything else, so a missing id is a 404 "Redirect not
// found" (`extras/redirects.one.not-found.json`,
// `extras/redirects.update.not-found.json`,
// `extras/redirects.delete.not-found.json`). The lookup is not scoped to the
// organization, so the 404 means the row is gone.
const missing = (redirectId: string) =>
  whenNotFound(/^Redirect not found$/, () => new RedirectNotFound({ redirectId }));

/**
 * Add a redirect to an application. Dokploy writes its Traefik middleware
 * at once, with no deploy, and answers `true` with no id
 * (`extras/redirects.create.json`): the new row is found through
 * `application.one`. Sent once, never retried. A 401 or 403 counts as
 * Dokploy's denial, which rolls the row back, only as its JSON error of
 * this procedure ({@link onlyDokployDenials}): a proxy's page leaves the
 * create open.
 */
export const create = (input: RedirectTuple & { readonly applicationId: string }) =>
  Dokploy.redirects
    .createRedirect(input)
    .pipe(
      onlyDokployDenials("redirects.create"),
      mutation("redirects.create", Schema.Literal(true)),
    );

export const one = (redirectId: string) =>
  Dokploy.redirects
    .getRedirect({ redirectId })
    .pipe(query("redirects.one", RedirectRow, missing(redirectId)));

/** Replace a redirect's tuple; Traefik takes it at once. Answers the row. */
export const update = (input: RedirectTuple & { readonly redirectId: string }) =>
  Dokploy.redirects
    .updateRedirect(input)
    .pipe(mutation("redirects.update", RedirectRow, missing(input.redirectId)));

/** Delete a redirect and its middleware. Answers the deleted row. */
export const remove = (redirectId: string) =>
  Dokploy.redirects
    .deleteRedirect({ redirectId })
    .pipe(mutation("redirects.delete", RedirectRow, missing(redirectId)));
