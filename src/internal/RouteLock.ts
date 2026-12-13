import { Effect, Semaphore } from "effect";

const locks = new Map<string, Semaphore.Semaphore>();

/**
 * Run `self` holding the in-process lock for one application's Traefik
 * route file on one Dokploy instance. Dokploy rewrites that whole file for
 * a domain write and for a redirect or BasicAuth write alike, and builds a
 * domain's routers from the redirects and users it read before, so two
 * such writes at once could each drop the other's change. Every
 * `Dokploy.Domain`, `Dokploy.Redirect` and `Dokploy.BasicAuth` write
 * holds it until Dokploy answers. Deploys in other processes are not
 * locked out.
 */
export const withApplicationRoutes =
  (origin: string, applicationId: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const key = JSON.stringify([origin, applicationId]);
      let lock = locks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(key, lock);
      }
      return lock.withPermits(1)(self);
    });
