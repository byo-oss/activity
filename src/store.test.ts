import { describe, expect, it, vi } from "vitest";
import { createActivityStore, isActivityQuery, writeActivity } from "./store";
import {
  type AdapterCall,
  type AnyTestAuth,
  getContext,
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
} from "./test-utils";
import { failActivityStore, flushActivity, hangActivityStore } from "./testing";
import type { ActivityDraft, ActivityRow } from "./types";

type Auth = AnyTestAuth;

function draft(overrides: Partial<ActivityDraft> = {}): ActivityDraft {
  return {
    type: "acme.deal.closed",
    source: "bus",
    occurredAt: new Date("2026-12-01T10:00:00.000Z"),
    organizationId: null,
    actorType: "user",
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

async function storedRows(auth: Auth): Promise<ActivityRow[]> {
  const ctx = await getContext(auth);
  return ctx.adapter.findMany<ActivityRow>({
    model: "activityEvent",
    limit: 100,
  });
}

/** An auth with one org, a member in it, and a recorder for `onRecord`. */
async function setup(config: Parameters<typeof makeAuth>[0] = {}) {
  const recorded: ActivityRow[] = [];
  const made = makeAuth({
    ...config,
    activity: {
      onRecord: (row) => {
        recorded.push(row);
      },
      ...config.activity,
    },
  });
  const ctx = await getContext(made.auth);
  const { organizationId, owner } = await seedOrg(made.auth);
  return { ...made, ctx, organizationId, owner, recorded };
}

describe("writeActivity", () => {
  it("stores the row and returns its id; onRecord gets the stored row", async () => {
    const { auth, instance, organizationId, owner, recorded } = await setup();
    const result = await writeActivity(
      instance,
      draft({
        organizationId,
        actorId: owner.user.id,
        ipAddress: "203.0.113.9",
        userAgent: "test-agent",
        data: { dealId: "deal_1" },
      }),
    );
    expect(result).toEqual({ id: expect.any(String) });
    const id = (result as { id: string }).id;
    const rows = await storedRows(auth);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      type: "acme.deal.closed",
      source: "bus",
      organizationId,
      audience: "admin",
      actorType: "user",
      actorId: owner.user.id,
      subjectType: "deal",
      subjectId: "deal_1",
      data: { dealId: "deal_1" },
      outcome: "ok",
      ipAddress: "203.0.113.9",
      userAgent: "test-agent",
    });
    expect(rows[0]?.occurredAt.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(rows[0]?.recordedAt).toBeInstanceOf(Date);
    await flushActivity(auth);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ id, audience: "admin" });
  });

  it("serialises a Date in data as an ISO string", async () => {
    const created: unknown[] = [];
    const { auth, instance, owner, recorded } = await setup({
      adapter: {
        before: (call) => {
          if (call.model === "activityEvent" && call.method === "create") {
            created.push((call.args.data as ActivityRow).data);
          }
        },
      },
    });
    const at = new Date("2026-11-30T08:15:00.123Z");
    await writeActivity(
      instance,
      draft({
        userId: owner.user.id,
        data: { at, nested: { list: [at] } },
      }),
    );
    await flushActivity(auth);
    const expected = {
      at: "2026-11-30T08:15:00.123Z",
      nested: { list: ["2026-11-30T08:15:00.123Z"] },
    };
    // what reaches the adapter, what onRecord sees, and what the store reads
    // back (the memory adapter revives ISO strings as Dates on its own read)
    expect(created).toEqual([expected]);
    expect(recorded[0]?.data).toEqual(expected);
    const [read] = await instance.store.findMany({
      where: [],
      limit: 1,
      sortBy: { field: "occurredAt", direction: "desc" },
    });
    expect(read?.data).toEqual(expected);
  });

  it("keeps data of exactly 8 KB and replaces data over 8 KB with { truncated: true }, logged", async () => {
    const { auth, ctx, instance, owner, recorded } = await setup();
    const warn = vi.spyOn(ctx.logger, "warn");
    // {"s":"…"} is 8 bytes plus the string
    const exact = { s: "x".repeat(8192 - 8) };
    const over = { s: "x".repeat(8192 - 7) };
    await writeActivity(
      instance,
      draft({ userId: owner.user.id, subjectId: "exact", data: exact }),
    );
    expect(warn).not.toHaveBeenCalled();
    await writeActivity(
      instance,
      draft({ userId: owner.user.id, subjectId: "over", data: over }),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("8193 bytes"));
    await flushActivity(auth);
    const bySubject = Object.fromEntries(
      (await storedRows(auth)).map((r) => [r.subjectId, r.data]),
    );
    expect(bySubject).toEqual({ exact, over: { truncated: true } });
    expect(recorded.map((r) => r.data)).toEqual([exact, { truncated: true }]);
  });

  it("counts bytes, not characters, against the 8 KB limit", async () => {
    const { auth, instance, owner } = await setup();
    // 3000 three-byte characters: 9008 bytes serialized, 3008 characters
    await writeActivity(
      instance,
      draft({ userId: owner.user.id, data: { s: "€".repeat(3000) } }),
    );
    expect((await storedRows(auth))[0]?.data).toEqual({ truncated: true });
  });

  it("returns failed, and logs, on an adapter error", async () => {
    const { auth, ctx, instance, organizationId } = await setup({
      adapter: {
        before: (call: AdapterCall) => {
          if (call.model === "activityEvent" && call.method === "create") {
            throw new Error("database down");
          }
        },
      },
    });
    const error = vi.spyOn(ctx.logger, "error");
    const result = await writeActivity(instance, draft({ organizationId }));
    expect(result).toEqual({ id: null, reason: "failed" });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("[@byo-oss/activity]"),
      expect.objectContaining({ message: "database down" }),
    );
    expect(await storedRows(auth)).toEqual([]);
  });

  it("returns failed, and logs, when classify throws", async () => {
    const { auth, ctx, instance, organizationId } = await setup({
      activity: {
        classify: () => {
          throw new Error("classify broke");
        },
      },
    });
    const error = vi.spyOn(ctx.logger, "error");
    expect(await writeActivity(instance, draft({ organizationId }))).toEqual({
      id: null,
      reason: "failed",
    });
    expect(error).toHaveBeenCalled();
    expect(await storedRows(auth)).toEqual([]);
  });

  it("doesn't await onRecord; a throwing onRecord is logged and the row stays", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let done = false;
    const { auth, ctx, instance, organizationId } = await setup({
      activity: {
        onRecord: async () => {
          await gate;
          done = true;
          throw new Error("onRecord broke");
        },
      },
    });
    const error = vi.spyOn(ctx.logger, "error");
    const result = await writeActivity(instance, draft({ organizationId }));
    expect(result).toEqual({ id: expect.any(String) });
    expect(done).toBe(false);
    expect(instance.pending.size).toBe(1);
    release();
    await flushActivity(auth);
    expect(done).toBe(true);
    expect(error).toHaveBeenCalled();
    expect(await storedRows(auth)).toHaveLength(1);
  });
});

