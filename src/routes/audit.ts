import type { Where } from "@better-auth/core/db/adapter";
import { createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import type * as z from "zod";
import { requireActivityPermission } from "../authorize";
import type { ActivityInstance } from "../instance";
import type { ActivityPage, AuditItem } from "../types";
import { actorOf, readListPage, typesClause, userActorIds } from "./feed";
import { auditQuery } from "./inputs";

/**
 * One page of the audit log (`listAuditLog` and `queryActivity`): the
 * organization's `organization` and `admin` rows, never `user` rows, with
 * the audit fields. `actor.email` only for current members of the org.
 * `from` and `to` are inclusive.
 */
export async function auditPage(
  instance: ActivityInstance,
  query: z.infer<typeof auditQuery>,
): Promise<ActivityPage<AuditItem>> {
  const { organizationId, cursor, limit, types, actorId, from, to } = query;
  const where: Where[] = [
    { field: "organizationId", value: organizationId },
    { field: "audience", operator: "in", value: ["organization", "admin"] },
    ...typesClause(types),
  ];
  if (actorId) where.push({ field: "actorId", value: actorId });
  if (from) where.push({ field: "occurredAt", operator: "gte", value: from });
  if (to) where.push({ field: "occurredAt", operator: "lte", value: to });
  const { rows, nextCursor } = await readListPage(instance, {
    where,
    limit,
    cursor,
  });
  const ids = userActorIds(rows);
  const users = await instance.store.users(ids);
  const emails = await instance.store.memberEmails(organizationId, ids);
  return {
    items: rows.map((row): AuditItem => {
      const actor = actorOf(row, users);
      return {
        id: row.id,
        type: row.type,
        occurredAt: new Date(row.occurredAt),
        actorType: row.actorType,
        actorId: row.actorId ?? null,
        actor: actor
          ? {
              name: actor.name,
              image: actor.image,
              email: actorOf(row, emails) ?? null,
            }
          : null,
        userId: row.userId ?? null,
        subjectType: row.subjectType,
        subjectId: row.subjectId,
        data: row.data ?? {},
        source: row.source,
        outcome: row.outcome,
        ipAddress: row.ipAddress ?? null,
        userAgent: row.userAgent ?? null,
        audience: row.audience,
      };
    }),
    nextCursor,
  };
}

/** `listAuditLog`: GET `/activity/audit`, permission `activity:audit`, audiences `organization` and `admin`. */
export function auditEndpoint(instance: ActivityInstance) {
  return createAuthEndpoint(
    "/activity/audit",
    { method: "GET", query: auditQuery, use: [sessionMiddleware] },
    async (ctx): Promise<ActivityPage<AuditItem>> => {
      await requireActivityPermission(
        instance,
        ctx,
        ctx.query.organizationId,
        "audit",
      );
      return auditPage(instance, ctx.query);
    },
  );
}
