import { describe, expect, it } from "vitest";
import { deleteOrganizationData } from "./index";
import type { ActivityInstance } from "./instance";
import { isActivityQuery } from "./store";
import {
  type AdapterCall,
  getContext,
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
  TEST_PASSWORD,
} from "./test-utils";
import type { ActivityRow } from "./types";

const DAY = 24 * 60 * 60 * 1000;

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

async function seed(
  instance: ActivityInstance,
  rows: ActivityRow[],
): Promise<string[]> {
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

/** Records the `in` sizes of every `deleteMany` on `activityEvent`. */
function deleteSpy() {
  const sizes: number[] = [];
  return {
    sizes,
    before(call: AdapterCall) {
      if (call.model !== "activityEvent" || call.method !== "deleteMany") {
        return;
      }
      for (const clause of (call.args.where ?? []) as {
        operator?: string;
        value: unknown;
      }[]) {
        if (clause.operator === "in" && Array.isArray(clause.value)) {
          sizes.push(clause.value.length);
        }
      }
    },
  };
}

/** The activity plugin's `byo` declaration on this auth. */
function byoOf(auth: { options: { plugins: readonly { id: string }[] } }) {
  const plugin = auth.options.plugins.find((p) => p.id === "activity") as
    | { byo: { sweep(auth: unknown): Promise<unknown> } }
    | undefined;
  if (!plugin) throw new Error("activity plugin missing");
  return plugin.byo;
}

const deleteUserEnabled = { user: { deleteUser: { enabled: true } } };

describe("user delete", () => {
  it("removes the user's own rows in every org, clears IP and user agent where they acted, keeps their org rows", async () => {
    const { auth, instance } = makeAuth({ authOptions: deleteUserEnabled });
    await auth.$context;
    const a = await seedOrg(auth);
    const b = await seedOrg(auth);
    const gone = await seedUser(auth);
    const other = await seedUser(auth);
    for (const organizationId of [a.organizationId, b.organizationId]) {
      await seedMember(auth, {
        organizationId,
        userId: gone.user.id,
        role: "member",
      });
    }
    const net = { ipAddress: "203.0.113.9", userAgent: "agent/1" };

    const ownRows = await seed(instance, [
      row({
        audience: "user",
        userId: gone.user.id,
        actorId: gone.user.id,
        organizationId: a.organizationId,
        ...net,
      }),
      row({
        audience: "user",
        userId: gone.user.id,
        actorId: gone.user.id,
        organizationId: b.organizationId,
        ...net,
      }),
      row({
        audience: "user",
        userId: gone.user.id,
        actorId: null,
        organizationId: null,
        ...net,
      }),
    ]);
    const [actedInA, actedInB] = await seed(instance, [
      row({
        audience: "organization",
        organizationId: a.organizationId,
        actorId: gone.user.id,
        userId: gone.user.id,
        ...net,
      }),
      row({
        audience: "admin",
        organizationId: b.organizationId,
        actorId: gone.user.id,
        ...net,
      }),
    ]);
    const [aboutThem, othersOwn] = await seed(instance, [
      // an owner acted on them: the owner's IP stays
      row({
        audience: "admin",
        organizationId: b.organizationId,
        actorId: b.owner.user.id,
        userId: gone.user.id,
        ...net,
      }),
      row({
        audience: "user",
        userId: other.user.id,
        actorId: other.user.id,
        organizationId: a.organizationId,
        ...net,
      }),
    ]);

    await auth.api.deleteUser({
      body: { password: TEST_PASSWORD },
      headers: gone.headers,
    });

    const rows = await stored(instance);
    const byId = new Map<string | undefined, ActivityRow>(
      rows.map((r) => [r.id, r]),
    );
    for (const id of ownRows) expect(byId.has(id)).toBe(false);
    expect(idsOf(rows)).toEqual(
      [actedInA, actedInB, aboutThem, othersOwn].sort(),
    );
    for (const id of [actedInA, actedInB]) {
      expect(byId.get(id)).toMatchObject({
        actorId: gone.user.id,
        ipAddress: null,
        userAgent: null,
      });
    }
    expect(byId.get(actedInA)?.userId).toBe(gone.user.id);
    expect(byId.get(aboutThem)).toMatchObject({ userId: gone.user.id, ...net });
    expect(byId.get(othersOwn)).toMatchObject(net);
  });

  it("deletes more rows than one batch, at most 90 ids per delete, on the strict adapter", async () => {
    const spy = deleteSpy();
    const { auth, instance } = makeAuth({
      authOptions: deleteUserEnabled,
      adapter: { strict: true, before: spy.before },
    });
    await auth.$context;
    const gone = await seedUser(auth);
    await seed(
      instance,
      Array.from({ length: 1100 }, () =>
        row({ audience: "user", userId: gone.user.id }),
      ),
    );
    const kept = await seed(instance, [row({ audience: "admin" })]);

    await auth.api.deleteUser({
      body: { password: TEST_PASSWORD },
      headers: gone.headers,
    });

    expect(idsOf(await stored(instance))).toEqual(kept);
    expect(spy.sizes.length).toBeGreaterThan(1);
    expect(Math.max(...spy.sizes)).toBeLessThanOrEqual(90);
  });

  it("an internal user delete runs the same cleanup", async () => {
    const { auth, instance } = makeAuth();
    const ctx = await getContext(auth);
    const gone = await seedUser(auth);
    await seed(instance, [row({ audience: "user", userId: gone.user.id })]);

    await ctx.internalAdapter.deleteUser(gone.user.id);

    expect(await stored(instance)).toEqual([]);
  });
});

describe("organization delete", () => {
  async function twoOrgs(config: Parameters<typeof makeAuth>[0] = {}) {
    const made = makeAuth(config);
    await made.auth.$context;
    const a = await seedOrg(made.auth);
    const b = await seedOrg(made.auth);
    const inA = await seed(
      made.instance,
      (["organization", "admin", "user"] as const).map((audience) =>
        row({
          audience,
          organizationId: a.organizationId,
          actorId: a.owner.user.id,
          userId: a.owner.user.id,
        }),
      ),
    );
    const elsewhere = await seed(made.instance, [
      row({ audience: "organization", organizationId: b.organizationId }),
      row({ audience: "user", userId: a.owner.user.id }),
    ]);
    return { ...made, a, b, inA, elsewhere };
  }

  it("deleteOrganizationData removes the org's rows of every audience and nothing else", async () => {
    const { auth, instance, a, elsewhere } = await twoOrgs();

    await deleteOrganizationData(auth, a.organizationId);

    expect(idsOf(await stored(instance))).toEqual([...elsewhere].sort());
  });

  it("deleteOrganizationData deletes in chunks of at most 90 ids on the strict adapter", async () => {
    const spy = deleteSpy();
    const { auth, instance } = makeAuth({
      adapter: { strict: true, before: spy.before },
    });
    await auth.$context;
    const a = await seedOrg(auth);
    await seed(
      instance,
      Array.from({ length: 600 }, () =>
        row({ organizationId: a.organizationId }),
      ),
    );

    await deleteOrganizationData(auth, a.organizationId);

    expect(await stored(instance)).toEqual([]);
    expect(Math.max(...spy.sizes)).toBeLessThanOrEqual(90);
    expect(spy.sizes.length).toBeGreaterThan(1);
  });

  it("deleteOrganizationData rejects an empty organizationId", async () => {
    const { auth } = makeAuth();
    await expect(deleteOrganizationData(auth, "")).rejects.toThrow(
      "non-empty organizationId",
    );
  });

  it("a successful /organization/delete removes the org's rows", async () => {
    const { auth, instance, a, elsewhere } = await twoOrgs();

    await auth.api.deleteOrganization({
      body: { organizationId: a.organizationId },
      headers: a.owner.headers,
    });

    expect(idsOf(await stored(instance))).toEqual([...elsewhere].sort());
  });

  it("a refused /organization/delete leaves the target's rows", async () => {
    const { auth, instance, a, inA, elsewhere } = await twoOrgs();
    const intruder = await seedUser(auth);
    await seedMember(auth, {
      organizationId: a.organizationId,
      userId: intruder.user.id,
      role: "member",
    });

    await expect(
      auth.api.deleteOrganization({
        body: { organizationId: a.organizationId },
        headers: intruder.headers,
      }),
    ).rejects.toThrow();

    expect(idsOf(await stored(instance))).toEqual(
      [...inA, ...elsewhere].sort(),
    );
  });

  it("with organizationCleanup: false, /organization/delete keeps the rows and byo has no deleteOrganizationData", async () => {
    const { auth, instance, a, inA, elsewhere } = await twoOrgs({
      activity: { organizationCleanup: false },
    });

    await auth.api.deleteOrganization({
      body: { organizationId: a.organizationId },
      headers: a.owner.headers,
    });

    expect(idsOf(await stored(instance))).toEqual(
      [...inA, ...elsewhere].sort(),
    );
    expect(byoOf(auth)).not.toHaveProperty("deleteOrganizationData");
  });

  it("with organizationCleanup: false, the exported deleteOrganizationData still deletes", async () => {
    const { auth, instance, a, elsewhere } = await twoOrgs({
      activity: { organizationCleanup: false },
    });

    await deleteOrganizationData(auth, a.organizationId);

    expect(idsOf(await stored(instance))).toEqual([...elsewhere].sort());
  });
});

describe("processActivityRetention", () => {
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  it("with retentionDays: 30 deletes only older rows, oldest first, and reports hasMore past batchSize", async () => {
    const { auth, instance } = makeAuth({ activity: { retentionDays: 30 } });
    await auth.$context;
    const [, , old] = await seed(instance, [
      row({ occurredAt: ago(90) }),
      row({ occurredAt: ago(60) }),
      row({ occurredAt: ago(31) }),
    ]);
    const recent = await seed(instance, [
      row({ occurredAt: ago(29) }),
      row({ occurredAt: ago(1) }),
    ]);

    const first = await auth.api.processActivityRetention({
      body: { batchSize: 2 },
    });
    expect(first).toEqual({ deleted: 2, hasMore: true });
    expect(idsOf(await stored(instance))).toEqual([old, ...recent].sort());

    const second = await auth.api.processActivityRetention({
      body: { batchSize: 2 },
    });
    expect(second).toEqual({ deleted: 1, hasMore: false });
    expect(idsOf(await stored(instance))).toEqual([...recent].sort());
  });

  it("defaults to batches of 500 and deletes in chunks of at most 90 ids on the strict adapter", async () => {
    const spy = deleteSpy();
    const { auth, instance } = makeAuth({
      activity: { retentionDays: 30 },
      adapter: { strict: true, before: spy.before },
    });
    await auth.$context;
    await seed(
      instance,
      Array.from({ length: 520 }, (_, i) =>
        row({ occurredAt: new Date(ago(40).getTime() + i) }),
      ),
    );
    const recent = await seed(instance, [row({ occurredAt: ago(1) })]);

    expect(await auth.api.processActivityRetention({})).toEqual({
      deleted: 500,
      hasMore: true,
    });
    expect(Math.max(...spy.sizes)).toBeLessThanOrEqual(90);
    expect(await auth.api.processActivityRetention({})).toEqual({
      deleted: 20,
      hasMore: false,
    });
    expect(idsOf(await stored(instance))).toEqual(recent);
  });

  it("without retentionDays deletes nothing", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    const ids = await seed(instance, [row({ occurredAt: ago(3650) })]);

    expect(await auth.api.processActivityRetention({})).toEqual({
      deleted: 0,
      hasMore: false,
    });
    expect(idsOf(await stored(instance))).toEqual(ids);
  });

  it("is byo.sweep", async () => {
    const { auth, instance } = makeAuth({ activity: { retentionDays: 30 } });
    await auth.$context;
    await seed(instance, [row({ occurredAt: ago(31) })]);

    expect(await byoOf(auth).sweep(auth)).toEqual({
      deleted: 1,
      hasMore: false,
    });
    expect(await stored(instance)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Deletes racing captured rows
// ---------------------------------------------------------------------------

/**
 * Holds the first adapter call matching `match` once armed, until `open()`.
 * `reached` resolves when a call is held. Arm it after seeding: seeding
 * captures rows of its own.
 */
function gate(match: (call: AdapterCall) => boolean) {
  let armed = false;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reach!: (call: AdapterCall) => void;
  const reached = new Promise<AdapterCall>((resolve) => {
    reach = resolve;
  });
  return {
    arm: () => {
      armed = true;
    },
    /** Resolves with the held call. */
    reached,
    open: () => open(),
    async before(call: AdapterCall) {
      if (!armed || !match(call)) return;
      armed = false;
      reach(call);
      await opened;
    },
  };
}

/** The deferred write's insert of its row. */
const activityInsert = (call: AdapterCall) =>
  call.method === "create" && call.model === "activityEvent";

/** Session headers plus a client IP and user agent, so a captured row has both. */
function withClient(headers: Headers): Headers {
  const out = new Headers(headers);
  out.set("x-forwarded-for", "203.0.113.9");
  out.set("user-agent", "agent/1");
  return out;
}

/** Activity's own existence check on `model`, made by the deferred write. */
const existenceCheck = (model: string) => (call: AdapterCall) =>
  call.method === "findOne" &&
  call.model === model &&
  isActivityQuery(call.args);

describe("deletes and captured rows", () => {
  it("a refused /organization/delete by a non-owner is recorded as a refused auth.organization.deleted, and the target's rows stay", async () => {
    const { auth, instance, flush } = makeAuth({
      activity: { capture: true },
    });
    const a = await seedOrg(auth);
    const intruder = await seedUser(auth);
    await seedMember(auth, {
      organizationId: a.organizationId,
      userId: intruder.user.id,
      role: "member",
    });
    const kept = await seed(instance, [
      row({ audience: "organization", organizationId: a.organizationId }),
      row({ audience: "admin", organizationId: a.organizationId }),
    ]);

    const refused: unknown = await auth.api
      .deleteOrganization({
        body: { organizationId: a.organizationId },
        headers: intruder.headers,
      })
      .catch((error: unknown) => error);
    const code = (refused as { body?: { code?: string } }).body?.code;
    expect(code).toBe("YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_ORGANIZATION");
    await flush();

    const rows = await stored(instance);
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining(kept));
    expect(
      rows
        .filter((r) => r.type === "auth.organization.deleted")
        .map((r) => [r.outcome, r.organizationId, r.audience, r.actorId]),
    ).toEqual([[code, a.organizationId, "admin", intruder.user.id]]);
  });

  it("no deferred row lands after an org delete: a capture in flight for the org is dropped", async () => {
    const held = gate(existenceCheck("organization"));
    const { auth, instance, flush } = makeAuth({
      activity: { capture: true },
      adapter: { before: held.before },
    });
    const a = await seedOrg(auth);
    await flush();
    expect(await stored(instance)).not.toEqual([]);

    held.arm();
    await auth.api.updateOrganization({
      body: { organizationId: a.organizationId, data: { name: "Renamed" } },
      headers: a.owner.headers,
    });
    await held.reached;
    await auth.api.deleteOrganization({
      body: { organizationId: a.organizationId },
      headers: a.owner.headers,
    });
    held.open();
    await flush();

    const rows = await stored(instance);
    expect(rows.filter((r) => r.organizationId === a.organizationId)).toEqual(
      [],
    );
    expect(rows.map((r) => r.type)).not.toContain("auth.organization.updated");
  });

  it("the in-flight capture of a user deleted mid-write leaves no row", async () => {
    const held = gate(existenceCheck("user"));
    const { auth, instance, flush } = makeAuth({
      activity: { capture: true },
      adapter: { before: held.before },
    });
    const ctx = await getContext(auth);
    const gone = await seedUser(auth);
    await flush();

    held.arm();
    await auth.api.changePassword({
      body: { currentPassword: TEST_PASSWORD, newPassword: "password-5678" },
      headers: gone.headers,
    });
    await held.reached;
    await ctx.internalAdapter.deleteUser(gone.user.id);
    held.open();
    await flush();

    const rows = await stored(instance);
    expect(rows.filter((r) => r.userId === gone.user.id)).toEqual([]);
    expect(rows.map((r) => r.type)).not.toContain("auth.user.password_changed");
  });

  it("a user deleted after the existence check but before the insert: the user row is deleted again", async () => {
    const held = gate(activityInsert);
    const { auth, instance, flush } = makeAuth({
      activity: { capture: true },
      adapter: { before: held.before },
    });
    const ctx = await getContext(auth);
    const gone = await seedUser(auth);
    await flush();

    held.arm();
    await auth.api.changePassword({
      body: { currentPassword: TEST_PASSWORD, newPassword: "password-5678" },
      headers: gone.headers,
    });
    const call = await held.reached;
    expect(call.args.data).toMatchObject({
      type: "auth.user.password_changed",
      audience: "user",
      userId: gone.user.id,
    });
    await ctx.internalAdapter.deleteUser(gone.user.id);
    held.open();
    await flush();

    const rows = await stored(instance);
    expect(rows.filter((r) => r.userId === gone.user.id)).toEqual([]);
    expect(rows.map((r) => r.type)).not.toContain("auth.user.password_changed");
  });

  it("an actor deleted after the existence check but before the insert: their org row stays, without IP and user agent", async () => {
    const held = gate(activityInsert);
    const { auth, instance, flush } = makeAuth({
      activity: { capture: true },
      adapter: { before: held.before },
    });
    const ctx = await getContext(auth);
    const a = await seedOrg(auth);
    await flush();

    held.arm();
    await auth.api.updateOrganization({
      body: { organizationId: a.organizationId, data: { name: "Renamed" } },
      headers: withClient(a.owner.headers),
    });
    const call = await held.reached;
    expect(call.args.data).toMatchObject({
      type: "auth.organization.updated",
      organizationId: a.organizationId,
      actorId: a.owner.user.id,
      ipAddress: "203.0.113.9",
      userAgent: "agent/1",
    });
    await ctx.internalAdapter.deleteUser(a.owner.user.id);
    held.open();
    await flush();

    const updated = (await stored(instance)).filter(
      (r) => r.type === "auth.organization.updated",
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      organizationId: a.organizationId,
      actorId: a.owner.user.id,
      ipAddress: null,
      userAgent: null,
    });
  });

  it("an org deleted after the existence check but before the insert: the org row is deleted again", async () => {
    const held = gate(activityInsert);
    const { auth, instance, flush } = makeAuth({
      activity: { capture: true },
      adapter: { before: held.before },
    });
    const a = await seedOrg(auth);
    await flush();

    held.arm();
    await auth.api.updateOrganization({
      body: { organizationId: a.organizationId, data: { name: "Renamed" } },
      headers: a.owner.headers,
    });
    const call = await held.reached;
    expect(call.args.data).toMatchObject({
      type: "auth.organization.updated",
      organizationId: a.organizationId,
    });
    await auth.api.deleteOrganization({
      body: { organizationId: a.organizationId },
      headers: a.owner.headers,
    });
    held.open();
    await flush();

    const rows = await stored(instance);
    expect(rows.filter((r) => r.organizationId === a.organizationId)).toEqual(
      [],
    );
  });
});