describe("writeActivity existence checks", () => {
  it("drops a user row whose user doesn't exist", async () => {
    const { auth, instance } = await setup();
    expect(
      await writeActivity(instance, draft({ userId: "deleted_user" })),
    ).toEqual({ id: null, reason: "dropped" });
    expect(await storedRows(auth)).toEqual([]);
  });

  it("keeps an org row that names a user who doesn't exist (the bare id), without their IP and user agent", async () => {
    const { auth, instance, organizationId, recorded } = await setup();
    const result = await writeActivity(
      instance,
      draft({
        organizationId,
        userId: "deleted_user",
        actorId: "deleted_user",
        ipAddress: "203.0.113.9",
        userAgent: "test-agent",
      }),
    );
    expect(result).toEqual({ id: expect.any(String) });
    const rows = await storedRows(auth);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: "deleted_user",
      ipAddress: null,
      userAgent: null,
    });
    await flushActivity(auth);
    expect(recorded[0]).toMatchObject({ ipAddress: null, userAgent: null });
  });

  it("keeps the IP and user agent of an actor that isn't a user", async () => {
    const { auth, instance, organizationId } = await setup();
    await writeActivity(
      instance,
      draft({
        organizationId,
        actorType: "apiKey",
        actorId: "key_1",
        ipAddress: "203.0.113.9",
        userAgent: "test-agent",
      }),
    );
    expect((await storedRows(auth))[0]).toMatchObject({
      ipAddress: "203.0.113.9",
      userAgent: "test-agent",
    });
  });

  it("drops a row whose org doesn't exist", async () => {
    const { auth, instance, owner } = await setup();
    expect(
      await writeActivity(
        instance,
        draft({ organizationId: "deleted_org", userId: owner.user.id }),
      ),
    ).toEqual({ id: null, reason: "dropped" });
    expect(
      await writeActivity(
        instance,
        draft({
          type: "auth.user.signed_in",
          source: "capture",
          organizationId: "deleted_org",
          userId: owner.user.id,
        }),
      ),
    ).toEqual({ id: null, reason: "dropped" });
    expect(await storedRows(auth)).toEqual([]);
  });

  it("keeps a row whose org doesn't exist when organizationCleanup is off", async () => {
    const { auth, instance } = await setup({
      activity: { organizationCleanup: false },
    });
    const result = await writeActivity(
      instance,
      draft({
        type: "auth.organization.deleted",
        source: "capture",
        organizationId: "deleted_org",
      }),
    );
    expect(result).toEqual({ id: expect.any(String) });
    expect(await storedRows(auth)).toHaveLength(1);
  });
});

