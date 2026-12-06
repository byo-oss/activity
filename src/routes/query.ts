import { createAuthEndpoint } from "better-auth/api";
import type { ActivityInstance } from "../instance";
import type { ActivityPage, AuditItem } from "../types";
import { auditPage } from "./audit";
import { auditQuery } from "./inputs";

/**
 * `queryActivity`: server-only (no path), the `listAuditLog` items and
 * filters, with no permission check: the caller applies its own first.
 */
export function queryEndpoint(instance: ActivityInstance) {
  return createAuthEndpoint.serverOnly(
    { method: "GET", query: auditQuery },
    async (ctx): Promise<ActivityPage<AuditItem>> =>
      auditPage(instance, ctx.query),
  );
}
