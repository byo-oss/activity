import { runWithTransaction } from "@better-auth/core/context";
import { afterAll, describe, expect, it } from "vitest";
import type { ActivityInstance } from "./instance";
import { isActivityQuery, writeActivity } from "./store";
import { createSqlTestAuth } from "./test-sql";
import { type AdapterCall, seedOrg, seedUser } from "./test-utils";
import type { ActivityDraft, ActivityRow } from "./types";

function draft(overrides: Partial<ActivityDraft>): ActivityDraft {
  return {
    type: "acme.deal.closed",
    source: "bus",
    occurredAt: new Date("2026-12-01T10:00:00.000Z"),
    organizationId: null,
    actorType: "system",
    actorId: null,
    userId: null,
    subjectType: "deal",
    subjectId: "deal_1",
    data: {},
    outcome: "ok",
    ipAddress: null,
    userAgent: null,
    ...overrides,
  };
}

describe("ActivityStore on PGlite", () => {
  const harnesses: { close(): Promise<void> }[] = [];
  afterAll(async () => {
    for (const h of harnesses) await h.close();
  });

  it("findMany selects id and occurredAt, sorted, with data as JSON", async () => {
    const harness = await createSqlTestAuth();
    harnesses.push(harness);
    await harness.auth.$context;
    const { organizationId } = await seedOrg(harness.auth);
    const at = new Date("2026-11-30T08:15:00.123Z");
    const ids: string[] = [];
    for (const minute of [1, 3, 2]) {
      const result = await writeActivity(
        harness.instance,
        draft({
          organizationId,
          subjectId: `m${minute}`,
          occurredAt: new Date(`2026-12-01T10:0${minute}:00.000Z`),
          data: { at, minute },
        }),
      );
      expect(result).toEqual({ id: expect.any(String) });
      ids.push((result as { id: string }).id);
    }

    const rows = await harness.instance.store.findMany({
      where: [
        { field: "organizationId", value: organizationId },
        { field: "audience", value: "admin" },
      ],
      limit: 2,
      sortBy: { field: "occurredAt", direction: "desc" },
    });
    expect(rows.map((r) => r.subjectId)).toEqual(["m3", "m2"]);
    // the ids writeActivity returned are the stored ids
    expect(rows.map((r) => r.id)).toEqual([ids[1], ids[2]]);
    for (const row of rows) {
      expect(row.occurredAt).toBeInstanceOf(Date);
      expect(row.recordedAt).toBeInstanceOf(Date);
      expect(row.data).toEqual({
        at: "2026-11-30T08:15:00.123Z",
        minute: Number(row.subjectId.slice(1)),
      });
    }
    expect(rows[0]?.occurredAt.toISOString()).toBe("2026-12-01T10:03:00.000Z");

    const byId = await harness.instance.store.findMany({
      where: [{ field: "organizationId", value: organizationId }],
      limit: 10,
      offset: 1,
      sortBy: { field: "id", direction: "asc" },
    });
    expect(byId.map((r) => r.id)).toEqual([...ids].sort().slice(1));
  });

  it("writes and returns the stored id with serial ids", async () => {
    const harness = await createSqlTestAuth({ generateId: "serial" });
    harnesses.push(harness);
    await harness.auth.$context;
    const { organizationId } = await seedOrg(harness.auth);
    const result = await writeActivity(
      harness.instance,
      draft({ organizationId }),
    );
    expect(result).toEqual({ id: expect.stringMatching(/^\d+$/) });
    const rows = await harness.instance.store.findMany({
      where: [{ field: "organizationId", value: organizationId }],
      limit: 10,
      sortBy: { field: "occurredAt", direction: "desc" },
    });
    expect(rows.map((r) => r.id)).toEqual([(result as { id: string }).id]);
  });
});

/**
 * Once armed, records activity's adapter calls (its model, or a query it
 * marked) and holds its first insert until `open()`.
 */
function watchActivityCalls() {
  let armed = false;
  let holding = false;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const calls: AdapterCall[] = [];
  return {
    calls,
    arm: () => {
      armed = true;
      holding = true;
    },
    open: () => open(),
    async before(call: AdapterCall) {
      if (!armed) return;
      if (call.model !== "activityEvent" && !isActivityQuery(call.args)) return;
      calls.push(call);
      if (
        holding &&
        call.model === "activityEvent" &&
        call.method === "create"
      ) {
        holding = false;
        await opened;
      }
    },
  };
}

async function storedRows(instance: ActivityInstance): Promise<ActivityRow[]> {
  return instance.store.findMany({
    where: [],
    limit: 100,
    sortBy: { field: "occurredAt", direction: "asc" },
  });
}

const describeCall = (call: AdapterCall) =>
  `${call.method} ${call.model} ${call.scope}`;

// PGlite is one session: a query on the base adapter while the transaction
// is open runs inside it. So the insert is held until the transaction has
// committed or rolled back, and the calls' scope shows which adapter the
// write chose.
describe("the deferred capture write and a caller's transaction, on PGlite", () => {
  const harnesses: { close(): Promise<void> }[] = [];
  afterAll(async () => {
    for (const h of harnesses) await h.close();
  });

  it("a row captured inside runWithTransaction lands after the transaction commits, written on the base adapter", async () => {
    const watch = watchActivityCalls();
    const harness = await createSqlTestAuth({
      activity: { capture: true },
      adapter: { before: watch.before },
    });
    harnesses.push(harness);
    const { auth, instance, flush } = harness;
    const ctx = await auth.$context;
    const a = await seedOrg(auth);
    await flush();
    const before = (await storedRows(instance)).length;

    watch.arm();
    await runWithTransaction(ctx.adapter, async () => {
      await auth.api.updateOrganization({
        body: { organizationId: a.organizationId, data: { name: "Renamed" } },
        headers: a.owner.headers,
      });
    });
    watch.open();
    await flush();

    const rows = await storedRows(instance);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      type: "auth.organization.updated",
      organizationId: a.organizationId,
      outcome: "ok",
    });
    const deferred = watch.calls.map(describeCall);
    expect(deferred).toContain("create activityEvent outer");
    expect(deferred.filter((call) => !call.endsWith(" outer"))).toEqual([]);
  });

  it("a rolled-back transaction doesn't drop a captured row, and its lookup runs on the base adapter too", async () => {
    const watch = watchActivityCalls();
    const harness = await createSqlTestAuth({
      activity: { capture: true },
      adapter: { before: watch.before },
    });
    harnesses.push(harness);
    const { auth, instance, flush } = harness;
    const ctx = await auth.$context;
    const person = await seedUser(auth);
    await flush();
    const before = (await storedRows(instance)).length;

    watch.arm();
    const rolledBack = await runWithTransaction(ctx.adapter, async () => {
      await auth.api.signInEmail({
        body: { email: person.user.email, password: "wrong-password" },
      });
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(rolledBack).not.toBeNull();
    watch.open();
    await flush();

    const rows = await storedRows(instance);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      type: "auth.user.sign_in_failed",
      userId: person.user.id,
      audience: "user",
    });
    const deferred = watch.calls.map(describeCall);
    // the email lookup, then the insert
    expect(deferred).toContain("findOne user outer");
    expect(deferred).toContain("create activityEvent outer");
    expect(deferred.filter((call) => !call.endsWith(" outer"))).toEqual([]);
  });
});
