import { credentials } from "@distilled.cloud/dokploy/Credentials";
import { Context, Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { Engine } from "../src/api/database.ts";
import type { FakeDatabase } from "./fakeDatabase.ts";
import type { FakeService } from "./fakeService.ts";

// One fake Dokploy out of a fake for Services and fakes for databases: each
// request goes to the fake that keeps its object, and the project tree
// lists the objects of all of them.

const clientOf = (layer: Layer.Layer<any>) =>
  Effect.runSync(
    Effect.scoped(
      Effect.map(Layer.build(layer), (built) => Context.get(built, HttpClient.HttpClient)),
    ),
  );

const merge = (a: unknown, b: unknown): unknown => {
  if (Array.isArray(a) && Array.isArray(b)) {
    const keyed = a.every((item) => typeof item === "object" && item !== null);
    if (!keyed) return [...a, ...b];
    const idOf = (item: any) => item.projectId ?? item.environmentId ?? item.ID;
    if (a.some((item) => idOf(item) === undefined)) return [...a, ...b];
    const out = a.map((item) => {
      const twin = b.find((other) => idOf(other) === idOf(item));
      return twin === undefined ? item : merge(item, twin);
    });
    return [...out, ...b.filter((other) => !a.some((item) => idOf(item) === idOf(other)))];
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const out: Record<string, unknown> = { ...(a as object) };
    for (const [key, value] of Object.entries(b)) {
      out[key] = key in out ? merge(out[key], value) : value;
    }
    return out;
  }
  return b ?? a;
};

/** The Service fake and one fake per engine, behind one client. */
export const combinedDokploy = (
  service: FakeService,
  databases: Partial<Record<Engine, FakeDatabase>>,
) => {
  const serviceClient = clientOf(service.layer);
  const engines = Object.entries(databases) as Array<[Engine, FakeDatabase]>;
  const clients = new Map(engines.map(([engine, fake]) => [engine, clientOf(fake.layer)]));

  /**
   * The database fake whose Swarm service has `name` as its name, id, the
   * short id a service listing shows, or a task id.
   */
  const owner = (name: string) =>
    engines.find(([, fake]) =>
      [...fake.services.values()].some(
        (item) =>
          item.inspect.Spec.Name === name ||
          item.inspect.ID === name ||
          (name.length >= 12 && item.inspect.ID.startsWith(name)) ||
          item.tasks.some((task) => task.taskId === name),
      ),
    )?.[0];

  const log: Array<{ readonly procedure: string; readonly body: any }> = [];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const procedure = url.pathname.replace(/^\/api\//, "");
      const raw =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      log.push({ procedure, body: raw === "" ? undefined : JSON.parse(raw) });
      const router = procedure.split(".")[0]!;
      if (clients.has(router as Engine))
        return yield* clients.get(router as Engine)!.execute(request);
      if (
        procedure === "volumeBackups.list" ||
        procedure === "schedule.list" ||
        procedure === "swarm.getNodes" ||
        url.searchParams.get("containerId") === "dokploy-network"
      ) {
        return yield* [...clients.values()][0]!.execute(request);
      }
      if (router === "docker") {
        const name = url.searchParams.get("appName") ?? url.searchParams.get("containerId") ?? "";
        const engine = owner(name);
        return yield* (engine === undefined ? serviceClient : clients.get(engine)!).execute(
          request,
        );
      }
      // Every database fake keeps the volumes of its own services.
      const listers = procedure === "dockerVolume.getVolumes" ? [] : [serviceClient];
      if (
        ["project.one", "project.all", "swarm.getNodeApps", "dockerVolume.getVolumes"].includes(
          procedure,
        )
      ) {
        const answers = yield* Effect.forEach([...listers, ...clients.values()], (each) =>
          Effect.flatMap(each.execute(request), (response) => response.json),
        );
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify((answers as Array<unknown>).reduce(merge)), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return yield* serviceClient.execute(request);
    }).pipe(Effect.orDie),
  );

  /** Every request sent to any of the fakes, in order, with its JSON body. */
  const sent = () => [...log];

  return {
    layer: Layer.mergeAll(
      Layer.succeed(HttpClient.HttpClient, client),
      credentials({ url: "https://dokploy.test", apiKey: Redacted.make("fake-key") }),
    ),
    sent,
    reset: () => void (log.length = 0),
  };
};
