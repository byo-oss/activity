import type { Where } from "@better-auth/core/db/adapter";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import { decodeCursor, encodeCursor, readPage } from "./cursor";
import { type ActivityInstance, instanceOf, loggerOf } from "./instance";
import { type ActivityStore, IN_CHUNK } from "./store";
import type { ActivityRow } from "./types";

const PREFIX = "[@byo-oss/activity]";

/** One `hooks.after` entry, as better-auth plugins declare them. */
export type AfterHook = NonNullable<
  NonNullable<BetterAuthPlugin["hooks"]>["after"]
>[number];

/** `databaseHooks.user.delete.after`. */
export type UserDeleteHook = NonNullable<
  NonNullable<
    NonNullable<
      NonNullable<BetterAuthOptions["databaseHooks"]>["user"]
    >["delete"]
  >["after"]
>;

/** Any better-auth instance (your `auth`). Loose on purpose. */
export type AuthWithContext = {
  options: { plugins?: readonly unknown[] | undefined };
  $context: Promise<object>;
};

/** Rows read per batch by the deletes, and `processActivityRetention`'s default. */
const BATCH = 500;

/** Rows per page of `exportActivityData`. */
const EXPORT_PAGE = 500;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes one batch of matching rows, oldest first: a `findMany` of at most
 * `limit` rows, then `deleteMany` by id in chunks of at most `IN_CHUNK`
 * (§2.7). Returns how many it found and how many the deletes removed.
 */
async function deleteBatch(
  store: ActivityStore,
  where: Where[],
  limit: number,
): Promise<{ found: number; deleted: number }> {
  const rows = await store.findMany({
    where,
    limit,
    sortBy: { field: "occurredAt", direction: "asc" },
  });
  let deleted = 0;
  for (let i = 0; i < rows.length; i += IN_CHUNK) {
    const ids = rows.slice(i, i + IN_CHUNK).map((row) => row.id);
    deleted += await store.deleteMany([
      { field: "id", operator: "in", value: ids },
    ]);
  }
  return { found: rows.length, deleted };
}

/**
 * Deletes every matching row in batches. Stops after a batch shorter than
 * the limit, so a delete that removes nothing can't loop forever.
 */
async function deleteAll(store: ActivityStore, where: Where[]): Promise<void> {
  for (;;) {
    const { found } = await deleteBatch(store, where, BATCH);
    if (found < BATCH) return;
  }
}

/** The organization's rows, every audience. */
const organizationRows = (organizationId: string): Where[] => [
  { field: "organizationId", value: organizationId },
];

/**
 * Deletes every row of an organization (every audience) through
 * `getCurrentAdapter`, so it joins a caller's transaction. Works with
 * `organizationCleanup: false` too, where `byo` leaves it out. Also
 * `byo.deleteOrganizationData`.
 *
 * Throws without the activity plugin, for an empty `organizationId`, and on
 * a database error.
 */
export async function deleteOrganizationData(
  auth: AuthWithContext,
  organizationId: string,
): Promise<void> {
  await auth.$context;
  const instance = instanceOf(auth);
  if (typeof organizationId !== "string" || organizationId === "") {
    throw new Error(
      `${PREFIX} deleteOrganizationData needs a non-empty organizationId`,
    );
  }
  await deleteAll(instance.store, organizationRows(organizationId));
}

/**
 * `databaseHooks.user.delete.after`, returned from `init`:
 * - deletes the user's `user`-audience rows, whatever the org;
 * - clears `ipAddress` and `userAgent` on rows the user acted in;
 * - keeps their org rows, with the bare id.
 *
 * Errors are logged, never thrown: the user is already deleted.
 */
export function userDeleteHook(instance: ActivityInstance): UserDeleteHook {
  return async (user) => {
    const userId = (user as { id?: unknown } | null | undefined)?.id;
    if (typeof userId !== "string" || userId === "") return;
    try {
      await deleteAll(instance.store, [
        { field: "userId", value: userId },
        { field: "audience", value: "user" },
      ]);
      await instance.store.updateMany([{ field: "actorId", value: userId }], {
        ipAddress: null,
        userAgent: null,
      });
    } catch (error) {
      loggerOf(instance).error(
        `${PREFIX} removing activity of deleted user ${userId} failed`,
        error,
      );
    }
  };
}

