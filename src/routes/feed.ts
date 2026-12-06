import type { Where } from "@better-auth/core/db/adapter";
import { createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { requireActivityPermission } from "../authorize";
import { decodeCursor, encodeCursor, readPage } from "../cursor";
import type { ActivityInstance } from "../instance";
import type { ActivityItem, ActivityPage, ActivityRow } from "../types";
import { feedQuery } from "./inputs";

/** Page size when the caller gives none. */
export const DEFAULT_PAGE_LIMIT = 50;

/**
 * The `types` filter as a where clause: one value is `eq`, a list is `in`
 * (at most 90, by the input schema), and an empty list filters nothing.
 */
export function typesClause(types: string | string[] | undefined): Where[] {
  if (types === undefined) return [];
  const list = [...new Set(typeof types === "string" ? [types] : types)];
  if (list.length === 0) return [];
  if (list.length === 1) return [{ field: "type", value: list[0] as string }];
  return [{ field: "type", operator: "in", value: list }];
}

/** One newest-first page through `readPage`, with the cursor on the wire. */
export async function readListPage(
  instance: ActivityInstance,
  args: {
    where: Where[];
    limit: number | undefined;
    cursor: string | undefined;
  },
): Promise<{ rows: ActivityRow[]; nextCursor: string | null }> {
  const page = await readPage(instance.store, {
    where: args.where,
    limit: args.limit ?? DEFAULT_PAGE_LIMIT,
    cursor: args.cursor ? decodeCursor(args.cursor) : null,
    direction: "desc",
  });
  return {
    rows: page.items,
    nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
  };
}

/** The ids of user actors on a page: `actor` is resolved for these only. */
export function userActorIds(rows: ActivityRow[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.actorType === "user" && row.actorId) ids.add(row.actorId);
  }
  return [...ids];
}

/** The looked-up user behind a row's actor, if it is a user who still exists. */
export function actorOf<T>(
  row: ActivityRow,
  found: Map<string, T>,
): T | undefined {
  return row.actorType === "user" && row.actorId
    ? found.get(row.actorId)
    : undefined;
}

/** The feed's item: no IP, user agent, email, source, outcome or audience. */
export function feedItem(
  row: ActivityRow,
  actor: { name: string; image: string | null } | undefined,
): ActivityItem {
  return {
    id: row.id,
    type: row.type,
    occurredAt: new Date(row.occurredAt),
    actorType: row.actorType,
    actorId: row.actorId ?? null,
    actor: actor ? { name: actor.name, image: actor.image } : null,
    userId: row.userId ?? null,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    data: row.data ?? {},
  };
}

/** `listActivity`: GET `/activity/feed`, permission `activity:read`, audience `organization`. */
export function feedEndpoint(instance: ActivityInstance) {
  return createAuthEndpoint(
    "/activity/feed",
    { method: "GET", query: feedQuery, use: [sessionMiddleware] },
    async (ctx): Promise<ActivityPage<ActivityItem>> => {
      const { organizationId, cursor, limit, types } = ctx.query;
      await requireActivityPermission(instance, ctx, organizationId, "read");
      const { rows, nextCursor } = await readListPage(instance, {
        where: [
          { field: "organizationId", value: organizationId },
          { field: "audience", value: "organization" },
          ...typesClause(types),
        ],
        limit,
        cursor,
      });
      const users = await instance.store.users(userActorIds(rows));
      return {
        items: rows.map((row) => feedItem(row, actorOf(row, users))),
        nextCursor,
      };
    },
  );
}
