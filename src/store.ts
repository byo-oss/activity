import type { DBTransactionAdapter, Where } from "@better-auth/core/db/adapter";
import { audienceFor } from "./audience";
import { type ActivityInstance, loggerOf, requireContext } from "./instance";
import { ACTIVITY_MODEL } from "./schema";
import type { ActivityDraft, ActivityRow, WriteResult } from "./types";

/**
 * Cloudflare D1 binds at most 100 parameters per query, so `in` lists are
 * split into chunks that leave room for the rest of the where clause (§2.7).
 */
export const IN_CHUNK = 90;

const taggedQueries = new WeakSet<object>();

/**
 * Marks a query object as issued by activity. The strict adapter wrapper in
 * `test-utils.ts` checks every `activityEvent` call and, for other models
 * (`user`, `member`, `organization`), only queries marked here, so
 * better-auth's and other plugins' own queries pass untouched. Costs nothing
 * in production. Every store query on `user`, `member` and `organization`
 * goes through it.
 */
export function markActivityQuery<T extends object>(query: T): T {
  taggedQueries.add(query);
  return query;
}

/** Whether `markActivityQuery` marked this query object. */
export function isActivityQuery(query: unknown): boolean {
  return (
    typeof query === "object" && query !== null && taggedQueries.has(query)
  );
}

/** Every adapter call of the deferred write, `record` and the read endpoints. */
export interface ActivityStore {
  insert(row: ActivityRow): Promise<void>;
  /** Always selects `id` and `occurredAt`. */
  findMany(args: {
    where: Where[];
    limit: number;
    offset?: number;
    sortBy: { field: "occurredAt" | "id"; direction: "asc" | "desc" };
  }): Promise<ActivityRow[]>;
  deleteMany(where: Where[]): Promise<number>;
  updateMany(
    where: Where[],
    update: Partial<Pick<ActivityRow, "ipAddress" | "userAgent">>,
  ): Promise<number>;
  userExists(userId: string): Promise<boolean>;
  orgExists(organizationId: string): Promise<boolean>;
  isMember(userId: string, organizationId: string): Promise<boolean>;
  userIdByEmail(email: string): Promise<string | null>;
  /** Chunked at most 90 ids per query. */
  users(
    ids: string[],
  ): Promise<
    Map<string, { name: string; image: string | null; email: string }>
  >;
  /** Current members only, chunked at most 90 ids per query. */
  memberEmails(
    organizationId: string,
    userIds: string[],
  ): Promise<Map<string, string>>;
}

const PREFIX = "[@byo-oss/activity]";

/** Every column, so Postgres always has `id` and the sort column `occurredAt`. */
const ROW_FIELDS = [
  "id",
  "type",
  "source",
  "occurredAt",
  "recordedAt",
  "organizationId",
  "audience",
  "actorType",
  "actorId",
  "userId",
  "subjectType",
  "subjectId",
  "data",
  "outcome",
  "ipAddress",
  "userAgent",
] as const satisfies readonly (keyof ActivityRow)[];

/** Unique ids in chunks of at most `IN_CHUNK`; none for an empty list. */
function chunks(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids)];
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    out.push(unique.slice(i, i + IN_CHUNK));
  }
  return out;
}

/**
 * `getCurrentAdapter`-backed; no I/O at construction. Each call asks
 * `getAdapter` again, so a call made inside the app's transaction joins it.
 */
