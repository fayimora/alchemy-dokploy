/**
 * The `Dokploy.Service` declaration. A Service program imports this module,
 * and so does its deployed bundle, so it holds no provider, SDK, auth or
 * bundler code: the provider lives in `ServiceProvider.ts`.
 */
import type { InputProps } from "alchemy/Input";
import type { Named, Tag } from "alchemy/Named";
import { isOutput } from "alchemy/Output";
// Declares the global `__ALCHEMY_RUNTIME__`, which bundling folds to true.
import type {} from "alchemy/Phase";
import {
  Platform,
  type Main,
  type MakeShape,
  type PlatformIdentity,
  type PlatformProps,
  type PlatformServices,
} from "alchemy/Platform";
import type { Provider } from "alchemy/Provider";
import { getRefMetadata, isRef, type Ref } from "alchemy/Ref";
import { isResourceOfType, type Resource } from "alchemy/Resource";
import type { Rpc } from "alchemy/Rpc";
import type { HostRuntimeContext, ServerHost } from "alchemy/Runtime/Process";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import type * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { Environment } from "./Environment.ts";
import type { EnvMap } from "./internal/Env.ts";
import { createServiceRuntimeContext, envKeyRefusal } from "./internal/ServiceHost.ts";
import type { Providers } from "./Providers.ts";

export interface ServiceProps extends PlatformProps {
  /**
   * The environment the Service's application lives in: an id, an
   * `Environment` declared in the same stack, or a reference to one by its
   * logical id. It never changes once the application exists.
   */
  environmentId: string | Environment | Ref<Environment>;
  /** The program's module, as `import.meta.url` or a local path. */
  main: string;
  /** The port the program listens on inside the network, 1024 to 65535. @default 3000 */
  port?: number;
  /** Env for the program. Wrap secrets in `Redacted`. */
  env?: Record<string, string | Redacted.Redacted<string>>;
  /**
   * Change this to upload the code again when nothing else changed, as
   * after a dashboard upload replaced it. Recorded only on success.
   */
  reuploadRevision?: string;
}

export interface ServiceAttributes {
  readonly applicationId: string;
  /** The generated Docker service and image name. */
  readonly appName: string;
  readonly environmentId: string;
  readonly port: number;
  /** The SHA-256 the running image's bundle label carries. */
  readonly bundleHash: string;
  /** Recorded evidence of the last rollout; it changes on every rollout. */
  readonly imageId: string;
  readonly serviceId: string;
  readonly observedDeploymentId: string;
}

export type Service = Resource<
  "Dokploy.Service",
  ServiceProps,
  ServiceAttributes,
  never,
  Providers
>;

/** What a Service implementation returns: one `fetch` handler. */
export interface ServiceShape {
  readonly fetch: NonNullable<Exclude<Main<ServerHost>, void>["fetch"]>;
}

/** The env of a Service as the provider receives it. */
export interface ServiceInputs {
  readonly environmentId: string;
  readonly main: string;
  readonly port?: number;
  /** The env prop, kept apart from what config reads capture. */
  readonly userEnv?: EnvMap;
  /** What config reads in the implementation captured. */
  readonly env?: EnvMap;
  readonly reuploadRevision?: string;
}

const FIELDS = new Set(["environmentId", "main", "port", "env", "reuploadRevision"]);

/** A Service declaration the provider cannot take, found before anything is planned. */
export class ServiceInvalidProps extends Data.TaggedError("Dokploy.ServiceInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The Service prop ${this.field} ${this.reason}.`;
  }
}

/** A Service declared in another form than the class with an inline implementation. */
export class ServiceDeclarationUnsupported extends Data.TaggedError(
  "Dokploy.ServiceDeclarationUnsupported",
)<{ readonly reason: string }> {
  override get message() {
    return `Declare a Service as \`class Api extends Dokploy.Service<Api>()("Api", props, Effect.gen(...)) {}\`: ${this.reason}.`;
  }
}

const invalid = (field: string, reason: string) =>
  Effect.fail(new ServiceInvalidProps({ field, reason }));

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * The environment id a declaration names: an Environment resource becomes
 * its `environmentId`, and so does a reference to one declared earlier in
 * this stack. Anything else is kept for the provider to check.
 */
