import { createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import type { ActivityInstance } from "../instance";
import type { ActivityPage, MyActivityItem } from "../types";
import { readListPage } from "./feed";
import { mineQuery } from "./inputs";

/**
 * `listMyActivity`: GET `/activity/mine`, the caller's own `user` rows.
 * IP and user agent only where the caller (or nobody) is the actor: never
 * an impersonating admin's.
 */
export function mineEndpoint(instance: ActivityInstance) {
  return createAuthEndpoint(
    "/activity/mine",
    { method: "GET", query: mineQuery, use: [sessionMiddleware] },
    async (ctx): Promise<ActivityPage<MyActivityItem>> => {
      const caller = ctx.context.session.user.id;
      const { rows, nextCursor } = await readListPage(instance, {
        where: [
          { field: "userId", value: caller },
          { field: "audience", value: "user" },
        ],
        limit: ctx.query.limit,
        cursor: ctx.query.cursor,
      });
      return {
        items: rows.map((row): MyActivityItem => {
          const item: MyActivityItem = {
            id: row.id,
            type: row.type,
            occurredAt: new Date(row.occurredAt),
            outcome: row.outcome,
            actorType: row.actorType,
            actorId: row.actorId ?? null,
            data: row.data ?? {},
          };
          if (row.actorId === caller || !row.actorId) {
            item.ipAddress = row.ipAddress ?? null;
            item.userAgent = row.userAgent ?? null;
          }
          return item;
        }),
        nextCursor,
      };
    },
  );
}
