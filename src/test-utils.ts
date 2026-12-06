/**
 * Test harness for the memory lane (and, through `wrapAdapter`, the SQL
 * lane). Not part of the package: tests import it, nothing else in `src/`
 * does.
 */
import { getAuthTables } from "@better-auth/core/db";
import { type MemoryDB, memoryAdapter } from "@better-auth/memory-adapter";
import {
  type AuthContext,
  type BetterAuthOptions,
  type BetterAuthPlugin,
  betterAuth,
  type DBAdapter,
} from "better-auth";
import { createAccessControl } from "better-auth/plugins/access";
import { organization } from "better-auth/plugins/organization";
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from "better-auth/plugins/organization/access";
import { afterEach } from "vitest";
import { activity } from "./index";
import { type ActivityInstance, instanceOf } from "./instance";
import type { ActivityOptions } from "./options";
import { activityStatements } from "./statements";
import { IN_CHUNK, isActivityQuery } from "./store";

// ---------------------------------------------------------------------------
// Strict adapter wrapper (§2.7, checkable on every lane)
// ---------------------------------------------------------------------------

/** One adapter call as the wrapper sees it. */
export type AdapterCall = {
  method: string;
  model: string;
  /** The argument object as passed (where, limit, data, ...). */
  args: Record<string, unknown>;
  /** `outer`: the base adapter; `trx`: an adapter a real transaction passed in. */
  scope: "outer" | "trx";
};

export type WrapAdapterOptions = {
  /** Enforce §2.7 on activity's queries. @default true */
  strict?: boolean;
  /** Runs before every adapter call (inside transactions too), e.g. to force a conflict or a failure. */
  before?: (call: AdapterCall) => void | Promise<void>;
};

const strictViolations: string[] = [];

/**
 * Returns and clears the violations recorded since the last call. A test
 * that provokes a violation on purpose calls this so the `afterEach` check
 * passes.
 */
export function takeStrictViolations(): string[] {
  return strictViolations.splice(0, strictViolations.length);
}

// A violation inside code that catches errors (the deferred write, hooks)
// would be swallowed; recording it here fails the test anyway.
afterEach(() => {
  const violations = takeStrictViolations();
  if (violations.length > 0) {
    throw new Error(`strict adapter violations:\n${violations.join("\n")}`);
  }
});

const WHERE_METHODS = new Set([
  "findOne",
  "findMany",
  "count",
  "update",
  "updateMany",
  "delete",
  "deleteMany",
]);

const WRAPPED = [
  "create",
  "findOne",
  "findMany",
  "count",
  "update",
  "updateMany",
  "delete",
  "deleteMany",
  "consumeOne",
  "incrementOne",
] as const;

/** D1 binds at most 100 parameters per query (§2.7). */
const MAX_BOUND_PARAMETERS = 100;

/** Every `activityEvent` call is checked; other models only when tagged (`markActivityQuery`). */
const isOwnModel = (model: string) => model === "activityEvent";

type WhereClause = {
  field: string;
  operator?: string;
  value: unknown;
  connector?: "AND" | "OR";
};

function checkCall(method: string, args: Record<string, unknown>) {
  const model = String(args.model);
  if (!isOwnModel(model) && !isActivityQuery(args)) return;
  const problems: string[] = [];
  if (method === "findMany" && args.limit === undefined) {
    problems.push(`findMany on ${model} without limit`);
  }
  if (WHERE_METHODS.has(method) && Array.isArray(args.where)) {
    const where = args.where as WhereClause[];
    let bound = 0;
    for (const clause of where) {
      const size = Array.isArray(clause.value) ? clause.value.length : -1;
      if (clause.operator === "in" || clause.operator === "not_in") {
        if (size <= 0 || size > IN_CHUNK) {
          problems.push(
            `${method} on ${model}: ${clause.field} ${clause.operator} with ${size < 0 ? "a non-list" : size} values (allowed 1..${IN_CHUNK})`,
          );
        }
      }
      if (size >= 0) bound += size;
      else if (clause.value !== null) bound += 1;
    }
    if (typeof args.limit === "number") bound += 1;
    if (typeof args.offset === "number") bound += 1;
    if (bound > MAX_BOUND_PARAMETERS) {
      problems.push(
        `${method} on ${model}: ${bound} bound parameters (allowed ${MAX_BOUND_PARAMETERS})`,
      );
    }
    const connectors = new Set(where.map((c) => c.connector ?? "AND"));
    if (connectors.size > 1) {
      problems.push(
        `${method} on ${model}: where mixes AND and OR (${where.map((c) => `${c.field}:${c.connector ?? "AND"}`).join(", ")})`,
      );
    }
  }
  if (problems.length > 0) {
    strictViolations.push(...problems);
    throw new Error(`[strict adapter] ${problems.join("; ")}`);
  }
}

