import type { ByoPlugin } from "@byo-oss/core";
import type { BetterAuthPlugin } from "better-auth";
import { captureHooks } from "./capture/hooks";
import { accountRules } from "./capture/rules-account";
import { orgRules } from "./capture/rules-org";
import { ACTIVITY_ERROR_CODES } from "./error-codes";
import {
  ACTIVITY_INSTANCE,
  createInstance,
  instanceOf,
  PLUGIN_ID,
} from "./instance";
import {
  orgCleanupRule,
  processActivityRetention,
  deleteOrganizationData as removeOrganizationData,
  userDeleteHook,
} from "./lifecycle";
import { type ActivityOptions, resolveOptions } from "./options";
import { createRecorder } from "./record";
import { activityEndpoints } from "./routes";
import { buildSchema } from "./schema";

const PREFIX = "[@byo-oss/activity]";

/**
 * Organization activity feed and audit log for better-auth, in your own
 * database. Requires the organization plugin (list it before this one). If
 * you use two-factor, list it before this one too.
 *
 * ```ts
 * const activityPlugin = activity({ retentionDays: 365 })
 * const onEvent = createEventBus([activityPlugin.record])
 * betterAuth({
 *   plugins: [organization(), activityPlugin, support({ onEvent })],
 * })
 * ```
 */
export const activity = (options: ActivityOptions = {}) => {
  const resolved = resolveOptions(options);
  const instance = createInstance(resolved);
  const capture = resolved.capture.enabled
    ? captureHooks(instance, [...accountRules, ...orgRules])
    : { before: [], after: [] };

  const plugin = {
    id: PLUGIN_ID,
    schema: buildSchema(resolved.schema),
    endpoints: activityEndpoints(instance),
    init: async (context) => {
      const plugins = context.options.plugins ?? [];
      if (!plugins.some((p) => p.id === "organization")) {
        throw new Error(
          `${PREFIX} ${ACTIVITY_ERROR_CODES.ORGANIZATION_PLUGIN_REQUIRED.code}: add organization() to plugins before activity(); every row is scoped to an organization`,
        );
      }
      const own = plugins.findIndex((p) => p.id === PLUGIN_ID);
      const org = plugins.findIndex((p) => p.id === "organization");
      if (org > own && own !== -1) {
        throw new Error(
          `${PREFIX} list organization() before activity() in plugins: after hooks run in plugin order, and activity reads the organization plugin's result`,
        );
      }
      const twoFactor = plugins.findIndex((p) => p.id === "two-factor");
      if (twoFactor > own && own !== -1) {
        throw new Error(
          `${PREFIX} list twoFactor() before activity() in plugins: after hooks run in plugin order, and activity must see two-factor's rewritten response`,
        );
      }
      if (instance.context) {
        throw new Error(
          `${PREFIX} this activity() instance is already initialised by another betterAuth() instance; call activity() once per auth instance`,
        );
      }
      instance.context = context;
      return {
        options: {
          databaseHooks: {
            user: { delete: { after: userDeleteHook(instance) } },
          },
        },
      };
    },
    hooks: {
      before: capture.before,
      after: [
        ...capture.after,
        ...(resolved.organizationCleanup ? [orgCleanupRule(instance)] : []),
      ],
    },
    $ERROR_CODES: ACTIVITY_ERROR_CODES,
    byo: {
      sweep: async (auth) => {
        await auth.$context;
        return processActivityRetention(instanceOf(auth), {});
      },
      ...(resolved.organizationCleanup
        ? {
            deleteOrganizationData: (
              auth: Parameters<typeof removeOrganizationData>[0],
              organizationId: string,
            ) => removeOrganizationData(auth, organizationId),
          }
        : {}),
    },
  } satisfies ByoPlugin<BetterAuthPlugin>;

  // `record` goes on the plugin for the app's bus, and the instance under
  // its registry symbol; both are outside `BetterAuthPlugin`'s shape
  return {
    ...plugin,
    record: createRecorder(instance),
    [ACTIVITY_INSTANCE]: instance,
  };
};

export type ActivityPlugin = ReturnType<typeof activity>;

export type { ActivityAuthorize } from "./authorize";
export { ACTIVITY_ERROR_CODES } from "./error-codes";
export { deleteOrganizationData, exportActivityData } from "./lifecycle";
export type { ActivityOptions } from "./options";
export { type ActivityAction, activityStatements } from "./statements";
export {
  type ActivityRow,
  type ActivitySource,
  AUTH_ACTIVITY_TYPES,
  AUTH_APP_ACTIVITY_TYPES,
  type Audience,
  type AuthActivityType,
} from "./types";
