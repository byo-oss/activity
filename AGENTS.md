# @byo-oss/activity

An organization activity feed and audit log as a better-auth plugin: one `activityEvent` table in the app's own database, filled by the BYO event bus, by capture of better-auth's own actions and by `recordActivity`. `llms.txt` is the full usage reference; read it before wiring this into an app.

## Installing it in an app

The same steps, with checks, ship as a skill: `skills/byo-activity/SKILL.md` (`npx skills add byo-oss/activity`). Keep the two, and the README's Setup section, in step when setup changes.

1. **Permissions and plugin.** `npm install @byo-oss/activity`. Required peers: `better-auth` `^1.7.16`, `@better-auth/core` `^1.7.16`, `@byo-oss/core` `^0.2.0` and `better-call` `^1.4.5`. Spread `activityStatements` into `createAccessControl` and give roles `activity: ["read"]` (members) or `["read", "audit", "export"]` (admins, owners). Wire the bus, in this shape, and no other:

   ```ts
   // lib/auth.ts
   import { createEventBus } from "@byo-oss/core"
   import { activity } from "@byo-oss/activity"
   import { support } from "@byo-oss/support"
   import { betterAuth } from "better-auth"
   import { organization } from "better-auth/plugins/organization"

   const activityPlugin = activity()
   const onEvent = createEventBus([activityPlugin.record])

   export const auth = betterAuth({
     plugins: [organization(), activityPlugin, support({ onEvent })],
   })
   ```

   The organization plugin is required and must be listed before activity; a two-factor plugin must be listed before activity too. Boot fails otherwise.
2. **Migration.** `npx @better-auth/cli migrate`, or `generate` and then the repo's drizzle or prisma flow. It adds `activityEvent` only.
3. **Client plugin.** Add `activityClient()` from `@byo-oss/activity/client` next to `organizationClient()`.
4. **Component.** `ActivityFeed` and `AuditLog` from `@byo-oss/activity/react` take the client as a prop (Tailwind v4 needs `@source "<path>/node_modules/@byo-oss/activity/dist";`).
5. **First call.** `await auth.api.recordActivity({ body })`, then `auth.api.queryActivity({ query: { organizationId } })`.

## Rules

- The bus consumer is `activityPlugin.record`, put in the app's `createEventBus` list. `activity()` goes in a `const` first and the same object goes in `plugins`. Call it once per auth instance. `record` before `init` drops the event with one warning.
- Never put an `activity.` or `auth.` type on the bus: `record` drops it. Record app actions with `auth.api.recordActivity`; its types are `<package>.<noun>.<past_tense_verb>` and may not start with `activity.`, `support.`, `notifications.`, `entitlements.`, `feedback.` or an installed plugin's id.
- The audience is decided when a row is written (`organization`, `admin`, `user` or dropped) and readers filter on it. An app row with no `audience` is `admin`. Never widen what a reader sees; set `classify` or the row's `audience` instead.
- `data` holds ids and enums only. Never put an email, a name, a token, a password or a key in it, in `recordActivity` or anywhere else.
- Capture and `record` are best effort: at most once, written after the response, never retried. On serverless hosts set `advanced.backgroundTasks.handler` to the host's `waitUntil`, or rows can be lost.
- `advanced.ipAddress.ipAddressHeaders` decides which IP is stored, and behind a chain of proxies without `trustedProxies` it is null. `recordIp: false` stores no IP or user agent.
- Plan gating is the app's `authorize` option (deny `export` unless the plan has `auditExport`); vendor staff are admitted only by a replacement `authorize`. `queryActivity` has no permission check: apply your own first.
- `exportActivityData` returns rows an org admin may not read. It is for the data's owner, never an org endpoint. Loop on `nextCursor`.
- Deleting organizations outside `/organization/delete` needs `deleteOrganizationData(auth, organizationId)`. With `organizationCleanup: false` core's fan-out skips activity, so call it yourself. A cron calls `auth.api.processActivityRetention({ body: {} })` while `hasMore` when `retentionDays` is set.
- Tests: `flushActivity(auth)` from `@byo-oss/activity/testing` before reading anything the capture wrote.

## Working on this repo

- `pnpm install`, then `pnpm typecheck`, `pnpm lint`, `pnpm test`.
- Lanes: `pnpm test:sql` (PGlite through Kysely) and `pnpm test:dist` (after `pnpm build`).
- Tests run a real better-auth instance on the memory adapter behind a strict adapter wrapper (`src/test-utils.ts`): every `findMany` needs a `limit`, `in` lists hold 1 to 90 values, no query binds more than 100 parameters.
- Every adapter call of the deferred write, `record` and the read endpoints goes through `src/store.ts`; `./testing` swaps it. Never call `runInBackgroundOrAwait`.
- Public changes (exports, options, schema, documented behaviour) update `README.md`, `llms.txt` and the skill in the same change. Every `ts`/`tsx` sample in them must be complete and compile when pasted: `pnpm build && pnpm docs:check`, and `node scripts/check-readme.mjs` for the README's sections and facts.
- Follow the BYO conventions: https://github.com/byo-oss/conventions/blob/main/SPEC.md
