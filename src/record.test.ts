import { type ByoEvent, createEventBus } from "@byo-oss/core";
import { ENTITLEMENTS_EVENT_TYPES } from "@byo-oss/entitlements";
import { NOTIFICATIONS_EVENT_TYPES } from "@byo-oss/notifications";
import { SUPPORT_EVENT_TYPES } from "@byo-oss/support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activity } from "./index";
import { instanceOf } from "./instance";
import {
  type AnyTestAuth,
  getContext,
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
} from "./test-utils";
import { failActivityStore } from "./testing";
import type { ActivityRow, Audience } from "./types";

// The bus consumer. Every expected audience below is written by hand from
// the audience rule table; none is computed with `audienceFor`.

type Recorder = (event: ByoEvent) => void | Promise<void>;

async function storedRows(auth: AnyTestAuth): Promise<ActivityRow[]> {
  const ctx = await getContext(auth);
  return ctx.adapter.findMany<ActivityRow>({
    model: "activityEvent",
    limit: 100,
  });
}

function recorderOf(auth: { options: { plugins?: readonly unknown[] } }) {
  const plugin = (auth.options.plugins ?? []).find(
    (p) => (p as { id?: string }).id === "activity",
  );
  return (plugin as unknown as { record: Recorder }).record;
}

/** An auth with an org, its owner, and a requester who is a member. */
async function setup(config: Parameters<typeof makeAuth>[0] = {}) {
  const made = makeAuth(config);
  await made.auth.$context;
  const { organizationId, owner } = await seedOrg(made.auth);
  const requester = await seedUser(made.auth, "requester@acme.test");
  await seedMember(made.auth, {
    organizationId,
    userId: requester.user.id,
    role: "member",
  });
  const record = recorderOf(made.auth);
  const event = (
    type: string,
    data: Record<string, unknown> = {},
  ): ByoEvent => ({
    type: type as ByoEvent["type"],
    occurredAt: new Date("2026-12-01T10:00:00.000Z"),
    actorId: owner.user.id,
    userId: requester.user.id,
    organizationId,
    subject: { type: "thing", id: "thing_1" },
    data,
  });
  return {
    ...made,
    organizationId,
    owner,
    requester,
    record,
    event,
  };
}

/**
 * The expected audience of each shipped type, with an org-visible payload:
 * support events carry `visibility: "organization"`, as byo-support sends.
 */
const PUBLIC_EXPECTED: Record<string, Audience | "drop"> = {
  // rule 10: org-visible support types
  "support.ticket.created": "organization",
  "support.ticket.status_changed": "organization",
  "support.ticket.assigned": "organization",
  "support.ticket.merged": "organization",
  "support.customer.replied": "organization",
  "support.agent.replied": "organization",
  // rule 2: staff-internal
  "support.note.added": "drop",
  // rule 12: names an agent, so not org-safe
  "support.agent.mentioned": "admin",
  // rule 3
  "notifications.notification.created": "drop",
  "notifications.delivery.failed": "drop",
  // rule 12, except the one org-safe type in rule 10
  "entitlements.plan.changed": "admin",
  "entitlements.override.set": "admin",
  "entitlements.override.removed": "admin",
  "entitlements.usage.limit_reached": "organization",
};

/** The same support types with `data.visibility: "private"`. */
const PRIVATE_EXPECTED: Record<string, Audience | "drop"> = {
  // rule 4: the requester's own ticket
  "support.ticket.created": "user",
  "support.ticket.status_changed": "user",
  "support.ticket.merged": "user",
  "support.customer.replied": "user",
  "support.agent.replied": "user",
  // rule 5: names an agent
  "support.ticket.assigned": "drop",
  "support.agent.mentioned": "drop",
  // rule 2
  "support.note.added": "drop",
};

