import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ProjectTag, ProjectTagAttributes } from "../src/ProjectTag.ts";
import { fixtureReply } from "./fakeDokploy.ts";
import { instance, provide, providerOf, stamp } from "./providerHarness.ts";

const output: ProjectTagAttributes = {
  projectId: "p1",
  tagId: "t1",
  target: stamp,
  adopted: false,
  claimed: true,
};

/** The row a refused destroy of `output` leaves. */
const deleting = {
  status: "deleting",
  fqn: "Link",
  logicalId: "Link",
  instanceId: "instance",
  namespace: undefined,
  resourceType: "Dokploy.ProjectTag",
  props: { projectId: "p1", tagId: "t1" },
  attr: output,
  providerVersion: 0,
  bindings: [],
  downstream: [],
};

describe("ProjectTag reconcile", () => {
  it.effect("refuses another pair when resuming a refused destroy, before any write", () =>
    Effect.gen(function* () {
      const fake = instance({
        "tag.one": { status: 200, body: { tagId: "t2", name: "team", color: null } },
        "project.one": {
          status: 200,
          body: {
            projectId: "p1",
            name: "app",
            description: null,
            organizationId: "org-1",
            env: "",
            projectTags: [{ tagId: "t1", tag: { name: "old" } }],
            environments: [],
          },
        },
        "tag.assignToProject": fixtureReply("tag.assignToProject"),
      });
      // The engine resumes the refused destroy as a create, with the
      // recorded link as output and no olds.
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<ProjectTag>("Dokploy.ProjectTag"), (provider) =>
          provider.reconcile({
            id: "Link",
            fqn: "Link",
            instanceId: "instance",
            news: { projectId: "p1", tagId: "t2" },
            olds: undefined,
            output,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake, { Link: deleting })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ProjectTagPairChanged",
        recorded: "p1/t1",
        declared: "p1/t2",
        destroyUnfinished: true,
      });
      expect(error.message).toContain("destroy did not finish");
      expect(fake.calls["tag.assignToProject"]).toBeUndefined();
    }),
  );
});
