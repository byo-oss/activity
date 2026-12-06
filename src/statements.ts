/**
 * Activity's permission statements, in better-auth's access-control format.
 * This module imports nothing.
 *
 * - `read`: the feed
 * - `audit`: the audit log
 * - `export`: the audit export
 *
 * ```ts
 * import { createAccessControl } from "better-auth/plugins/access"
 * import { defaultStatements } from "better-auth/plugins/organization/access"
 * import { activityStatements } from "@byo-oss/activity"
 * export const ac = createAccessControl({ ...defaultStatements, ...activityStatements })
 * ```
 *
 * Suggested roles: members get `read`; admins and owners get all three.
 */
export const activityStatements = {
  activity: ["read", "audit", "export"],
} as const;

export type ActivityAction = (typeof activityStatements.activity)[number];