/**
 * Wraps an adapter so every call:
 * - with `strict`, fails on an `activityEvent` call (or a tagged `user`,
 *   `member` or `organization` call) that runs `findMany` without `limit`,
 *   uses `in`/`not_in` with 0 or more than 90 values, binds more than 100
 *   parameters, or mixes `AND` and `OR` connectors;
 * - runs `options.before`;
 * - is tagged `outer` or `trx`. `transaction(cb)` wraps the adapter it
 *   passes to `cb` as `trx`, except when the underlying adapter has no real
 *   transactions and passes itself: then `cb` gets this same wrapped
 *   object, as in production.
 */
export function wrapAdapter<A extends Omit<DBAdapter, "transaction">>(
  adapter: A,
  options: WrapAdapterOptions = {},
  scope: "outer" | "trx" = "outer",
): A {
  const { strict = true, before } = options;
  const wrapped: Record<string | symbol, unknown> = { ...adapter };
  for (const method of WRAPPED) {
    const original = (adapter as Record<string, unknown>)[method] as
      | ((args: Record<string, unknown>) => Promise<unknown>)
      | undefined;
    if (!original) continue;
    wrapped[method] = async (args: Record<string, unknown>) => {
      const call: AdapterCall = {
        method,
        model: String(args.model),
        args,
        scope,
      };
      if (strict) checkCall(method, args);
      if (before) await before(call);
      return original.call(adapter, args);
    };
  }
  const transaction = (adapter as { transaction?: unknown }).transaction as
    | (<R>(
        cb: (trx: Omit<DBAdapter, "transaction">) => Promise<R>,
      ) => Promise<R>)
    | undefined;
  if (transaction) {
    wrapped.transaction = <R>(
      cb: (trx: Omit<DBAdapter, "transaction">) => Promise<R>,
    ) =>
      transaction.call(adapter, (trx) =>
        cb(
          (trx as unknown) === adapter
            ? (wrapped as unknown as A)
            : wrapAdapter(trx, options, "trx"),
        ),
      );
  }
  return wrapped as unknown as A;
}

// ---------------------------------------------------------------------------
// Roles: activity statements spread into the app's access control
// ---------------------------------------------------------------------------

export const testStatements = {
  ...defaultStatements,
  ...activityStatements,
} as const;
export const testAc = createAccessControl(testStatements);

/**
 * Global roles (the organization plugin applies them in every organization):
 * - `owner`, `admin`: their default permissions plus read, audit and export
 * - `member`: read
 * - `auditor`: read and audit, no export
 * - `none`: no activity actions
 */
export const testRoles = {
  owner: testAc.newRole({
    ...ownerAc.statements,
    activity: ["read", "audit", "export"],
  }),
  admin: testAc.newRole({
    ...adminAc.statements,
    activity: ["read", "audit", "export"],
  }),
  member: testAc.newRole({ ...memberAc.statements, activity: ["read"] }),
  auditor: testAc.newRole({
    ...memberAc.statements,
    activity: ["read", "audit"],
  }),
  none: testAc.newRole({ ...memberAc.statements }),
};

export type TestRole = keyof typeof testRoles;