describe("the shipped event types", () => {
  it("covers every type the three packages export", () => {
    const shipped = [
      ...SUPPORT_EVENT_TYPES,
      ...NOTIFICATIONS_EVENT_TYPES,
      ...ENTITLEMENTS_EVENT_TYPES,
    ].sort();
    expect(Object.keys(PUBLIC_EXPECTED).sort()).toEqual(shipped);
  });

  it.each(Object.entries(PUBLIC_EXPECTED))(
    "%s lands as %s",
    async (type, expected) => {
      const { auth, record, event, organizationId, requester, owner } =
        await setup();
      await record(
        event(
          type,
          type.startsWith("support.") ? { visibility: "organization" } : {},
        ),
      );

      const rows = await storedRows(auth);
      if (expected === "drop") {
        expect(rows).toEqual([]);
        return;
      }
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type,
        source: "bus",
        audience: expected,
        organizationId,
        userId: requester.user.id,
        actorId: owner.user.id,
        actorType: "user",
        subjectType: "thing",
        subjectId: "thing_1",
        outcome: "ok",
        ipAddress: null,
        userAgent: null,
      });
    },
  );

  it.each(Object.entries(PRIVATE_EXPECTED))(
    "a private %s lands as %s",
    async (type, expected) => {
      const { auth, record, event, requester, organizationId } = await setup();
      await record(event(type, { visibility: "private" }));

      const rows = await storedRows(auth);
      if (expected === "drop") {
        expect(rows).toEqual([]);
        return;
      }
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type,
        audience: expected,
        userId: requester.user.id,
        organizationId,
      });
    },
  );

  it("treats a support event with no visibility as private", async () => {
    const { auth, record, event, requester } = await setup();
    // the requester's own ticket: their history only
    await record(event("support.ticket.created"));
    // names an agent: dropped
    await record(event("support.ticket.assigned"));
    expect(await storedRows(auth)).toMatchObject([
      {
        type: "support.ticket.created",
        audience: "user",
        userId: requester.user.id,
      },
    ]);
  });

  it("drops a note-mention instead of storing it for the mentioned agent", async () => {
    const { auth, record, event } = await setup();
    await record(event("support.agent.mentioned", { kind: "note" }));
    expect(await storedRows(auth)).toEqual([]);
  });

  it("stores a ticket mention for admins only", async () => {
    const { auth, record, event } = await setup();
    await record(
      event("support.agent.mentioned", {
        kind: "ticket",
        visibility: "organization",
      }),
    );
    expect((await storedRows(auth)).map((r) => r.audience)).toEqual(["admin"]);
  });

  it("stores an unknown bus type with an org as admin", async () => {
    const { auth, record, event } = await setup();
    await record(event("feedback.post.status_changed"));
    expect((await storedRows(auth)).map((r) => r.audience)).toEqual(["admin"]);
  });

  it("stores an unknown bus type with a user and no org as user", async () => {
    const { auth, record, event, requester } = await setup();
    await record({ ...event("acme.deal.closed"), organizationId: undefined });
    expect(await storedRows(auth)).toMatchObject([
      { audience: "user", userId: requester.user.id, organizationId: null },
    ]);
  });

  it("drops an event the invariant rejects: an admin row with no org", async () => {
    const { auth, record, event } = await setup();
    await record({
      ...event("entitlements.plan.changed"),
      organizationId: undefined,
    });
    // no org and a userId: rule 11 makes it a `user` row, so drop it with no user too
    await record({
      ...event("entitlements.plan.changed"),
      organizationId: undefined,
      userId: undefined,
    });
    const rows = await storedRows(auth);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.audience).toBe("user");
  });

  it("stores a system event with actorType system and no actor", async () => {
    const { auth, record, event } = await setup();
    await record({ ...event("entitlements.plan.changed"), actorId: null });
    expect(await storedRows(auth)).toMatchObject([
      { actorType: "system", actorId: null },
    ]);
  });

  it("works through createEventBus", async () => {
    const { auth, event } = await setup();
    const bus = createEventBus([recorderOf(auth)]);
    await bus(event("support.ticket.created"));
    expect(await storedRows(auth)).toHaveLength(1);
  });

  it("keeps the event's own occurredAt and stamps recordedAt itself", async () => {
    const { auth, record, event } = await setup();
    await record(event("support.ticket.created"));
    const [row] = await storedRows(auth);
    expect(row?.occurredAt.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(row?.recordedAt.getTime()).toBeGreaterThan(
      new Date("2026-12-01T10:00:00.000Z").getTime(),
    );
  });

  it("calls onRecord for a stored row and not for a dropped one", async () => {
    const onRecord = vi.fn();
    const { auth, record, event, flush } = await setup({
      activity: { onRecord },
    });
    await record(event("support.note.added"));
    await record(event("support.ticket.created"));
    await flush();
    expect(onRecord).toHaveBeenCalledTimes(1);
    expect(onRecord.mock.calls[0]?.[0]).toMatchObject({
      type: "support.ticket.created",
    });
    expect(await storedRows(auth)).toHaveLength(1);
  });

  it("applies the app's classify to a bus row", async () => {
    const { auth, record, event } = await setup({
      activity: {
        classify: (d) =>
          d.type === "acme.deal.closed" ? "organization" : undefined,
      },
    });
    await record(event("acme.deal.closed"));
    expect((await storedRows(auth)).map((r) => r.audience)).toEqual([
      "organization",
    ]);
  });
});

