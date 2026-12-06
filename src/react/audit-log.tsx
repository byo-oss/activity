import { type FormEvent, type ReactNode, useId, useState } from "react";
import {
  AUTH_ACTIVITY_TYPES,
  AUTH_APP_ACTIVITY_TYPES,
  type AuditItem,
} from "../types";
import { FeedStatus, SubjectButton } from "./activity-feed";
import {
  type ActivityLabelOverrides,
  actorNameOf,
  asDate,
  join,
  resolveLabels,
  sentenceOf,
} from "./labels";
import { type AuditLogClientLike, useAuditLog } from "./use-audit-log";

/** The part of a better-auth client `AuditLog` calls: the list and the export. */
export type AuditLogComponentClientLike = AuditLogClientLike;

/** A file the export button produced. */
export type AuditExportFile = {
  blob: Blob;
  filename: string;
  format: "csv" | "jsonl";
};

export type AuditLogProps = {
  /** Your better-auth client (`createAuthClient({ plugins: [activityClient()] })`). */
  client: AuditLogComponentClientLike;
  organizationId: string;
  /** Page size, 1 to 100. */
  limit?: number;
  /**
   * The types the type filter offers. Defaults to every `auth.*` type; pass
   * your own to include the types your app and the bus record.
   */
  typeOptions?: readonly string[];
  /**
   * Replaces the cells of one table row (the `<tr>` stays). Render one cell
   * per column: date, actor, type, subject, outcome, IP address.
   */
  renderRow?: (
    item: AuditItem,
    parts: { actor: string; sentence: string },
  ) => ReactNode;
  /** Makes each row's subject a button that calls this. */
  onNavigate?: (subject: { type: string; id: string }, item: AuditItem) => void;
  /**
   * Receives the exported file instead of the browser downloading it (for
   * apps that save files themselves).
   */
  onDownload?: (file: AuditExportFile) => void;
  /** Overrides any default string; `sentences` and `columns` merge key by key. */
  labels?: ActivityLabelOverrides;
  /** Classes on the outer element. */
  className?: string;
  /** Classes on the filter form. */
  filtersClassName?: string;
  /** Classes on every filter input and select. */
  inputClassName?: string;
  /** Classes on the `<table>`. */
  tableClassName?: string;
  /** Classes on each body `<tr>`. */
  rowClassName?: string;
  /** Classes on each `<td>` the default rows render. */
  cellClassName?: string;
  /** Classes on the status line (the live region). */
  statusClassName?: string;
  /** Classes on every button. */
  buttonClassName?: string;
};

type Draft = { type: string; actorId: string; from: string; to: string };
const EMPTY: Draft = { type: "", actorId: "", from: "", to: "" };

const DEFAULT_TYPES: readonly string[] = [
  ...AUTH_ACTIVITY_TYPES,
  ...AUTH_APP_ACTIVITY_TYPES,
];
const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;

const startOf = (day: string) => (day ? `${day}T00:00:00.000Z` : undefined);
const endOf = (day: string) => (day ? `${day}T23:59:59.999Z` : undefined);

const CONTROL =
  "h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const BUTTON =
  "inline-flex h-9 items-center rounded-md border border-input bg-background px-3 text-sm text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

