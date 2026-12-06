import { parse } from "csv-parse/sync";
import { describe, expect, it } from "vitest";
import {
  type AdapterCall,
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
  type TestRole,
  type TestUser,
  takeStrictViolations,
} from "./test-utils";
import type { ActivityRow } from "./types";

// The streamed audit export, plus the range rules, emails for current
// members only and who may export.

const BASE = Date.UTC(2026, 10, 1);
const DAY = 24 * 60 * 60 * 1000;
const FROM = new Date(BASE);
const TO = new Date(BASE + 30 * DAY);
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

const HEADER = [
  "id",
  "occurred_at",
  "type",
  "source",
  "outcome",
  "actor_type",
  "actor_id",
  "actor_email",
  "user_id",
  "subject_type",
  "subject_id",
  "ip_address",
  "user_agent",
  "data",
];

async function setup(config: Parameters<typeof makeAuth>[0] = {}) {
  const ctx = makeAuth(config);
  await ctx.auth.$context;
  const { organizationId, owner } = await seedOrg(ctx.auth);
  const outsider = await seedUser(ctx.auth);
  const as = async (role: TestRole) => {
    const user = await seedUser(ctx.auth);
    const member = await seedMember(ctx.auth, {
      organizationId,
      userId: user.user.id,
      role,
    });
    return { ...user, memberId: member.id };
  };
  const insert = async (...rows: ActivityRow[]) => {
    for (const r of rows) await ctx.instance.store.insert(r);
  };
  return { ...ctx, organizationId, owner, outsider, as, insert };
}

type Query = {
  organizationId: string;
  format: "csv" | "jsonl";
  from?: Date;
  to?: Date;
  types?: string | string[];
  actorId?: string;
};

/** The export over HTTP, as a browser download would request it. */
function download(
  auth: { handler: (request: Request) => Promise<Response> },
  query: Query,
  caller: TestUser,
): Promise<Response> {
  const params = new URLSearchParams({
    organizationId: query.organizationId,
    format: query.format,
  });
  if (query.from) params.set("from", query.from.toISOString());
  if (query.to) params.set("to", query.to.toISOString());
  for (const type of [query.types ?? []].flat()) params.append("types", type);
  if (query.actorId) params.set("actorId", query.actorId);
  return auth.handler(
    new Request(
      `http://localhost:3000/api/auth/activity/audit/export?${params}`,
      {
        headers: caller.headers,
      },
    ),
  );
}

const csvRecords = (text: string): string[][] => parse(text);

