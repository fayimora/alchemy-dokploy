import { Unowned } from "alchemy/AdoptPolicy";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as TagApi from "./api/tag.ts";
import { adoptedDeletion } from "./internal/Adoption.ts";
import { Existence } from "./internal/Existence.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

export interface TagProps {
  /**
   * Tag name, unique in the organization. Changing it renames the tag in
   * place. Defaults to a name generated from the stack, logical id and stage.
   */
  name?: string;
  /** Display color, for example `#336699`. Left as it is in Dokploy when omitted. */
  color?: string;
  /**
   * Delete the tag on destroy even though it was adopted. An adopted tag is
   * kept by default, because it existed before this stack took it over.
   * `RemovalPolicy.destroy()` cannot express this: the delete hook does not
   * see the removal policy, and `"destroy"` is also the default.
   */
  deleteAdopted?: boolean;
}

export interface TagAttributes {
  tagId: string;
  name: string;
  color: string | null;
  /** The Dokploy instance and organization the tag lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing tag rather than creating it. */
  adopted: boolean;
  /**
   * Whether the claim is complete. An existing tag found for adoption is
   * only a candidate until its first deploy succeeds, and destroy never
   * deletes a candidate.
   */
  claimed: boolean;
}

/** Find a tag this stack does not manage, by id or by its unique name. */
export type TagLookup = { readonly tagId: string } | { readonly name: string };

export type Tag = Resource<"Dokploy.Tag", TagProps, TagAttributes, never, Providers, TagLookup>;

/**
 * A Dokploy tag: a name, unique in the organization, and a color. Projects
 * carry tags for grouping in the dashboard.
 *
 * A tag with no prior state is found by name. That match is not proof of
 * ownership, so deploying over an existing tag fails unless the declaration
 * is wrapped in `adopt(true)`. An adopted tag is kept on destroy unless
 * `deleteAdopted` is set.
 *
 * A tag removed outside the stack is replaced with a new one on the next
 * deploy, so whatever uses its id is replanned.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const team = yield* Dokploy.Tag("Team", { name: "team-platform", color: "#336699" });
 *
 * // Take over a tag created in the dashboard.
 * const legacy = yield* Dokploy.Tag("Legacy", { name: "legacy" }).pipe(adopt(true));
 *
 * // Read a tag without managing it.
 * const shared = Dokploy.Tag.lookup({ name: "shared" });
 * ```
 */
export const Tag = Resource<Tag>("Dokploy.Tag");

const toAttributes = (
  row: TagApi.TagRow,
  observed: { readonly target: TargetStamp; readonly adopted: boolean; readonly claimed: boolean },
): TagAttributes => ({
  tagId: row.tagId,
  name: row.name,
  color: row.color,
  target: observed.target,
  adopted: observed.adopted,
  claimed: observed.claimed,
});

const findById = (tagId: string) =>
  TagApi.one(tagId).pipe(Effect.catchTag("Dokploy.TagNotFound", () => Effect.undefined));

const findByName = (name: string) =>
  TagApi.all().pipe(Effect.map((rows) => rows.find((row) => row.name === name)));

/** Whether the tag exists, with a reported absence confirmed by `tag.all`. */
const tagExists = (tagId: string) =>
  confirmedExists(
    "tag",
    tagId,
    Effect.map(findById(tagId), (live) => live !== undefined),
    Effect.map(TagApi.all(), (rows) => rows.some((row) => row.tagId === tagId)),
  );

export const TagProvider = () =>
  Provider.succeed(Tag, {
    stables: ["tagId", "target"],

    diff: Effect.fn(function* ({ output }) {
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      // The tag id is stable, so a tag that is gone is replaced, not
      // recreated by an update: everything that uses the old id replans.
      // Every diff in this run gets the same answer.
      const exists = yield* (yield* Existence).observe(
        { object: "tag", target: output.target, id: output.tagId },
        tagExists(output.tagId),
      );
      if (!exists) return { action: "replace" as const };
      return undefined;
    }),

    read: Effect.fn(function* ({ id, instanceId, olds, output, previous }) {
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findById(output.tagId);
        return live === undefined ? undefined : toAttributes(live, output);
      }
      const explicitName = olds?.name;
      const name = explicitName ?? (yield* createPhysicalName({ id, instanceId }));
      const live = yield* findByName(name);
      if (live === undefined) return undefined;
      // A generated name ends in this resource's instance id, so a match is
      // the tag an interrupted create of this resource made. A name the user
      // chose can belong to anyone.
      return explicitName === undefined
        ? toAttributes(live, { target: stamp, adopted: false, claimed: true })
        : Unowned(toAttributes(live, { target: stamp, adopted: true, claimed: false }));
    }),

    lookup: Effect.fn(function* (key) {
      const stamp = yield* (yield* Target).bind();
      const live = "tagId" in key ? yield* findById(key.tagId) : yield* findByName(key.name);
      return live === undefined
        ? undefined
        : toAttributes(live, { target: stamp, adopted: false, claimed: false });
    }),

    /**
     * Always empty: a tag has nowhere to record which stack owns it, so an
     * account-wide scan cannot tell this provider's tags from anyone else's.
     */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const props: TagProps = news ?? {};
      const name = props.name ?? output?.name ?? (yield* createPhysicalName({ id, instanceId }));

      if (output === undefined) {
        yield* target.assertWritable;
        const created = yield* TagApi.create({ name, color: props.color });
        return toAttributes(created, { target: stamp, adopted: false, claimed: true });
      }

      const live = yield* findById(output.tagId);
      if (live === undefined) {
        return yield* new ObjectGone({ object: "tag", id: output.tagId, replaceable: true });
      }
      const observed = { target: stamp, adopted: output.adopted, claimed: true };
      const rename = live.name !== name;
      const recolor = props.color !== undefined && live.color !== props.color;
      if (!rename && !recolor) return toAttributes(live, observed);
      yield* target.assertWritable;
      const updated = yield* TagApi.update({ tagId: live.tagId, name, color: props.color });
      return toAttributes(updated, observed);
    }),

    delete: Effect.fn(function* ({ olds, output, session }) {
      const target = yield* Target;
      yield* target.bind(output.target);
      const deletion = adoptedDeletion(output, olds);
      if (deletion === "unclaimed") {
        yield* session.note(`Left tag ${output.name} alone: its adoption never completed.`);
        return;
      }
      if (deletion === "keep") {
        yield* session.note(`Kept adopted tag ${output.name}. Set deleteAdopted to delete it.`);
        return;
      }
      yield* target.assertDeletable;
      yield* TagApi.remove(output.tagId).pipe(
        // `tag.remove` gives the same 404 for "missing" and "not allowed", so
        // only a read that also finds nothing counts as already deleted.
        Effect.catchTag("Dokploy.NotFoundOrNotPermitted", (error) =>
          Effect.flatMap(findById(output.tagId), (live) =>
            live === undefined ? Effect.void : Effect.fail(error),
          ),
        ),
      );
    }),
  });