/** Holds the next `activityEvent` create once armed, until `open()`. */
function holdInsert() {
  let armed = false;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return {
    arm: () => {
      armed = true;
    },
    reached,
    open: () => open(),
    async before(call: AdapterCall) {
      if (!armed || call.model !== "activityEvent") return;
      if (call.method !== "create") return;
      armed = false;
      reach();
      await opened;
    },
  };
}

describe("writeActivity re-checks after the insert", () => {
  it("deletes a user row again when the user is deleted during the insert, and onRecord never sees it", async () => {
    const held = holdInsert();
    const { auth, ctx, instance, recorded } = await setup({
      adapter: { before: held.before },
    });
    const gone = await seedUser(auth);

    held.arm();
    const writing = writeActivity(
      instance,
      draft({ actorId: gone.user.id, userId: gone.user.id }),
    );
    await held.reached;
    await ctx.internalAdapter.deleteUser(gone.user.id);
    held.open();

    expect(await writing).toEqual({ id: null, reason: "dropped" });
    expect(await storedRows(auth)).toEqual([]);
    await flushActivity(auth);
    expect(recorded).toEqual([]);
  });

  it("clears the IP and user agent of an organization row when its actor is deleted during the insert; onRecord gets the cleared row", async () => {
    const held = holdInsert();
    const { auth, ctx, instance, organizationId, recorded } = await setup({
      adapter: { before: held.before },
    });
    const gone = await seedUser(auth);

    held.arm();
    const writing = writeActivity(
      instance,
      draft({
        source: "app",
        audience: "organization",
        organizationId,
        actorId: gone.user.id,
        ipAddress: "203.0.113.9",
        userAgent: "test-agent",
      }),
    );
    await held.reached;
    await ctx.internalAdapter.deleteUser(gone.user.id);
    held.open();

    const result = await writing;
    expect(result).toEqual({ id: expect.any(String) });
    const rows = await storedRows(auth);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: (result as { id: string }).id,
      audience: "organization",
      actorId: gone.user.id,
      ipAddress: null,
      userAgent: null,
    });
    await flushActivity(auth);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ ipAddress: null, userAgent: null });
  });
});

