import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Project, ProjectAttributes } from "../src/Project.ts";
import { instance, notFound, provide, providerOf, stamp } from "./providerHarness.ts";

const output: ProjectAttributes = {
  projectId: "p1",
  name: "app",
  description: null,
  defaultEnvironmentId: "e0",
  defaultEnvironmentDescription: null,
  markerTagId: "m1",
  target: stamp,
  adopted: false,
  claimed: true,
};

/** The row a refused destroy of `output` leaves. */
const deleting = {
  status: "deleting",
  fqn: "Res",
  logicalId: "Res",
  instanceId: "instance",
  namespace: undefined,
  resourceType: "Dokploy.Project",
  props: {},
  attr: output,
  providerVersion: 0,
  bindings: [],
  downstream: [],
};

describe("Project diff", () => {
  it.effect("plans no update for a name Dokploy stored without the spaces around it", () =>
    Effect.gen(function* () {
      const fake = instance({
        "project.one": {
          status: 200,
          body: {
            projectId: "p1",
            name: "app",
            description: null,
            organizationId: "org-1",
            env: "",
            environments: [],
            projectTags: [],
          },
        },
      });
      const plan = (name: string) =>
        Effect.flatMap(providerOf<Project>("Dokploy.Project"), (provider) =>
          provider.diff!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: {},
            news: { name },
            output,
            oldBindings: [],
            newBindings: [],
          }),
        ).pipe(provide(fake));
      expect(yield* plan(" app ")).toBeUndefined();
      expect(yield* plan("other")).toEqual({ action: "update" });
    }),
  );
});

describe("Project reconcile", () => {
  it.effect("makes no new project for a resumed destroy whose project is gone", () =>
    Effect.gen(function* () {
      const fake = instance({ "project.one": notFound("project.one", "Project not found") });
      // The engine resumes the refused destroy as a create, with no olds.
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<Project>("Dokploy.Project"), (provider) =>
          provider.reconcile({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            news: {},
            olds: undefined,
            output,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake, { Res: deleting })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DestroyUnfinished",
        object: "project",
        id: "p1",
      });
      expect(error.message).toContain("Finish the destroy first");
      expect(fake.calls["project.create"]).toBeUndefined();
    }),
  );
});
