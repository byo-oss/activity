import type { Where } from "@better-auth/core/db/adapter";
import { APIError } from "better-auth/api";
import { ACTIVITY_ERROR_CODES } from "./error-codes";
import type { ActivityStore } from "./store";
import type { ActivityRow } from "./types";

/**
 * Every row with `occurredAt` after `at` has been returned, plus the first
 * `offset` rows at exactly `at` in id order.
 */
export type Cursor = { at: string /* ISO ms */; offset: number };

const invalid = () =>
  APIError.from(400, ACTIVITY_ERROR_CODES.ACTIVITY_CURSOR_INVALID);

/** Base64url JSON. */
export function encodeCursor(c: Cursor): string {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ at: c.at, offset: c.offset }),
  );
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Throws `ACTIVITY_CURSOR_INVALID` for a malformed cursor. */
export function decodeCursor(s: string): Cursor {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]+$/.test(s)) throw invalid();
  let parsed: unknown;
  try {
    const binary = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw invalid();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalid();
  }
  const { at, offset } = parsed as Record<string, unknown>;
  if (typeof at !== "string" || !isCanonicalIso(at)) throw invalid();
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw invalid();
  }
  return { at, offset };
}

function isCanonicalIso(at: string): boolean {
  const time = new Date(at).getTime();
  return !Number.isNaN(time) && new Date(time).toISOString() === at;
}

const timeOf = (value: unknown): number => new Date(value as Date).getTime();

/**
 * Whether the cursor's instant lies inside the `occurredAt` bounds the
 * caller put in `where` (a cursor outside `from`/`to` is invalid).
 */
function withinBounds(where: Where[], at: number): boolean {
  for (const clause of where) {
    if (clause.field !== "occurredAt" || Array.isArray(clause.value)) continue;
    const bound = timeOf(clause.value);
    switch (clause.operator) {
      case "gt":
        if (!(at > bound)) return false;
        break;
      case "gte":
        if (!(at >= bound)) return false;
        break;
      case "lt":
        if (!(at < bound)) return false;
        break;
      case "lte":
        if (!(at <= bound)) return false;
        break;
      case undefined:
      case "eq":
        if (at !== bound) return false;
        break;
    }
  }
  return true;
}

/**
 * Reads one page, newest first (`desc`) or oldest first (`asc`), by the
 * The keyset algorithm. `where` carries the caller's filters (and its `from` and
 * `to` as `occurredAt` clauses); `readPage` adds only its own `occurredAt`
 * conditions. Every query has an explicit `limit` and a single-field sort,
 * and no id is ever compared or bound.
 */
export async function readPage(
  store: ActivityStore,
  args: {
    where: Where[];
    limit: number;
    cursor: Cursor | null;
    direction: "desc" | "asc";
  },
): Promise<{ items: ActivityRow[]; nextCursor: Cursor | null }> {
  const { where, limit: n, cursor, direction } = args;
  const beyond = direction === "desc" ? "lt" : "gt";
  // The tie group is read as a closed range: the memory adapter compares
  // Dates by identity under `eq`, SQL adapters treat the range as equality.
  // The cursor's instant is inside `from`/`to` (checked below), so those
  // bounds are dropped from tie reads to spare bound parameters.
  const filters = where.filter((c) => c.field !== "occurredAt");
  const tieWhere = (at: Date): Where[] => [
    ...filters,
    { field: "occurredAt", operator: "gte", value: at },
    { field: "occurredAt", operator: "lte", value: at },
  ];
  const older = (at: Date): Where[] => [
    ...where,
    { field: "occurredAt", operator: beyond, value: at },
  ];
  const byTime = (limit: number, w: Where[]) =>
    store.findMany({
      where: w,
      limit,
      sortBy: { field: "occurredAt", direction },
    });

  const items: ActivityRow[] = [];
  let capacity = n;

  if (cursor) {
    const at = new Date(cursor.at);
    if (!isCanonicalIso(cursor.at)) throw invalid();
    if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0) {
      throw invalid();
    }
    if (!withinBounds(where, at.getTime())) throw invalid();

    // 1. the rest of the tie group, in id order
    const group = await store.findMany({
      where: tieWhere(at),
      limit: n + 1,
      offset: cursor.offset,
      sortBy: { field: "id", direction: "asc" },
    });
    if (group.length > n) {
      return {
        items: group.slice(0, n),
        nextCursor: { at: cursor.at, offset: cursor.offset + n },
      };
    }
    items.push(...group);
    capacity = n - group.length;
    if (capacity === 0) {
      // the group filled the page: learn whether anything is beyond it
      const probe = await byTime(1, older(at));
      return {
        items,
        nextCursor:
          probe.length === 0
            ? null
            : { at: cursor.at, offset: cursor.offset + group.length },
      };
    }
  }

  // 2. rows beyond the cursor (everything on the first page)
  const rows = await byTime(
    capacity + 1,
    cursor ? older(new Date(cursor.at)) : where,
  );
  if (rows.length <= capacity) {
    items.push(...rows);
    return { items, nextCursor: null };
  }
  // The row after the page decides where the page's last tie group stops.
  // Its group is cut at an arbitrary place, so it waits for the next page.
  const cut = timeOf(rows[capacity]?.occurredAt);
  const complete = rows
    .slice(0, capacity)
    .filter((r) => timeOf(r.occurredAt) !== cut);
  const at = new Date(cut);
  if (complete.length > 0) {
    items.push(...complete);
    return {
      items,
      nextCursor: { at: at.toISOString(), offset: 0 },
    };
  }
  // The whole page is one tie group: serve it in id order instead
  const group = await store.findMany({
    where: tieWhere(at),
    limit: capacity,
    sortBy: { field: "id", direction: "asc" },
  });
  items.push(...group);
  return {
    items,
    nextCursor: { at: at.toISOString(), offset: capacity },
  };
}