describe("writeActivity when the post-insert phase throws", () => {
  const boom = new Error("adapter went away");

  it("keeps and reports a stored row when the re-check throws; onRecord still runs and the error names the row", async () => {
    const { auth, ctx, instance, recorded } = await setup();
    const owner = await seedUser(auth);
    const error = vi.spyOn(ctx.logger, "error").mockImplementation(() => {});
    const real = instance.store.userExists;
    let calls = 0;
    vi.spyOn(instance.store, "userExists").mockImplementation((id) => {
      calls += 1;
      if (calls >= 2) return Promise.reject(boom);
      return real(id);
    });

    const result = await writeActivity(
      instance,
      draft({ actorId: owner.user.id, userId: owner.user.id }),
    );

    expect(result).toEqual({ id: expect.any(String) });
    const id = (result as { id: string }).id;
    expect((await storedRows(auth)).map((r) => r.id)).toEqual([id]);
    await flushActivity(auth);
    expect(recorded.map((r) => r.id)).toEqual([id]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain(id);
    expect(error.mock.calls[0]?.[1]).toBe(boom);
  });

  it("deletes by id again when the first delete throws after the re-check decided to drop", async () => {
    const held = holdInsert();
    const { auth, ctx, instance, recorded } = await setup({
      adapter: { before: held.before },
    });
    const gone = await seedUser(auth);
    const error = vi.spyOn(ctx.logger, "error").mockImplementation(() => {});
    let insertedId = "";
    const insert = instance.store.insert;
    vi.spyOn(instance.store, "insert").mockImplementation((row) => {
      insertedId = row.id;
      return insert(row);
    });
    const real = instance.store.deleteMany;
    let calls = 0;
    vi.spyOn(instance.store, "deleteMany").mockImplementation((where) => {
      calls += 1;
      if (calls === 1) return Promise.reject(boom);
      return real(where);
    });

    held.arm();
    const writing = writeActivity(
      instance,
      draft({ actorId: gone.user.id, userId: gone.user.id }),
    );
    await held.reached;
    await ctx.internalAdapter.deleteUser(gone.user.id);
    held.open();

    expect(await writing).toEqual({ id: null, reason: "dropped" });
    expect(await storedRows(auth)).toEqual([]);
    expect(calls).toBe(2);
    await flushActivity(auth);
    expect(recorded).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain(insertedId);
    expect(error.mock.calls[0]?.[1]).toBe(boom);
  });

  it("reports failed, with the row id logged, when the row that must go can't be deleted", async () => {
    const held = holdInsert();
    const { auth, ctx, instance, recorded } = await setup({
      adapter: { before: held.before },
    });
    const gone = await seedUser(auth);
    const error = vi.spyOn(ctx.logger, "error").mockImplementation(() => {});
    vi.spyOn(instance.store, "deleteMany").mockRejectedValue(boom);

    held.arm();
    const writing = writeActivity(
      instance,
      draft({ actorId: gone.user.id, userId: gone.user.id }),
    );
    await held.reached;
    await ctx.internalAdapter.deleteUser(gone.user.id);
    held.open();

    expect(await writing).toEqual({ id: null, reason: "failed" });
    const rows = await storedRows(auth);
    expect(rows).toHaveLength(1);
    await flushActivity(auth);
    expect(recorded).toEqual([]);
    const logged = error.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain(rows[0]?.id);
  });

  async function writeWhileActorIsDeleted(
    failUpdate: (calls: number) => boolean,
  ) {
    const held = holdInsert();
    const { auth, ctx, instance, organizationId, recorded } = await setup({
      adapter: { before: held.before },
    });
    const gone = await seedUser(auth);
    const error = vi.spyOn(ctx.logger, "error").mockImplementation(() => {});
    const real = instance.store.updateMany;
    let calls = 0;
    vi.spyOn(instance.store, "updateMany").mockImplementation(
      (where, update) => {
        if (!where.some((w) => w.field === "id")) return real(where, update);
        calls += 1;
        if (failUpdate(calls)) return Promise.reject(boom);
        return real(where, update);
      },
    );

    held.arm();
    const writing = writeActivity(
      instance,
      draft({
        source: "app",
        audience: "organization",
        organizationId,
        actorId: gone.user.id,
        ipAddress: "203.0.113.9",
        userAgent: "test-agent",
      }),
    );
    await held.reached;
    await ctx.internalAdapter.deleteUser(gone.user.id);
    held.open();
    const result = await writing;
    await flushActivity(auth);
    return { auth, error, recorded, result, calls: () => calls };
  }

  it("retries clearing a deleted actor's IP and user agent once when the update throws", async () => {
    const run = await writeWhileActorIsDeleted((calls) => calls === 1);

    expect(run.result).toEqual({ id: expect.any(String) });
    expect(run.calls()).toBe(2);
    const rows = await storedRows(run.auth);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ipAddress: null, userAgent: null });
    expect(run.recorded).toHaveLength(1);
    expect(run.recorded[0]).toMatchObject({ ipAddress: null, userAgent: null });
  });

  it("never hands a deleted actor's IP and user agent to onRecord when clearing keeps failing, and logs the row id", async () => {
    const run = await writeWhileActorIsDeleted(() => true);

    expect(run.result).toEqual({ id: expect.any(String) });
    const id = (run.result as { id: string }).id;
    expect(run.calls()).toBe(2);
    expect(run.recorded).toHaveLength(1);
    expect(run.recorded[0]).toMatchObject({
      id,
      ipAddress: null,
      userAgent: null,
    });
    const logged = run.error.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain(id);
  });
});

