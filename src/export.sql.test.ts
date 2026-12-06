import { parse } from "csv-parse/sync";
import { afterAll, describe, expect, it } from "vitest";
import { createSqlTestAuth } from "./test-sql";
import {
  seedMember,
  seedOrg,
  seedUser,
  takeStrictViolations,
} from "./test-utils";
import type { ActivityRow } from "./types";

// One streamed export on PGlite (Kysely, migrated table, real Date
// columns), behind the strict wrapper: more than one page of 500, with a tie
// group straddling the page boundary.

const ctx = await createSqlTestAuth();
afterAll(() => ctx.close());

const BASE = Date.UTC(2026, 10, 1);

describe("the audit export on PGlite", async () => {
  const { auth, instance } = ctx;
  await auth.$context;
  const { organizationId, owner } = await seedOrg(auth);
  const member = await seedUser(auth);
  await seedMember(auth, {
    organizationId,
    userId: member.user.id,
    role: "member",
  });

  // 620 rows; rows 490-509 share one millisecond, across row 500
  const rows: ActivityRow[] = Array.from({ length: 620 }, (_, i) => {
    const at = new Date(BASE + (i >= 490 && i < 510 ? 490 : i) * 1000);
    return {
      id: `row_${String(i).padStart(5, "0")}`,
      type: "acme.thing.happened",
      source: "app",
      occurredAt: at,
      recordedAt: at,
      organizationId,
      audience: i % 2 ? "organization" : "admin",
      actorType: "user",
      actorId: member.user.id,
      userId: null,
      subjectType: "thing",
      subjectId: `thing_${i}`,
      data: { n: i },
      outcome: "ok",
      ipAddress: "203.0.113.7",
      userAgent: i === 3 ? "=cmd()" : "Agent/1.0",
    };
  });
  for (const r of rows) await instance.store.insert(r);
  await instance.store.insert({
    ...rows[0],
    id: "row_user",
    audience: "user",
    userId: member.user.id,
  } as ActivityRow);

  it("streams every row oldest first, ties in id order, with emails", async () => {
    const params = new URLSearchParams({
      organizationId,
      format: "csv",
      from: new Date(BASE).toISOString(),
      to: new Date(BASE + 619 * 1000).toISOString(),
    });
    const response = await auth.handler(
      new Request(
        `http://localhost:3000/api/auth/activity/audit/export?${params}`,
        {
          headers: owner.headers,
        },
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    const [header, ...records] = parse(await response.text()) as string[][];
    expect(header?.[0]).toBe("id");
    expect(records.map((r) => r[0])).toEqual(rows.map((r) => r.id));
    expect(records[3]?.[1]).toBe(new Date(BASE + 3000).toISOString());
    expect(records[3]?.[7]).toBe(member.user.email);
    expect(records[3]?.[12]).toBe("'=cmd()");
    expect(takeStrictViolations()).toEqual([]);
  });
});