describe("the CSV file", () => {
  it("neutralises formulas and round-trips commas and quotes through a CSV parser", async () => {
    const { auth, organizationId, owner, insert } = await setup();
    const formula = row({
      organizationId,
      userAgent: '=HYPERLINK("x")',
      actorId: owner.user.id,
    });
    const tricky = row({
      organizationId,
      userAgent: 'Mozilla/5.0, "quoted"\r\nnext line',
      data: { note: 'a, "b"' },
      actorId: owner.user.id,
    });
    const starts = ["+1", "-1", "@SUM(A1)", "\tx", "\rx"].map((ua) =>
      row({ organizationId, userAgent: ua, actorId: owner.user.id }),
    );
    await insert(formula, tricky, ...starts);

    const response = await download(
      auth,
      { organizationId, format: "csv", from: FROM, to: TO },
      owner,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/csv/);
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="[^"/\\]+\.csv"$/,
    );
    const text = await response.text();
    expect(text.endsWith("\r\n")).toBe(true);
    expect(text.split("\r\n")[0]).toBe(HEADER.join(","));

    const [header, ...records] = csvRecords(text);
    expect(header).toEqual(HEADER);
    const ua = HEADER.indexOf("user_agent");
    const data = HEADER.indexOf("data");
    expect(records.map((r) => r[ua])).toEqual([
      `'=HYPERLINK("x")`,
      'Mozilla/5.0, "quoted"\r\nnext line',
      "'+1",
      "'-1",
      "'@SUM(A1)",
      "'\tx",
      "'\rx",
    ]);
    expect(JSON.parse(records[1]?.[data] ?? "")).toEqual({ note: 'a, "b"' });
  });

  it("quotes a cell holding a semicolon, so a semicolon-separated locale can't split a formula out of it", async () => {
    const { auth, organizationId, owner, insert } = await setup();
    const userAgent = "Mozilla;=cmd|' /C calc'!A0";
    await insert(row({ organizationId, userAgent, actorId: owner.user.id }));

    const response = await download(
      auth,
      { organizationId, format: "csv", from: FROM, to: TO },
      owner,
    );
    const text = await response.text();
    expect(text).toContain(`,"${userAgent}",`);
    const [, record] = csvRecords(text);
    expect(record?.[HEADER.indexOf("user_agent")]).toBe(userAgent);
  });

  it("writes every column of a row, with empty cells for nulls", async () => {
    const { auth, organizationId, owner, insert } = await setup();
    const system = row({
      organizationId,
      audience: "organization",
      actorType: "system",
      actorId: null,
      ipAddress: null,
      userAgent: null,
      data: { at: "2026-11-01T00:00:00.000Z" },
    });
    await insert(system);
    const text = await (
      await download(
        auth,
        { organizationId, format: "csv", from: FROM, to: TO },
        owner,
      )
    ).text();
    const [, record] = csvRecords(text);
    expect(record).toEqual([
      system.id,
      system.occurredAt.toISOString(),
      "acme.thing.happened",
      "app",
      "ok",
      "system",
      "",
      "",
      "",
      "thing",
      system.subjectId,
      "",
      "",
      '{"at":"2026-11-01T00:00:00.000Z"}',
    ]);
  });

  it("streams 1,200 rows in three keyset pages of at most three activityEvent reads each", async () => {
    const calls: AdapterCall[] = [];
    let recording = false;
    const ctx = await setup({
      adapter: {
        before: (call) => {
          if (recording && call.method === "findMany") calls.push(call);
        },
      },
    });
    const { auth, organizationId, owner } = ctx;
    const rows = Array.from({ length: 1200 }, (_, i) =>
      row({
        organizationId,
        audience: i % 2 ? "organization" : "admin",
        actorId: owner.user.id,
        occurredAt: new Date(BASE + i * 1000),
      }),
    );
    await ctx.insert(...rows);

    recording = true;
    const response = await download(
      auth,
      {
        organizationId,
        format: "csv",
        from: FROM,
        to: new Date(BASE + 1199 * 1000),
      },
      owner,
    );
    // Streamed: the last page isn't read until the client reads the body
    const readBeforeBody = calls.filter(
      (c) => c.model === "activityEvent",
    ).length;
    const text = await response.text();
    recording = false;
    expect(readBeforeBody).toBeLessThan(
      calls.filter((c) => c.model === "activityEvent").length,
    );

    const [, ...records] = csvRecords(text);
    expect(records).toHaveLength(1200);
    expect(records.map((r) => r[0])).toEqual(rows.map((r) => r.id));

    // Each page ends with one member lookup for its actors' emails: three
    // pages, three lookups, and no activity read after the last one.
    const sequence = calls
      .filter((c) => c.model === "activityEvent" || c.model === "member")
      .map((c) => c.model);
    expect(sequence.filter((m) => m === "member")).toHaveLength(3);
    expect(sequence.at(-1)).toBe("member");
    const runs = sequence
      .join(",")
      .split("member")
      .slice(0, 3)
      .map((run) => run.split(",").filter(Boolean).length);
    for (const run of runs) {
      expect(run).toBeGreaterThanOrEqual(1);
      expect(run).toBeLessThanOrEqual(3);
    }
    const activityReads = calls.filter((c) => c.model === "activityEvent");
    for (const call of activityReads) {
      expect(call.args.limit).toBeLessThanOrEqual(501);
    }
    expect(takeStrictViolations()).toEqual([]);
  });

  it("never contains a user row, and keeps to the org, the inclusive range and the filters", async () => {
    const { auth, organizationId, owner, as, insert } = await setup();
    const member = await as("member");
    const other = await seedOrg(auth);
    const atFrom = row({
      organizationId,
      occurredAt: FROM,
      actorId: owner.user.id,
    });
    const atTo = row({
      organizationId,
      occurredAt: TO,
      actorId: member.user.id,
    });
    const shown = row({
      organizationId,
      audience: "organization",
      type: "acme.ticket.created",
      actorId: member.user.id,
    });
    await insert(
      atFrom,
      shown,
      row({ organizationId, audience: "user", userId: member.user.id }),
      row({ organizationId: other.organizationId, audience: "admin" }),
      row({ organizationId, occurredAt: new Date(FROM.getTime() - 1) }),
      row({ organizationId, occurredAt: new Date(TO.getTime() + 1) }),
      atTo,
    );

    const ids = async (query: Partial<Query>) => {
      const text = await (
        await download(
          auth,
          { organizationId, format: "csv", from: FROM, to: TO, ...query },
          owner,
        )
      ).text();
      return csvRecords(text)
        .slice(1)
        .map((r) => r[0]);
    };
    expect(await ids({})).toEqual([atFrom.id, shown.id, atTo.id]);
    expect(await ids({ actorId: member.user.id })).toEqual([shown.id, atTo.id]);
    expect(await ids({ types: "acme.ticket.created" })).toEqual([shown.id]);
    expect(
      await ids({ types: ["acme.ticket.created", "acme.thing.happened"] }),
    ).toEqual([atFrom.id, shown.id, atTo.id]);
  });

  it("is a header alone when nothing matches", async () => {
    const { auth, organizationId, owner } = await setup();
    const text = await (
      await download(
        auth,
        { organizationId, format: "csv", from: FROM, to: TO },
        owner,
      )
    ).text();
    expect(text).toBe(`${HEADER.join(",")}\r\n`);
  });
});