export function createActivityStore(
  getAdapter: () => Promise<DBTransactionAdapter>,
): ActivityStore {
  const exists = async (model: string, where: Where[]) =>
    (await (
      await getAdapter()
    ).findOne(markActivityQuery({ model, where, select: ["id"] }))) !== null;

  const store: ActivityStore = {
    async insert(row) {
      const adapter = await getAdapter();
      // An empty id (better-auth's `generateId` is off or `serial`) lets the
      // adapter make one, which is written back onto the row.
      const { id, ...rest } = row;
      const created = id
        ? await adapter.create<ActivityRow>({
            model: ACTIVITY_MODEL,
            data: row,
            forceAllowId: true,
          })
        : await adapter.create<Omit<ActivityRow, "id">, ActivityRow>({
            model: ACTIVITY_MODEL,
            data: rest,
          });
      if (!id) row.id = String(created.id);
    },

    async findMany({ where, limit, offset, sortBy }) {
      const rows = await (await getAdapter()).findMany<ActivityRow>({
        model: ACTIVITY_MODEL,
        where,
        limit,
        ...(offset !== undefined ? { offset } : {}),
        sortBy,
        select: [...ROW_FIELDS],
      });
      // Adapters without native JSON (memory, SQLite, MySQL) revive ISO
      // strings in `data` as Dates (better-auth's safeJSONParse); Postgres
      // doesn't. Round-trip so `data` holds ISO strings on every adapter.
      for (const row of rows) {
        row.data = JSON.parse(JSON.stringify(row.data ?? {}));
      }
      return rows;
    },

    async deleteMany(where) {
      return (await getAdapter()).deleteMany({ model: ACTIVITY_MODEL, where });
    },

    async updateMany(where, update) {
      return (await getAdapter()).updateMany({
        model: ACTIVITY_MODEL,
        where,
        update,
      });
    },

    userExists: (userId) => exists("user", [{ field: "id", value: userId }]),

    orgExists: (organizationId) =>
      exists("organization", [{ field: "id", value: organizationId }]),

    isMember: (userId, organizationId) =>
      exists("member", [
        { field: "userId", value: userId },
        { field: "organizationId", value: organizationId },
      ]),

    async userIdByEmail(email) {
      // better-auth stores emails lowercased
      const user = await (await getAdapter()).findOne<{ id: string }>(
        markActivityQuery({
          model: "user",
          where: [{ field: "email", value: email.toLowerCase() }],
          select: ["id"],
        }),
      );
      return user?.id ?? null;
    },

    async users(ids) {
      const found = new Map<
        string,
        { name: string; image: string | null; email: string }
      >();
      for (const chunk of chunks(ids)) {
        const rows = await (await getAdapter()).findMany<{
          id: string;
          name: string;
          image?: string | null;
          email: string;
        }>(
          markActivityQuery({
            model: "user",
            where: [{ field: "id", operator: "in", value: chunk }],
            limit: chunk.length,
            select: ["id", "name", "image", "email"],
          }),
        );
        for (const user of rows) {
          found.set(user.id, {
            name: user.name,
            image: user.image ?? null,
            email: user.email,
          });
        }
      }
      return found;
    },

    async memberEmails(organizationId, userIds) {
      const memberIds: string[] = [];
      for (const chunk of chunks(userIds)) {
        const members = await (await getAdapter()).findMany<{
          userId: string;
        }>(
          markActivityQuery({
            model: "member",
            where: [
              { field: "organizationId", value: organizationId },
              { field: "userId", operator: "in", value: chunk },
            ],
            limit: chunk.length,
            select: ["id", "userId"],
          }),
        );
        for (const member of members) memberIds.push(member.userId);
      }
      const users = await store.users(memberIds);
      const emails = new Map<string, string>();
      for (const [id, user] of users) emails.set(id, user.email);
      return emails;
    },
  };
  return store;
}

/** `data` with `Date`s as ISO strings; over 8 KB serialized, `{ truncated: true }`. */
const MAX_DATA_BYTES = 8 * 1024;

function serializeData(
  instance: ActivityInstance,
  draft: ActivityDraft,
): Record<string, unknown> {
  const json = JSON.stringify(draft.data ?? {});
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > MAX_DATA_BYTES) {
    loggerOf(instance).warn(
      `${PREFIX} ${draft.type} data is ${bytes} bytes serialized (over ${MAX_DATA_BYTES}); stored as { truncated: true }`,
    );
    return { truncated: true };
  }
  return JSON.parse(json) as Record<string, unknown>;
}

/** The fields the deletion checks read. */
type Checked = Pick<
  ActivityRow,
  | "audience"
  | "organizationId"
  | "actorType"
  | "actorId"
  | "userId"
  | "ipAddress"
  | "userAgent"
>;

/**
 * What deletes have removed that the row depends on:
 * - `row`: a `user` row's user, or (with `organizationCleanup` on) the
 *   row's org, is gone, so the row must not exist;
 * - `client`: the acting user is gone, so the row keeps no IP or user agent
 *   (only asked when it has one).
 */
async function deletionsAffecting(
  instance: ActivityInstance,
  row: Checked,
): Promise<{ row: boolean; client: boolean }> {
  const { store } = instance;
  const gone = new Map<string, Promise<boolean>>();
  const userGone = (userId: string) => {
    let answer = gone.get(userId);
    if (!answer) {
      answer = store.userExists(userId).then((exists) => !exists);
      gone.set(userId, answer);
    }
    return answer;
  };

  if (row.audience === "user" && (await userGone(row.userId ?? ""))) {
    return { row: true, client: true };
  }
  if (
    row.organizationId &&
    instance.options.organizationCleanup &&
    !(await store.orgExists(row.organizationId))
  ) {
    return { row: true, client: true };
  }
  const client =
    row.actorType === "user" &&
    row.actorId !== null &&
    (row.ipAddress !== null || row.userAgent !== null) &&
    (await userGone(row.actorId));
  return { row: false, client };
}

