import type { Where } from "@better-auth/core/db/adapter";
import {
  APIError,
  createAuthEndpoint,
  sessionMiddleware,
} from "better-auth/api";
import { requireActivityPermission } from "../authorize";
import { csvRow } from "../csv";
import { type Cursor, readPage } from "../cursor";
import { ACTIVITY_ERROR_CODES } from "../error-codes";
import { type ActivityInstance, loggerOf } from "../instance";
import type { ActivityRow } from "../types";
import { typesClause, userActorIds } from "./feed";
import { exportQuery } from "./inputs";

/** Rows per keyset page of the stream. */
const EXPORT_PAGE = 500;

/** The longest range one export covers, inclusive of both ends. */
const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;

const CSV_COLUMNS = [
  "id",
  "occurred_at",
  "type",
  "source",
  "outcome",
  "actor_type",
  "actor_id",
  "actor_email",
  "user_id",
  "subject_type",
  "subject_id",
  "ip_address",
  "user_agent",
  "data",
] as const;

const iso = (value: Date | string) => new Date(value).toISOString();

function csvLine(row: ActivityRow, emails: Map<string, string>): string {
  const email =
    row.actorType === "user" && row.actorId ? emails.get(row.actorId) : null;
  return csvRow([
    row.id,
    iso(row.occurredAt),
    row.type,
    row.source,
    row.outcome,
    row.actorType,
    row.actorId,
    email,
    row.userId,
    row.subjectType,
    row.subjectId,
    row.ipAddress,
    row.userAgent,
    JSON.stringify(row.data ?? {}),
  ]);
}

/**
 * One row in the shape of a WorkOS `createEvent` payload. A null
 * IP becomes the `"0.0.0.0"` placeholder; a null user agent is left out
 * (WorkOS's `user_agent` is optional). The user target is added when it
 * differs from the actor and isn't already the subject.
 */
function jsonLine(row: ActivityRow): string {
  const subject = { type: row.subjectType, id: row.subjectId };
  const targets = [subject];
  if (
    row.userId &&
    row.userId !== row.actorId &&
    !(subject.type === "user" && subject.id === row.userId)
  ) {
    targets.push({ type: "user", id: row.userId });
  }
  const event = {
    action: row.type,
    occurred_at: iso(row.occurredAt),
    actor:
      row.actorType === "system"
        ? { type: "system", id: "system" }
        : { type: row.actorType, id: row.actorId ?? "" },
    targets,
    context: {
      location: row.ipAddress ?? "0.0.0.0",
      ...(row.userAgent ? { user_agent: row.userAgent } : {}),
    },
    metadata: {
      ...(row.data ?? {}),
      outcome: row.outcome,
      source: row.source,
      organization_id: row.organizationId,
    },
    version: 1,
  };
  return `${JSON.stringify(event)}\n`;
}

/**
 * `exportAuditLog`: GET `/activity/audit/export`, permission
 * `activity:export`, a streamed CSV or JSON Lines file with
 * `Content-Disposition: attachment`. Reads the audit log's rows
 * (`organization` and `admin`, never `user`) oldest first, in keyset pages
 * of 500 pulled as the client reads, so the file is never held in memory.
 * `from` and `to` are required, inclusive, and at most 366 days apart.
 */
export function exportEndpoint(instance: ActivityInstance) {
  return createAuthEndpoint(
    "/activity/audit/export",
    { method: "GET", query: exportQuery, use: [sessionMiddleware] },
    async (ctx): Promise<Response> => {
      const { organizationId, from, to, format, types, actorId } = ctx.query;
      await requireActivityPermission(instance, ctx, organizationId, "export");
      if (
        !from ||
        !to ||
        from.getTime() > to.getTime() ||
        to.getTime() - from.getTime() > MAX_RANGE_MS
      ) {
        throw APIError.from(400, ACTIVITY_ERROR_CODES.ACTIVITY_RANGE_INVALID);
      }
      const where: Where[] = [
        { field: "organizationId", value: organizationId },
        { field: "audience", operator: "in", value: ["organization", "admin"] },
        ...typesClause(types),
      ];
      if (actorId) where.push({ field: "actorId", value: actorId });
      where.push({ field: "occurredAt", operator: "gte", value: from });
      where.push({ field: "occurredAt", operator: "lte", value: to });

      const { store } = instance;
      const read = (cursor: Cursor | null) =>
        readPage(store, {
          where,
          limit: EXPORT_PAGE,
          cursor,
          direction: "asc",
        });
      // The first page is read before answering, so a failing database is
      // an error response rather than a cut-off file.
      let page = await read(null);
      let header = format === "csv";
      let cancelled = false;
      const encoder = new TextEncoder();

      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            let text = header ? csvRow(CSV_COLUMNS) : "";
            header = false;
            if (format === "csv") {
              const emails = await store.memberEmails(
                organizationId,
                userActorIds(page.items),
              );
              for (const row of page.items) text += csvLine(row, emails);
            } else {
              for (const row of page.items) text += jsonLine(row);
            }
            if (cancelled) return;
            if (text) controller.enqueue(encoder.encode(text));
            if (!page.nextCursor) {
              controller.close();
              return;
            }
            page = await read(page.nextCursor);
          } catch (error) {
            // Never close cleanly here: a cut-off file must not look whole
            loggerOf(instance).error(
              "[@byo-oss/activity] the audit export failed mid-stream",
              error,
            );
            controller.error(error);
          }
        },
        cancel() {
          cancelled = true;
        },
      });

      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type":
            format === "csv"
              ? "text/csv; charset=utf-8"
              : "application/x-ndjson; charset=utf-8",
          "Content-Disposition": `attachment; filename="audit-log.${format}"`,
          "Cache-Control": "no-store",
        },
      });
    },
  );
}