describe("actor emails", () => {
  it("are filled for current members only", async () => {
    const { auth, organizationId, owner, as, insert } = await setup();
    const member = await as("member");
    const former = await as("member");
    await auth.api.removeMember({
      body: { memberIdOrEmail: former.memberId, organizationId },
      headers: owner.headers,
    });
    const staff = await seedUser(auth);
    const rows = [
      row({ organizationId, actorId: member.user.id }),
      row({ organizationId, actorId: former.user.id }),
      row({ organizationId, actorId: staff.user.id }),
      row({ organizationId, actorType: "apiKey", actorId: member.user.id }),
      row({ organizationId, actorType: "system", actorId: null }),
    ];
    await insert(...rows);

    const text = await (
      await download(
        auth,
        { organizationId, format: "csv", from: FROM, to: TO },
        owner,
      )
    ).text();
    const email = HEADER.indexOf("actor_email");
    expect(
      csvRecords(text)
        .slice(1)
        .map((r) => r[email]),
    ).toEqual([member.user.email, "", "", "", ""]);
  });
});

describe("the JSON Lines file", () => {
  it("has the WorkOS createEvent field names and placeholders", async () => {
    const { auth, organizationId, owner, as, insert } = await setup();
    const member = await as("member");
    const system = row({
      organizationId,
      audience: "organization",
      type: "acme.plan.renewed",
      source: "bus",
      actorType: "system",
      actorId: null,
      ipAddress: null,
      userAgent: null,
      subjectType: "subscription",
      subjectId: "sub_1",
      data: { plan: "pro" },
    });
    const onUser = row({
      organizationId,
      type: "auth.member.role_changed",
      source: "capture",
      actorId: owner.user.id,
      userId: member.user.id,
      subjectType: "member",
      subjectId: member.memberId,
      data: { role: "admin", outcome: "spoofed" },
    });
    const self = row({
      organizationId,
      type: "acme.profile.updated",
      actorId: member.user.id,
      userId: member.user.id,
      subjectType: "user",
      subjectId: member.user.id,
      outcome: "FORBIDDEN",
      data: {},
    });
    const userSubject = row({
      organizationId,
      type: "acme.user.flagged",
      actorId: owner.user.id,
      userId: member.user.id,
      subjectType: "user",
      subjectId: member.user.id,
      data: {},
    });
    await insert(system, onUser, self, userSubject);

    const response = await download(
      auth,
      { organizationId, format: "jsonl", from: FROM, to: TO },
      owner,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="[^"/\\]+\.jsonl"$/,
    );
    const text = await response.text();
    expect(text.endsWith("\n")).toBe(true);
    const lines = text
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        action: "acme.plan.renewed",
        occurred_at: system.occurredAt.toISOString(),
        actor: { type: "system", id: "system" },
        targets: [{ type: "subscription", id: "sub_1" }],
        context: { location: "0.0.0.0" },
        metadata: {
          plan: "pro",
          outcome: "ok",
          source: "bus",
          organization_id: organizationId,
        },
        version: 1,
      },
      {
        action: "auth.member.role_changed",
        occurred_at: onUser.occurredAt.toISOString(),
        actor: { type: "user", id: owner.user.id },
        targets: [
          { type: "member", id: member.memberId },
          { type: "user", id: member.user.id },
        ],
        context: { location: "203.0.113.7", user_agent: "Agent/1.0" },
        metadata: {
          role: "admin",
          outcome: "ok",
          source: "capture",
          organization_id: organizationId,
        },
        version: 1,
      },
      {
        action: "acme.profile.updated",
        occurred_at: self.occurredAt.toISOString(),
        actor: { type: "user", id: member.user.id },
        targets: [{ type: "user", id: member.user.id }],
        context: { location: "203.0.113.7", user_agent: "Agent/1.0" },
        metadata: {
          outcome: "FORBIDDEN",
          source: "app",
          organization_id: organizationId,
        },
        version: 1,
      },
      {
        action: "acme.user.flagged",
        occurred_at: userSubject.occurredAt.toISOString(),
        actor: { type: "user", id: owner.user.id },
        // the user is the subject already, so it isn't listed twice
        targets: [{ type: "user", id: member.user.id }],
        context: { location: "203.0.113.7", user_agent: "Agent/1.0" },
        metadata: {
          outcome: "ok",
          source: "app",
          organization_id: organizationId,
        },
        version: 1,
      },
    ]);
  });

  it("never contains a user row", async () => {
    const { auth, organizationId, owner, as, insert } = await setup();
    const member = await as("member");
    const kept = row({ organizationId, audience: "organization" });
    await insert(
      row({ organizationId, audience: "user", userId: member.user.id }),
      kept,
    );
    const text = await (
      await download(
        auth,
        { organizationId, format: "jsonl", from: FROM, to: TO },
        owner,
      )
    ).text();
    expect(text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(text).occurred_at).toBe(kept.occurredAt.toISOString());
  });
});

