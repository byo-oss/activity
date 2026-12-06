import { describe, expect, it } from "vitest";
import { ACTIVITY_ERROR_CODES, exportActivityData } from "./index";
import type { ActivityInstance } from "./instance";
import { makeAuth, seedOrg, seedUser } from "./test-utils";
import type { ActivityRow } from "./types";

const BASE = Date.UTC(2026, 10, 1);

let n = 0;
function row(overrides: Partial<ActivityRow> = {}): ActivityRow {
  n += 1;
  return {
    id: `row_${n}_${crypto.randomUUID()}`,
    type: "acme.deal.closed",
    source: "app",
    occurredAt: new Date(BASE + n * 1000),
    recordedAt: new Date(),
    organizationId: null,
    audience: "admin",
    actorType: "user",
    actorId: null,
    userId: null,
    subjectType: "deal",
    subjectId: `deal_${n}`,
    data: {},
    outcome: "ok",
    ipAddress: null,
    userAgent: null,
    ...overrides,
  };
}

async function seed(instance: ActivityInstance, rows: ActivityRow[]) {
  for (const r of rows) await instance.store.insert(r);
}

type Auth = Parameters<typeof exportActivityData>[0];

/** Every page of the export, following `nextCursor`. */
async function exportAll(auth: Auth, organizationId?: string) {
  const pages: Awaited<ReturnType<typeof exportActivityData>>[] = [];
  let cursor: string | undefined;
  do {
    const page = await exportActivityData(auth, {
      ...(organizationId !== undefined ? { organizationId } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    });
    pages.push(page);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages;
}

describe("exportActivityData", () => {
  it("returns every audience oldest first, with IPs, user agents and the emails of users who still exist", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    const { organizationId, owner } = await seedOrg(auth);
    const subject = await seedUser(auth, "subject@acme.test");
    const at = (minute: number) => new Date(BASE + minute * 60_000);
    // inserted out of order
    const newest = row({
      occurredAt: at(3),
      audience: "user",
      organizationId,
      actorId: subject.user.id,
      userId: subject.user.id,
      ipAddress: "203.0.113.9",
      userAgent: "agent/1",
    });
    const oldest = row({
      occurredAt: at(1),
      audience: "organization",
      organizationId,
      actorId: owner.user.id,
      userId: "user_deleted",
    });
    const middle = row({
      occurredAt: at(2),
      audience: "admin",
      organizationId,
      actorType: "system",
      actorId: null,
      userId: subject.user.id,
    });
    await seed(instance, [newest, oldest, middle]);

    const [page] = await exportAll(auth);

    expect(page?.nextCursor).toBeNull();
    expect(page?.rows.map((r) => r.id)).toEqual([
      oldest.id,
      middle.id,
      newest.id,
    ]);
    expect(page?.rows.map((r) => r.audience)).toEqual([
      "organization",
      "admin",
      "user",
    ]);
    expect(page?.rows[0]).toMatchObject({
      actorEmail: owner.user.email,
      userEmail: null,
    });
    expect(page?.rows[1]).toMatchObject({
      actorEmail: null,
      userEmail: "subject@acme.test",
    });
    expect(page?.rows[2]).toMatchObject({
      ...newest,
      occurredAt: newest.occurredAt,
      actorEmail: "subject@acme.test",
      userEmail: "subject@acme.test",
      ipAddress: "203.0.113.9",
      userAgent: "agent/1",
    });
  });

  it("with organizationId returns only that org's rows, its user-audience rows included", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    const a = await seedOrg(auth);
    const b = await seedOrg(auth);
    const inA = [
      row({ audience: "user", organizationId: a.organizationId }),
      row({ audience: "admin", organizationId: a.organizationId }),
    ];
    await seed(instance, [
      ...inA,
      row({ audience: "organization", organizationId: b.organizationId }),
      row({ audience: "user", organizationId: null }),
    ]);

    const pages = await exportAll(auth, a.organizationId);

    expect(pages.flatMap((p) => p.rows.map((r) => r.id))).toEqual(
      inA.map((r) => r.id),
    );
  });

  it("pages 500 rows at a time, oldest first", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    const rows = Array.from({ length: 1100 }, () => row());
    await seed(instance, [...rows].reverse());

    const pages = await exportAll(auth);

    expect(pages.map((p) => p.rows.length)).toEqual([500, 500, 100]);
    expect(pages.flatMap((p) => p.rows.map((r) => r.id))).toEqual(
      rows.map((r) => r.id),
    );
  });

  it("pages across tie groups with no gap, repeat or empty page", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    // tie groups of 1, 49, 251 and 501 among distinct timestamps
    const sizes = [1, 49, 251, 501];
    const rows: ActivityRow[] = [];
    let second = 0;
    for (const size of sizes) {
      for (let i = 0; i < 100; i += 1) {
        rows.push(row({ occurredAt: new Date(BASE + second * 1000) }));
        second += 1;
      }
      for (let i = 0; i < size; i += 1) {
        rows.push(row({ occurredAt: new Date(BASE + second * 1000) }));
      }
      second += 1;
    }
    await seed(instance, rows);

    const pages = await exportAll(auth);

    for (const page of pages) {
      expect(page.rows.length).toBeGreaterThan(0);
      expect(page.rows.length).toBeLessThanOrEqual(500);
    }
    const ids = pages.flatMap((p) => p.rows.map((r) => r.id));
    expect(ids).toHaveLength(rows.length);
    expect([...ids].sort()).toEqual(rows.map((r) => r.id).sort());
    const times = pages.flatMap((p) =>
      p.rows.map((r) => new Date(r.occurredAt).getTime()),
    );
    expect(times).toEqual([...times].sort((x, y) => x - y));
  });

  it("returns an empty last page for no rows", async () => {
    const { auth } = makeAuth();
    expect(await exportActivityData(auth, {})).toEqual({
      rows: [],
      nextCursor: null,
    });
  });

  it("rejects a malformed cursor with ACTIVITY_CURSOR_INVALID", async () => {
    const { auth } = makeAuth();
    await expect(
      exportActivityData(auth, { cursor: "not a cursor" }),
    ).rejects.toMatchObject({
      body: { code: ACTIVITY_ERROR_CODES.ACTIVITY_CURSOR_INVALID.code },
    });
  });
});
