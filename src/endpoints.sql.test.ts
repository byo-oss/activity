import { afterAll, describe, expect, it } from "vitest";
import { createSqlTestAuth } from "./test-sql";
import { seedMember, seedOrg, seedUser } from "./test-utils";
import type { ActivityRow } from "./types";

// One feed page and one audit page on PGlite (Kysely, migrated table, real
// Date columns), behind the strict wrapper.

const ctx = await createSqlTestAuth();
afterAll(() => ctx.close());

const BASE = Date.UTC(2026, 10, 1);
let seq = 0;
function row(overrides: Partial<ActivityRow>): ActivityRow {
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
    data: { n: seq, at: "2026-11-01T00:00:00.000Z" },
    outcome: "ok",
    ipAddress: "203.0.113.7",
    userAgent: "Agent/1.0",
    ...overrides,
  };
}

describe("read endpoints on PGlite", async () => {
  const { auth, instance } = ctx;
  await auth.$context;
  const { organizationId, owner } = await seedOrg(auth);
  const member = await seedUser(auth);
  await seedMember(auth, {
    organizationId,
    userId: member.user.id,
    role: "member",
  });
  const staff = await seedUser(auth);
  const rows = [
    row({ organizationId, audience: "organization", actorId: owner.user.id }),
    row({ organizationId, audience: "admin", actorId: staff.user.id }),
    row({ organizationId, audience: "organization", actorId: member.user.id }),
    row({ organizationId, audience: "user", userId: member.user.id }),
    row({ organizationId, audience: "organization", actorType: "system" }),
  ];
  for (const r of rows) await instance.store.insert(r);
  const [byOwner, byStaff, byMember, , bySystem] = rows as [
    ActivityRow,
    ActivityRow,
    ActivityRow,
    ActivityRow,
    ActivityRow,
  ];

  it("serves a feed page", async () => {
    const first = await auth.api.listActivity({
      query: { organizationId, limit: 2 },
      headers: member.headers,
    });
    expect(first.items.map((i) => i.id)).toEqual([bySystem.id, byMember.id]);
    expect(first.items[1]).toEqual({
      id: byMember.id,
      type: byMember.type,
      occurredAt: byMember.occurredAt,
      actorType: "user",
      actorId: member.user.id,
      actor: { name: member.user.name, image: null },
      userId: null,
      subjectType: "thing",
      subjectId: byMember.subjectId,
      data: byMember.data,
    });
    expect(first.items[0]?.actor).toBeNull();
    const second = await auth.api.listActivity({
      query: { organizationId, limit: 2, cursor: first.nextCursor ?? "" },
      headers: member.headers,
    });
    expect(second.items.map((i) => i.id)).toEqual([byOwner.id]);
    expect(second.nextCursor).toBeNull();
  });

  it("serves an audit page", async () => {
    const page = await auth.api.listAuditLog({
      query: {
        organizationId,
        from: new Date(BASE),
        to: new Date(BASE + 1_000_000),
      },
      headers: owner.headers,
    });
    expect(page.items.map((i) => i.id)).toEqual([
      bySystem.id,
      byMember.id,
      byStaff.id,
      byOwner.id,
    ]);
    const byId = new Map(page.items.map((i) => [i.id, i]));
    expect(byId.get(byMember.id)).toMatchObject({
      actor: { name: member.user.name, email: member.user.email },
      ipAddress: "203.0.113.7",
      userAgent: "Agent/1.0",
      audience: "organization",
      source: "app",
      outcome: "ok",
    });
    expect(byId.get(byStaff.id)?.actor).toEqual({
      name: staff.user.name,
      image: null,
      email: null,
    });
    expect(byId.get(byOwner.id)?.actor?.email).toBe(owner.user.email);
    expect(page.nextCursor).toBeNull();
  });
});
