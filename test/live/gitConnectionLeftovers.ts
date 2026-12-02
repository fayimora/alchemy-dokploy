import type { GitProviderRow } from "../../src/api/gitProvider.ts";
import { gitConnectionUsers, type Inventory } from "../../src/internal/References.ts";

/** A connection a live test run recorded, with the marker its name held. */
export interface RecordedConnection {
  readonly gitProviderId: string;
  readonly markerValue: string;
}

/** The id of a connection's typed row, which an application's source names. */
export const typedIdOf = (row: GitProviderRow) =>
  ({
    gitea: row.gitea?.giteaId,
    gitlab: row.gitlab?.gitlabId,
    bitbucket: row.bitbucket?.bitbucketId,
    github: row.github?.githubId,
  })[row.providerType];

/**
 * The connections a live Git connection test run removes once its stack's
 * destroy is done: each one `recorded` holds, by id, while its name still
 * holds the marker recorded and no application or Compose service in
 * `inventory` uses it, as a destroy would check. Another run's
 * connections, a row named by a create token and one in use stay.
 */
export const leftoverConnections = (
  rows: ReadonlyArray<GitProviderRow>,
  recorded: ReadonlyArray<RecordedConnection>,
  inventory: Inventory,
): ReadonlyArray<GitProviderRow> =>
  rows.filter((row) => {
    const typedId = typedIdOf(row);
    return (
      recorded.some(
        (item) => item.gitProviderId === row.gitProviderId && item.markerValue === row.name,
      ) &&
      typedId !== undefined &&
      gitConnectionUsers(inventory, row.providerType, typedId).length === 0
    );
  });
