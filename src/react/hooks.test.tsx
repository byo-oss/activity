// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { afterEach, describe, expect, it } from "vitest";
import { activityClient } from "../client";
import {
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
  type TestRole,
  type TestUser,
} from "../test-utils";
import type { ActivityRow } from "../types";
import { useActivityFeed } from "./use-activity-feed";
import { useAuditLog } from "./use-audit-log";
import { useMyActivity } from "./use-my-activity";

// The hooks run against a real better-auth server: the client's custom fetch
// hands each request to `auth.handler`, with the caller's session cookie.

afterEach(cleanup);

const BASE = Date.UTC(2026, 10, 1);
let seq = 0;

function row(overrides: Partial<ActivityRow> = {}): ActivityRow {
  seq += 1;
  return {
    id: `row_${String(seq).padStart(5, "0")}`,
    type: "acme.thing.happened",
    source: "app",
    occurredAt: new Date(BASE + seq * 1000),
    recordedAt: new Date(BASE + seq * 1000),
    organizationId: null,
    audience: "organization",
    actorType: "user",
    actorId: null,
    userId: null,
    subjectType: "thing",
    subjectId: `thing_${seq}`,
    data: { n: seq },
    outcome: "ok",
    ipAddress: "203.0.113.7",
    userAgent: "Agent/1.0",
    ...overrides,
  };
}

async function setup() {
  const ctx = makeAuth();
  await ctx.auth.$context;
  const { organizationId, owner } = await seedOrg(ctx.auth);
  const as = async (role: TestRole) => {
    const user = await seedUser(ctx.auth);
    await seedMember(ctx.auth, { organizationId, userId: user.user.id, role });
    return user;
  };
  const insert = async (...rows: ActivityRow[]) => {
    for (const r of rows) await ctx.instance.store.insert(r);
  };
  /** A client whose requests go to the server as `caller`; `urls` records them. */
  const clientFor = (caller: TestUser) => {
    const urls: string[] = [];
    const client = createAuthClient({
      baseURL: "http://localhost:3000",
      plugins: [organizationClient(), activityClient()],
      fetchOptions: {
        customFetchImpl: async (input, init) => {
          const request = new Request(input, init);
          urls.push(request.url);
          request.headers.set("cookie", caller.headers.get("cookie") ?? "");
          return ctx.auth.handler(request);
        },
      },
    });
    return { client, urls };
  };
  return { ctx, organizationId, owner, as, insert, clientFor };
}

/** `count` feed rows in the organization, oldest first. */
function feedRows(organizationId: string, count: number, actorId?: string) {
  return Array.from({ length: count }, () =>
    row({ organizationId, actorId: actorId ?? null }),
  );
}

