import { useCallback, useEffect, useRef, useState } from "react";
import type { ActivityItem } from "../types";

/** A better-auth fetch result. */
export type ClientResult<T = unknown> = Promise<
  | { data: T; error: null }
  | { data: null; error: { status: number; message?: string } }
>;

/**
 * The part of a better-auth client (`createAuthClient({ plugins:
 * [activityClient()] })`) `useActivityFeed` calls.
 */
export type ActivityFeedClientLike = {
  activity: {
    feed: (input: {
      query: { organizationId: string; cursor?: string; limit?: number };
    }) => ClientResult;
  };
};

/** What the three hooks return. */
export type UsePagedActivityResult<T> = {
  /** Every row loaded so far, newest first. Empty while the first page loads. */
  items: T[];
  /** True while any request (first page, `loadMore`, `refresh`) is in flight. */
  loading: boolean;
  /** The last failed request. Cleared by the next successful one. */
  error: Error | null;
  /** False when the last page was the final one (and before the first answer). */
  hasMore: boolean;
  /** Appends the next page. A no-op without a next page or while a request is in flight. */
  loadMore: () => Promise<void>;
  /** Re-reads the first page and replaces the list; the old rows stay visible meanwhile. */
  refresh: () => Promise<void>;
};

export type UseActivityFeedResult = UsePagedActivityResult<ActivityItem>;

type Page<T> = { items: T[]; nextCursor: string | null };

type State<T> = {
  key: string;
  items: T[];
  nextCursor: string | null;
  error: Error | null;
  settled: boolean;
  busy: boolean;
};

function toError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  return new Error(typeof cause === "string" ? cause : "Request failed");
}

/**
 * The paging engine behind `useActivityFeed`, `useAuditLog` and
 * `useMyActivity` (shared, not part of the public API). `key` identifies
 * what is being listed: when it changes the list resets and the first page
 * loads again. Only the newest request may write state.
 */
export function usePagedActivity<T>(args: {
  key: string;
  fetchPage: (cursor: string | undefined) => ClientResult;
}): UsePagedActivityResult<T> {
  const { key } = args;
  const [state, setState] = useState<State<T>>({
    key,
    items: [],
    nextCursor: null,
    error: null,
    settled: false,
    busy: true,
  });

  // The latest values, without re-running the load when their identity changes.
  const fetchRef = useRef(args.fetchPage);
  fetchRef.current = args.fetchPage;
  const stateRef = useRef(state);
  stateRef.current = state;
  const requestId = useRef(0);
  // Set synchronously, so two calls in one tick see each other (state does not).
  const inFlight = useRef(false);

  const run = useCallback(
    async (kind: "first" | "more" | "refresh"): Promise<void> => {
      const id = ++requestId.current;
      inFlight.current = true;
      const before = stateRef.current;
      const fresh = kind === "first" || before.key !== key;
      const cursor = kind === "more" ? before.nextCursor : null;
      setState((previous) =>
        fresh
          ? {
              key,
              items: [],
              nextCursor: null,
              error: null,
              settled: false,
              busy: true,
            }
          : { ...previous, busy: true },
      );
      let page: Page<T> | null = null;
      let error: Error | null = null;
      try {
        const result = await fetchRef.current(cursor ?? undefined);
        if (result.error) {
          error = Object.assign(
            new Error(
              result.error.message ??
                `Request failed with status ${result.error.status}`,
            ),
            { status: result.error.status },
          );
        } else {
          page = result.data as Page<T>;
        }
      } catch (cause) {
        error = toError(cause);
      }
      if (id !== requestId.current) return;
      inFlight.current = false;
      setState((previous) => {
        // A failed request keeps what was already loaded.
        if (!page) return { ...previous, error, settled: true, busy: false };
        return {
          key,
          items:
            kind === "more" ? [...previous.items, ...page.items] : page.items,
          nextCursor: page.nextCursor ?? null,
          error: null,
          settled: true,
          busy: false,
        };
      });
    },
    [key],
  );

  useEffect(() => {
    void run("first");
    return () => {
      // Drop an answer that arrives after unmount or a change of what is listed.
      requestId.current++;
      inFlight.current = false;
    };
  }, [run]);

  const current = state.key === key;
  const loadMore = useCallback(async (): Promise<void> => {
    const latest = stateRef.current;
    if (inFlight.current || latest.key !== key || latest.nextCursor === null)
      return;
    await run("more");
  }, [key, run]);
  const refresh = useCallback(() => run("refresh"), [run]);

  return {
    items: current ? state.items : [],
    loading: !current || state.busy,
    error: current ? state.error : null,
    hasMore: current && state.nextCursor !== null,
    loadMore,
    refresh,
  };
}

/**
 * The organization feed (`listActivity`, permission `activity:read`): newest
 * first, `loadMore` appends the next page. The client is an argument (no
 * global). Changing `organizationId` or `limit` resets the list.
 */
export function useActivityFeed(input: {
  client: ActivityFeedClientLike;
  organizationId: string;
  /** Page size, 1 to 100 (the server's default is 50). */
  limit?: number;
}): UseActivityFeedResult {
  const { client, organizationId, limit } = input;
  const fetchPage = (cursor: string | undefined) =>
    client.activity.feed({
      query: {
        organizationId,
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
    });
  return usePagedActivity<ActivityItem>({
    key: JSON.stringify([organizationId, limit ?? null]),
    fetchPage,
  });
}
