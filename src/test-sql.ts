/**
 * Test harness for the SQL lane (`*.sql.test.ts`, also usable from the
 * memory lane): a real better-auth on PGlite through Kysely, migrated with
 * better-auth's `getMigrations`. PGlite rejects `IN ()`, applies `unique`
 * and `onDelete`, and runs real transactions. One PGlite connection
 * serializes queries.
 */

import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { PGlite } from "@electric-sql/pglite";
import {
  type BetterAuthOptions,
  type BetterAuthPlugin,
  betterAuth,
} from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { Kysely } from "kysely";
import { KyselyPGlite } from "kysely-pglite";
import { instanceOf } from "./instance";
import {
  flushInstance,
  mergeAuthOptions,
  type TestAuthConfig,
  testPlugins,
  wrapAdapter,
} from "./test-utils";

export type SqlTestAuthConfig<
  B extends BetterAuthPlugin[] = BetterAuthPlugin[],
  A extends BetterAuthPlugin[] = BetterAuthPlugin[],
> = Omit<TestAuthConfig<B, A>, "adapter"> & {
  /** Strict wrapper options (`strict` defaults to true), or `"memory"`-style bare with `{ strict: false }`. */
  adapter?: TestAuthConfig<B, A>["adapter"];
  /**
   * The Kysely adapter's `transaction` option. `false` builds an adapter
   * without real transactions (`transaction(cb)` is `cb(adapter)`).
   * @default true
   */
  transaction?: boolean;
  /** better-auth's `advanced.database.generateId`. @default better-auth's own ids */
  generateId?: "uuid" | "serial";
  /**
   * Another harness's database: this auth runs on the same PGlite and
   * Kysely (no new database, no migration), as a second process would.
   * Its `close()` leaves the shared database open.
   */
  // biome-ignore lint/suspicious/noExplicitAny: tables come from the migration, not a typed schema
  shareWith?: { db: Kysely<any>; pglite: PGlite };
};

/**
 * A migrated PGlite database and a `betterAuth` on it with the test plugins
 * (organization, `pluginsBefore`, activity with `capture: false` unless
 * given, `pluginsAfter`) and the Kysely adapter (`type: "postgres"`) behind
 * the strict wrapper. Returns what `makeAuth` returns, plus `db` (raw SQL
 * access), `pglite` and `close()`: call it in `afterAll`.
 */
export async function createSqlTestAuth<
  B extends BetterAuthPlugin[] = [],
  A extends BetterAuthPlugin[] = [],
>(config: SqlTestAuthConfig<B, A> = {}) {
  const shared = config.shareWith;
  const pglite = shared?.pglite ?? new PGlite();
  const db =
    shared?.db ??
    // biome-ignore lint/suspicious/noExplicitAny: tables come from the migration, not a typed schema
    new Kysely<any>({ dialect: new KyselyPGlite(pglite).dialect });
  const advanced: BetterAuthOptions["advanced"] = {
    ...config.authOptions?.advanced,
    ...(config.generateId
      ? {
          database: {
            ...config.authOptions?.advanced?.database,
            generateId: config.generateId,
          },
        }
      : {}),
  };
  const options = {
    ...mergeAuthOptions(config.authOptions),
    advanced,
    plugins: testPlugins<B, A>(config),
  };
  // getMigrations needs the object form of `database`; the auth below uses
  // an adapter on the same Kysely instance
  if (!shared) {
    const { runMigrations } = await getMigrations({
      ...options,
      database: { db, type: "postgres" },
    });
    await runMigrations();
  }
  const base = kyselyAdapter(db, {
    type: "postgres",
    transaction: config.transaction ?? true,
  })(options);
  const adapter =
    config.adapter === "memory"
      ? base
      : wrapAdapter(base, config.adapter ?? {});
  const auth = betterAuth({ ...options, database: () => adapter });
  const instance = instanceOf(options.plugins);
  return {
    auth,
    adapter,
    instance,
    flush: () => flushInstance(instance),
    /** Raw SQL access to the same database. */
    db,
    pglite,
    close: async () => {
      if (!shared) await db.destroy();
    },
  };
}

/** A SQL-lane auth without extra plugins. */
export type SqlTestAuth = Awaited<
  ReturnType<typeof createSqlTestAuth<[], []>>
>["auth"];
