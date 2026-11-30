import { Unowned } from "alchemy/AdoptPolicy";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect } from "effect";
import * as TagApi from "./api/tag.ts";
import { keptOnDestroy } from "./internal/Adoption.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import { duringReplacement, refuseTypeChange, typeChangedMessage } from "./internal/StateRow.ts";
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
 * is wrapped in `adopt(true)`. An adopted tag is never deleted: it existed
 * before this stack took it over. Until its first deploy succeeds, an
 * adopted tag is only claimed while the declaration still names it;
 * otherwise the deploy fails with {@link TagAdoptionWithdrawn} and leaves
 * the tag alone, as it does with {@link TagChangedDuringAdoption} for a tag
 * renamed in Dokploy meanwhile.
 *
 * A tag removed outside the stack is replaced with a new one on the next
 * deploy, so whatever uses its id is replanned. An adopted tag is never
 * replaced: the deploy fails with {@link TagReplacementRefused} instead. A
 * replacement never takes over an existing tag by its name. The logical id
 * cannot be renamed with `renamedFrom`: the plan fails with
 * {@link TagRenameUnsupported} and nothing changes.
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

/** The state at this logical id records another resource type. Nothing was changed. */
export class TagTypeChanged extends Data.TaggedError("Dokploy.TagTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("tag", this.fqn, this.recordedType);
  }
}

/**
 * The declaration claims former logical ids with `renamedFrom`, and a
 * Dokploy tag cannot move to another logical id. Refused before the
 * engine moves any state, so nothing was changed.
 */
export class TagRenameUnsupported extends Data.TaggedError("Dokploy.TagRenameUnsupported")<{
  readonly fqn: string;
  /** The former fqns `renamedFrom` claims. */
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("tag", this.fqn, this.formerFqns);
  }
}

/**
 * An adoption by name never completed, and the declaration no longer names
 * the tag, so the candidate was left unclaimed and unchanged.
 */
export class TagAdoptionWithdrawn extends Data.TaggedError("Dokploy.TagAdoptionWithdrawn")<{
  readonly tagId: string;
  /** The name the candidate was found by. */
  readonly tagName: string;
}> {
  override get message() {
    return `Adopting Dokploy tag ${this.tagName} (${this.tagId}) never completed, and the declaration no longer names it, so it was not claimed or changed. To finish the adoption, set name to ${this.tagName} again with adopt(true). Otherwise remove the resource from the stack and deploy, which leaves the tag alone, then declare it again.`;
  }
}

/**
 * An adoption by name never completed, and the tag has been renamed in
 * Dokploy since it was found, so it was left unclaimed and unchanged.
 */
export class TagChangedDuringAdoption extends Data.TaggedError("Dokploy.TagChangedDuringAdoption")<{
  readonly tagId: string;
  /** The name the candidate was found by. */
  readonly tagName: string;
  /** The name the tag has now. */
  readonly liveName: string;
}> {
  override get message() {
    return `Adopting Dokploy tag ${this.tagName} (${this.tagId}) never completed, and the tag is now named ${this.liveName}, so it was not claimed or changed. Remove the resource from the stack and deploy, which leaves the tag alone, then declare the name you mean to adopt with adopt(true).`;
  }
}

/**
 * The tag was adopted, so it never takes part in a replacement, and it no
 * longer exists. Nothing was changed.
 */
export class TagReplacementRefused extends Data.TaggedError("Dokploy.TagReplacementRefused")<{
  readonly tagId: string;
}> {
  override get message() {
    return `Dokploy tag ${this.tagId}, which this resource adopted, no longer exists, and an adopted tag is never replaced, so nothing was changed. Make the change by hand in Dokploy: create the tag there and adopt it under a new logical id, or remove the declaration.`;
  }
}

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
const tagExists = (target: TargetStamp, tagId: string) =>
  confirmedExists(
    "tag",
    target,
    tagId,
    Effect.map(findById(tagId), (live) => live !== undefined),
    Effect.map(TagApi.all(), (rows) => rows.some((row) => row.tagId === tagId)),
  );

export const TagProvider = () =>
  Provider.succeed(Tag, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["tagId"],

    diff: Effect.fn(function* ({ fqn, output }) {
      yield* refuseRename(fqn, (formerFqns) => new TagRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Tag", TagTypeChanged);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      // The tag id is stable, so a tag that is gone is replaced, not
      // recreated by an update: everything that uses the old id replans. An
      // adopted one is not this stack's to replace. Every diff in this
      // deploy plan gets the same answer.
      if (!(yield* tagExists(output.target, output.tagId))) {
        if (output.adopted) return yield* new TagReplacementRefused({ tagId: output.tagId });
        return { action: "replace" as const };
      }
      return undefined;
    }),

    read: Effect.fn(function* ({ id, fqn, instanceId, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new TagRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Tag", TagTypeChanged);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findById(output.tagId);
        return live === undefined ? undefined : toAttributes(live, output);
      }
      const explicitName = olds?.name;
      // A replacement never takes over a tag that already has the name; its
      // create then fails on the name instead.
      if (explicitName !== undefined && (yield* duringReplacement(fqn, "Dokploy.Tag", previous))) {
        return undefined;
      }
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

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new TagRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Tag", TagTypeChanged);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const props: TagProps = news ?? {};
      const name = props.name ?? output?.name ?? (yield* createPhysicalName({ id, instanceId }));

      if (output === undefined) {
        yield* target.assertWritable;
        const created = yield* TagApi.create({ name, color: props.color });
        return toAttributes(created, { target: stamp, adopted: false, claimed: true });
      }

      // A candidate found by name is claimed, and changed, only while the
      // declaration still names it.
      if (output.claimed !== true && props.name !== output.name) {
        return yield* new TagAdoptionWithdrawn({ tagId: output.tagId, tagName: output.name });
      }
      const live = yield* findById(output.tagId);
      if (live === undefined) {
        return yield* new ObjectGone({
          object: "tag",
          id: output.tagId,
          replaceable: !output.adopted,
        });
      }
      // A candidate renamed in Dokploy since it was found is no longer the
      // tag the declaration names either.
      if (output.claimed !== true && live.name !== output.name) {
        return yield* new TagChangedDuringAdoption({
          tagId: output.tagId,
          tagName: output.name,
          liveName: live.name,
        });
      }
      const observed = { target: stamp, adopted: output.adopted, claimed: true };
      const rename = live.name !== name;
      const recolor = props.color !== undefined && live.color !== props.color;
      if (!rename && !recolor) return toAttributes(live, observed);
      yield* target.assertWritable;
      const updated = yield* TagApi.update({ tagId: live.tagId, name, color: props.color });
      return toAttributes(updated, observed);
    }),

    delete: Effect.fn(function* ({ fqn, output, session }) {
      yield* refuseTypeChange(fqn, "Dokploy.Tag", TagTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const kept = keptOnDestroy(output);
      if (kept === "unclaimed") {
        yield* session.note(`Left tag ${output.name} alone: its adoption never completed.`);
        return;
      }
      if (kept === "adopted") {
        yield* session.note(`Kept adopted tag ${output.name}.`);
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
