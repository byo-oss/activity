import { afterAll, describe, expect, it } from "vitest";
import { createSqlTestAuth } from "./test-sql";
import { seedOrg } from "./test-utils";

const harness = await createSqlTestAuth();

afterAll(() => harness.close());

describe("the activityEvent migration on PGlite", () => {
  it("creates the table with every column", async () => {
    const { rows } = await harness.pglite.query<{
      column_name: string;
      is_nullable: string;
    }>(
      `select column_name, is_nullable from information_schema.columns
       where table_name = 'activityEvent' order by column_name`,
    );
    const columns = Object.fromEntries(
      rows.map((r) => [r.column_name, r.is_nullable]),
    );
    expect(Object.keys(columns).sort()).toEqual(
      [
        "actorId",
        "actorType",
        "audience",
        "data",
        "id",
        "ipAddress",
        "occurredAt",
        "organizationId",
        "outcome",
        "recordedAt",
        "source",
        "subjectId",
        "subjectType",
        "type",
        "userAgent",
        "userId",
      ].sort(),
    );
    for (const optional of [
      "organizationId",
      "actorId",
      "userId",
      "ipAddress",
      "userAgent",
    ]) {
      expect(columns[optional]).toBe("YES");
    }
    for (const required of [
      "type",
      "source",
      "occurredAt",
      "audience",
      "data",
    ]) {
      expect(columns[required]).toBe("NO");
    }
  });

  it("creates the five indexes, in column order", async () => {
    const { rows } = await harness.pglite.query<{
      indexname: string;
      indexdef: string;
    }>(
      `select indexname, indexdef from pg_indexes where tablename = 'activityEvent'`,
    );
    const byName = Object.fromEntries(
      rows.map((r) => [r.indexname, r.indexdef]),
    );
    const columnsOf = (name: string) =>
      /\((.*)\)/
        .exec(byName[name] ?? "")?.[1]
        ?.split(",")
        .map((c) => c.trim().replaceAll('"', ""));
    expect(columnsOf("activity_event_org_audience_occurred_idx")).toEqual([
      "organizationId",
      "audience",
      "occurredAt",
    ]);
    expect(columnsOf("activity_event_user_audience_occurred_idx")).toEqual([
      "userId",
      "audience",
      "occurredAt",
    ]);
    expect(columnsOf("activity_event_org_actor_occurred_idx")).toEqual([
      "organizationId",
      "actorId",
      "occurredAt",
    ]);
    expect(columnsOf("activity_event_actor_idx")).toEqual(["actorId"]);
    expect(columnsOf("activity_event_occurred_idx")).toEqual(["occurredAt"]);
  });

  it("has no foreign keys, so deleting a user or organization leaves rows", async () => {
    const { rows } = await harness.pglite.query(
      `select 1 from information_schema.table_constraints
       where table_name = 'activityEvent' and constraint_type = 'FOREIGN KEY'`,
    );
    expect(rows).toHaveLength(0);
  });

  it("round-trips a row through the adapter, dates and json included", async () => {
    const { organizationId } = await seedOrg(harness.auth);
    const occurredAt = new Date("2026-01-02T03:04:05.678Z");
    const created = await harness.adapter.create<Record<string, unknown>>({
      model: "activityEvent",
      data: {
        type: "support.ticket.created",
        source: "bus",
        occurredAt,
        recordedAt: new Date(),
        organizationId,
        audience: "organization",
        actorType: "system",
        actorId: null,
        userId: null,
        subjectType: "supportTicket",
        subjectId: "t1",
        data: { ticketId: "t1", at: "x" },
        outcome: "ok",
        ipAddress: null,
        userAgent: null,
      },
    });
    const [row] = await harness.adapter.findMany<Record<string, unknown>>({
      model: "activityEvent",
      where: [{ field: "id", value: created.id as string }],
      limit: 1,
    });
    expect((row?.occurredAt as Date | undefined)?.toISOString()).toBe(
      occurredAt.toISOString(),
    );
    expect(row?.data).toEqual({ ticketId: "t1", at: "x" });
  });
});