describe("the range", () => {
  const invalid = { status: 400, code: "ACTIVITY_RANGE_INVALID" };

  async function answer(response: Response) {
    if (response.status === 200) {
      await response.body?.cancel();
      return { status: 200 };
    }
    const body = (await response.json()) as { code?: string };
    return { status: response.status, code: body.code };
  }

  it("is required, ordered and at most 366 days", async () => {
    const { auth, organizationId, owner } = await setup();
    const at = (from?: Date, to?: Date) =>
      download(auth, { organizationId, format: "csv", from, to }, owner).then(
        answer,
      );
    const yearLater = new Date(FROM.getTime() + 366 * DAY);
    expect(await at(undefined, TO)).toEqual(invalid);
    expect(await at(FROM, undefined)).toEqual(invalid);
    expect(await at(undefined, undefined)).toEqual(invalid);
    expect(await at(TO, FROM)).toEqual(invalid);
    expect(await at(FROM, new Date(yearLater.getTime() + 1))).toEqual(invalid);
    expect(await at(FROM, yearLater)).toEqual({ status: 200 });
    expect(await at(FROM, FROM)).toEqual({ status: 200 });
  });

  it("answers the same through auth.api", async () => {
    const { auth, organizationId, owner } = await setup();
    await expect(
      auth.api.exportAuditLog({
        query: { organizationId, format: "csv", from: TO, to: FROM },
        headers: owner.headers,
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      body: { code: "ACTIVITY_RANGE_INVALID" },
    });
  });
});

describe("auth.api", () => {
  it("returns the streamed file as a Response for server-side callers", async () => {
    const { auth, organizationId, owner, insert } = await setup();
    const kept = row({ organizationId, actorId: owner.user.id });
    await insert(kept);
    const response: unknown = await auth.api.exportAuditLog({
      query: { organizationId, format: "csv", from: FROM, to: TO },
      headers: owner.headers,
    });
    expect(response).toBeInstanceOf(Response);
    const res = response as Response;
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    const [header, ...records] = csvRecords(await res.text());
    expect(header).toEqual(HEADER);
    expect(records.map((r) => r[0])).toEqual([kept.id]);
    expect(records[0]?.[HEADER.indexOf("actor_email")]).toBe(owner.user.email);
  });
});

describe("permissions", () => {
  const query = (organizationId: string): Query => ({
    organizationId,
    format: "csv",
    from: FROM,
    to: TO,
  });

  it("answers 403 for a non-member and for members without activity:export", async () => {
    const { auth, organizationId, outsider, as, insert } = await setup();
    await insert(row({ organizationId }));
    const callers = [
      outsider,
      await as("member"),
      await as("auditor"),
      await as("none"),
    ];
    for (const caller of callers) {
      const response = await download(auth, query(organizationId), caller);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "ACTIVITY_FORBIDDEN",
      });
    }
    const admin = await as("admin");
    const response = await download(auth, query(organizationId), admin);
    expect(response.status).toBe(200);
    expect(csvRecords(await response.text())).toHaveLength(2);
  });

  it("answers 403 through auth.api too", async () => {
    const { auth, organizationId, outsider } = await setup();
    await expect(
      auth.api.exportAuditLog({
        query: { organizationId, format: "csv", from: FROM, to: TO },
        headers: outsider.headers,
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "ACTIVITY_FORBIDDEN" },
    });
  });

  it("lets a replacement authorize admit a non-member, with the export permission", async () => {
    const seen: unknown[] = [];
    const { auth, organizationId, outsider, insert } = await setup({
      activity: {
        authorize: async (input) => {
          seen.push({
            organizationId: input.organizationId,
            permissions: input.permissions,
          });
          return true;
        },
      },
    });
    await insert(row({ organizationId }));
    const response = await download(auth, query(organizationId), outsider);
    expect(response.status).toBe(200);
    expect(csvRecords(await response.text())).toHaveLength(2);
    expect(seen).toEqual([
      { organizationId, permissions: { activity: ["export"] } },
    ]);
  });
});
