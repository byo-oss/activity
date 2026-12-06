import type { MyActivityItem } from "../types";
import {
  type ClientResult,
  type UsePagedActivityResult,
  usePagedActivity,
} from "./use-activity-feed";

/**
 * The part of a better-auth client (`createAuthClient({ plugins:
 * [activityClient()] })`) `useMyActivity` calls.
 */
export type MyActivityClientLike = {
  activity: {
    mine: (input: {
      query: { cursor?: string; limit?: number };
    }) => ClientResult;
  };
};

export type UseMyActivityResult = UsePagedActivityResult<MyActivityItem>;

/**
 * The signed-in user's own activity (`listMyActivity`): newest first,
 * `loadMore` appends the next page. The client is an argument (no global).
 * Changing `limit` resets the list.
 */
export function useMyActivity(input: {
  client: MyActivityClientLike;
  /** Page size, 1 to 100 (the server's default is 50). */
  limit?: number;
}): UseMyActivityResult {
  const { client, limit } = input;
  const fetchPage = (cursor: string | undefined) =>
    client.activity.mine({
      query: {
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
    });
  return usePagedActivity<MyActivityItem>({
    key: JSON.stringify([limit ?? null]),
    fetchPage,
  });
}
