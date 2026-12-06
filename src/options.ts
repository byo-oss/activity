import type { ByoEventHandler } from "@byo-oss/core";
import type { ActivityAuthorize } from "./authorize";
import type { ActivitySchemaOption } from "./schema";
import {
  type ActivityRow,
  AUTH_ACTIVITY_TYPES,
  AUTH_APP_ACTIVITY_TYPES,
  type AuthActivityType,
  type Classify,
} from "./types";

const PREFIX = "[@byo-oss/activity]";

/** What `activity()` takes. Every option is optional. */
export type ActivityOptions = {
  /**
   * Accepted for §11.3 and kept; activity emits no events in v0.
   */
  onEvent?: ByoEventHandler;
  /**
   * Called after every row is stored, whatever its source, through the same
   * caught, never-awaited path as the write. For running in parallel with a
   * hosted audit log. Not a `ByoEvent`.
   */
  onRecord?: (row: ActivityRow) => void | Promise<void>;
  /**
   * SPEC §4.3. Default: the caller is a member of the organization and the
   * member's role holds the permission; no organization denies.
   */
  authorize?: ActivityAuthorize;
  /**
   * Capture better-auth actions as `auth.*` rows. `exclude` lists types to
   * skip.
   * @default true
   */
  capture?: boolean | { exclude?: AuthActivityType[] };
  /** Overrides the audience of a row. Runs inside the guarded, deferred write. */
  classify?: Classify;
  /** Delete rows older than this many days (an integer of at least 1). Unset keeps rows forever. */
  retentionDays?: number;
  /**
   * Delete an organization's rows after `/organization/delete`. With
   * `false`, `byo` leaves out `deleteOrganizationData`.
   * @default true
   */
  organizationCleanup?: boolean;
  /**
   * Store the caller's IP and user agent. With `false`, or better-auth's
   * `disableIpTracking`, both stay null.
   * @default true
   */
  recordIp?: boolean;
  /** Rename the table and columns (`mergeSchema`). */
  schema?: ActivitySchemaOption;
};

/** `options` with every default applied. Built once by `resolveOptions`. */
export type ResolvedActivityOptions = {
  onEvent: ByoEventHandler | null;
  onRecord: ((row: ActivityRow) => void | Promise<void>) | null;
  /** The app's `authorize`, or null for the default membership and role check. */
  authorize: ActivityAuthorize | null;
  capture: { enabled: boolean; exclude: ReadonlySet<AuthActivityType> };
  classify: Classify | null;
  /** Null keeps rows forever. */
  retentionDays: number | null;
  organizationCleanup: boolean;
  recordIp: boolean;
  schema: ActivitySchemaOption | undefined;
};

/** The defaults table. */
export const ACTIVITY_DEFAULTS = {
  capture: true,
  organizationCleanup: true,
  recordIp: true,
} as const;

const KNOWN_TYPES: ReadonlySet<string> = new Set<string>([
  ...AUTH_ACTIVITY_TYPES,
  ...AUTH_APP_ACTIVITY_TYPES,
]);

function fail(message: string): never {
  throw new Error(`${PREFIX} ${message}`);
}

function optionalFunction(
  options: Record<string, unknown>,
  name: string,
): void {
  const value = options[name];
  if (value !== undefined && typeof value !== "function") {
    fail(`${name} must be a function`);
  }
}

function optionalBoolean(
  options: Record<string, unknown>,
  name: string,
  fallback: boolean,
): boolean {
  const value = options[name];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(`${name} must be true or false`);
  return value;
}

/**
 * Applies the defaults and runs the validation that needs no better-auth
 * (§2.5). Each problem throws a `[@byo-oss/activity] …` error:
 * - a `retentionDays` that isn't an integer of at least 1;
 * - a `capture.exclude` entry that isn't an activity type;
 * - a function option that isn't a function, a flag that isn't a boolean.
 *
 * The checks that need the plugin list (the organization plugin, two-factor
 * order, a second init) run in the plugin's `init`.
 */
export function resolveOptions(
  options: ActivityOptions = {},
): ResolvedActivityOptions {
  if (typeof options !== "object" || options === null) {
    fail("options must be an object: activity({ ... })");
  }
  const raw = options as Record<string, unknown>;
  for (const name of [
    "onEvent",
    "onRecord",
    "authorize",
    "classify",
  ] as const) {
    optionalFunction(raw, name);
  }

  const { retentionDays } = options;
  if (
    retentionDays !== undefined &&
    (typeof retentionDays !== "number" ||
      !Number.isInteger(retentionDays) ||
      retentionDays < 1)
  ) {
    fail(
      `retentionDays must be an integer of at least 1 (days), got ${String(retentionDays)}; leave it out to keep rows forever`,
    );
  }

  const { capture } = options;
  let enabled: boolean = ACTIVITY_DEFAULTS.capture;
  const exclude = new Set<AuthActivityType>();
  if (capture === undefined || typeof capture === "boolean") {
    enabled = capture ?? ACTIVITY_DEFAULTS.capture;
  } else if (typeof capture === "object" && capture !== null) {
    const list: unknown = capture.exclude;
    if (list !== undefined && !Array.isArray(list)) {
      fail("capture.exclude must be an array of activity types");
    }
    for (const entry of (list as unknown[] | undefined) ?? []) {
      if (typeof entry !== "string" || !KNOWN_TYPES.has(entry)) {
        fail(
          `capture.exclude has an unknown activity type ${JSON.stringify(entry)}; use a type from AUTH_ACTIVITY_TYPES`,
        );
      }
      exclude.add(entry as AuthActivityType);
    }
  } else {
    fail("capture must be a boolean or { exclude: [...] }");
  }

  return {
    onEvent: options.onEvent ?? null,
    onRecord: options.onRecord ?? null,
    authorize: options.authorize ?? null,
    capture: { enabled, exclude },
    classify: options.classify ?? null,
    retentionDays: retentionDays ?? null,
    organizationCleanup: optionalBoolean(
      raw,
      "organizationCleanup",
      ACTIVITY_DEFAULTS.organizationCleanup,
    ),
    recordIp: optionalBoolean(raw, "recordIp", ACTIVITY_DEFAULTS.recordIp),
    schema: options.schema,
  };
}
