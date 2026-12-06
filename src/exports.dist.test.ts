import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { type BetterAuthPlugin, betterAuth } from "better-auth";
import { getAuthTables } from "better-auth/db";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";

// Every subpath of the built package exports the
// final list through both module systems, and a real auth built from `dist`
// records a row and is flushed by `dist/testing` across ESM and CJS. Runs only
// under `pnpm test:dist` and fails, never skips, when `dist/` is missing.

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const require = createRequire(import.meta.url);

/** Runtime exports only; types are covered by `docs:check` and typecheck. */
const EXPECTED = {
  ".": [
    "ACTIVITY_ERROR_CODES",
    "AUTH_ACTIVITY_TYPES",
    "AUTH_APP_ACTIVITY_TYPES",
    "activity",
    "activityStatements",
    "deleteOrganizationData",
    "exportActivityData",
  ],
  "./client": ["activityClient", "activityStatements"],
  "./react": [
    "ActivityFeed",
    "AuditLog",
    "defaultActivityLabels",
    "useActivityFeed",
    "useAuditLog",
    "useMyActivity",
  ],
  "./testing": ["failActivityStore", "flushActivity", "hangActivityStore"],
} as const;

const FILES = {
  ".": "index",
  "./client": "client",
  "./react": "react/index",
  "./testing": "testing",
} as const;

type Subpath = keyof typeof FILES;
const SUBPATHS = Object.keys(FILES) as Subpath[];

const keysOf = (module: object) =>
  Object.keys(module)
    .filter((key) => key !== "default" && key !== "__esModule")
    .sort();

const loadEsm = (subpath: Subpath) =>
  import(/* @vite-ignore */ pathToFileURL(`${dist}/${FILES[subpath]}.js`).href);
const loadCjs = (subpath: Subpath) =>
  require(`${dist}/${FILES[subpath]}.cjs`) as Record<string, unknown>;

const specifier = (subpath: Subpath) =>
  subpath === "."
    ? "@byo-oss/activity"
    : `@byo-oss/activity/${subpath.slice(2)}`;

type Mod = Record<string, unknown>;

function fn<A extends unknown[], R>(mod: Mod, name: string) {
  const value = mod[name];
  if (typeof value !== "function") throw new Error(`${name} is not a function`);
  return value as (...args: A) => R;
}

describe("dist exports", () => {
  it("dist/ exists (run pnpm build first)", () => {
    expect(
      existsSync(dist),
      `dist missing at ${dist}: run pnpm build first`,
    ).toBe(true);
  });

  for (const subpath of SUBPATHS) {
    const expected = [...EXPECTED[subpath]].sort();

    it(`${subpath}: the built ESM file exports exactly the final list`, async () => {
      expect(keysOf(await loadEsm(subpath))).toEqual(expected);
    });

    it(`${subpath}: the built CJS file exports exactly the final list`, () => {
      expect(keysOf(loadCjs(subpath))).toEqual(expected);
    });

    it(`${subpath}: resolves through the package name with require()`, () => {
      // node resolves the package's own name through its exports map
      expect(keysOf(require(specifier(subpath)))).toEqual(expected);
    });
  }
});

type System = "esm" | "cjs";

async function modulesOf(system: System) {
  const load = (subpath: Subpath): Promise<Mod> | Mod =>
    system === "esm" ? loadEsm(subpath) : loadCjs(subpath);
  return { root: await load("."), testing: await load("./testing") };
}

/** A better-auth on the memory adapter, with the plugin built by `system`'s bundle. */
async function authFrom(system: System, onRecord: (type: string) => void) {
  const { root } = await modulesOf(system);
  const plugin = fn<
    [object],
    { record: (event: object) => Promise<void> } & BetterAuthPlugin
  >(
    root,
    "activity",
  )({
    capture: false,
    onRecord: async (row: { type: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      onRecord(row.type);
    },
  });
  const options = {
    baseURL: "http://localhost:3000",
    secret: "byo-activity-dist-secret-0123456789",
    emailAndPassword: { enabled: true },
    plugins: [organization(), plugin],
  };
  const tables = getAuthTables(options);
  const db = Object.fromEntries(Object.keys(tables).map((k) => [k, []]));
  const auth = betterAuth({
    ...options,
    database: memoryAdapter(db),
  });
  return { auth, plugin, db };
}

describe("an auth built from dist", () => {
  const cases = [
    ["esm", "esm"],
    ["cjs", "cjs"],
    ["esm", "cjs"],
    ["cjs", "esm"],
  ] as const;

  for (const [pluginFrom, testingFrom] of cases) {
    it(`records a row; flushActivity from ${testingFrom} dist/testing waits for the ${pluginFrom} plugin's deferred write`, async () => {
      const seen: string[] = [];
      const { auth, plugin, db } = await authFrom(pluginFrom, (t) =>
        seen.push(t),
      );
      const { testing } = await modulesOf(testingFrom);
      const context = await auth.$context;

      const owner = await auth.api.signUpEmail({
        body: {
          email: "owner@acme.test",
          password: "password-1234",
          name: "Owner",
        },
        returnHeaders: true,
      });
      const cookie = owner.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      const org = await auth.api.createOrganization({
        body: { name: "Acme", slug: `acme-${pluginFrom}-${testingFrom}` },
        headers: new Headers({ cookie }),
      });

      await plugin.record({
        type: "support.ticket.created",
        occurredAt: new Date("2026-12-01T10:00:00.000Z"),
        actorId: owner.response.user.id,
        userId: owner.response.user.id,
        organizationId: org.id,
        subject: { type: "ticket", id: "ticket_1" },
        data: {},
      });

      // the row is stored, and onRecord (tracked, not awaited) is still pending
      const rows = await context.adapter.findMany<{
        type: string;
        organizationId: string;
      }>({ model: "activityEvent", limit: 10 });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: "support.ticket.created",
        organizationId: org.id,
      });
      expect(db.activityEvent).toHaveLength(1);
      expect(seen).toEqual([]);

      // a separate bundle finds the instance by its registry symbol
      await fn<[object], Promise<void>>(testing, "flushActivity")(auth);
      expect(seen).toEqual(["support.ticket.created"]);
    });
  }
});
