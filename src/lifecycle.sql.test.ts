import { afterAll, describe, expect, it } from "vitest";
import type { ActivityInstance } from "./instance";
import { createSqlTestAuth } from "./test-sql";
import { seedMember, seedOrg, seedUser, TEST_PASSWORD } from "./test-utils";
import type { ActivityRow } from "./types";

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

let n = 0;
function row(overrides: Partial<ActivityRow> = {}): ActivityRow {
  n += 1;
  return {
    id: `row_${n}_${crypto.randomUUID()}`,
    type: "acme.deal.closed",
    source: "app",
    occurredAt: new Date(Date.UTC(2026, 10, 1) + n * 1000),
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
  return rows.map((r) => r.id);
}

async function stored(instance: ActivityInstance): Promise<ActivityRow[]> {
  return instance.store.findMany({
    where: [],
    limit: 5000,
    sortBy: { field: "occurredAt", direction: "asc" },
  });
}

const idsOf = (rows: ActivityRow[]) => rows.map((r) => r.id).sort();

describe("lifecycle on PGlite", () => {
  const harnesses: { close(): Promise<void> }[] = [];
  afterAll(async () => {
    for (const h of harnesses) await h.close();
  });

  it("processActivityRetention deletes only rows older than retentionDays, in batches", async () => {
    const harness = await createSqlTestAuth({
      activity: { retentionDays: 30 },
    });
    harnesses.push(harness);
    const { auth, instance } = harness;
    await auth.$context;
    await seed(
      instance,
      Array.from({ length: 150 }, (_, i) =>
        row({ occurredAt: new Date(ago(40).getTime() + i) }),
      ),
    );
    const recent = await seed(instance, [
      row({ occurredAt: ago(29) }),
      row({ occurredAt: ago(1) }),
    ]);

    // kysely-pglite passes PGlite's `affectedRows` through where Kysely
    // reads `numAffectedRows`, so `deleteMany` counts are always 0 on this
    // lane (`deleted` is checked on the memory lane); the rows are checked here
    const first = await auth.api.processActivityRetention({
      body: { batchSize: 100 },
    });
    expect(first.hasMore).toBe(true);
    expect(await stored(instance)).toHaveLength(52);
    const second = await auth.api.processActivityRetention({
      body: { batchSize: 100 },
    });
    expect(second.hasMore).toBe(false);
    expect(idsOf(await stored(instance))).toEqual([...recent].sort());
  });

  it("user delete removes the user's own rows and clears IP and user agent where they acted", async () => {
    const harness = await createSqlTestAuth({
      authOptions: { user: { deleteUser: { enabled: true } } },
    });
    harnesses.push(harness);
    const { auth, instance } = harness;
    await auth.$context;
    const { organizationId } = await seedOrg(auth);
    const gone = await seedUser(auth);
    await seedMember(auth, {
      organizationId,
      userId: gone.user.id,
      role: "member",
    });
    const net = { ipAddress: "203.0.113.9", userAgent: "agent/1" };
    await seed(
      instance,
      Array.from({ length: 120 }, () =>
        row({
          audience: "user",
          userId: gone.user.id,
          actorId: gone.user.id,
          organizationId,
          ...net,
        }),
      ),
    );
    const [acted, othersOwn] = await seed(instance, [
      row({
        audience: "organization",
        organizationId,
        actorId: gone.user.id,
        ...net,
      }),
      row({ audience: "user", userId: "someone_else", ...net }),
    ]);

    await auth.api.deleteUser({
      body: { password: TEST_PASSWORD },
      headers: gone.headers,
    });

    const rows = await stored(instance);
    expect(idsOf(rows)).toEqual([acted, othersOwn].sort());
    const byId = new Map<string | undefined, ActivityRow>(
      rows.map((r) => [r.id, r]),
    );
    expect(byId.get(acted)).toMatchObject({
      actorId: gone.user.id,
      ipAddress: null,
      userAgent: null,
    });
    expect(byId.get(othersOwn)).toMatchObject(net);
  });
});
