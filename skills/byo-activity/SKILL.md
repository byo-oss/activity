---
name: byo-activity
description: Org activity feed and audit log for better-auth apps with @byo-oss/activity. Use when adding an audit log, an activity feed, a "who did this" trail, an audit export for enterprise buyers, a user's own security history, or when wiring the BYO event bus (support, notifications, entitlements) into one trail.
---

# @byo-oss/activity

A better-auth plugin: one `activityEvent` table in the app's own database with three ways in: `record(event)` on the BYO event bus, built-in capture of better-auth's own actions (sign-in, member removed, role changed, API key created, SSO, impersonation), and a server-only `recordActivity` for the app's own rows. Each row is written for the org feed, for admins only, for one user's own history, or dropped.

The API reference is `node_modules/@byo-oss/activity/llms.txt` once the package is installed. Read it before writing calls; this skill covers wiring and the gotchas. Requires `better-auth` `^1.7.16` and the organization plugin. Required peers: `better-auth` `^1.7.16`, `@better-auth/core` `^1.7.16` (same version as `better-auth`), `@byo-oss/core` `^0.2.0` and `better-call` `^1.4.5`.

## Setup

Work through these in order. Each step ends on a check; move on only when it holds.

1. **Permissions and plugin.** `npm install @byo-oss/activity` (use the repo's package manager; add the peers on a strict one such as Yarn). Spread `activityStatements` into `createAccessControl({ ...defaultStatements, ...activityStatements })`, give roles `activity: ["read"]` (members) or `["read", "audit", "export"]` (admins, owners), and pass `ac` and `roles` to `organization()`. Then add the plugin and the bus consumer. `activity()` goes in a `const` because `activityPlugin.record` is the bus consumer and `plugins` needs the same object. List `organization()` before it, and `twoFactor()` before it if the app uses two-factor; boot fails otherwise. If the app already has a bus (`createEventBus`), add `activityPlugin.record` to its list instead of making a second one. Done when the app typechecks; it boots after step 2.

   ```ts
   // lib/permissions.ts
   import { createAccessControl } from "better-auth/plugins/access"
   import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access"
   import { activityStatements } from "@byo-oss/activity"

   export const ac = createAccessControl({ ...defaultStatements, ...activityStatements })
   export const roles = {
     owner: ac.newRole({ ...ownerAc.statements, activity: ["read", "audit", "export"] }),
     admin: ac.newRole({ ...adminAc.statements, activity: ["read", "audit", "export"] }),
     member: ac.newRole({ ...memberAc.statements, activity: ["read"] }),
   }
   ```

   ```ts
   // lib/auth.ts
   import { createEventBus } from "@byo-oss/core"
   import { activity } from "@byo-oss/activity"
   import { support } from "@byo-oss/support"
   import { betterAuth } from "better-auth"
   import { organization } from "better-auth/plugins/organization"
   import { ac, roles } from "./permissions"

   const activityPlugin = activity({ retentionDays: 365 })
   const onEvent = createEventBus([activityPlugin.record])

   export const auth = betterAuth({
     plugins: [organization({ ac, roles }), activityPlugin, support({ onEvent })],
   })
   ```

   Hand the same `onEvent` to every BYO package the app uses (`support({ onEvent })`, `inbox({ onEvent })`, `entitlements({ catalog, onEvent })`). A package with no `onEvent` emits nothing into the trail.

2. **Migration.** Generate tables the way the repo already does: `npx @better-auth/cli migrate`, or `npx @better-auth/cli generate` and then the repo's drizzle or prisma flow. It adds `activityEvent` only, with nothing on better-auth's own tables. Done when the migration is written and applied to the dev database.

3. **Client plugin.** Add `activityClient()` from `@byo-oss/activity/client` to `createAuthClient({ plugins })`, next to `organizationClient()`. Done when `authClient.activity.feed` typechecks.

   ```ts
   // lib/auth-client.ts
   import { createAuthClient } from "better-auth/react"
   import { organizationClient } from "better-auth/client/plugins"
   import { activityClient } from "@byo-oss/activity/client"

   export const authClient = createAuthClient({
     plugins: [organizationClient(), activityClient()],
   })
   ```

4. **Component.** Render `ActivityFeed` (members) and `AuditLog` (admins) from `@byo-oss/activity/react`. Tailwind v4 skips `node_modules`: add `@source "<relative path>/node_modules/@byo-oss/activity/dist";` to the CSS file that imports Tailwind. Done when a member sees the list or the empty state.

   ```tsx
   // components/org-activity.tsx
   import { ActivityFeed, AuditLog } from "@byo-oss/activity/react"
   import { authClient } from "../lib/auth-client"

   export function OrgActivity({ organizationId, isAdmin }: { organizationId: string; isAdmin: boolean }) {
     return isAdmin ? (
       <AuditLog client={authClient} organizationId={organizationId} />
     ) : (
       <ActivityFeed client={authClient} organizationId={organizationId} />
     )
   }
   ```

5. **First call.** Record one row and read it back. Done when `items` holds it with `audience: "admin"`.

   ```ts
   // lib/first-call.ts
   import { auth } from "./auth"

   export async function firstCall(organizationId: string) {
     await auth.api.recordActivity({
       body: {
         type: "billing.invoice.paid",
         occurredAt: new Date(),
         actorId: null,
         organizationId,
         subject: { type: "invoice", id: "inv_1" },
         data: { amountCents: 4200 },
       },
     })
     return auth.api.queryActivity({ query: { organizationId } })
   }
   ```

## Using it

- **Record an app action:** `auth.api.recordActivity({ body })` with `type` (`<package>.<noun>.<past_tense_verb>`), `occurredAt`, `actorId` (null for the system), `subject`, `data`, and optionally `organizationId`, `userId`, `audience`, `actorType` (`apiKey` for an API-key caller), `outcome`, `ipAddress`, `userAgent`. It answers `{ id }`, or `{ id: null }` when the audience rules drop the row, its user or org no longer exists, or the write fails; only a failed write is logged. Bad input throws a 400 (`ACTIVITY_TYPE_INVALID`, `ACTIVITY_TYPE_RESERVED`, `ACTIVITY_AUDIENCE_INVALID`, or validation): wrap the call if your own request must not fail. A missing `audience` means `admin`. Capture can't see `auth.user.password_reset`, `auth.user.sign_up_started` and `auth.member.added`; record those yourself with exactly those types.
- **Read for an app's own API:** `auth.api.queryActivity({ query })` has the audit log's filters and no permission check, so check the caller first (an API key, an OAuth client).
- **Mirror rows out:** `onRecord: (row) => ...` runs after every stored row. It is the hook for running beside WorkOS or another hosted log; use `row.id` as the idempotency key.
- **Retention:** with `retentionDays`, call `auth.api.processActivityRetention({ body: {} })` from a cron every few minutes, and again while `hasMore` is true.
- **Export for a customer:** the `AuditLog` component has an export button; the endpoint is `client.activity.audit.export({ query: { organizationId, from, to, format } })` with `format` `csv` or `jsonl`, a range of at most 366 days, `from` and `to` inclusive.

## Rules

- `record` is the bus consumer; do not call it from app code. It drops `activity.` and `auth.` types. Use `recordActivity` for the app's own rows.
- `data` holds ids and enums only: no emails, names, tokens or keys. Capture never stores them, and an app that puts personal data in `data` can't have it found when the user is deleted.
- Plan gating and vendor-staff access are the `authorize` option, which replaces the default membership and role check. A replacement that admits non-members must still check membership for everyone else. Deny `export` unless the plan has the feature (for example `auditExport` from `@byo-oss/entitlements`).
- Capture is written after the response; `record` writes inline. Both are best effort: at most once, never retried. A crash or a frozen serverless instance loses the row. On serverless hosts set `advanced.backgroundTasks.handler` to the host's `waitUntil`. The README's Delivery guarantees section says what to tell the customer.
- The IP stored is better-auth's `getIP` result: set `advanced.ipAddress.ipAddressHeaders` for the proxy in front of the app, and `trustedProxies` behind a chain, or every IP is null. `recordIp: false` stores no IP or user agent.
- A captured sign-in is one of email, social, magic link, two-factor, passkey and SSO. `/sign-in/username` and `/sign-in/phone-number` are not captured: record `auth.user.signed_in` through `recordActivity`.
- A page boundary can repeat or miss a row written into the same millisecond between two page requests. Don't build a reconciliation on cursors.
- `exportActivityData(auth, { organizationId?, cursor? })` returns every audience, with emails and IPs, in pages of 500. It is for the data's owner (a move to another tool, a data request), never an org endpoint.
- Deleting an organization through `/organization/delete` cleans up by itself. Deletes made another way call `deleteOrganizationData(auth, organizationId)`. With `organizationCleanup: false` core's fan-out skips activity, so call it yourself.
- Deleting a user removes their `user` rows and clears the IP and user agent where they acted; org rows keep the bare id. Removing a member keeps rows.
- Tests: `import { flushActivity } from "@byo-oss/activity/testing"` and `await flushActivity(auth)` before reading rows the capture wrote. `hangActivityStore(auth)` and `failActivityStore(auth)` prove a request never waits on or fails because of activity.
- Uninstall: remove `activity()` and `activityPlugin.record`, then `drop table "activityEvent"`.
