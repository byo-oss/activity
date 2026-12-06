import type { Where } from "@better-auth/core/db/adapter";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { type Cursor, decodeCursor, encodeCursor, readPage } from "./cursor";
import type { ActivityStore } from "./store";
import { createSqlTestAuth } from "./test-sql";
import type { AdapterCall } from "./test-utils";
import type { ActivityRow } from "./types";

// The cases of `src/cursor.test.ts` on PGlite: the
// Kysely adapter, a migrated table, real Date columns and SQL sorting, behind
// the same strict wrapper.

let calls: AdapterCall[] = [];
const ctx = await createSqlTestAuth({
  adapter: {
    strict: true,
    before: (call) => {
      calls.push(call);
    },
  },
});
afterAll(() => ctx.close());
beforeEach(() => {
  calls = [];
});

// The part of the store `readPage` uses, on the adapter better-auth runs on
const store: ActivityStore = {
  async findMany(args) {
    return (await ctx.adapter.findMany({
      model: "activityEvent",
      where: args.where,
      limit: args.limit,
      offset: args.offset,
      sortBy: args.sortBy,
    })) as ActivityRow[];
  },
} as ActivityStore;

const TYPES = Array.from({ length: 90 }, (_, i) => `test.thing.made_${i}`);
const BASE = Date.UTC(2026, 0, 1);
const FROM = new Date(BASE - 1000);
const TO = new Date(BASE + 10_000_000);
const SPACING_MS = 7;

// Deterministic shuffle: ids must not follow insertion order or time order
function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) % 4294967296;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

type Dataset = { name: string; groups: number[] };
const DATASETS: Dataset[] = [
  { name: "120 rows with one occurredAt", groups: [120] },
  {
    name: "200 rows in tie groups of 1, 49, 51 and 99",
    groups: [1, 49, 51, 99],
  },
  {
    name: "tie groups aligned with the limits",
    groups: [50, 100, 1, 50, 99, 100, 1, 50],
  },
];

async function seed(dataset: Dataset, index: number) {
  const organizationId = `org-cursor-${index}`;
  const actorId = "actor-1";
  // decoy 1: another organization; decoy 2: another actor. Both sit at the
  // same instants as the rows the filters admit.
  const rows: { at: number; decoy: 0 | 1 | 2 }[] = [];
  dataset.groups.forEach((size, g) => {
    const at = BASE + g * SPACING_MS;
    for (let i = 0; i < size; i++) rows.push({ at, decoy: 0 });
    rows.push({ at, decoy: 1 }, { at, decoy: 2 });
  });
  // ids follow a shuffled order, so id order differs from insertion order
  const ranks = shuffled(
    rows.map((_, i) => i),
    index + 1,
  );
  const wanted: { id: string; at: number }[] = [];
  for (const [i, row] of rows.entries()) {
    const id = `r${String(ranks[i]).padStart(5, "0")}-${index}`;
    await ctx.adapter.create({
      model: "activityEvent",
      forceAllowId: true,
      data: {
        id,
        type: TYPES[i % TYPES.length],
        source: "app",
        occurredAt: new Date(row.at),
        recordedAt: new Date(BASE),
        organizationId: row.decoy === 1 ? "someone-else" : organizationId,
        audience: "organization",
        actorType: "user",
        actorId: row.decoy === 2 ? "someone-else" : actorId,
        userId: null,
        subjectType: "thing",
        subjectId: "t1",
        data: {},
        outcome: "ok",
        ipAddress: null,
        userAgent: null,
      },
    });
    if (row.decoy === 0) wanted.push({ id, at: row.at });
  }
  // the widest list: 90 types, organization, 2 audiences, actor, from and to
  const where: Where[] = [
    { field: "type", operator: "in", value: TYPES },
    { field: "organizationId", value: organizationId },
    { field: "audience", operator: "in", value: ["organization", "admin"] },
    { field: "actorId", value: actorId },
    { field: "occurredAt", operator: "gte", value: FROM },
    { field: "occurredAt", operator: "lte", value: TO },
  ];
  return { where, wanted };
}

const seeded: Awaited<ReturnType<typeof seed>>[] = [];
for (const [i, dataset] of DATASETS.entries())
  seeded.push(await seed(dataset, i));

/** Bound parameters of one adapter call, counted as the strict wrapper counts them. */
function boundParameters(call: AdapterCall): number {
  const where = (call.args.where ?? []) as { value: unknown }[];
  let bound = 0;
  for (const clause of where) {
    if (Array.isArray(clause.value)) bound += clause.value.length;
    else if (clause.value !== null) bound += 1;
  }
  if (typeof call.args.limit === "number") bound += 1;
  if (typeof call.args.offset === "number") bound += 1;
  return bound;
}

async function pageThrough(
  where: Where[],
  limit: number,
  direction: "desc" | "asc",
) {
  const pages: { items: ActivityRow[]; queries: AdapterCall[] }[] = [];
  let cursor: Cursor | null = null;
  for (let i = 0; i < 1000; i++) {
    calls = [];
    const page = await readPage(store, { where, limit, cursor, direction });
    pages.push({ items: page.items, queries: calls });
    if (!page.nextCursor) return pages;
    // as the endpoints do: the cursor travels as a string
    cursor = decodeCursor(encodeCursor(page.nextCursor));
  }
  throw new Error("paging did not end");
}

