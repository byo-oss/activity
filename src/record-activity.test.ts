import { describe, expect, it, vi } from "vitest";
import {
  type AnyTestAuth,
  getContext,
  makeAuth,
  seedOrg,
  seedUser,
} from "./test-utils";
import { failActivityStore } from "./testing";
import type { ActivityRow } from "./types";

// `recordActivity`, the server-only endpoint for app rows.

async function storedRows(auth: AnyTestAuth): Promise<ActivityRow[]> {
  const ctx = await getContext(auth);
  return ctx.adapter.findMany<ActivityRow>({
    model: "activityEvent",
    limit: 100,
  });
}

async function setup(config: Parameters<typeof makeAuth>[0] = {}) {
  const made = makeAuth(config);
  await made.auth.$context;
  const { organizationId, owner } = await seedOrg(made.auth);
  const body = (overrides: Record<string, unknown> = {}) => ({
    type: "acme.deal.closed",
    occurredAt: new Date("2026-12-01T10:00:00.000Z"),
    actorId: owner.user.id,
    organizationId,
    subject: { type: "deal", id: "deal_1" },
    data: { stage: "won" },
    ...overrides,
  });
  const record = (overrides: Record<string, unknown> = {}) =>
    made.auth.api.recordActivity({ body: body(overrides) as never });
  return { ...made, organizationId, owner, body, record };
}

/** The `code` of the APIError a call rejects with. */
async function codeOf(call: Promise<unknown>): Promise<unknown> {
  const error = await call.then(
    () => null,
    (e: unknown) => e,
  );
  return (error as { body?: { code?: string } } | null)?.body?.code;
}

describe("type rules", () => {
  it.each([
    "support.x.y",
    "activity.x.y",
    "notifications.x.y",
    "entitlements.x.y",
    "feedback.x.y",
    "organization.x.y",
    "auth.user.made_up",
    "auth.thing.happened",
  ])("rejects %s as reserved", async (type) => {
    const { auth, record } = await setup();
    expect(await codeOf(record({ type }))).toBe("ACTIVITY_TYPE_RESERVED");
    expect(await storedRows(auth)).toEqual([]);
  });

  it("rejects a body that fails validation, such as a bad occurredAt, with a 400 VALIDATION_ERROR", async () => {
    const { auth, record } = await setup();
    const error = await record({ occurredAt: "not a date" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      statusCode: 400,
      body: { code: "VALIDATION_ERROR" },
    });
    expect(await storedRows(auth)).toEqual([]);
  });

  it("rejects a type prefixed with the id of a plugin installed after activity", async () => {
    const { auth, record } = await setup({
      pluginsAfter: [{ id: "widgets" }],
    });
    expect(await codeOf(record({ type: "widgets.item.created" }))).toBe(
      "ACTIVITY_TYPE_RESERVED",
    );
    expect(await storedRows(auth)).toEqual([]);
  });

  it.each([
    "Bad Type",
    "acme.deal",
    "acme.deal.closed.today",
    "Acme.deal.closed",
    "acme..closed",
    "",
  ])("rejects %j as invalid", async (type) => {
    const { auth, record } = await setup();
    expect(await codeOf(record({ type }))).toBe("ACTIVITY_TYPE_INVALID");
    expect(await storedRows(auth)).toEqual([]);
  });

  it.each([
    "auth.user.signed_in",
    "auth.user.password_reset",
    "auth.member.added",
    "auth.organization.updated",
  ])("accepts %s and stores it with source app", async (type) => {
    const { auth, record, flush, owner } = await setup();
    const result = await record({ type, userId: owner.user.id });
    await flush();
    expect(result.id).toEqual(expect.any(String));
    expect(await storedRows(auth)).toMatchObject([{ type, source: "app" }]);
  });
});

