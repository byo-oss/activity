import { useCallback, useMemo, useRef, useState } from "react";
import type { AuditItem } from "../types";
import {
  type ClientResult,
  type UsePagedActivityResult,
  usePagedActivity,
} from "./use-activity-feed";

/** The audit log's filters. Changing any of them resets the list. */
export type AuditLogFilters = {
  /** Only these types (at most 90). Empty or missing means every type. */
  types?: readonly string[];
  /** Only rows by this actor. */
  actorId?: string;
  /** Rows at or after this time. */
  from?: Date | string;
  /** Rows at or before this time. */
  to?: Date | string;
};

type AuditQuery = {
  organizationId: string;
  cursor?: string;
  limit?: number;
  types?: string[];
  actorId?: string;
  from?: string;
  to?: string;
};

/** The audit log's export formats. */
export type AuditExportFormat = "csv" | "jsonl";

/**
 * The part of a better-auth client (`createAuthClient({ plugins:
 * [activityClient()] })`) `useAuditLog` calls: the list and the export.
 */
export type AuditLogClientLike = {
  activity: {
    audit: ((input: { query: AuditQuery }) => ClientResult) & {
      export: (input: {
        query: {
          organizationId: string;
          from: string;
          to: string;
          format: AuditExportFormat;
          types?: string[];
          actorId?: string;
        };
      }) => ClientResult;
    };
  };
};

/** What `exportAuditLog` resolves to: the file, ready to save. */
export type AuditExportResult = {
  blob: Blob;
  /** `audit-log-<from day>-<to day>.<format>`, days in UTC. */
  filename: string;
};

export type UseAuditLogResult = UsePagedActivityResult<AuditItem> & {
  /**
   * Exports the rows between `from` and `to` (both required, at most 366 days
   * apart) as CSV or JSON Lines, with the hook's current `types` and
   * `actorId` filters (its own `from`/`to` filters do not apply). Resolves
   * to the file and rejects when the request fails; it never saves anything.
   * Needs permission `activity:export`.
   */
  exportAuditLog: (input: {
    format: AuditExportFormat;
    from: Date | string;
    to: Date | string;
  }) => Promise<AuditExportResult>;
  /** True while an `exportAuditLog` request is in flight. */
  exporting: boolean;
  /** The last failed export. Cleared when the next export starts. */
  exportError: Error | null;
};

function isoOf(value: Date | string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * The UTC calendar day (`YYYY-MM-DD`) of a date or ISO string. A string the
 * engine can't parse falls back to its first ten characters.
 */
function utcDay(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value.slice(0, 10)
    : date.toISOString().slice(0, 10);
}

function blobOf(data: unknown, format: AuditExportFormat): Blob {
  const type =
    format === "csv"
      ? "text/csv;charset=utf-8"
      : "application/x-ndjson;charset=utf-8";
  if (data instanceof Blob) return new Blob([data], { type });
  return new Blob([typeof data === "string" ? data : JSON.stringify(data)], {
    type,
  });
}

/**
 * The organization's audit log (`listAuditLog`, permission `activity:audit`):
 * newest first, `loadMore` appends the next page; `exportAuditLog` downloads
 * a date range as CSV or JSON Lines. The client is an argument (no global). Changing `organizationId`, `filters` (by value, not identity)
 * or `limit` resets the list.
 */
export function useAuditLog(input: {
  client: AuditLogClientLike;
  organizationId: string;
  filters?: AuditLogFilters;
  /** Page size, 1 to 100 (the server's default is 50). */
  limit?: number;
}): UseAuditLogResult {
  const { client, organizationId, filters, limit } = input;
  const typesKey = filters?.types?.length
    ? JSON.stringify(filters.types)
    : undefined;
  const types = useMemo(
    () => (typesKey ? (JSON.parse(typesKey) as string[]) : undefined),
    [typesKey],
  );
  const actorId = filters?.actorId || undefined;
  const from = isoOf(filters?.from);
  const to = isoOf(filters?.to);
  const fetchPage = (cursor: string | undefined) =>
    client.activity.audit({
      query: {
        organizationId,
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(types ? { types } : {}),
        ...(actorId ? { actorId } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      },
    });

  const pending = useRef(0);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<Error | null>(null);
  const exportAuditLog = useCallback<UseAuditLogResult["exportAuditLog"]>(
    async (args) => {
      const exportFrom = isoOf(args.from);
      const exportTo = isoOf(args.to);
      pending.current += 1;
      setExporting(true);
      setExportError(null);
      try {
        if (!exportFrom || !exportTo) {
          throw new Error("Export needs both a from and a to date");
        }
        const filename = `audit-log-${utcDay(exportFrom)}-${utcDay(exportTo)}.${args.format}`;
        const result = await client.activity.audit.export({
          query: {
            organizationId,
            from: exportFrom,
            to: exportTo,
            format: args.format,
            ...(types ? { types } : {}),
            ...(actorId ? { actorId } : {}),
          },
        });
        if (result.error) {
          throw new Error(
            result.error.message ??
              `Request failed with status ${result.error.status}`,
          );
        }
        return {
          blob: blobOf(result.data, args.format),
          filename,
        };
      } catch (cause) {
        const error =
          cause instanceof Error
            ? cause
            : new Error(typeof cause === "string" ? cause : "Export failed");
        setExportError(error);
        throw error;
      } finally {
        pending.current -= 1;
        if (pending.current === 0) setExporting(false);
      }
    },
    [client, organizationId, types, actorId],
  );

  const paged = usePagedActivity<AuditItem>({
    key: JSON.stringify([
      organizationId,
      limit ?? null,
      types ?? null,
      actorId ?? null,
      from ?? null,
      to ?? null,
    ]),
    fetchPage,
  });
  return { ...paged, exportAuditLog, exporting, exportError };
}
