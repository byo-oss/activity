import type { BetterAuthClientPlugin } from "better-auth/client";
import type { activity } from "./index";

// Browser-safe: the statements module imports nothing, so a client-side
// access-control file can spread them without pulling in the server plugin.
export { activityStatements } from "./statements";

/**
 * Every endpoint the client calls, with its method. `recordActivity`,
 * `queryActivity` and `processActivityRetention` are server-only and have no
 * path.
 */
const activityPathMethods = {
  "/activity/feed": "GET",
  "/activity/audit": "GET",
  "/activity/audit/export": "GET",
  "/activity/mine": "GET",
} as const satisfies Record<string, "GET" | "POST">;

/**
 * The better-auth client plugin:
 * `createAuthClient({ plugins: [organizationClient(), activityClient()] })`.
 */
export const activityClient = () => {
  return {
    id: "activity",
    $InferServerPlugin: {} as ReturnType<typeof activity>,
    pathMethods: activityPathMethods,
  } satisfies BetterAuthClientPlugin;
};