describe("./testing", () => {
  it("flushActivity waits for tracked work, including work it starts", async () => {
    const { auth, instance } = await setup();
    const order: string[] = [];
    void instance.track(
      new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() => {
        order.push("first");
        void instance.track(
          new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() => {
            order.push("second");
          }),
        );
      }),
    );
    await flushActivity(auth);
    expect(order).toEqual(["first", "second"]);
    expect(instance.pending.size).toBe(0);
  });

  it("hangActivityStore: store calls never settle; restore brings the store back", async () => {
    const { auth, instance, organizationId } = await setup();
    const restore = hangActivityStore(auth);
    const outcome = await Promise.race([
      writeActivity(instance, draft({ organizationId })).then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 50)),
    ]);
    expect(outcome).toBe("hung");
    expect(instance.snapshotFault).toBeNull();
    restore();
    expect(await writeActivity(instance, draft({ organizationId }))).toEqual({
      id: expect.any(String),
    });
    expect(await storedRows(auth)).toHaveLength(1);
  });

  it("failActivityStore: writes fail and snapshots throw; restore undoes both", async () => {
    const { auth, ctx, instance, organizationId } = await setup();
    const error = vi.spyOn(ctx.logger, "error");
    const restore = failActivityStore(auth);
    expect(await writeActivity(instance, draft({ organizationId }))).toEqual({
      id: null,
      reason: "failed",
    });
    expect(error).toHaveBeenCalled();
    await expect(
      instance.store.findMany({
        where: [],
        limit: 1,
        sortBy: { field: "occurredAt", direction: "desc" },
      }),
    ).rejects.toThrow();
    expect(instance.snapshotFault).toBeTypeOf("function");
    expect(() => instance.snapshotFault?.()).toThrow();
    restore();
    expect(instance.snapshotFault).toBeNull();
    expect(await writeActivity(instance, draft({ organizationId }))).toEqual({
      id: expect.any(String),
    });
    expect(await storedRows(auth)).toHaveLength(1);
  });
});

