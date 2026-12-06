import type { ActivityInstance } from "../instance";
import { auditEndpoint } from "./audit";
import { exportEndpoint } from "./export";
import { feedEndpoint } from "./feed";
import { mineEndpoint } from "./mine";
import { queryEndpoint } from "./query";
import { recordActivityEndpoint } from "./record-activity";
import { retentionEndpoint } from "./retention";

/**
 * The plugin's `auth.api` keys. The keys,
 * paths and methods are frozen:
 *
 * | key | route |
 * |---|---|
 * | `listActivity` | GET `/activity/feed` |
 * | `listAuditLog` | GET `/activity/audit` |
 * | `exportAuditLog` | GET `/activity/audit/export` |
 * | `listMyActivity` | GET `/activity/mine` |
 * | `recordActivity` | server-only |
 * | `queryActivity` | server-only |
 * | `processActivityRetention` | server-only |
 */
export function activityEndpoints(instance: ActivityInstance) {
  return {
    listActivity: feedEndpoint(instance),
    listAuditLog: auditEndpoint(instance),
    exportAuditLog: exportEndpoint(instance),
    listMyActivity: mineEndpoint(instance),
    recordActivity: recordActivityEndpoint(instance),
    queryActivity: queryEndpoint(instance),
    processActivityRetention: retentionEndpoint(instance),
  };
}
