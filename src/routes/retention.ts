import { createAuthEndpoint } from "better-auth/api";
import type { ActivityInstance } from "../instance";
import { processActivityRetention } from "../lifecycle";
import { retentionBody } from "./inputs";

/**
 * `processActivityRetention`: server-only (no path), the sweep. Deletes one
 * batch of rows older than `retentionDays` and answers `{ deleted, hasMore }`.
 */
export function retentionEndpoint(instance: ActivityInstance) {
  return createAuthEndpoint.serverOnly(
    { method: "POST", body: retentionBody },
    async (ctx): Promise<{ deleted: number; hasMore: boolean }> =>
      processActivityRetention(instance, { batchSize: ctx.body?.batchSize }),
  );
}