/** The organization plugin as tests install it. */
export const testOrganization = () =>
  organization({ ac: testAc, roles: testRoles });

// ---------------------------------------------------------------------------
// betterAuth on the memory adapter
// ---------------------------------------------------------------------------

export const TEST_PASSWORD = "password-1234";

/** better-auth options shared by both lanes. Passwords are not hashed, to keep tests fast. */
export const baseAuthOptions = {
  baseURL: "http://localhost:3000",
  secret: "byo-activity-test-secret-0123456789",
  emailAndPassword: {
    enabled: true,
    password: {
      hash: async (password: string) => `plain:${password}`,
      verify: async ({ hash, password }: { hash: string; password: string }) =>
        hash === `plain:${password}`,
    },
  },
  // the admin plugin's field, so tests can mark a session as impersonated
  session: {
    additionalFields: {
      impersonatedBy: { type: "string", required: false, input: false },
    },
  },
} satisfies Partial<BetterAuthOptions>;

/**
 * Merges extra better-auth options over the base, keeping the base
 * `session.additionalFields.impersonatedBy` and `emailAndPassword.password`.
 */
export function mergeAuthOptions(extra?: Partial<BetterAuthOptions>) {
  return {
    ...baseAuthOptions,
    ...extra,
    emailAndPassword: {
      ...baseAuthOptions.emailAndPassword,
      ...extra?.emailAndPassword,
    },
    session: {
      ...baseAuthOptions.session,
      ...extra?.session,
      additionalFields: {
        ...baseAuthOptions.session.additionalFields,
        ...extra?.session?.additionalFields,
      },
    },
  };
}

/** What `makeAuth` (and the SQL lane's `createSqlTestAuth`) takes. */
export type TestAuthConfig<
  B extends BetterAuthPlugin[] = BetterAuthPlugin[],
  A extends BetterAuthPlugin[] = BetterAuthPlugin[],
> = {
  /** Activity's options over `{ capture: false }`: capture tests pass `{ capture: true }`. */
  activity?: ActivityOptions;
  /** Extra better-auth options (merged over the base): `advanced.ipAddress`, `socialProviders`, `user.changeEmail`, ... */
  authOptions?: Partial<BetterAuthOptions>;
  /** Plugins after organization() and before activity(), e.g. two-factor. */
  pluginsBefore?: B;
  /** Plugins after activity(); their endpoints are typed on `auth.api`. */
  pluginsAfter?: A;
  /**
   * `"memory"`: the bare memory adapter. An object: the memory adapter
   * behind the strict wrapper (`strict` defaults to true).
   * @default { strict: true }
   */
  adapter?: "memory" | WrapAdapterOptions;
};

/**
 * The plugin list for a test config: organization, `pluginsBefore`,
 * activity, `pluginsAfter`. Typed so `auth.api` carries every plugin's
 * endpoints.
 */
export function testPlugins<
  B extends BetterAuthPlugin[] = [],
  A extends BetterAuthPlugin[] = [],
>(config: TestAuthConfig<B, A>) {
  const plugins: BetterAuthPlugin[] = [
    testOrganization(),
    ...(config.pluginsBefore ?? []),
    activity({ capture: false, ...config.activity }),
    ...(config.pluginsAfter ?? []),
  ];
  return plugins as unknown as [
    ReturnType<typeof testOrganization>,
    ...B,
    ReturnType<typeof activity>,
    ...A,
  ];
}

function seededMemoryDB(options: BetterAuthOptions): MemoryDB {
  const tables = getAuthTables(options);
  return Object.keys(tables).reduce<MemoryDB>((db, table) => {
    db[table] = [];
    return db;
  }, {});
}

/**
 * Waits for every deferred write tracked on the instance, until none is
 * left. Tracked promises never reject.
 */
export async function flushInstance(instance: ActivityInstance): Promise<void> {
  while (instance.pending.size > 0) {
    await Promise.all([...instance.pending]);
  }
}