describe("readPage", () => {
  for (const [index, dataset] of DATASETS.entries()) {
    for (const direction of ["desc", "asc"] as const) {
      for (const limit of [1, 50, 100]) {
        it(`${dataset.name}: pages of ${limit}, ${direction === "desc" ? "newest" : "oldest"} first, skip and repeat nothing`, async () => {
          const { where, wanted } = seeded[index] as (typeof seeded)[number];
          const pages = await pageThrough(where, limit, direction);
          const ids = pages.flatMap((p) => p.items.map((r) => r.id));

          // no row repeated, none missing, none from a filtered-out decoy
          expect(new Set(ids).size).toBe(ids.length);
          expect(ids.sort()).toEqual(wanted.map((w) => w.id).sort());

          // ordered by time in the asked direction
          const times = pages.flatMap((p) =>
            p.items.map((r) => r.occurredAt.getTime()),
          );
          const ordered = [...times].sort((a, b) =>
            direction === "desc" ? b - a : a - b,
          );
          expect(times).toEqual(ordered);

          // no page is empty or over the limit
          for (const [i, page] of pages.entries()) {
            expect(page.items.length).toBeLessThanOrEqual(limit);
            if (i > 0) expect(page.items.length).toBeGreaterThan(0);
          }

          // every query is bounded: explicit limit, at most 100 parameters,
          // and a page costs at most three queries
          for (const page of pages) {
            expect(page.queries.length).toBeLessThanOrEqual(3);
            for (const q of page.queries) {
              expect(q.method).toBe("findMany");
              expect(typeof q.args.limit).toBe("number");
              expect(boundParameters(q)).toBeLessThanOrEqual(100);
            }
          }
        });
      }
    }
  }

  it("serves a tie group split over pages in id order", async () => {
    const { where } = seeded[0] as (typeof seeded)[number];
    const pages = await pageThrough(where, 50, "desc");
    const ids = pages.flatMap((p) => p.items.map((r) => r.id));
    expect(ids).toEqual([...ids].sort());
  });

  it("returns an empty page and no cursor when nothing matches", async () => {
    const page = await readPage(store, {
      where: [{ field: "organizationId", value: "nobody" }],
      limit: 50,
      cursor: null,
      direction: "desc",
    });
    expect(page).toEqual({ items: [], nextCursor: null });
  });

  it("ends with no cursor when the rows run out exactly at the limit", async () => {
    const { where } = seeded[1] as (typeof seeded)[number];
    const pages = await pageThrough(where, 200, "desc");
    expect(pages).toHaveLength(1);
    expect(pages[0]?.items).toHaveLength(200);
  });

  it("rejects a cursor outside the from and to range", async () => {
    const { where } = seeded[1] as (typeof seeded)[number];
    for (const at of [
      new Date(FROM.getTime() - 1).toISOString(),
      new Date(TO.getTime() + 1).toISOString(),
    ]) {
      await expect(
        readPage(store, {
          where,
          limit: 50,
          cursor: { at, offset: 0 },
          direction: "desc",
        }),
      ).rejects.toMatchObject({
        body: { code: "ACTIVITY_CURSOR_INVALID" },
      });
    }
  });
});

describe("encodeCursor and decodeCursor", () => {
  it("round-trips a cursor as base64url", () => {
    const cursor = { at: "2026-01-01T00:00:00.007Z", offset: 49 };
    const encoded = encodeCursor(cursor);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(encoded)).toEqual(cursor);
  });

  const b64 = (value: unknown) =>
    Buffer.from(
      typeof value === "string" ? value : JSON.stringify(value),
    ).toString("base64url");

  it.each([
    ["an empty string", ""],
    ["characters outside base64url", "not a cursor!"],
    [
      "standard base64 padding",
      `${b64({ at: "2026-01-01T00:00:00.000Z", offset: 0 })}=`,
    ],
    ["text that is not JSON", b64("hello")],
    ["a JSON array", b64([1, 2])],
    ["JSON null", b64("null")],
    ["a missing offset", b64({ at: "2026-01-01T00:00:00.000Z" })],
    ["a missing at", b64({ offset: 3 })],
    ["a negative offset", b64({ at: "2026-01-01T00:00:00.000Z", offset: -1 })],
    [
      "a fractional offset",
      b64({ at: "2026-01-01T00:00:00.000Z", offset: 1.5 }),
    ],
    ["a string offset", b64({ at: "2026-01-01T00:00:00.000Z", offset: "3" })],
    ["a date that is not a date", b64({ at: "yesterday", offset: 0 })],
    [
      "a date without milliseconds",
      b64({ at: "2026-01-01T00:00:00Z", offset: 0 }),
    ],
    ["a numeric at", b64({ at: 1767225600000, offset: 0 })],
    [
      "bytes that are not UTF-8",
      Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url"),
    ],
  ])("rejects %s with ACTIVITY_CURSOR_INVALID", (_name, input) => {
    let thrown: unknown;
    try {
      decodeCursor(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ body: { code: "ACTIVITY_CURSOR_INVALID" } });
  });
});