const environmentIdOf = Effect.fn(function* (value: unknown) {
  // An output of another resource answers to every key, a ref's included.
  if (isOutput(value)) return value;
  if (isRef(value)) {
    const ref = getRefMetadata(value);
    const stack = yield* Stack;
    const stage = yield* Stage;
    if (
      (ref.stack !== undefined && ref.stack !== stack.name) ||
      (ref.stage !== undefined && ref.stage !== stage)
    ) {
      return yield* invalid(
        "environmentId",
        "references an environment of another stack or stage; pass its id instead",
      );
    }
    const declared = stack.resources[ref.id];
    if (declared === undefined || !isResourceOfType(declared, "Dokploy.Environment")) {
      return yield* invalid(
        "environmentId",
        `references ${ref.id}, which is not an Environment declared earlier in this stack`,
      );
    }
    return (declared as unknown as Environment).environmentId;
  }
  if (isResourceOfType(value, "Dokploy.Environment")) {
    return (value as Environment).environmentId;
  }
  if (typeof value === "object" && value !== null && "Type" in value) {
    return yield* invalid("environmentId", "is a resource that is not an Environment");
  }
  return value;
});

/**
 * Check what is known of the props and keep the env prop apart from the
 * env config reads capture. Runs during the plan only: the deployed
 * process gets its env from Dokploy.
 */
const transformProps = (_id: string, props: Record<string, unknown>) =>
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return props;
    for (const key of Object.keys(props)) {
      if (!FIELDS.has(key)) return yield* invalid(key, "is not a Service prop");
    }
    const { env, ...rest } = props;
    if (env !== undefined && !isPlainObject(env)) {
      return yield* invalid("env", "must be an object of names to values");
    }
    for (const key of Object.keys(env ?? {})) {
      const refusal = envKeyRefusal(key);
      if (refusal !== undefined) {
        return yield* invalid(
          `env.${key}`,
          refusal === "name"
            ? "is not a variable name: a letter or _, then letters, digits or _"
            : "is reserved for the Service host, the deployer or the process loader",
        );
      }
    }
    return {
      ...rest,
      environmentId: yield* environmentIdOf(props.environmentId),
      ...(env === undefined ? {} : { userEnv: env }),
      env: {},
    };
  });

const ServicePlatform = Platform<Service>("Dokploy.Service", {
  createRuntimeContext: createServiceRuntimeContext("Dokploy.Service"),
  transformProps,
});

/** The platform under {@link Service}, for the provider. */
export const ServiceResource = ServicePlatform as unknown as Platform<
  Service,
  ServerHost,
  Main<ServerHost>,
  HostRuntimeContext
>;

export interface ServiceDeclaration extends Effect.Effect<
  Service & HostRuntimeContext,
  never,
  Service
> {
  readonly Type: "Dokploy.Service";
  readonly Provider: Provider<Service>;
  <Self>(): <
    const Id extends string,
    Shape extends ServiceShape,
    InitReq extends ServerHost | PlatformServices = never,
  >(
    id: Id,
    props: InputProps<ServiceProps>,
    impl: Effect.Effect<Shape, Config.ConfigError, InitReq>,
  ) => Effect.Effect<
    Service & Rpc<Self>,
    never,
    Providers | Exclude<InitReq, ServerHost | PlatformServices>
  > &
    Named<Id> &
    PlatformIdentity<Id> & {
      new (_: never): MakeShape<Shape, {}> & Named<Id> & Tag<"Dokploy.Service">;
    };
}

const unsupported = (reason: string) => {
  throw new ServiceDeclarationUnsupported({ reason });
};

/**
 * An Effect HTTP program that Dokploy builds and runs as one application.
 * The deploy bundles `main` with its imports into one Node file, uploads it
 * with a generated Dockerfile, and proves the new containers run that
 * bundle and pass their health check.
 *
 * @example
 * ```ts
 * export default class Api extends Dokploy.Service<Api>()(
 *   "Api",
 *   { environmentId: environment, main: import.meta.url, port: 3000 },
 *   Effect.gen(function* () {
 *     return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
 *   }),
 * ) {}
 * ```
 */
export const Service: ServiceDeclaration = new Proxy(ServicePlatform, {
  apply: (target, self, args: Array<unknown>) => {
    if (args.length > 0) unsupported("call Dokploy.Service<Self>() with no arguments first");
    const declare = Reflect.apply(target, self, []) as (...given: Array<unknown>) => unknown;
    return (...given: Array<unknown>) => {
      const [id, props, impl] = given;
      if (given.length !== 3 || typeof id !== "string" || id === "") {
        unsupported("give a logical id, the props and an inline implementation");
      }
      if (!isPlainObject(props)) unsupported("give the props as an object, not an Effect");
      if (!Effect.isEffect(impl)) unsupported("give the implementation as an Effect");
      return declare(id, props, impl);
    };
  },
}) as unknown as ServiceDeclaration;