/**
 * A real `betterAuth` with `organization({ ac, roles })`, `pluginsBefore`,
 * `activity({ capture: false, ...config.activity })` and `pluginsAfter`, on
 * the memory adapter.
 *
 * Returns `auth`; `adapter`, the adapter object better-auth runs on (the
 * strict wrapper unless `adapter: "memory"`); `instance`, the activity
 * plugin's `ActivityInstance`; and `flush()`, which awaits the deferred
 * writes.
 */
export function makeAuth<
  B extends BetterAuthPlugin[] = [],
  A extends BetterAuthPlugin[] = [],
>(config: TestAuthConfig<B, A> = {}) {
  const options = {
    ...mergeAuthOptions(config.authOptions),
    plugins: testPlugins<B, A>(config),
  };
  const memory = memoryAdapter(seededMemoryDB(options))(options);
  const adapter =
    config.adapter === "memory"
      ? memory
      : wrapAdapter(memory, config.adapter ?? {});
  const auth = betterAuth({ ...options, database: () => adapter });
  const instance = instanceOf(options.plugins);
  return { auth, adapter, instance, flush: () => flushInstance(instance) };
}

/**
 * Any test auth (memory or SQL lane). Loose on purpose so helpers work with
 * both.
 */
// biome-ignore lint/suspicious/noExplicitAny: helpers accept either lane's auth
export type AnyTestAuth = { api: any; $context: Promise<any> };

/** better-auth's context (adapter, internalAdapter, options) of a test auth. */
export async function getContext(auth: AnyTestAuth): Promise<AuthContext> {
  return (await auth.$context) as AuthContext;
}

// ---------------------------------------------------------------------------
// Users, sessions, organizations
// ---------------------------------------------------------------------------

export type TestUser = {
  user: { id: string; email: string; name: string };
  /** A cookie for this user's session. */
  headers: Headers;
};

const cookieFrom = (headers: Headers) =>
  new Headers({
    cookie: headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  });

let seq = 0;
const nextSeq = () => {
  seq += 1;
  return seq;
};

/** Signs up a user (email and password) and returns them with session headers. */
export async function seedUser(
  auth: AnyTestAuth,
  email: string = `user${nextSeq()}@acme.test`,
  name?: string,
): Promise<TestUser> {
  const { headers, response } = await auth.api.signUpEmail({
    body: {
      email,
      password: TEST_PASSWORD,
      name: name ?? email.split("@")[0] ?? email,
    },
    returnHeaders: true,
  });
  return {
    user: response.user as TestUser["user"],
    headers: cookieFrom(headers as Headers),
  };
}

/** Signs the user in again and returns headers for a new session. */
export async function signIn(
  auth: AnyTestAuth,
  email: string,
): Promise<Headers> {
  const { headers } = await auth.api.signInEmail({
    body: { email, password: TEST_PASSWORD },
    returnHeaders: true,
  });
  return cookieFrom(headers as Headers);
}

/**
 * Creates an organization through the organization plugin, owned by `owner`
 * (a new user unless given). Returns its id and the owner.
 */
export async function seedOrg(
  auth: AnyTestAuth,
  input: { name?: string; slug?: string; owner?: TestUser } = {},
): Promise<{ organizationId: string; owner: TestUser }> {
  const n = nextSeq();
  const owner =
    input.owner ?? (await seedUser(auth, `owner${n}@acme.test`, `Owner ${n}`));
  const created = await auth.api.createOrganization({
    body: {
      name: input.name ?? `Org ${n}`,
      slug: input.slug ?? `org-${n}-${Date.now()}`,
    },
    headers: owner.headers,
  });
  return { organizationId: created.id as string, owner };
}

/** Adds a member through the organization plugin's server-only `addMember`. */
export async function seedMember(
  auth: AnyTestAuth,
  input: {
    organizationId: string;
    userId: string;
    role: TestRole | TestRole[];
  },
): Promise<{ id: string; userId: string; organizationId: string }> {
  return auth.api.addMember({ body: input });
}