describe("useActivityFeed", () => {
  it("loads the newest page first, with the actor resolved", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    const rows = feedRows(organizationId, 3, owner.user.id);
    await insert(...rows);
    const { client } = clientFor(owner);

    const { result } = renderHook(() =>
      useActivityFeed({ client, organizationId }),
    );
    expect(result.current.loading).toBe(true);
    expect(result.current.items).toEqual([]);
    expect(result.current.hasMore).toBe(false);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.items.map((i) => i.id)).toEqual(
      [...rows].reverse().map((r) => r.id),
    );
    expect(result.current.items[0]).toMatchObject({
      type: "acme.thing.happened",
      actorId: owner.user.id,
      actor: { name: owner.user.name },
    });
    expect(result.current.hasMore).toBe(false);
  });

  it("pages with loadMore until the end, with no duplicates", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    const rows = feedRows(organizationId, 5);
    await insert(...rows);
    const { client, urls } = clientFor(owner);

    const { result } = renderHook(() =>
      useActivityFeed({ client, organizationId, limit: 2 }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toHaveLength(2);
    expect(result.current.hasMore).toBe(true);

    await act(() => result.current.loadMore());
    expect(result.current.items).toHaveLength(4);
    expect(result.current.hasMore).toBe(true);

    await act(() => result.current.loadMore());
    expect(result.current.items.map((i) => i.id)).toEqual(
      [...rows].reverse().map((r) => r.id),
    );
    expect(result.current.hasMore).toBe(false);

    const requests = urls.length;
    await act(() => result.current.loadMore());
    expect(urls).toHaveLength(requests);
    expect(result.current.items).toHaveLength(5);
  });

  it("runs one request when loadMore is called twice at once", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(...feedRows(organizationId, 6));
    const { client, urls } = clientFor(owner);
    const { result } = renderHook(() =>
      useActivityFeed({ client, organizationId, limit: 2 }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    const before = urls.length;

    await act(async () => {
      await Promise.all([result.current.loadMore(), result.current.loadMore()]);
    });
    expect(urls).toHaveLength(before + 1);
    expect(result.current.items).toHaveLength(4);
  });

  it("refresh replaces the list with the newest rows", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(...feedRows(organizationId, 3));
    const { client } = clientFor(owner);
    const { result } = renderHook(() =>
      useActivityFeed({ client, organizationId, limit: 2 }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => result.current.loadMore());
    expect(result.current.items).toHaveLength(3);

    const [newest] = feedRows(organizationId, 1);
    await insert(newest as ActivityRow);
    await act(() => result.current.refresh());
    expect(result.current.items).toHaveLength(2);
    expect(result.current.items[0]?.id).toBe(newest?.id);
    expect(result.current.hasMore).toBe(true);
  });

  it("starts over when the organization changes", async () => {
    const { ctx, organizationId, owner, insert, clientFor } = await setup();
    const other = await seedOrg(ctx.auth, { owner });
    const first = feedRows(organizationId, 2);
    const second = feedRows(other.organizationId, 1);
    await insert(...first, ...second);
    const { client } = clientFor(owner);

    const { result, rerender } = renderHook(
      (props: { organizationId: string }) =>
        useActivityFeed({ client, organizationId: props.organizationId }),
      { initialProps: { organizationId } },
    );
    await waitFor(() => expect(result.current.items).toHaveLength(2));

    rerender({ organizationId: other.organizationId });
    expect(result.current.items).toEqual([]);
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items.map((i) => i.id)).toEqual([second[0]?.id]);
  });

  it("reports a refusal as an error, keeping the status", async () => {
    const { organizationId, as, insert, clientFor } = await setup();
    await insert(...feedRows(organizationId, 1));
    const none = await as("none");
    const { client } = clientFor(none);

    const { result } = renderHook(() =>
      useActivityFeed({ client, organizationId }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([]);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.error).not.toBeNull();
    expect((result.current.error as Error & { status?: number }).status).toBe(
      403,
    );
  });

  it("keeps the loaded rows when loadMore fails, and retries on the next call", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(...feedRows(organizationId, 4));
    const { client } = clientFor(owner);
    let fail = false;
    const flaky = {
      activity: {
        feed: async (input: Parameters<typeof client.activity.feed>[0]) =>
          fail
            ? ({
                data: null,
                error: { status: 503, message: "unavailable" },
              } as const)
            : client.activity.feed(input),
      },
    };
    const { result } = renderHook(() =>
      useActivityFeed({ client: flaky, organizationId, limit: 2 }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    fail = true;
    await act(() => result.current.loadMore());
    expect(result.current.error?.message).toBe("unavailable");
    expect(result.current.items).toHaveLength(2);
    expect(result.current.hasMore).toBe(true);

    fail = false;
    await act(() => result.current.loadMore());
    expect(result.current.error).toBeNull();
    expect(result.current.items).toHaveLength(4);
  });

  it("ignores an answer for the old organization that arrives late", async () => {
    const { ctx, organizationId, owner, insert, clientFor } = await setup();
    const other = await seedOrg(ctx.auth, { owner });
    const first = feedRows(organizationId, 1);
    const second = feedRows(other.organizationId, 1);
    await insert(...first, ...second);
    const { client } = clientFor(owner);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFirst = {
      activity: {
        feed: async (input: Parameters<typeof client.activity.feed>[0]) => {
          if (input.query.organizationId === organizationId) await gate;
          return client.activity.feed(input);
        },
      },
    };
    const { result, rerender } = renderHook(
      (props: { organizationId: string }) =>
        useActivityFeed({
          client: slowFirst,
          organizationId: props.organizationId,
        }),
      { initialProps: { organizationId } },
    );
    rerender({ organizationId: other.organizationId });
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      release();
      await gate;
    });
    expect(result.current.items.map((i) => i.id)).toEqual([second[0]?.id]);
  });
});