describe("events the bus must not carry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    "activity.row.recorded",
    "auth.user.signed_in",
    "auth.member.removed",
  ])("drops and logs %s", async (type) => {
    const { auth, record, event } = await setup({
      activity: { classify: () => "organization" },
    });
    const logger = (await getContext(auth)).logger;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await expect(record(event(type))).resolves.toBeUndefined();

    expect(await storedRows(auth)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(type);
  });
});

describe("before init", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns once and drops without touching the store or waiting", async () => {
    const plugin = activity();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const insert = vi.fn();
    const instance = instanceOf([plugin]);
    instance.store = new Proxy(instance.store, {
      get: () => insert,
    });
    const event: ByoEvent = {
      type: "support.ticket.created",
      occurredAt: new Date(),
      actorId: "u1",
      organizationId: "o1",
      subject: { type: "supportTicket", id: "t1" },
      data: {},
    };

    // resolves on its own: the call never waits for init
    await expect(plugin.record(event)).resolves.toBeUndefined();
    await expect(plugin.record(event)).resolves.toBeUndefined();

    expect(insert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("[@byo-oss/activity]");
  });
});

describe("a failing write", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs a throwing adapter and record still resolves", async () => {
    const { auth, record, event } = await setup();
    const logger = (await getContext(auth)).logger;
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const restore = failActivityStore(auth);

    await expect(
      record(event("support.ticket.created")),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalled();
    restore();
    expect(await storedRows(auth)).toEqual([]);
  });

  it("logs a throwing classify and record still resolves", async () => {
    const { auth, record, event } = await setup({
      activity: {
        classify: () => {
          throw new Error("classify blew up");
        },
      },
    });
    const logger = (await getContext(auth)).logger;
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});

    await expect(
      record(event("support.ticket.created")),
    ).resolves.toBeUndefined();

    expect(error).toHaveBeenCalled();
    expect(await storedRows(auth)).toEqual([]);
  });

  it("logs a throwing onRecord, keeps the row and resolves", async () => {
    const { auth, record, event, flush } = await setup({
      activity: {
        onRecord: () => {
          throw new Error("onRecord blew up");
        },
      },
    });
    const logger = (await getContext(auth)).logger;
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});

    await expect(
      record(event("support.ticket.created")),
    ).resolves.toBeUndefined();
    await flush();

    expect(error).toHaveBeenCalled();
    expect(await storedRows(auth)).toHaveLength(1);
  });

  it("records nothing for a user who no longer exists", async () => {
    const { auth, record, event } = await setup();
    await record({
      ...event("support.ticket.created"),
      userId: "ghost",
      organizationId: undefined,
    });
    expect(await storedRows(auth)).toEqual([]);
  });
});
