import { describe, expect, it, vi } from "vitest";
import type { ActivityAuthorize } from "./authorize";
import {
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
  type TestRole,
  type TestUser,
} from "./test-utils";
import type { ActivityRow, Audience } from "./types";

// The read endpoints' permissions, plus the input limits of the list endpoints.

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
    audience: "admin",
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

async function setup(config: Parameters<typeof makeAuth>[0] = {}): Promise<{
  ctx: ReturnType<typeof makeAuth>;
  organizationId: string;
  owner: TestUser;
  as: (role: TestRole) => Promise<TestUser>;
  outsider: TestUser;
  insert: (...rows: ActivityRow[]) => Promise<void>;
}> {
  const ctx = makeAuth(config);
  await ctx.auth.$context;
  const { organizationId, owner } = await seedOrg(ctx.auth);
  const outsider = await seedUser(ctx.auth);
  const as = async (role: TestRole) => {
    const user = await seedUser(ctx.auth);
    await seedMember(ctx.auth, { organizationId, userId: user.user.id, role });
    return user;
  };
  const insert = async (...rows: ActivityRow[]) => {
    for (const r of rows) await ctx.instance.store.insert(r);
  };
  return { ctx, organizationId, owner, as, outsider, insert };
}

async function status(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return 200;
  } catch (error) {
    return error;
  }
}

const FEED_KEYS = [
  "actor",
  "actorId",
  "actorType",
  "data",
  "id",
  "occurredAt",
  "subjectId",
  "subjectType",
  "type",
  "userId",
];
const AUDIT_KEYS = [
  ...FEED_KEYS,
  "audience",
  "ipAddress",
  "outcome",
  "source",
  "userAgent",
].sort();

