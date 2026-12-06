import { getCurrentAdapter } from "@better-auth/core/context";
import type { AuthContext } from "better-auth";
import type { ResolvedActivityOptions } from "./options";
import { type ActivityStore, createActivityStore } from "./store";

const PREFIX = "[@byo-oss/activity]";

/** The plugin id. */
export const PLUGIN_ID = "activity";

/**
 * Per-plugin-instance state, created once per `activity()` call and reached
 * from anywhere (a route, a hook, `./testing`) through `instanceOf`.
 */
export interface ActivityInstance {
  options: ResolvedActivityOptions;
  /** Set by `init`. */
  context: AuthContext | null;
  /** Swappable by `./testing`. */
  store: ActivityStore;
  /** Set by `failActivityStore`: before-snapshots throw through it. */
  snapshotFault: (() => never) | null;
  /** The deferred writes in flight; `flushActivity` awaits them. */
  pending: Set<Promise<unknown>>;
  /**
   * Adds `p` to `pending` and removes it when it settles. Never rejects:
   * a failure is logged and the result is `undefined`.
   */
  track<T>(p: Promise<T>): Promise<T | undefined>;
}

/**
 * The key the plugin object carries its instance under. A registry symbol,
 * so it is the same value in the ESM and CJS bundles and in the `./testing`
 * chunk.
 */
export const ACTIVITY_INSTANCE = Symbol.for("@byo-oss/activity.instance");

/** The logger shape activity uses. better-auth's `context.logger` fits. */
export type ActivityLogger = {
  debug: (message: string, ...args: unknown[]) => void;
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
};

const consoleLogger: ActivityLogger = {
  debug: (message, ...args) => console.debug(message, ...args),
  info: (message, ...args) => console.info(message, ...args),
  warn: (message, ...args) => console.warn(message, ...args),
  error: (message, ...args) => console.error(message, ...args),
};

/** `context.logger` after `init`, `console` before. */
export function loggerOf(instance: ActivityInstance): ActivityLogger {
  return instance.context?.logger ?? consoleLogger;
}

/** The captured context; throws when `init` hasn't run. */
export function requireContext(instance: ActivityInstance): AuthContext {
  if (!instance.context) {
    throw new Error(
      `${PREFIX} the plugin isn't initialized yet: add activity() to betterAuth({ plugins }) and await auth.$context`,
    );
  }
  return instance.context;
}

/** Builds the instance for resolved options. `init` fills `context`. */
export function createInstance(
  options: ResolvedActivityOptions,
): ActivityInstance {
  const instance: ActivityInstance = {
    options,
    context: null,
    // `getCurrentAdapter`: a call made inside the app's transaction joins it
    store: createActivityStore(() =>
      getCurrentAdapter(requireContext(instance).adapter),
    ),
    snapshotFault: null,
    pending: new Set(),
    track<T>(p: Promise<T>): Promise<T | undefined> {
      const tracked: Promise<T | undefined> = p.then(
        (value) => value,
        (error) => {
          loggerOf(instance).error(`${PREFIX} a deferred write failed`, error);
          return undefined;
        },
      );
      instance.pending.add(tracked);
      void tracked.then(() => {
        instance.pending.delete(tracked);
      });
      return tracked;
    },
  };
  return instance;
}

/**
 * The activity instance installed in a better-auth setup: pass `auth`,
 * `context` (anything with `options.plugins`) or a plugin list. Finds the
 * plugin with id `activity`; throws when it is absent.
 */
export function instanceOf(
  authOrPlugins:
    | { options: { plugins?: readonly unknown[] } }
    | readonly unknown[],
): ActivityInstance {
  const plugins = Array.isArray(authOrPlugins)
    ? (authOrPlugins as readonly unknown[])
    : ((authOrPlugins as { options: { plugins?: readonly unknown[] } }).options
        ?.plugins ?? []);
  for (const plugin of plugins) {
    if (
      typeof plugin === "object" &&
      plugin !== null &&
      (plugin as { id?: unknown }).id === PLUGIN_ID
    ) {
      const instance = (plugin as Record<symbol, unknown>)[ACTIVITY_INSTANCE];
      if (instance) return instance as ActivityInstance;
    }
  }
  throw new Error(
    `${PREFIX} this needs the activity plugin installed on this auth instance`,
  );
}