describe("ActivityStore", () => {
  it("does no I/O at construction", () => {
    const getAdapter = vi.fn();
    createActivityStore(getAdapter);
    expect(getAdapter).not.toHaveBeenCalled();
  });

  it("insert with an empty id lets the adapter make one and writes it back", async () => {
    const { auth, instance, organizationId } = await setup();
    const row: ActivityRow = {
      ...draft({ organizationId }),
      id: "",
      audience: "admin",
      recordedAt: new Date(),
    };
    await instance.store.insert(row);
    expect(row.id).not.toBe("");
    expect((await storedRows(auth)).map((r) => r.id)).toEqual([row.id]);
  });

  it("findMany sorts, limits and offsets", async () => {
    const { instance, organizationId } = await setup();
    for (const minute of [1, 3, 2]) {
      await writeActivity(
        instance,
        draft({
          organizationId,
          subjectId: `m${minute}`,
          occurredAt: new Date(`2026-12-01T10:0${minute}:00.000Z`),
        }),
      );
    }
    const page = await instance.store.findMany({
      where: [{ field: "organizationId", value: organizationId }],
      limit: 2,
      offset: 1,
      sortBy: { field: "occurredAt", direction: "desc" },
    });
    expect(page.map((r) => r.subjectId)).toEqual(["m2", "m1"]);
  });

  it("marks its user, member and organization queries for the strict checks", async () => {
    const calls: AdapterCall[] = [];
    const { instance, organizationId, owner } = await setup({
      adapter: {
        before: (call) => {
          if (["user", "member", "organization"].includes(call.model)) {
            calls.push(call);
          }
        },
      },
    });
    calls.length = 0;
    await instance.store.userExists(owner.user.id);
    await instance.store.orgExists(organizationId);
    await instance.store.isMember(owner.user.id, organizationId);
    await instance.store.userIdByEmail(owner.user.email);
    await instance.store.users([owner.user.id]);
    await instance.store.memberEmails(organizationId, [owner.user.id]);
    expect(calls.length).toBeGreaterThanOrEqual(7);
    expect(calls.filter((c) => !isActivityQuery(c.args))).toEqual([]);
  });

  it("answers the existence and lookup questions", async () => {
    const { auth, instance, organizationId, owner } = await setup();
    const outsider = await seedUser(auth, "Mixed.Case@acme.test");
    expect(await instance.store.userExists(owner.user.id)).toBe(true);
    expect(await instance.store.userExists("nobody")).toBe(false);
    expect(await instance.store.orgExists(organizationId)).toBe(true);
    expect(await instance.store.orgExists("no_org")).toBe(false);
    expect(await instance.store.isMember(owner.user.id, organizationId)).toBe(
      true,
    );
    expect(
      await instance.store.isMember(outsider.user.id, organizationId),
    ).toBe(false);
    expect(await instance.store.userIdByEmail("MIXED.case@ACME.test")).toBe(
      outsider.user.id,
    );
    expect(await instance.store.userIdByEmail("nobody@acme.test")).toBeNull();
  });

  it("users and memberEmails chunk past 90 ids and keep current members only", async () => {
    const { auth, instance, organizationId, owner } = await setup();
    const members: string[] = [];
    for (let i = 0; i < 95; i++) {
      const u = await seedUser(auth, `bulk${i}-${Date.now()}@acme.test`);
      await seedMember(auth, {
        organizationId,
        userId: u.user.id,
        role: "member",
      });
      members.push(u.user.id);
    }
    const outsider = await seedUser(auth);
    const asked = [
      owner.user.id,
      ...members,
      outsider.user.id,
      "deleted_user",
      owner.user.id,
    ];

    const users = await instance.store.users(asked);
    expect(users.size).toBe(97);
    expect(users.get(outsider.user.id)).toEqual({
      name: outsider.user.name,
      image: null,
      email: outsider.user.email,
    });
    expect(users.has("deleted_user")).toBe(false);

    const emails = await instance.store.memberEmails(organizationId, asked);
    expect(emails.size).toBe(96);
    expect(emails.get(owner.user.id)).toBe(owner.user.email);
    expect(emails.has(outsider.user.id)).toBe(false);

    expect((await instance.store.users([])).size).toBe(0);
    expect((await instance.store.memberEmails(organizationId, [])).size).toBe(
      0,
    );
  });
});