describe("the default authorize", () => {
  it("answers 403 on the feed for a non-member and for a member without activity:read", async () => {
    const { ctx, organizationId, as, outsider } = await setup();
    const none = await as("none");
    const member = await as("member");
    for (const caller of [outsider, none]) {
      await expect(
        ctx.auth.api.listActivity({
          query: { organizationId },
          headers: caller.headers,
        }),
      ).rejects.toMatchObject({
        statusCode: 403,
        body: { code: "ACTIVITY_FORBIDDEN" },
      });
    }
    await expect(
      ctx.auth.api.listActivity({
        query: { organizationId },
        headers: member.headers,
      }),
    ).resolves.toMatchObject({ items: [] });
  });

  it("answers 403 on the audit log for a non-member and for a member without activity:audit", async () => {
    const { ctx, organizationId, as, outsider } = await setup();
    const member = await as("member");
    const auditor = await as("auditor");
    for (const caller of [outsider, member]) {
      await expect(
        ctx.auth.api.listAuditLog({
          query: { organizationId },
          headers: caller.headers,
        }),
      ).rejects.toMatchObject({
        statusCode: 403,
        body: { code: "ACTIVITY_FORBIDDEN" },
      });
    }
    await expect(
      ctx.auth.api.listAuditLog({
        query: { organizationId },
        headers: auditor.headers,
      }),
    ).resolves.toMatchObject({ items: [] });
  });

  it("refuses an owner of one org reading another org", async () => {
    const { ctx, organizationId, insert } = await setup();
    const other = await seedOrg(ctx.auth);
    await insert(row({ organizationId, audience: "organization" }));
    for (const call of [ctx.auth.api.listActivity, ctx.auth.api.listAuditLog]) {
      await expect(
        call({ query: { organizationId }, headers: other.owner.headers }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
  });

  it("answers 403 over HTTP too", async () => {
    const { ctx, organizationId, outsider } = await setup();
    const response = await ctx.auth.handler(
      new Request(
        `http://localhost:3000/api/auth/activity/feed?organizationId=${organizationId}`,
        { headers: outsider.headers },
      ),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "ACTIVITY_FORBIDDEN",
    });
  });

  it("answers 401 with no session", async () => {
    const { ctx, organizationId } = await setup();
    await expect(
      ctx.auth.api.listActivity({ query: { organizationId } }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe("a replacement authorize", () => {
  it("can admit a non-member (vendor staff) and gets the permission asked for", async () => {
    const authorize = vi.fn<ActivityAuthorize>(async () => true);
    const { ctx, organizationId, outsider, insert } = await setup({
      activity: { authorize },
    });
    await insert(row({ organizationId, audience: "organization" }));
    const feed = await ctx.auth.api.listActivity({
      query: { organizationId },
      headers: outsider.headers,
    });
    expect(feed.items).toHaveLength(1);
    const audit = await ctx.auth.api.listAuditLog({
      query: { organizationId },
      headers: outsider.headers,
    });
    expect(audit.items).toHaveLength(1);
    expect(authorize.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({
        organizationId,
        permissions: { activity: ["read"] },
        session: expect.objectContaining({
          user: expect.objectContaining({ id: outsider.user.id }),
        }),
        headers: expect.any(Headers),
      }),
      expect.objectContaining({
        organizationId,
        permissions: { activity: ["audit"] },
      }),
    ]);
  });

  it("can deny an owner", async () => {
    const { ctx, organizationId, owner } = await setup({
      activity: { authorize: async () => false },
    });
    await expect(
      ctx.auth.api.listActivity({
        query: { organizationId },
        headers: owner.headers,
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "ACTIVITY_FORBIDDEN" },
    });
  });
});

describe("audiences and fields", () => {
  async function seeded() {
    const s = await setup();
    const member = await s.as("member");
    const departed = await s.as("member");
    const staff = await seedUser(s.ctx.auth);
    const gone = await seedUser(s.ctx.auth);
    const rows = {
      byOwner: row({
        organizationId: s.organizationId,
        audience: "organization",
        actorId: s.owner.user.id,
      }),
      byMember: row({
        organizationId: s.organizationId,
        audience: "admin",
        actorId: member.user.id,
      }),
      byDeparted: row({
        organizationId: s.organizationId,
        audience: "organization",
        actorId: departed.user.id,
      }),
      byStaff: row({
        organizationId: s.organizationId,
        audience: "admin",
        actorId: staff.user.id,
      }),
      byGone: row({
        organizationId: s.organizationId,
        audience: "organization",
        actorId: gone.user.id,
      }),
      bySystem: row({
        organizationId: s.organizationId,
        audience: "organization",
        actorType: "system",
        actorId: null,
      }),
      byApiKey: row({
        organizationId: s.organizationId,
        audience: "admin",
        actorType: "apiKey",
        // an api key id that collides with a user id still shows no person
        actorId: member.user.id,
      }),
      personal: row({
        organizationId: s.organizationId,
        audience: "user",
        userId: member.user.id,
        actorId: member.user.id,
      }),
      otherOrg: row({
        organizationId: "org_elsewhere",
        audience: "organization",
        actorId: s.owner.user.id,
      }),
    };
    await s.insert(...Object.values(rows));
    await s.ctx.auth.api.removeMember({
      body: {
        organizationId: s.organizationId,
        memberIdOrEmail: departed.user.email,
      },
      headers: s.owner.headers,
    });
    const context = await s.ctx.auth.$context;
    await context.internalAdapter.deleteUser(gone.user.id);
    return { ...s, member, departed, staff, rows };
  }

  it("listActivity returns organization rows only, with no IP, user agent or email", async () => {
    const { ctx, organizationId, member, rows } = await seeded();
    const page = await ctx.auth.api.listActivity({
      query: { organizationId },
      headers: member.headers,
    });
    expect(page.items.map((i) => i.id).sort()).toEqual(
      [rows.byOwner, rows.byDeparted, rows.byGone, rows.bySystem]
        .map((r) => r.id)
        .sort(),
    );
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual(FEED_KEYS);
      if (item.actor)
        expect(Object.keys(item.actor).sort()).toEqual(["image", "name"]);
    }
    const byId = new Map(page.items.map((i) => [i.id, i]));
    expect(byId.get(rows.byOwner.id)?.actor).toEqual({
      name: expect.any(String),
      image: null,
    });
    expect(byId.get(rows.byDeparted.id)?.actor).not.toBeNull();
    expect(byId.get(rows.byGone.id)?.actor).toBeNull();
    expect(byId.get(rows.bySystem.id)?.actor).toBeNull();
    expect(byId.get(rows.byOwner.id)).toMatchObject({
      actorId: rows.byOwner.actorId,
      occurredAt: rows.byOwner.occurredAt,
      data: rows.byOwner.data,
    });
  });

  it("lists newest first", async () => {
    const { ctx, organizationId, member } = await seeded();
    const page = await ctx.auth.api.listActivity({
      query: { organizationId },
      headers: member.headers,
    });
    const times = page.items.map((i) => new Date(i.occurredAt).getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("listAuditLog shows organization and admin rows, and actor.email only for current members", async () => {
    const { ctx, organizationId, owner, member, departed, staff, rows } =
      await seeded();
    const page = await ctx.auth.api.listAuditLog({
      query: { organizationId },
      headers: owner.headers,
    });
    expect(page.items.map((i) => i.id).sort()).toEqual(
      [
        rows.byOwner,
        rows.byMember,
        rows.byDeparted,
        rows.byStaff,
        rows.byGone,
        rows.bySystem,
        rows.byApiKey,
      ]
        .map((r) => r.id)
        .sort(),
    );
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual(AUDIT_KEYS);
    }
    const byId = new Map(page.items.map((i) => [i.id, i]));
    expect(byId.get(rows.byOwner.id)?.actor?.email).toBe(owner.user.email);
    expect(byId.get(rows.byMember.id)).toMatchObject({
      actor: { email: member.user.email },
      ipAddress: "203.0.113.7",
      userAgent: "Agent/1.0",
      audience: "admin",
      source: "app",
      outcome: "ok",
    });
    expect(byId.get(rows.byDeparted.id)?.actor).toEqual({
      name: departed.user.name,
      image: null,
      email: null,
    });
    expect(byId.get(rows.byStaff.id)?.actor).toEqual({
      name: staff.user.name,
      image: null,
      email: null,
    });
    expect(byId.get(rows.byGone.id)?.actor).toBeNull();
    expect(byId.get(rows.bySystem.id)?.actor).toBeNull();
    expect(byId.get(rows.byApiKey.id)?.actor).toBeNull();
  });

  it("listAuditLog filters by types, actorId, from and to", async () => {
    const { ctx, organizationId, owner, insert } = await setup();
    const at = (s: number) => new Date(BASE + 10_000_000 + s * 1000);
    const a = row({
      organizationId,
      audience: "admin",
      type: "acme.a.done",
      actorId: owner.user.id,
      occurredAt: at(1),
    });
    const b = row({
      organizationId,
      audience: "organization",
      type: "acme.b.done",
      actorId: "someone",
      occurredAt: at(2),
    });
    const c = row({
      organizationId,
      audience: "admin",
      type: "acme.c.done",
      actorId: owner.user.id,
      occurredAt: at(3),
    });
    await insert(a, b, c);
    const ids = async (query: Record<string, unknown>) =>
      (
        await ctx.auth.api.listAuditLog({
          query: { organizationId, ...query },
          headers: owner.headers,
        })
      ).items.map((i) => i.id);
    expect(await ids({ types: "acme.b.done" })).toEqual([b.id]);
    expect(await ids({ types: ["acme.a.done", "acme.c.done"] })).toEqual([
      c.id,
      a.id,
    ]);
    expect(await ids({ actorId: owner.user.id })).toEqual([c.id, a.id]);
    expect(await ids({ from: at(2), to: at(3) })).toEqual([c.id, b.id]);
    expect(
      await ids({ from: at(2).toISOString(), to: at(2).toISOString() }),
    ).toEqual([b.id]);
  });

  it("queryActivity returns the audit items and no user row", async () => {
    const { ctx, organizationId, owner, rows } = await seeded();
    const page = await ctx.auth.api.queryActivity({
      query: { organizationId },
    });
    const audiences = new Set<Audience>(page.items.map((i) => i.audience));
    expect([...audiences].sort()).toEqual(["admin", "organization"]);
    expect(page.items.map((i) => i.id)).not.toContain(rows.personal.id);
    expect(page.items).toHaveLength(7);
    for (const item of page.items) {
      expect(Object.keys(item).sort()).toEqual(AUDIT_KEYS);
    }
    expect(page.items.find((i) => i.id === rows.byOwner.id)?.actor?.email).toBe(
      owner.user.email,
    );
  });
});

describe("listMyActivity", () => {
  it("returns only the caller's user rows, newest first", async () => {
    const { ctx, organizationId, as, insert } = await setup();
    const me = await as("member");
    const other = await as("member");
    const mine1 = row({
      audience: "user",
      userId: me.user.id,
      actorId: me.user.id,
    });
    const mine2 = row({
      audience: "user",
      userId: me.user.id,
      actorId: me.user.id,
      organizationId,
    });
    await insert(
      mine1,
      mine2,
      row({ audience: "user", userId: other.user.id, actorId: other.user.id }),
      // about me, but an org row: the feed's, not my history
      row({ audience: "organization", organizationId, userId: me.user.id }),
      row({ audience: "admin", organizationId, userId: me.user.id }),
    );
    const page = await ctx.auth.api.listMyActivity({
      query: {},
      headers: me.headers,
    });
    expect(page.items.map((i) => i.id)).toEqual([mine2.id, mine1.id]);
    const theirs = await ctx.auth.api.listMyActivity({
      query: {},
      headers: other.headers,
    });
    expect(theirs.items).toHaveLength(1);
    expect(theirs.items[0]?.id).not.toBe(mine1.id);
  });

  it("shows IP and user agent only where the caller or nobody is the actor", async () => {
    const { ctx, owner, as, insert } = await setup();
    const me = await as("member");
    const own = row({
      type: "auth.user.signed_in",
      source: "capture",
      audience: "user",
      userId: me.user.id,
      actorId: me.user.id,
      ipAddress: "198.51.100.1",
      userAgent: "Mine/1.0",
    });
    const failed = row({
      type: "auth.user.sign_in_failed",
      source: "capture",
      audience: "user",
      userId: me.user.id,
      actorId: null,
      outcome: "INVALID_EMAIL_OR_PASSWORD",
      ipAddress: "198.51.100.2",
      userAgent: "Attacker/1.0",
    });
    const impersonated = row({
      type: "auth.impersonation.started",
      source: "capture",
      audience: "user",
      userId: me.user.id,
      actorId: owner.user.id,
      ipAddress: "192.0.2.9",
      userAgent: "Admin/1.0",
    });
    await insert(own, failed, impersonated);
    const page = await ctx.auth.api.listMyActivity({
      query: {},
      headers: me.headers,
    });
    const byId = new Map(page.items.map((i) => [i.id, i]));
    expect(byId.get(own.id)).toEqual({
      id: own.id,
      type: own.type,
      occurredAt: own.occurredAt,
      outcome: "ok",
      actorType: "user",
      actorId: me.user.id,
      data: own.data,
      ipAddress: "198.51.100.1",
      userAgent: "Mine/1.0",
    });
    expect(byId.get(failed.id)).toMatchObject({
      outcome: "INVALID_EMAIL_OR_PASSWORD",
      actorId: null,
      ipAddress: "198.51.100.2",
      userAgent: "Attacker/1.0",
    });
    const theirs = byId.get(impersonated.id);
    expect(theirs?.actorId).toBe(owner.user.id);
    expect(theirs).not.toHaveProperty("ipAddress");
    expect(theirs).not.toHaveProperty("userAgent");
    expect(JSON.stringify(page)).not.toContain("192.0.2.9");
  });
});

describe("paging and input limits", () => {
  it("accepts a page limit of 1 to 100 and rejects 0 and 101", async () => {
    const { ctx, organizationId, owner, insert } = await setup();
    await insert(
      ...Array.from({ length: 101 }, () =>
        row({ organizationId, audience: "organization" }),
      ),
    );
    const list = (limit: number) =>
      ctx.auth.api.listActivity({
        query: { organizationId, limit },
        headers: owner.headers,
      });
    expect((await list(1)).items).toHaveLength(1);
    expect((await list(100)).items).toHaveLength(100);
    const fallback = await ctx.auth.api.listActivity({
      query: { organizationId },
      headers: owner.headers,
    });
    expect(fallback.items).toHaveLength(50);
    for (const limit of [0, 101]) {
      expect(await status(list(limit))).toMatchObject({ statusCode: 400 });
      expect(
        await status(
          ctx.auth.api.listAuditLog({
            query: { organizationId, limit },
            headers: owner.headers,
          }),
        ),
      ).toMatchObject({ statusCode: 400 });
      expect(
        await status(
          ctx.auth.api.listMyActivity({
            query: { limit },
            headers: owner.headers,
          }),
        ),
      ).toMatchObject({ statusCode: 400 });
    }
  });

  it("pages through the feed with nextCursor, no gap or repeat", async () => {
    const { ctx, organizationId, owner, insert } = await setup();
    const tie = new Date(BASE + 50_000_000);
    const seeded = [
      ...Array.from({ length: 5 }, () =>
        row({ organizationId, audience: "organization" }),
      ),
      ...Array.from({ length: 4 }, () =>
        row({ organizationId, audience: "organization", occurredAt: tie }),
      ),
      row({ organizationId, audience: "admin" }),
    ];
    await insert(...seeded);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await ctx.auth.api.listActivity({
        query: { organizationId, limit: 3, ...(cursor ? { cursor } : {}) },
        headers: owner.headers,
      });
      expect(page.items.length).toBeGreaterThan(0);
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9);
    expect(seen.sort()).toEqual(
      seeded
        .filter((r) => r.audience === "organization")
        .map((r) => r.id)
        .sort(),
    );
  });

  it("takes 90 types and rejects 91", async () => {
    const { ctx, organizationId, owner, insert } = await setup();
    const types = Array.from({ length: 91 }, (_, i) => `acme.thing.made_${i}`);
    await insert(
      row({
        organizationId,
        audience: "organization",
        type: "acme.thing.made_0",
      }),
      row({
        organizationId,
        audience: "organization",
        type: "acme.thing.made_90",
      }),
    );
    for (const call of [ctx.auth.api.listActivity, ctx.auth.api.listAuditLog]) {
      const page = await call({
        query: { organizationId, types: types.slice(0, 90) },
        headers: owner.headers,
      });
      expect(page.items.map((i: { type: string }) => i.type)).toEqual([
        "acme.thing.made_0",
      ]);
      expect(
        await status(
          call({ query: { organizationId, types }, headers: owner.headers }),
        ),
      ).toMatchObject({ statusCode: 400 });
    }
    expect(
      await status(
        ctx.auth.api.queryActivity({ query: { organizationId, types } }),
      ),
    ).toMatchObject({ statusCode: 400 });
  });

  it("rejects a cursor outside from and to with ACTIVITY_CURSOR_INVALID", async () => {
    const { ctx, organizationId, owner, insert } = await setup();
    const at = (s: number) => new Date(BASE + 90_000_000 + s * 1000);
    await insert(
      ...[1, 2, 3, 4].map((s) =>
        row({ organizationId, audience: "admin", occurredAt: at(s) }),
      ),
    );
    const first = await ctx.auth.api.listAuditLog({
      query: { organizationId, limit: 2, from: at(0), to: at(10) },
      headers: owner.headers,
    });
    expect(first.nextCursor).toEqual(expect.any(String));
    const cursor = first.nextCursor ?? undefined;
    // the cursor stands at second 2: inside 0..10, outside 3..10 and 0..1
    await expect(
      ctx.auth.api.listAuditLog({
        query: { organizationId, limit: 2, from: at(0), to: at(10), cursor },
        headers: owner.headers,
      }),
    ).resolves.toMatchObject({ items: [{}, {}] });
    for (const range of [
      { from: at(3), to: at(10) },
      { from: at(0), to: at(1) },
    ]) {
      await expect(
        ctx.auth.api.listAuditLog({
          query: { organizationId, limit: 2, cursor, ...range },
          headers: owner.headers,
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        body: { code: "ACTIVITY_CURSOR_INVALID" },
      });
    }
  });

  it("rejects a malformed cursor with ACTIVITY_CURSOR_INVALID", async () => {
    const { ctx, organizationId, owner } = await setup();
    await expect(
      ctx.auth.api.listActivity({
        query: { organizationId, cursor: "not a cursor" },
        headers: owner.headers,
      }),
    ).rejects.toMatchObject({ body: { code: "ACTIVITY_CURSOR_INVALID" } });
  });
});