describe("the stored row", () => {
  it("returns the new id and stores every field", async () => {
    const { auth, record, organizationId, owner } = await setup();
    const result = await record({ userId: owner.user.id });
    expect(result).toEqual({ id: expect.any(String) });
    const [row] = await storedRows(auth);
    expect(row).toMatchObject({
      id: result.id,
      type: "acme.deal.closed",
      source: "app",
      organizationId,
      actorId: owner.user.id,
      actorType: "user",
      userId: owner.user.id,
      subjectType: "deal",
      subjectId: "deal_1",
      data: { stage: "won" },
      outcome: "ok",
      ipAddress: null,
      userAgent: null,
    });
    expect(row?.occurredAt.toISOString()).toBe("2026-12-01T10:00:00.000Z");
  });

  it("takes the outcome, actor type, IP and user agent the app gives", async () => {
    const { auth, record } = await setup();
    await record({
      actorType: "apiKey",
      outcome: "RATE_LIMITED",
      ipAddress: "203.0.113.9",
      userAgent: "curl/8",
    });
    expect(await storedRows(auth)).toMatchObject([
      {
        actorType: "apiKey",
        outcome: "RATE_LIMITED",
        ipAddress: "203.0.113.9",
        userAgent: "curl/8",
      },
    ]);
  });

  it("defaults the actor type to system for a null actor", async () => {
    const { auth, record } = await setup();
    await record({ actorId: null });
    expect(await storedRows(auth)).toMatchObject([
      { actorType: "system", actorId: null },
    ]);
  });

  it("truncates the user agent to 512 characters", async () => {
    const { auth, record } = await setup();
    await record({ userAgent: "a".repeat(600) });
    const [row] = await storedRows(auth);
    expect(row?.userAgent).toBe("a".repeat(512));
  });

  it("keeps the IP and user agent null with recordIp: false", async () => {
    const { auth, record } = await setup({ activity: { recordIp: false } });
    await record({ ipAddress: "203.0.113.9", userAgent: "curl/8" });
    expect(await storedRows(auth)).toMatchObject([
      { ipAddress: null, userAgent: null },
    ]);
  });

  it("calls onRecord with the stored row", async () => {
    const onRecord = vi.fn();
    const { record, flush } = await setup({ activity: { onRecord } });
    const result = await record();
    await flush();
    expect(onRecord).toHaveBeenCalledTimes(1);
    expect(onRecord.mock.calls[0]?.[0]).toMatchObject({
      id: result.id,
      source: "app",
    });
  });
});

describe("audience", () => {
  it("makes an app row with no audience admin", async () => {
    const { auth, record } = await setup();
    await record();
    expect((await storedRows(auth)).map((r) => r.audience)).toEqual(["admin"]);
  });

  it.each(["organization", "admin"] as const)(
    "keeps an explicit %s audience",
    async (audience) => {
      const { auth, record } = await setup();
      await record({ audience });
      expect((await storedRows(auth)).map((r) => r.audience)).toEqual([
        audience,
      ]);
    },
  );

  it("keeps an explicit user audience for the person it names", async () => {
    const { auth, record } = await setup();
    const person = await seedUser(auth, "person@acme.test");
    await record({
      audience: "user",
      userId: person.user.id,
      organizationId: undefined,
    });
    expect(await storedRows(auth)).toMatchObject([
      { audience: "user", userId: person.user.id, organizationId: null },
    ]);
  });

  it.each([
    [
      "organization with no org",
      { audience: "organization", organizationId: undefined },
    ],
    ["admin with no org", { audience: "admin", organizationId: undefined }],
    ["user with no userId", { audience: "user" }],
  ])("rejects %s with ACTIVITY_AUDIENCE_INVALID", async (_name, overrides) => {
    const { auth, record } = await setup();
    expect(await codeOf(record(overrides))).toBe("ACTIVITY_AUDIENCE_INVALID");
    expect(await storedRows(auth)).toEqual([]);
  });

  it("lets the app's classify drop a row: { id: null }", async () => {
    const { auth, record } = await setup({
      activity: { classify: () => null },
    });
    expect(await record()).toEqual({ id: null });
    expect(await storedRows(auth)).toEqual([]);
  });
});

describe("dropped and failed writes", () => {
  it("answers { id: null } for a row aimed at a user who no longer exists", async () => {
    const { auth, record } = await setup();
    const result = await record({
      audience: "user",
      userId: "no_such_user",
      organizationId: undefined,
    });
    expect(result).toEqual({ id: null });
    expect(await storedRows(auth)).toEqual([]);
  });

  it("answers { id: null } for a row aimed at an organization that no longer exists", async () => {
    const { auth, record } = await setup();
    const result = await record({ organizationId: "no_such_org" });
    expect(result).toEqual({ id: null });
    expect(await storedRows(auth)).toEqual([]);
  });

  it("never throws when the write failed: answers { id: null } and logs", async () => {
    const { auth, record } = await setup();
    const logger = (await getContext(auth)).logger;
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const restore = failActivityStore(auth);

    const result = await record();

    restore();
    expect(result).toEqual({ id: null });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("[@byo-oss/activity]"),
      expect.anything(),
    );
    expect(await storedRows(auth)).toEqual([]);
  });

  it("is not reachable over HTTP: it has no path", async () => {
    const { auth, body } = await setup();
    for (const path of ["/activity/record", "/activity/record-activity"]) {
      const response = await auth.handler(
        new Request(`http://localhost:3000/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body()),
        }),
      );
      expect(response.status).toBe(404);
    }
  });
});
