import * as z from "zod";

/**
 * The frozen input schemas of the endpoints, shared by the route files.
 * Query strings arrive as strings, so numbers and dates are coerced, and
 * `types` accepts one value or a list (the router turns a repeated key into
 * an array).
 */

/** The `types` filter: at most 90 values (§2.7). */
export const typesFilter = z
  .union([z.string().min(1), z.array(z.string().min(1)).max(90)])
  .optional();

/** A page size of 1 to 100 (default 50, applied by the handler). */
export const pageLimit = z.coerce.number().int().min(1).max(100).optional();

export const cursorInput = z.string().optional();

export const organizationIdInput = z.string().min(1);

/** `listActivity`'s query. */
export const feedQuery = z.object({
  organizationId: organizationIdInput,
  cursor: cursorInput,
  limit: pageLimit,
  types: typesFilter,
});

/** `listAuditLog`'s and `queryActivity`'s query. */
export const auditQuery = z.object({
  organizationId: organizationIdInput,
  cursor: cursorInput,
  limit: pageLimit,
  types: typesFilter,
  actorId: z.string().min(1).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

/**
 * `exportAuditLog`'s query. The range is required and at most 366 days,
 * but optional here so the handler answers a missing, reversed
 * or too-long range with `ACTIVITY_RANGE_INVALID`.
 */
export const exportQuery = z.object({
  organizationId: organizationIdInput,
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  format: z.enum(["csv", "jsonl"]),
  types: typesFilter,
  actorId: z.string().min(1).optional(),
});

/** `listMyActivity`'s query. */
export const mineQuery = z.object({
  cursor: cursorInput,
  limit: pageLimit,
});

/**
 * `recordActivity`'s body: the `ByoEvent` fields plus the optional audience,
 * actor type, outcome, IP and user agent. `type` is a plain string here so
 * the handler can answer `ACTIVITY_TYPE_INVALID` and `ACTIVITY_TYPE_RESERVED`.
 */
export const recordBody = z.object({
  type: z.string(),
  occurredAt: z.coerce.date(),
  actorId: z.string().nullable(),
  userId: z.string().optional(),
  organizationId: z.string().optional(),
  subject: z.object({ type: z.string(), id: z.string() }),
  data: z.record(z.string(), z.unknown()),
  audience: z.enum(["organization", "admin", "user"]).optional(),
  actorType: z.enum(["user", "apiKey", "system"]).optional(),
  outcome: z.string().optional(),
  ipAddress: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
});

/** `processActivityRetention`'s body. `batchSize` defaults to 500. */
export const retentionBody = z
  .object({ batchSize: z.number().int().min(1).max(10000).optional() })
  .optional();