function saveInBrowser(file: AuditExportFile): void {
  const url = URL.createObjectURL(file.blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * The organization's audit log (`listAuditLog`) as a table, with filters for
 * type, actor and date range, and buttons that download the filtered range
 * as CSV or JSON Lines (`exportAuditLog`). On shadcn tokens.
 *
 * Filters are native controls inside a form: Tab moves between them, arrow
 * keys change the type, and Enter in a field applies. The status line is a
 * polite live region (`aria-live="polite"`) that announces the result count.
 * Dates are UTC days. Export needs both dates, at most 366 days apart.
 */
export function AuditLog(props: AuditLogProps): ReactNode {
  const { client, organizationId, limit, renderRow, onNavigate } = props;
  const labels = resolveLabels(props.labels);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [applied, setApplied] = useState<Draft>(EMPTY);
  const hintId = useId();

  const log = useAuditLog({
    client,
    organizationId,
    limit,
    filters: {
      types: applied.type ? [applied.type] : undefined,
      actorId: applied.actorId.trim() || undefined,
      from: startOf(applied.from),
      to: endOf(applied.to),
    },
  });

  const from = startOf(applied.from);
  const to = endOf(applied.to);
  const rangeOk =
    from !== undefined &&
    to !== undefined &&
    new Date(from).getTime() <= new Date(to).getTime() &&
    new Date(to).getTime() - new Date(from).getTime() <= MAX_RANGE_MS;

  const apply = (event: FormEvent) => {
    event.preventDefault();
    setApplied(draft);
  };
  const clear = () => {
    setDraft(EMPTY);
    setApplied(EMPTY);
  };

  const exportAs = async (format: "csv" | "jsonl") => {
    if (!rangeOk || !from || !to || log.exporting) return;
    try {
      const { blob, filename } = await log.exportAuditLog({
        format,
        from,
        to,
      });
      (props.onDownload ?? saveInBrowser)({ blob, filename, format });
    } catch {
      // The hook keeps the failure in `exportError`, shown below.
    }
  };

  const typeOptions = props.typeOptions ?? DEFAULT_TYPES;
  const input = join(CONTROL, props.inputClassName);
  const button = join(BUTTON, props.buttonClassName);
  const field = "flex flex-col gap-1 text-xs text-muted-foreground";

  return (
    <div className={join("w-full space-y-3", props.className)}>
      <form
        aria-label={labels.filtersLabel}
        onSubmit={apply}
        onKeyDown={(event) => {
          // Enter in a field applies, the same in every browser (and a field
          // mid-composition keeps its Enter).
          if (
            event.key === "Enter" &&
            !event.nativeEvent.isComposing &&
            event.target instanceof HTMLInputElement
          ) {
            event.preventDefault();
            setApplied(draft);
          }
        }}
        className={join(
          "flex flex-wrap items-end gap-3",
          props.filtersClassName,
        )}
      >
        <label className={field}>
          {labels.typeFilter}
          <select
            className={input}
            value={draft.type}
            onChange={(e) => setDraft({ ...draft, type: e.target.value })}
          >
            <option value="">{labels.allTypes}</option>
            {typeOptions.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
        <label className={field}>
          {labels.actorFilter}
          <input
            type="text"
            className={input}
            value={draft.actorId}
            onChange={(e) => setDraft({ ...draft, actorId: e.target.value })}
          />
        </label>
        <label className={field}>
          {labels.fromFilter}
          <input
            type="date"
            className={input}
            value={draft.from}
            onChange={(e) => setDraft({ ...draft, from: e.target.value })}
          />
        </label>
        <label className={field}>
          {labels.toFilter}
          <input
            type="date"
            className={input}
            value={draft.to}
            onChange={(e) => setDraft({ ...draft, to: e.target.value })}
          />
        </label>
        <button type="submit" className={button}>
          {labels.applyFilters}
        </button>
        <button type="button" className={button} onClick={clear}>
          {labels.clearFilters}
        </button>
      </form>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={button}
          disabled={!rangeOk || log.exporting}
          aria-describedby={rangeOk ? undefined : hintId}
          onClick={() => void exportAs("csv")}
        >
          {log.exporting ? labels.exporting : labels.exportCsv}
        </button>
        <button
          type="button"
          className={button}
          disabled={!rangeOk || log.exporting}
          aria-describedby={rangeOk ? undefined : hintId}
          onClick={() => void exportAs("jsonl")}
        >
          {log.exporting ? labels.exporting : labels.exportJsonl}
        </button>
        {rangeOk ? null : (
          <span id={hintId} className="text-xs text-muted-foreground">
            {labels.exportRangeHint}
          </span>
        )}
        {log.exportError ? (
          <span role="alert" className="text-sm text-destructive">
            {labels.exportFailed}
          </span>
        ) : null}
      </div>

      <FeedStatus
        loading={log.loading}
        count={log.items.length}
        hasMore={log.hasMore}
        error={log.error}
        labels={labels}
        className={props.statusClassName}
      />

      {log.items.length > 0 ? (
        <table
          aria-label={labels.tableLabel}
          className={join("w-full text-left text-sm", props.tableClassName)}
        >
          <thead className="text-xs text-muted-foreground">
            <tr className="border-b border-border">
              <th scope="col" className="py-2 pr-3 font-medium">
                {labels.columns.date}
              </th>
              <th scope="col" className="py-2 pr-3 font-medium">
                {labels.columns.actor}
              </th>
              <th scope="col" className="py-2 pr-3 font-medium">
                {labels.columns.type}
              </th>
              <th scope="col" className="py-2 pr-3 font-medium">
                {labels.columns.subject}
              </th>
              <th scope="col" className="py-2 pr-3 font-medium">
                {labels.columns.outcome}
              </th>
              <th scope="col" className="py-2 font-medium">
                {labels.columns.ipAddress}
              </th>
            </tr>
          </thead>
          <tbody>
            {log.items.map((item) => {
              const actor = actorNameOf(item, labels);
              const row = join("border-b border-border", props.rowClassName);
              if (renderRow) {
                return (
                  <tr key={item.id} className={row}>
                    {renderRow(item, {
                      actor,
                      sentence: sentenceOf(item, labels),
                    })}
                  </tr>
                );
              }
              const date = asDate(item.occurredAt);
              const cell = join("py-2 pr-3 align-top", props.cellClassName);
              return (
                <tr key={item.id} className={row}>
                  <td className={cell}>
                    <time dateTime={date.toISOString()}>
                      {labels.formatDate(date)}
                    </time>
                  </td>
                  <td className={cell}>
                    {actor}
                    {item.actor?.email ? (
                      <span className="block text-xs text-muted-foreground">
                        {item.actor.email}
                      </span>
                    ) : null}
                  </td>
                  <td className={cell}>
                    <span className="block font-mono text-xs">{item.type}</span>
                    <span className="block text-xs text-muted-foreground">
                      {sentenceOf(item, labels)}
                    </span>
                  </td>
                  <td className={cell}>
                    {onNavigate ? (
                      <SubjectButton
                        type={item.subjectType}
                        id={item.subjectId}
                        labels={labels}
                        onNavigate={() =>
                          onNavigate(
                            { type: item.subjectType, id: item.subjectId },
                            item,
                          )
                        }
                      />
                    ) : (
                      labels.subject({
                        subjectType: item.subjectType,
                        subjectId: item.subjectId,
                      })
                    )}
                  </td>
                  <td className={cell}>{item.outcome}</td>
                  <td
                    className={join(cell, "pr-0")}
                    title={item.userAgent ?? undefined}
                  >
                    {item.ipAddress ?? ""}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}

      {log.hasMore ? (
        <button
          type="button"
          className={button}
          disabled={log.loading}
          onClick={() => void log.loadMore()}
        >
          {log.loading ? labels.loadingMore : labels.loadMore}
        </button>
      ) : null}
    </div>
  );
}