/** The deleted organization's id from `/organization/delete`'s response, if any. */
function deletedOrganizationId(returned: unknown): string | null {
  if (typeof returned !== "object" || returned === null) return null;
  const id = (returned as { id?: unknown }).id;
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * The `hooks.after` entry for `/organization/delete`, installed when
 * `organizationCleanup` is on:
 * - skips when the response is an `APIError` (the hook also runs after a
 *   refused or failed call);
 * - takes the org id from the returned organization, never the body;
 * - awaits the delete, and logs a failure without failing the response:
 *   the organization is already gone, and `deleteOrganizationData` can be
 *   run again.
 */
export function orgCleanupRule(instance: ActivityInstance): AfterHook {
  return {
    matcher: (ctx) => ctx.path === "/organization/delete",
    handler: createAuthMiddleware(async (ctx) => {
      const returned: unknown = ctx.context.returned;
      if (isAPIError(returned)) return;
      const organizationId = deletedOrganizationId(returned);
      if (!organizationId) return;
      try {
        await deleteAll(instance.store, organizationRows(organizationId));
      } catch (error) {
        loggerOf(instance).error(
          `${PREFIX} cleanup after /organization/delete failed for organization ${organizationId}; run deleteOrganizationData to retry`,
          error,
        );
      }
    }),
  };
}

/**
 * Deletes rows older than `retentionDays`, oldest first: one `findMany` of
 * `batchSize` rows (default 500), then `deleteMany` in id chunks of at most
 * 90. `deleted` sums the delete counts; `hasMore` is true when the batch was
 * full (the next call may then find nothing). With no `retentionDays`,
 * `{ deleted: 0, hasMore: false }`.
 */
export async function processActivityRetention(
  instance: ActivityInstance,
  options: { batchSize?: number },
): Promise<{ deleted: number; hasMore: boolean }> {
  const days = instance.options.retentionDays;
  if (days === null) return { deleted: 0, hasMore: false };
  const batchSize = options.batchSize ?? BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(
      `${PREFIX} processActivityRetention needs a batchSize that is an integer of at least 1, got ${String(batchSize)}`,
    );
  }
  const cutoff = new Date(Date.now() - days * DAY_MS);
  const { found, deleted } = await deleteBatch(
    instance.store,
    [{ field: "occurredAt", operator: "lt", value: cutoff }],
    batchSize,
  );
  return { deleted, hasMore: found === batchSize };
}

/**
 * One page (500 rows) of every row, every audience, oldest first, for the
 * data's owner (§9.3). Pass `nextCursor` back as `cursor` until it is
 * `null`. With `organizationId`, only that org's rows (its `user`-audience
 * rows included). Emails are the actor's and the user's where the user
 * still exists. IPs and user agents are included.
 *
 * It returns rows an org admin may not read: never expose it as an org
 * endpoint. Throws `ACTIVITY_CURSOR_INVALID` for a malformed cursor.
 */
export async function exportActivityData(
  auth: AuthWithContext,
  options: { organizationId?: string; cursor?: string },
): Promise<{
  rows: (ActivityRow & {
    actorEmail: string | null;
    userEmail: string | null;
  })[];
  nextCursor: string | null;
}> {
  await auth.$context;
  const { store } = instanceOf(auth);
  const page = await readPage(store, {
    where:
      options.organizationId !== undefined
        ? organizationRows(options.organizationId)
        : [],
    limit: EXPORT_PAGE,
    cursor: options.cursor !== undefined ? decodeCursor(options.cursor) : null,
    direction: "asc",
  });
  const ids: string[] = [];
  for (const row of page.items) {
    if (row.actorId) ids.push(row.actorId);
    if (row.userId) ids.push(row.userId);
  }
  const users = await store.users(ids);
  return {
    rows: page.items.map((row) => ({
      ...row,
      actorEmail: (row.actorId && users.get(row.actorId)?.email) || null,
      userEmail: (row.userId && users.get(row.userId)?.email) || null,
    })),
    nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
  };
}
