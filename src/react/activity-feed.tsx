import type { ReactNode } from "react";
import type { ActivityItem } from "../types";
import {
  type ActivityLabelOverrides,
  type ActivityLabels,
  actorNameOf,
  asDate,
  errorTextOf,
  join,
  resolveLabels,
  sentenceOf,
} from "./labels";
import {
  type ActivityFeedClientLike,
  useActivityFeed,
} from "./use-activity-feed";

/** The subject a row is about, handed to `onNavigate`. */
export type ActivitySubject = { type: string; id: string };

/** What `renderItem` gets besides the row: the defaults it can reuse. */
export type ActivityFeedItemParts = {
  /** The actor's name, "System" or "Deleted user". */
  actor: string;
  /** The default sentence for the row's type. */
  sentence: string;
  /** The default time element. */
  time: ReactNode;
  /** The default subject link, or null without `onNavigate`. */
  subject: ReactNode;
};

export type ActivityFeedProps = {
  /** Your better-auth client (`createAuthClient({ plugins: [activityClient()] })`). */
  client: ActivityFeedClientLike;
  organizationId: string;
  /** Page size, 1 to 100. */
  limit?: number;
  /** Replaces the content of one list item. The `<li>` itself stays. */
  renderItem?: (item: ActivityItem, parts: ActivityFeedItemParts) => ReactNode;
  /** Makes each row's subject a button that calls this. */
  onNavigate?: (subject: ActivitySubject, item: ActivityItem) => void;
  /** Overrides any default string; `sentences` merges key by key. */
  labels?: ActivityLabelOverrides;
  /** Classes on the outer element. */
  className?: string;
  /** Classes on the `<ul>`. */
  listClassName?: string;
  /** Classes on each `<li>`. */
  itemClassName?: string;
  /** Classes on the status line (the live region). */
  statusClassName?: string;
  /** Classes on the load more button. */
  buttonClassName?: string;
};

/**
 * The organization feed (`listActivity`) as a list: one sentence per row, with
 * the time and, with `onNavigate`, a subject button. On shadcn tokens.
 *
 * The status line is a polite live region (`aria-live="polite"`), so a new
 * result count is announced. Load more is a button, reachable by keyboard.
 */
export function ActivityFeed(props: ActivityFeedProps): ReactNode {
  const { client, organizationId, limit, renderItem, onNavigate } = props;
  const labels = resolveLabels(props.labels);
  const feed = useActivityFeed({ client, organizationId, limit });
  return (
    <div className={join("w-full space-y-3", props.className)}>
      <FeedStatus
        loading={feed.loading}
        count={feed.items.length}
        hasMore={feed.hasMore}
        error={feed.error}
        labels={labels}
        className={props.statusClassName}
      />
      {feed.items.length > 0 ? (
        <ul
          aria-label={labels.feedLabel}
          className={join("divide-y divide-border", props.listClassName)}
        >
          {feed.items.map((item) => {
            const date = asDate(item.occurredAt);
            const parts: ActivityFeedItemParts = {
              actor: actorNameOf(item, labels),
              sentence: sentenceOf(item, labels),
              time: (
                <time
                  dateTime={date.toISOString()}
                  className="text-xs text-muted-foreground"
                >
                  {labels.formatDate(date)}
                </time>
              ),
              subject: onNavigate ? (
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
              ) : null,
            };
            return (
              <li
                key={item.id}
                className={join(
                  "flex flex-col gap-1 py-3",
                  props.itemClassName,
                )}
              >
                {renderItem ? (
                  renderItem(item, parts)
                ) : (
                  <>
                    <span className="text-sm text-foreground">
                      {parts.sentence}
                    </span>
                    <span className="flex flex-wrap items-center gap-2">
                      {parts.time}
                      {parts.subject}
                    </span>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {feed.hasMore ? (
        <button
          type="button"
          disabled={feed.loading}
          onClick={() => void feed.loadMore()}
          className={join(
            "inline-flex h-9 items-center rounded-md border border-input bg-background px-3 text-sm text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
            props.buttonClassName,
          )}
        >
          {feed.loading ? labels.loadingMore : labels.loadMore}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The status line shared by both components: the polite live region holds the
 * loading text or the count (it is always mounted, so changes are announced),
 * and a failed request or an empty list is shown next to it. Internal.
 */
export function FeedStatus(props: {
  loading: boolean;
  count: number;
  hasMore: boolean;
  error: Error | null;
  labels: ActivityLabels;
  className?: string;
}): ReactNode {
  const { loading, count, hasMore, error, labels } = props;
  const first = loading && count === 0;
  return (
    <div className="space-y-1">
      <p
        aria-live="polite"
        aria-atomic="true"
        className={join("text-sm text-muted-foreground", props.className)}
      >
        {first
          ? labels.loading
          : count === 0 && !error
            ? labels.empty
            : count > 0
              ? labels.count({ count, hasMore })
              : ""}
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {errorTextOf(error, labels)}
        </p>
      ) : null}
    </div>
  );
}

/** A subject shown as a button that calls `onNavigate`. Internal. */
export function SubjectButton(props: {
  type: string;
  id: string;
  labels: ActivityLabels;
  onNavigate: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      onClick={props.onNavigate}
      className="text-xs text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {props.labels.subject({ subjectType: props.type, subjectId: props.id })}
    </button>
  );
}