describe("useAuditLog", () => {
  it("returns the audit fields, including admin rows the feed hides", async () => {
    const { organizationId, as, insert, clientFor } = await setup();
    const auditor = await as("auditor");
    const visible = row({ organizationId, audience: "organization" });
    const adminOnly = row({
      organizationId,
      audience: "admin",
      source: "capture",
      outcome: "denied",
    });
    await insert(visible, adminOnly);
    const { client } = clientFor(auditor);

    const audit = renderHook(() => useAuditLog({ client, organizationId }));
    await waitFor(() => expect(audit.result.current.loading).toBe(false));
    expect(audit.result.current.items.map((i) => i.id)).toEqual([
      adminOnly.id,
      visible.id,
    ]);
    expect(audit.result.current.items[0]).toMatchObject({
      source: "capture",
      outcome: "denied",
      audience: "admin",
      ipAddress: "203.0.113.7",
      userAgent: "Agent/1.0",
    });

    const feed = renderHook(() => useActivityFeed({ client, organizationId }));
    await waitFor(() => expect(feed.result.current.loading).toBe(false));
    expect(feed.result.current.error).toBeNull();
    expect(feed.result.current.items.map((i) => i.id)).toEqual([visible.id]);
  });

  it("filters by types (one or several), actor and date range", async () => {
    const { organizationId, owner, as, insert, clientFor } = await setup();
    const auditor = await as("auditor");
    const a1 = row({ organizationId, type: "acme.a", actorId: owner.user.id });
    const a2 = row({
      organizationId,
      type: "acme.a",
      actorId: auditor.user.id,
    });
    const b1 = row({ organizationId, type: "acme.b", actorId: owner.user.id });
    const c1 = row({ organizationId, type: "acme.c", actorId: owner.user.id });
    await insert(a1, a2, b1, c1);
    const { client } = clientFor(auditor);
    const ids = (r: { items: { id: string }[] }) => r.items.map((i) => i.id);

    const one = renderHook(() =>
      useAuditLog({ client, organizationId, filters: { types: ["acme.a"] } }),
    );
    await waitFor(() => expect(one.result.current.loading).toBe(false));
    expect(ids(one.result.current)).toEqual([a2.id, a1.id]);

    const several = renderHook(() =>
      useAuditLog({
        client,
        organizationId,
        filters: { types: ["acme.a", "acme.b"] },
      }),
    );
    await waitFor(() => expect(several.result.current.loading).toBe(false));
    expect(ids(several.result.current)).toEqual([b1.id, a2.id, a1.id]);

    const byActor = renderHook(() =>
      useAuditLog({
        client,
        organizationId,
        filters: { actorId: auditor.user.id },
      }),
    );
    await waitFor(() => expect(byActor.result.current.loading).toBe(false));
    expect(ids(byActor.result.current)).toEqual([a2.id]);

    const ranged = renderHook(() =>
      useAuditLog({
        client,
        organizationId,
        filters: { from: a2.occurredAt, to: new Date(b1.occurredAt) },
      }),
    );
    await waitFor(() => expect(ranged.result.current.loading).toBe(false));
    expect(ranged.result.current.error).toBeNull();
    expect(ids(ranged.result.current)).toEqual([b1.id, a2.id]);
  });

  it("pages with loadMore under a filter", async () => {
    const { organizationId, as, insert, clientFor } = await setup();
    const auditor = await as("auditor");
    const wanted = Array.from({ length: 3 }, () =>
      row({ organizationId, type: "acme.wanted" }),
    );
    await insert(
      wanted[0] as ActivityRow,
      row({ organizationId }),
      ...wanted.slice(1),
    );
    const { client } = clientFor(auditor);
    const { result } = renderHook(() =>
      useAuditLog({
        client,
        organizationId,
        filters: { types: ["acme.wanted"] },
        limit: 2,
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.hasMore).toBe(true);
    await act(() => result.current.loadMore());
    expect(result.current.items.map((i) => i.id)).toEqual(
      [...wanted].reverse().map((r) => r.id),
    );
    expect(result.current.hasMore).toBe(false);
  });

  it("resets the list when a filter changes, but not when only the object is new", async () => {
    const { organizationId, as, insert, clientFor } = await setup();
    const auditor = await as("auditor");
    const a = row({ organizationId, type: "acme.a" });
    const b = row({ organizationId, type: "acme.b" });
    await insert(a, b);
    const { client, urls } = clientFor(auditor);
    const { result, rerender } = renderHook(
      (props: { type: string }) =>
        useAuditLog({
          client,
          organizationId,
          filters: { types: [props.type] },
        }),
      { initialProps: { type: "acme.a" } },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items.map((i) => i.id)).toEqual([a.id]);
    const requests = urls.length;

    rerender({ type: "acme.a" });
    expect(urls).toHaveLength(requests);
    expect(result.current.items).toHaveLength(1);

    rerender({ type: "acme.b" });
    expect(result.current.items).toEqual([]);
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items.map((i) => i.id)).toEqual([b.id]);
  });

  it("exports a date range as CSV and JSON Lines with the current filters", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    const a1 = row({ organizationId, type: "acme.a", actorId: owner.user.id });
    const a2 = row({ organizationId, type: "acme.a", actorId: "usr_other" });
    const b1 = row({ organizationId, type: "acme.b", actorId: owner.user.id });
    await insert(a1, a2, b1);
    const { client, urls } = clientFor(owner);
    const range = {
      from: new Date(BASE - 86400_000),
      to: "2026-11-02T23:59:59.999Z",
    };

    const { result } = renderHook(() =>
      useAuditLog({
        client,
        organizationId,
        filters: { types: ["acme.a"], actorId: owner.user.id },
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.exporting).toBe(false);
    expect(result.current.exportError).toBeNull();

    const csv = await act(() =>
      result.current.exportAuditLog({ format: "csv", ...range }),
    );
    expect(csv.filename).toBe("audit-log-2026-10-31-2026-11-02.csv");
    expect(csv.blob.type).toContain("text/csv");
    const csvText = await csv.blob.text();
    expect(csvText).toContain(a1.id);
    expect(csvText).not.toContain(a2.id);
    expect(csvText).not.toContain(b1.id);
    const csvRequest = new URL(urls.at(-1) ?? "");
    expect(csvRequest.pathname).toBe("/api/auth/activity/audit/export");
    expect(csvRequest.searchParams.get("format")).toBe("csv");
    expect(csvRequest.searchParams.get("actorId")).toBe(owner.user.id);
    expect(csvRequest.searchParams.get("from")).toBe(
      "2026-10-31T00:00:00.000Z",
    );
    expect(csvRequest.searchParams.get("to")).toBe(range.to);

    const jsonl = await act(() =>
      result.current.exportAuditLog({ format: "jsonl", ...range }),
    );
    expect(jsonl.filename).toBe("audit-log-2026-10-31-2026-11-02.jsonl");
    expect(jsonl.blob.type).toContain("application/x-ndjson");
    const events = (await jsonl.blob.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((e) => e.action)).toEqual(["acme.a"]);
    expect(result.current.exporting).toBe(false);
    expect(result.current.exportError).toBeNull();
  });

  it("names the export file by the UTC day of an offset date, and keeps exportAuditLog stable across renders", async () => {
    const { organizationId, owner, clientFor } = await setup();
    const { client } = clientFor(owner);
    const { result, rerender } = renderHook(() =>
      useAuditLog({ client, organizationId, filters: { types: ["acme.a"] } }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    const first = result.current.exportAuditLog;
    rerender();
    expect(result.current.exportAuditLog).toBe(first);

    const file = await act(() =>
      result.current.exportAuditLog({
        format: "csv",
        from: "2026-11-01T23:30:00-05:00",
        to: "2026-11-03T01:00:00+02:00",
      }),
    );
    expect(file.filename).toBe("audit-log-2026-11-02-2026-11-02.csv");
  });

  it("names the export file by the first ten characters of a date the engine can't parse, instead of losing the finished export", async () => {
    const { organizationId, owner, clientFor } = await setup();
    const { client } = clientFor(owner);
    const stub = {
      activity: {
        audit: Object.assign(client.activity.audit.bind(null), {
          export: async () => ({ data: "id\n", error: null }),
        }),
      },
    } as unknown as typeof client;
    const { result } = renderHook(() =>
      useAuditLog({ client: stub, organizationId }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    const file = await act(() =>
      result.current.exportAuditLog({
        format: "csv",
        from: "2026-10-31 not a date",
        to: "2026-11-02T00:00:00.000Z",
      }),
    );
    expect(file.filename).toBe("audit-log-2026-10-31-2026-11-02.csv");
    expect(result.current.exportError).toBeNull();
  });

  it("rejects an export the caller may not make and keeps the error", async () => {
    const { organizationId, as, clientFor } = await setup();
    const auditor = await as("auditor");
    const { client } = clientFor(auditor);
    const { result } = renderHook(() =>
      useAuditLog({ client, organizationId }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await expect(
        result.current.exportAuditLog({
          format: "csv",
          from: "2026-10-31T00:00:00.000Z",
          to: "2026-11-02T00:00:00.000Z",
        }),
      ).rejects.toThrow();
    });
    expect(result.current.exportError).toBeInstanceOf(Error);
    expect(result.current.exporting).toBe(false);
  });

  it("reports a refusal for a member without activity:audit", async () => {
    const { organizationId, as, clientFor } = await setup();
    const member = await as("member");
    const { client } = clientFor(member);
    const { result } = renderHook(() =>
      useAuditLog({ client, organizationId }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect((result.current.error as Error & { status?: number }).status).toBe(
      403,
    );
    expect(result.current.items).toEqual([]);
  });
});

describe("useMyActivity", () => {
  it("lists only the caller's own rows and pages with loadMore", async () => {
    const { organizationId, owner, as, insert, clientFor } = await setup();
    const me = await as("member");
    const mine = Array.from({ length: 3 }, () =>
      row({
        audience: "user",
        userId: me.user.id,
        actorId: me.user.id,
        type: "auth.session.created",
      }),
    );
    const someoneElses = row({
      audience: "user",
      userId: owner.user.id,
      actorId: owner.user.id,
    });
    const orgRow = row({ organizationId, userId: me.user.id });
    await insert(...mine, someoneElses, orgRow);
    const { client } = clientFor(me);

    const { result } = renderHook(() => useMyActivity({ client, limit: 2 }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toHaveLength(2);
    expect(result.current.hasMore).toBe(true);
    expect(result.current.items[0]).toMatchObject({
      type: "auth.session.created",
      outcome: "ok",
      ipAddress: "203.0.113.7",
    });

    await act(() => result.current.loadMore());
    expect(result.current.items.map((i) => i.id)).toEqual(
      [...mine].reverse().map((r) => r.id),
    );
    expect(result.current.hasMore).toBe(false);
  });

  it("hides the address of an impersonating admin's rows", async () => {
    const { owner, as, insert, clientFor } = await setup();
    const me = await as("member");
    const byAdmin = row({
      audience: "user",
      userId: me.user.id,
      actorId: owner.user.id,
    });
    await insert(byAdmin);
    const { client } = clientFor(me);
    const { result } = renderHook(() => useMyActivity({ client }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]).not.toHaveProperty("ipAddress");
    expect(result.current.items[0]?.actorId).toBe(owner.user.id);
  });

  it("is empty with no rows, and refresh picks up a new one", async () => {
    const { as, insert, clientFor } = await setup();
    const me = await as("member");
    const { client } = clientFor(me);
    const { result } = renderHook(() => useMyActivity({ client }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual([]);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.error).toBeNull();

    await insert(row({ audience: "user", userId: me.user.id }));
    await act(() => result.current.refresh());
    expect(result.current.items).toHaveLength(1);
  });
});