/**
 * classify, audienceFor, the invariant, the deletion checks, the insert, the
 * deletion checks again, then `onRecord` (tracked, not awaited) with the
 * row as stored. Catches and logs everything: an error before or during the
 * insert (the adapter's, or a throwing `classify`) returns `failed`. An error
 * in the checks after the insert keeps the row: it returns `{ id }` and calls
 * `onRecord`, unless the re-check had decided the row must go and the delete
 * fails twice, which returns `failed`.
 *
 * Deletion checks: no `user` row about a deleted user, no row in a deleted
 * org (with `organizationCleanup` on), and no IP or user agent of a deleted
 * acting user. A delete that lands between the first check and the insert
 * is caught by the second check, which deletes the row or clears its IP and
 * user agent. A user delete that lands after the second check runs its own
 * cleanup after it commits, and that cleanup finds the row: the insert was
 * committed before the second check, because the deferred capture write
 * starts on the base adapter, outside any caller's transaction. Inline
 * callers (`recordActivity`, `record`) join the caller's transaction, if any.
 *
 * Exception: an organization delete (or `deleteOrganizationData`) that runs
 * inside the app's own transaction does its cleanup through the store, so it
 * joins that transaction and runs before it commits. Neither check, both on
 * the base adapter, sees that uncommitted delete, so a row inserted after the
 * cleanup ran survives the commit.
 */
export async function writeActivity(
  instance: ActivityInstance,
  draft: ActivityDraft,
): Promise<WriteResult> {
  try {
    const decision = audienceFor(draft, instance.options.classify ?? undefined);
    if ("drop" in decision) return { id: null, reason: "dropped" };
    if ("invalid" in decision) {
      return {
        id: null,
        reason: "invalid",
        code: "ACTIVITY_AUDIENCE_INVALID",
      };
    }
    const checked: Checked = {
      audience: decision.audience,
      organizationId: draft.organizationId ?? null,
      actorType: draft.actorType,
      actorId: draft.actorId ?? null,
      userId: draft.userId ?? null,
      ipAddress: draft.ipAddress ?? null,
      userAgent: draft.userAgent ?? null,
    };
    const before = await deletionsAffecting(instance, checked);
    if (before.row) return { id: null, reason: "dropped" };
    if (before.client) {
      checked.ipAddress = null;
      checked.userAgent = null;
    }

    const generated = requireContext(instance).generateId({
      model: ACTIVITY_MODEL as never,
    });
    const row: ActivityRow = {
      id: typeof generated === "string" ? generated : "",
      type: draft.type,
      source: draft.source,
      occurredAt: draft.occurredAt,
      recordedAt: new Date(),
      subjectType: draft.subjectType,
      subjectId: draft.subjectId,
      data: serializeData(instance, draft),
      outcome: draft.outcome,
      ...checked,
    };
    const { store } = instance;
    await store.insert(row);

    // The row is stored from here on. An error below never reports it failed
    // (a caller who retries would write it twice, and `onRecord` would miss
    // it), unless the row must go and can't be deleted.
    const byId: Where[] = [{ field: "id", value: row.id }];
    let mustGo = false;
    let mustClear = false;
    try {
      const after = await deletionsAffecting(instance, row);
      if (after.row) {
        mustGo = true;
        await store.deleteMany(byId);
        return { id: null, reason: "dropped" };
      }
      if (after.client) {
        mustClear = true;
        await store.updateMany(byId, { ipAddress: null, userAgent: null });
      }
    } catch (error) {
      loggerOf(instance).error(
        `${PREFIX} the check after inserting ${draft.type} row ${row.id} failed`,
        error,
      );
      if (mustGo) {
        try {
          await store.deleteMany(byId);
          return { id: null, reason: "dropped" };
        } catch (retry) {
          loggerOf(instance).error(
            `${PREFIX} deleting ${draft.type} row ${row.id}, which must not exist, failed`,
            retry,
          );
          return { id: null, reason: "failed" };
        }
      }
      if (mustClear) {
        try {
          await store.updateMany(byId, { ipAddress: null, userAgent: null });
        } catch (retry) {
          loggerOf(instance).error(
            `${PREFIX} clearing the IP and user agent of ${draft.type} row ${row.id}, whose actor was deleted, failed`,
            retry,
          );
        }
      }
    }
    // The mirror never gets a deleted actor's IP or user agent, whatever the
    // update did.
    if (mustClear) {
      row.ipAddress = null;
      row.userAgent = null;
    }

    const { onRecord } = instance.options;
    if (onRecord) {
      void instance.track(Promise.resolve().then(() => onRecord(row)));
    }
    return { id: row.id };
  } catch (error) {
    loggerOf(instance).error(
      `${PREFIX} writing a ${draft.type} row failed`,
      error,
    );
    return { id: null, reason: "failed" };
  }
}
