# @byo-oss/activity

An organization activity feed and audit log for [better-auth](https://better-auth.com), kept in your own database. Members see what happened in their org, admins find who did a sensitive thing and export it, and each user sees their own account history. One plugin, one table, one consumer on your event bus.

> Community plugin — not affiliated with the better-auth team.

```
npm install @byo-oss/activity
```

- **One trail.** Rows come in three ways: `record(event)` for the `ByoEvent`s the BYO packages emit (support, notifications, entitlements), built-in capture of better-auth's own actions (sign-in, member removed, role changed, API key created, SSO changes, impersonation), and a server-only `recordActivity` for your app's own actions.
- **The audience is decided when the row is written.** Each row is for the org feed, for org admins only, for one user's own history, or dropped. Readers filter on that column and nothing else, so a private support ticket never reaches the org feed.
- **Four read endpoints.** The org feed, the audit log with filters, a user's own account activity, and a streamed CSV or JSON Lines export.
- **Your database, your rows.** Retention, org cleanup, user cleanup and a full data export are included. The schema is a documented contract, so leaving is a script.

## Install

```
npm install @byo-oss/activity
```

Peer dependencies: `better-auth` `^1.7.16`, `@better-auth/core` `^1.7.16` (the same version as `better-auth`), `@byo-oss/core` `^0.2.0` and `better-call` `^1.4.5`. `react` `>=18` is an optional peer, for `/react`. In a monorepo, install the package in each workspace package that imports it: the server package for the plugin, and the UI package for `/client` and `/react`. The package depends on `zod` `^4.6.6`. better-auth already brings `@better-auth/core`, `better-call` and zod 4; install them yourself on a strict package manager such as Yarn.

| Subpath | What it holds |
|---|---|
| `@byo-oss/activity` | `activity`, `activityStatements`, `ACTIVITY_ERROR_CODES`, `AUTH_ACTIVITY_TYPES`, `AUTH_APP_ACTIVITY_TYPES`, `deleteOrganizationData`, `exportActivityData`, types |
| `@byo-oss/activity/client` | `activityClient`, the better-auth client plugin; `activityStatements` again, for an access-control file the browser also loads |
| `@byo-oss/activity/react` | `useActivityFeed`, `useAuditLog`, `useMyActivity`, `ActivityFeed`, `AuditLog`, `defaultActivityLabels` |
| `@byo-oss/activity/testing` | `flushActivity`, `hangActivityStore`, `failActivityStore` (ESM and CJS) |

## Setup

Five steps. Each ends on a check.

1. **Permissions and plugin.** Spread `activityStatements` into your access control, give roles the `activity` actions, then add `activity()` to `betterAuth({ plugins })`.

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

   Wire the plugin and the bus together. `activity()` goes in a `const` first, because its `record` function is the bus consumer and `betterAuth` needs the same plugin object:

   ```ts
   // lib/auth.ts
   import { createEventBus } from "@byo-oss/core"
   import { activity } from "@byo-oss/activity"
   import { support } from "@byo-oss/support"
   import { betterAuth } from "better-auth"
   import { organization } from "better-auth/plugins/organization"
   import { twoFactor } from "better-auth/plugins/two-factor"
   import { ac, roles } from "./permissions"

   const activityPlugin = activity({ retentionDays: 365 })

   // every BYO package takes this one `onEvent`; add each consumer to the list
   const onEvent = createEventBus([activityPlugin.record])

   export const auth = betterAuth({
     // ...your existing config
     plugins: [
       organization({ ac, roles }), // required, and listed before activity()
       twoFactor(), // if you use it: listed before activity()
       activityPlugin,
       support({ onEvent }),
     ],
   })
   ```

   - The organization plugin is required and must be listed before activity. Without it, boot fails with `ORGANIZATION_PLUGIN_REQUIRED`; listed after activity, boot fails too.
   - If you use the two-factor plugin, it must be listed before activity: after hooks run in plugin order, and activity has to see two-factor's rewritten response. Boot fails otherwise.
   - Call `activity()` once per auth instance. A second `betterAuth()` that initialises the same plugin object throws.
   - `record` before the plugin's `init` has run logs one `console.warn` and drops the event. It never waits, because the bus awaits each consumer inside the request that emitted the event.
   - Without the bus, activity still captures better-auth's own actions and takes `recordActivity` rows. The bus adds the BYO packages' events.

   Done when the app typechecks. It boots after step 2.

2. **Migration.** `npx @better-auth/cli migrate`, or `npx @better-auth/cli generate` and then your drizzle or prisma flow. It adds one table, `activityEvent`, and nothing on better-auth's own tables. Done when the table exists in the dev database.

3. **Client plugin.** Add `activityClient()` next to `organizationClient()`.

   ```ts
   // lib/auth-client.ts
   import { createAuthClient } from "better-auth/react"
   import { organizationClient } from "better-auth/client/plugins"
   import { activityClient } from "@byo-oss/activity/client"

   export const authClient = createAuthClient({
     plugins: [organizationClient(), activityClient()],
   })
   ```

   Done when `authClient.activity.feed` typechecks.

4. **Component.** Render the feed for an organization. Tailwind v4 skips `node_modules`, so add `@source "<relative path>/node_modules/@byo-oss/activity/dist";` to the CSS file that imports Tailwind.

   ```tsx
   // components/org-activity.tsx
   import { ActivityFeed } from "@byo-oss/activity/react"
   import { authClient } from "../lib/auth-client"

   export function OrgActivity({ organizationId }: { organizationId: string }) {
     return <ActivityFeed client={authClient} organizationId={organizationId} />
   }
   ```

   Done when a member sees the list or the empty state.

5. **First call.** Record a row from server code and read it back.

   ```ts
   // lib/first-call.ts
   import { auth } from "./auth"

   export async function firstCall(organizationId: string) {
     const { id } = await auth.api.recordActivity({
       body: {
         type: "billing.invoice.paid",
         occurredAt: new Date(),
         actorId: null,
         organizationId,
         subject: { type: "invoice", id: "inv_1" },
         data: { amountCents: 4200 },
       },
     })
     const page = await auth.api.queryActivity({ query: { organizationId } })
     return { id, items: page.items }
   }
   ```

   Done when `items` holds the row. It has `source: "app"` and `audience: "admin"`, since an app row with no `audience` is for admins only.

## Options

`activity(options)` takes one object, and every option is optional.

| Option | Default | Notes |
|---|---|---|
| `onEvent` | none | `ByoEventHandler`, accepted for SPEC 11.3. Activity emits no events in 0.1.0: its rows record writes that other systems made and already announced. |
| `onRecord` | none | `(row: ActivityRow) => void \| Promise<void>`. Called after every row is stored, whatever its source, through the same caught, never-awaited path as the write. The hook for running in parallel with a hosted audit log (see Outgrowing this). Not a `ByoEvent`. |
| `authorize` | membership and role check | `({ session, headers, organizationId, permissions }) => Promise<boolean>`. The default needs the caller to be a member of the organization whose role holds the permission, and denies with no organization. A replacement can admit vendor staff (see Permissions). |
| `capture` | `true` | `boolean \| { exclude?: AuthActivityType[] }`. Captures better-auth's own actions as `auth.*` rows. `exclude` lists types to skip. An unknown type in `exclude` fails boot. |
| `classify` | none | `(row) => Audience \| null \| undefined`. Runs first: a value other than `undefined` is the row's audience (`null` drops the row). App code on the capture path, so it runs inside the guarded, deferred write and a throw is logged. |
| `retentionDays` | none (keep forever) | An integer of at least 1. `processActivityRetention` deletes older rows. |
| `organizationCleanup` | `true` | Delete an organization's rows after `/organization/delete`. With `false`, core's `deleteOrganizationData` fan-out skips activity, because activity leaves the cleanup out of its `byo` key. |
| `recordIp` | `true` | With `false`, or better-auth's `advanced.ipAddress.disableIpTracking`, `ipAddress` and `userAgent` stay null on every row. |
| `schema` | none | Rename the table and columns (better-auth's `mergeSchema`). |

Boot validation throws `[@byo-oss/activity] ...` for a `retentionDays` that is not an integer of at least 1, an unknown `capture.exclude` entry, and a function option that is not a function. `init` adds the plugin-list checks from Setup step 1.

```ts
// lib/auth-options.ts
import { activity } from "@byo-oss/activity"
import { betterAuth } from "better-auth"
import { organization } from "better-auth/plugins/organization"

export const auth = betterAuth({
  plugins: [
    organization(),
    activity({
      retentionDays: 365,
      capture: { exclude: ["auth.session.revoked"] },
      // a paid invoice is news for every member, not only admins
      classify: (row) => (row.type === "billing.invoice.paid" ? "organization" : undefined),
      onRecord: (row) => {
        console.log("activity", row.id, row.type)
      },
    }),
  ],
})
```

Retention needs a cron. Call the sweep every few minutes, and again while `hasMore` is true:

```ts
// lib/sweep.ts
import { auth } from "./auth"

export async function sweepActivity(): Promise<number> {
  let deleted = 0
  let hasMore = true
  while (hasMore) {
    const result = await auth.api.processActivityRetention({ body: { batchSize: 500 } })
    deleted += result.deleted
    hasMore = result.hasMore
  }
  return deleted
}
```

The plugin also declares `byo.sweep`, so core's `sweepAll(auth)` runs it with the other BYO packages' sweeps.

## API

### Endpoints

Endpoints need a session. The four read endpoints are GET; `recordActivity`, `queryActivity` and `processActivityRetention` are server-only and have no path (code that walks `auth.api` sees them with `path` undefined). If your app limits what an impersonating admin may call, classify the four paths: `/activity/feed` and `/activity/audit` read org data; `/activity/mine` is the impersonated person's own history; `/activity/audit/export` downloads the audit log.

| `auth.api` key | Method and path | Kind | Input | Returns |
|---|---|---|---|---|
| `listActivity` | GET `/activity/feed` | gated: `activity:read` in `organizationId` | `organizationId, cursor?, limit?, types?` | `{ items, nextCursor }` of `organization` rows: `id, type, occurredAt, actorType, actorId, actor { name, image } \| null, userId, subjectType, subjectId, data` |
| `listAuditLog` | GET `/activity/audit` | gated: `activity:audit` | `organizationId, cursor?, limit?, types?, actorId?, from?, to?` | `{ items, nextCursor }` of `organization` and `admin` rows: the feed fields plus `source, outcome, ipAddress, userAgent, audience`; `actor` also has `email`, for current members only |
| `exportAuditLog` | GET `/activity/audit/export` | gated: `activity:export` | `organizationId, from, to, format: "csv" \| "jsonl", types?, actorId?` | a streamed file with `Content-Disposition: attachment` (see Export) |
| `listMyActivity` | GET `/activity/mine` | own rows | `cursor?, limit?` | `{ items, nextCursor }` of the caller's `user` rows: `id, type, occurredAt, outcome, actorType, actorId, data`, plus `ipAddress, userAgent` only where the caller or nobody is the actor |
| `recordActivity` | none | server-only | `type, occurredAt, actorId, subject { type, id }, data`, and optional `organizationId, userId, audience, actorType, outcome, ipAddress, userAgent` | `{ id }`, or `{ id: null }` when the audience rules drop the row, its user or org no longer exists, or the write fails; only a failed write is logged. Bad input throws a 400: `ACTIVITY_TYPE_INVALID`, `ACTIVITY_TYPE_RESERVED`, `ACTIVITY_AUDIENCE_INVALID` or a validation error |
| `queryActivity` | none | server-only | `organizationId` and the `listAuditLog` filters | the `listAuditLog` page, with no permission check: apply your own first. For apps whose own API (API keys, OAuth) has no better-auth session |
| `processActivityRetention` | none | server-only | `batchSize?` | `{ deleted, hasMore }` |

- Pages hold 1 to 100 rows (default 50), newest first. `types` takes one type or a list of at most 90.
- `from` and `to` are inclusive. On the audit log they are optional. On the export they are required, and a missing, reversed or longer-than-366-days range answers 400 `ACTIVITY_RANGE_INVALID`.
- `actorId` is always present. `actor` is null for system rows and for deleted users; tell them apart by `actorType` and `actorId`.
- `listMyActivity` never shows the IP or user agent of a row an impersonating admin acted in. An attempt on your own account with no actor (a failed sign-in) shows the IP.
- A failed `authorize` answers 403 `ACTIVITY_FORBIDDEN`.

The client exposes the reads as `client.activity.feed({ query })`, `.audit({ query })`, `.audit.export({ query })` and `.mine({ query })`.

### Recording your own rows

`recordActivity` takes your app's actions. The type must be `<package>.<noun>.<past_tense_verb>`, three lower-case parts, else 400 `ACTIVITY_TYPE_INVALID`. These prefixes are reserved and answer 400 `ACTIVITY_TYPE_RESERVED`: `activity.`, `support.`, `notifications.`, `entitlements.`, `feedback.`, and the id of every plugin in `plugins`. The `auth.` prefix is allowed only for the types in `AUTH_ACTIVITY_TYPES` and `AUTH_APP_ACTIVITY_TYPES`. Rows are stored with `source: "app"`.

The ones capture cannot see are `auth.user.password_reset`, `auth.user.sign_up_started` and `auth.member.added` (`auth.api.addMember` has no HTTP path). Record them yourself:

```ts
// lib/record-member-added.ts
import { auth } from "./auth"

export async function recordMemberAdded(input: { organizationId: string; actorId: string; memberId: string; userId: string }) {
  await auth.api.recordActivity({
    body: {
      type: "auth.member.added",
      occurredAt: new Date(),
      actorId: input.actorId,
      organizationId: input.organizationId,
      userId: input.userId,
      subject: { type: "member", id: input.memberId },
      data: { memberId: input.memberId },
    },
  })
}
```

An API-key caller is `actorType: "apiKey"`, which only `recordActivity` can set. `data` holds ids and enums, never emails, names, tokens or keys: it is kept as given, and deleting a user cannot find personal data inside it. Over 8 KB serialized it is replaced by `{ truncated: true }` and logged. An app row with `audience: "organization"` or `"admin"` and no org, or `"user"` and no user, answers 400 `ACTIVITY_AUDIENCE_INVALID`. With `actorType: "user"`, an `actorId` that is not a better-auth user (an outside id) is treated like a deleted user: the row keeps no IP or user agent.

### Permissions

`activityStatements` is `{ activity: ["read", "audit", "export"] }`. `read` gates the feed, `audit` the audit log, `export` the export. Another person's IP, user agent and email appear only behind `audit` or `export`.

The suggested role mapping, as in Setup step 1: members get `read`; admins and owners get all three.

**Plan gating** goes through `authorize`. This one denies `export` unless the organization's plan has the `auditExport` feature (with `@byo-oss/entitlements`), and otherwise applies the same membership and role check the default does:

```ts
// lib/auth-gated.ts
import { activity } from "@byo-oss/activity"
import { defineEntitlements } from "@byo-oss/entitlements/catalog"
import { createEntitlements, entitlements } from "@byo-oss/entitlements"
import { betterAuth } from "better-auth"
import { organization } from "better-auth/plugins/organization"

const catalog = defineEntitlements({
  features: ["auditExport"],
  limits: {},
  plans: {
    free: { features: { auditExport: false }, limits: {} },
    business: { features: { auditExport: true }, limits: {} },
  },
  defaultPlan: "free",
})

export const auth = betterAuth({
  plugins: [
    organization(),
    entitlements({ catalog }),
    activity({
      // annotate the return type so TypeScript doesn't infer `auth` from itself
      authorize: async ({ headers, organizationId, permissions }): Promise<boolean> => {
        if (!organizationId) return false
        const member = await auth.api.hasPermission({ headers, body: { organizationId, permissions } })
        if (!member.success) return false
        if (permissions.activity?.includes("export")) {
          const gate = await createEntitlements(auth, catalog).hasFeature(organizationId, "auditExport")
          return gate.allowed
        }
        return true
      },
    }),
  ],
})
```

**Vendor staff** read a customer's audit log only when your replacement `authorize` admits them: the default requires membership, and a replacement is the one place to say who else may read. Keep the staff list in your own configuration, never in the request:

```ts
// lib/auth-staff.ts
import { activity } from "@byo-oss/activity"
import { betterAuth } from "better-auth"
import { organization } from "better-auth/plugins/organization"

// user ids, not emails: an email can be registered by anyone before your staff member signs up
const staffUserIds = new Set((process.env.STAFF_USER_IDS ?? "").split(",").filter(Boolean))

export const auth = betterAuth({
  plugins: [
    organization(),
    activity({
      authorize: async ({ session, headers, organizationId, permissions }): Promise<boolean> => {
        if (!organizationId) return false
        // vendor staff may read the audit log of any customer organization, and nothing else
        if (staffUserIds.has(session.user.id) && permissions.activity?.every((action) => action === "audit")) return true
        const member = await auth.api.hasPermission({ headers, body: { organizationId, permissions } })
        return member.success
      },
    }),
  ],
})
```

There is no cross-org staff console in 0.1.0; staff use the same endpoints with a customer's `organizationId`. `queryActivity` is for apps that check permission themselves.

## Audiences and capture

Every row has an `audience`, set once at write time:

| Audience | Who reads it | Typical rows |
|---|---|---|
| `organization` | the org feed, the audit log, the export | a new org-visible support ticket, a member who accepted an invitation, a usage limit reached |
| `admin` | the audit log and the export only | a member removed, a role changed, an API key created, a plan changed, the app's own rows by default |
| `user` | that user's `listMyActivity` only | sign-ins and failed sign-ins, password and 2FA changes, sessions revoked, a private support ticket for its requester |
| dropped | nobody | staff-internal support notes, notifications, rows that fail the check below |

A row needs a `userId` to be `user`, and an `organizationId` to be `organization` or `admin`, because every reader is scoped to one or the other. A captured or bus row that fails the check is dropped (a failed sign-in for an unknown email has no user, so it is not stored). An app row that fails it is rejected with `ACTIVITY_AUDIENCE_INVALID`. A bus type activity doesn't know yet, and `entitlements.*` events other than a reached limit, are `admin`, so a future package's events reach admins and not every member. Set your own with `classify`.

### What is captured

With `capture` on, activity writes one `auth.*` row per better-auth call it knows, successful or refused. The row's `outcome` is `ok` or the error code. A failed sign-in is stored only for email and password sign-in, where the email names an account; failed social, magic-link, passkey, SSO and two-factor steps leave no row. `AUTH_ACTIVITY_TYPES` lists every captured type; the personal ones go to the user, the rest to org admins:

- **Personal:** `auth.user.signed_in`, `sign_in_failed`, `signed_out`, `password_changed`, `email_change_requested`; `auth.two_factor.enabled` and `disabled`; `auth.passkey.added` and `removed`; `auth.session.revoked`; `auth.account.linked` and `unlinked`.
- **Admin:** `auth.organization.created`, `updated`, `deleted`; `auth.member.removed`, `role_changed`, `left`; `auth.invitation.created`, `accepted`, `rejected`, `canceled`; `auth.api_key.created`, `deleted`; `auth.sso_provider.registered`; `auth.impersonation.started`, `stopped`.
- **Org-safe:** `auth.invitation.accepted` and `auth.member.added` are for the whole org when they succeeded.
- A plugin that isn't installed never fires. Password resets (no session) and `/delete-user` are not captured. Sign-up is not captured either: a new account's history starts with its first sign-in, so record `auth.user.sign_up_started` (or `auth.user.signed_in`) yourself if you want the sign-up session in it.

Captured sign-in methods: `email`, `social` (with the `provider`), `magic_link`, `two_factor` (with the `factor`), `passkey` and `sso` (OIDC and SAML, with the `providerId`). `/sign-in/username` and `/sign-in/phone-number` are not captured in 0.1.0; if you use them, record `auth.user.signed_in` through `recordActivity`.

A call made by an impersonating admin records the admin as the actor, with the impersonated user's id in `data.onBehalfOf`. Capture never sets `apiKey` as an actor: record API-key operations through `recordActivity`. The actor comes from the request's session, so a server-side `auth.api` call made without the user's `headers` (for example `createApiKey` with `userId` in the body) records `System` as the actor; pass the request `headers`, or record the person yourself.

`data` holds only the keys the capture table names, each an id or an enum. No emails, names, tokens, passwords or keys, and nothing reads `session.token`. A refused call can name an organization only through untrusted input, so that organization is kept only when the actor is a member of it; otherwise the row has no org and lands in the actor's own history.

An API key's owner comes from its `referenceId`: the row goes to that organization when the id is an existing organization, else to the user. With the API-key plugin's `storage: "secondary-storage"` and no database fallback, a deleted key isn't found, and its delete row is dropped.

### IP address and user agent

Activity reuses better-auth's `getIP`, so it stores what better-auth stores, honouring `advanced.ipAddress.ipAddressHeaders` and `disableIpTracking`. IPv6 is masked to the app's `advanced.ipAddress.ipv6Subnet` (default /64). The user agent is cut at 512 characters. Both are null for a call with no request or headers (a direct `auth.api` call), and with `recordIp: false`.

`getIP` has two behaviours to know. Without `advanced.ipAddress.trustedProxies` it trusts only a single-value `x-forwarded-for`, so behind a chain of proxies every stored IP is null until you configure it. In dev and test it falls back to `127.0.0.1`.

```ts
// lib/auth-ip.ts
import { activity } from "@byo-oss/activity"
import { betterAuth } from "better-auth"
import { organization } from "better-auth/plugins/organization"

export const auth = betterAuth({
  advanced: {
    ipAddress: {
      ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
      ipv6Subnet: 64,
    },
  },
  plugins: [organization(), activity({ recordIp: true })],
})
```

## Schema

`activityEvent` is a public contract: one table, append-only. Nothing is added to `user`, `organization`, `member` or any other plugin's tables. Rename it with the `schema` option.

| Field | Type | Notes |
|---|---|---|
| `id` | string | generated |
| `type` | string | `<package>.<noun>.<past_tense_verb>`; bus rows keep the event's own type, captured rows use `auth.` |
| `source` | string | `bus`, `capture` or `app` |
| `occurredAt` | date (ms) | from the event; the time of the call for captured rows |
| `recordedAt` | date | |
| `organizationId` | string? | plain indexed string, no foreign key |
| `audience` | string | `organization`, `admin` or `user` |
| `actorType` | string | `user`, `apiKey` (only from `recordActivity`) or `system` |
| `actorId` | string? | no foreign key; null for `system` |
| `userId` | string? | whom the row is about; no foreign key |
| `subjectType` | string | |
| `subjectId` | string | |
| `data` | json | ids and enums; `Date` values as ISO strings; over 8 KB serialized it becomes `{ truncated: true }` |
| `outcome` | string | `ok` or an error code |
| `ipAddress` | string? | |
| `userAgent` | string? | at most 512 characters |

Indexes: (`organizationId`, `audience`, `occurredAt`), (`userId`, `audience`, `occurredAt`), (`organizationId`, `actorId`, `occurredAt`), (`actorId`) and (`occurredAt`). Every `findMany` has an explicit limit.

Actor, user and subject ids have no foreign key on purpose. A cascade on `user` would delete the row that records a user's deletion and erase the person from every org's history. Activity does the cleanup itself, in a database hook that works on every adapter (see Lifecycle).

## Cursors

Lists are newest first, and the export and `exportActivityData` oldest first. A cursor is base64url JSON: the `occurredAt` already reached plus how many rows at exactly that time were returned. Pages never repeat or skip a row, even when many rows share one millisecond. A malformed cursor, or one outside the request's `from` and `to`, answers 400 `ACTIVITY_CURSOR_INVALID`, so keep `from` and `to` the same on every page of one listing.

A row written into the boundary millisecond between two page requests can cause one repeat and one miss: the cursor counts rows at that millisecond, and a new row at that millisecond shifts the count. Rows written at other times never do.

## Export

`exportAuditLog` streams the audit log's rows (`organization` and `admin`, never `user`), oldest first, from keyset pages of 500, so the file is never built in memory. `from` and `to` are required and inclusive, at most 366 days apart. `format` is `csv` or `jsonl`; the response is `text/csv` or `application/x-ndjson` with `Content-Disposition: attachment`.

```ts
// lib/export-audit-log.ts
import { authClient } from "./auth-client"

export async function downloadAuditLog(organizationId: string) {
  const to = new Date()
  const from = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000)
  return authClient.activity.audit.export({
    query: { organizationId, from: from.toISOString(), to: to.toISOString(), format: "csv" },
  })
}
```

- **CSV:** RFC 4180 with CRLF and a header row. Columns: `id, occurred_at, type, source, outcome, actor_type, actor_id, actor_email, user_id, subject_type, subject_id, ip_address, user_agent, data` (`data` as compact JSON). A cell starting with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with `'`, so a spreadsheet never runs it as a formula.
- **JSON Lines:** one object per row with WorkOS `createEvent` names: `action` (the type), `occurred_at`, `actor { type, id }` (a system row is `{ type: "system", id: "system" }`), `targets` (the subject, plus the user when it differs from the actor), `context { location, user_agent }` (`location` is the IP, or `0.0.0.0` when there is none; `user_agent` is left out when there is none), `metadata` (`data` plus `outcome`, `source` and `organization_id`) and `version: 1`.
- **Actor email** is set only when the actor is a current member of the organization. Staff and outsiders show no email.

### Exporting everything

`exportActivityData(auth, { organizationId?, cursor? })` is the full data export (SPEC 9.3). It returns pages of 500 rows, oldest first, in the documented schema, every audience, with `actorEmail` and `userEmail` where the user still exists, and with IPs and user agents. Without `organizationId` it returns every organization's rows and the rows with no organization.

It returns rows an org admin may not read (`user` audience), so it is for the data's owner, never an org endpoint. Do not mount it behind a route a customer can call.

```ts
// scripts/export-activity.ts (server only)
import { writeFile } from "node:fs/promises"
import { exportActivityData } from "@byo-oss/activity"
import { auth } from "../lib/auth"

export async function exportOrganization(organizationId: string): Promise<void> {
  let cursor: string | null = null
  let n = 0
  do {
    const page = await exportActivityData(auth, cursor === null ? { organizationId } : { organizationId, cursor })
    await writeFile(`activity-${n++}.json`, JSON.stringify(page.rows))
    cursor = page.nextCursor
  } while (cursor)
}
```

## Lifecycle

- **User deleted.** A database hook deletes every `user`-audience row about that user in every org, and clears `ipAddress` and `userAgent` on rows the user acted in. Org rows keep the bare id, so the audit trail stays whole and names no one. A write still in flight when the user is deleted checks again after its insert: it removes a `user` row about them and clears the IP and user agent of a row they acted in. The same holds for an org row in flight when its org is deleted, while cleanup is on. See [Delivery guarantees](#delivery-guarantees) for the edge cases.
- **Organization deleted.** `/organization/delete` removes the org's rows (`organizationCleanup`, on by default); a refused attempt is recorded and the rows stay. For deletes that never go through the organization plugin, call `deleteOrganizationData(auth, organizationId)`. With `organizationCleanup: false` activity keeps the rows and records the `.deleted` row, and leaves `deleteOrganizationData` out of its `byo` key, so core's fan-out skips it: call `deleteOrganizationData` yourself when you tear an org down.
- **Member removed or left.** Rows stay. A departed member's actions are the org's history, and activity keeps no per-member state, so there is no member cleanup.
- **Retention.** `retentionDays` plus the sweep above.

```ts
// lib/purge.ts (server only)
import { deleteOrganizationData } from "@byo-oss/activity"
import { auth } from "./auth"

export async function purgeOrganization(organizationId: string): Promise<void> {
  await deleteOrganizationData(auth, organizationId)
}
```

## React

`@byo-oss/activity/react` has three headless hooks and two components. Pass your better-auth client as a prop: there is no global client.

| Export | What it is |
|---|---|
| `useActivityFeed({ client, organizationId })` | the org feed, paging with `loadMore` |
| `useAuditLog({ client, organizationId, filters })` | the audit log, with `types`, `actorId`, `from` and `to` filters; `exportAuditLog({ format, from, to })` returns `{ blob, filename }` with the current filters, plus `exporting` and `exportError` |
| `useMyActivity({ client })` | the signed-in user's own activity |
| `ActivityFeed` | a list with one sentence per row; `renderItem`, `onNavigate`, `labels` |
| `AuditLog` | a table with type, actor and date filters and an export button; `renderRow`, `onNavigate`, `labels`, `typeOptions` |
| `defaultActivityLabels` | every default string, to copy and override |

Every string is in `labels`, with an English default and a sentence per known type. Components take `className` plus a class prop per part, on shadcn tokens. The filters work from the keyboard and the result count is announced politely. An actor shows as `actor.name`, "System" for system rows and "Deleted user" for a user id with no account.

```tsx
// components/audit.tsx
import { AuditLog, useMyActivity } from "@byo-oss/activity/react"
import { authClient } from "../lib/auth-client"

export function Audit({ organizationId }: { organizationId: string }) {
  return <AuditLog client={authClient} organizationId={organizationId} />
}

export function MySecurityHistory() {
  const mine = useMyActivity({ client: authClient })
  return (
    <ul>
      {mine.items.map((item) => (
        <li key={item.id}>
          {item.type} ({item.outcome})
        </li>
      ))}
      {mine.hasMore ? (
        <button type="button" onClick={() => mine.loadMore()}>
          Load more
        </button>
      ) : null}
    </ul>
  )
}
```

## Testing

`@byo-oss/activity/testing` has no test-runner dependency and ships ESM and CJS. Capture writes after the request answers, so a test awaits `flushActivity(auth)` before it reads. Await it in teardown too, before you close the database: a write still pending when an in-process database closes can hang the test process (PGlite 0.5 spins in `close()` with a query in flight).

| Export | What it does |
|---|---|
| `flushActivity(auth)` | awaits the deferred writes of this auth instance |
| `hangActivityStore(auth)` | every activity database call never settles; better-auth's own queries are untouched. Returns a restore function. Use it to prove a request never waits on activity |
| `failActivityStore(auth)` | every activity database call and every before snapshot throws. Returns a restore function |

```ts
// lib/activity.test.ts
import { flushActivity } from "@byo-oss/activity/testing"
import { activity } from "@byo-oss/activity"
import { betterAuth } from "better-auth"
import { memoryAdapter } from "better-auth/adapters/memory"
import { getAuthTables } from "better-auth/db"
import { organization } from "better-auth/plugins/organization"
import { expect, it } from "vitest"

it("records the creation of an organization", async () => {
  const options = {
    secret: "test_secret_test_secret_test_secret",
    emailAndPassword: { enabled: true },
    plugins: [organization(), activity()],
  }
  // the memory adapter needs one empty array per table
  const tables: Record<string, object[]> = {}
  for (const table of Object.keys(getAuthTables(options))) tables[table] = []
  const auth = betterAuth({ ...options, database: memoryAdapter(tables) })

  const { user } = await auth.api.signUpEmail({
    body: { email: "owner@acme.test", password: "test_secret", name: "Owner" },
  })
  const created = await auth.api.createOrganization({
    body: { name: "Acme", slug: "acme", userId: user.id },
  })
  await flushActivity(auth)

  const page = await auth.api.queryActivity({ query: { organizationId: created.id } })
  expect(page.items.map((item) => item.type)).toContain("auth.organization.created")
})
```

## Delivery guarantees

- **Recording is in-process and best-effort: at most once, never retried or replayed.** A crash, a frozen serverless instance or an adapter error between the source write and the activity write loses the row. Captured rows are written on the base adapter, outside any transaction, even when the captured call ran inside one. `recordActivity` and the bus consumer write inline: called inside your own transaction they join it, so a rollback drops the row with your data. Three edge cases remain: a row you record inside a transaction that a user or org delete overtakes before commit can survive that delete; on a pooled Postgres connection a captured row about a user or org created in a transaction that hasn't committed yet can be dropped; and an organization delete (or `deleteOrganizationData`) that you run inside your own transaction can miss a captured row inserted before that transaction commits. If the re-check after the insert itself fails on an adapter error, the row stays as inserted and the error is logged with its row id. On a single-connection database such as PGlite, the base adapter shares the open transaction's connection. For tamper evidence use Pangea; for a hosted guarantee use WorkOS.
- **Captured rows are written after the response.** The hook takes a snapshot of everything the write needs, then hands one promise to better-auth's `runInBackground`. The request never awaits it, so a slow or broken activity table can't slow or fail a sign-in. A hook that throws is logged and never replaces the response.
- **Serverless:** deferred writes go through `runInBackground`, so on a serverless host set `advanced.backgroundTasks.handler` to the host's `waitUntil`. Without it, rows can be lost when the instance freezes.

  ```ts
  // lib/auth-serverless.ts
  import { activity } from "@byo-oss/activity"
  import { betterAuth } from "better-auth"
  import { organization } from "better-auth/plugins/organization"

  export function createAuth(waitUntil: (promise: Promise<unknown>) => void) {
    return betterAuth({
      advanced: { backgroundTasks: { handler: waitUntil } },
      plugins: [organization(), activity()],
    })
  }
  ```

- **Bus rows** (`record`) are written inline, because the bus already runs after the source write commits. `onRecord` is never awaited, and an `onRecord` that throws is logged.
- **Secondary storage.** Before-snapshots read through better-auth's own `internalAdapter`, so a session kept only in `secondaryStorage` is found. An API key kept only in secondary storage, with no database fallback, is not: its delete row is dropped.
- **Retention sweeps** are at least once: an overlapping sweep only re-deletes what is already gone.
- **Cleanup failures** after `/organization/delete` are logged without failing the response; run `deleteOrganizationData` to retry.
- **Cursors:** see the boundary millisecond note above.

## Outgrowing this

**Signs it is time to move:** you need tamper evidence, you stream the log to a SIEM, or you keep years of rows at volume.

**Targets:**

- [WorkOS Audit Logs](https://workos.com/docs/audit-logs.md) is the main exit: the export's JSON Lines already use its `createEvent` names.
- [Retraced](https://github.com/retracedhq/retraced) (Apache-2.0, self-hosted) has a per-event publisher API and an embeddable viewer.
- [Pangea Secure Audit Log](https://pangea.cloud/docs/audit/overview/about) is tamper-evident. Pick it when a customer needs cryptographic immutability, which this package doesn't offer.

No vendor documents a bulk historical import, only per-event ingest, so the path maps each row to their per-event shape and replays it. The mapping uses `0.0.0.0` for a null location and `system` for a system actor.

**Steps:**

1. Configure WorkOS event schemas for each `type`. WorkOS requires it before it accepts an event.
2. Run both in parallel: forward each new row with `onRecord`, scoped to the row's org, with the row `id` as the `idempotency-key`, so step 3's replay of a row already forwarded is a no-op. Rows with no org (`user` audience) stay behind, because WorkOS events are per organization.
3. Replay `exportActivityData` from the start, oldest first, through the same function.
4. Cut over.
5. Uninstall.

```ts
// lib/forward-to-workos.ts
import type { ActivityRow } from "@byo-oss/activity"

export async function forwardToWorkos(row: ActivityRow): Promise<void> {
  if (!row.organizationId) return
  const response = await fetch("https://api.workos.com/audit_logs/events", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.WORKOS_API_KEY ?? ""}`,
      "idempotency-key": row.id,
    },
    body: JSON.stringify({
      organization_id: row.organizationId,
      event: {
        action: row.type,
        occurred_at: new Date(row.occurredAt).toISOString(),
        actor: row.actorType === "system" ? { type: "system", id: "system" } : { type: row.actorType, id: row.actorId ?? "" },
        targets: [
          { type: row.subjectType, id: row.subjectId },
          ...(row.userId && row.userId !== row.actorId && !(row.subjectType === "user" && row.subjectId === row.userId)
            ? [{ type: "user", id: row.userId }]
            : []),
        ],
        context: { location: row.ipAddress ?? "0.0.0.0", ...(row.userAgent ? { user_agent: row.userAgent } : {}) },
        metadata: { ...row.data, outcome: row.outcome, source: row.source, organization_id: row.organizationId },
        version: 1,
      },
    }),
  })
  if (!response.ok) throw new Error(`WorkOS answered ${response.status}`)
}
```

Pass `onRecord: forwardToWorkos` to `activity()` for step 2, and call `forwardToWorkos` for each row of `exportActivityData` in step 3.

## Uninstall

1. Remove `activity()` from `plugins` and `activityPlugin.record` from the bus list.
2. Drop the table:

   ```sql
   drop table "activityEvent";
   ```

   Activity adds nothing to better-auth's tables, so nothing else remains. Remove `activityStatements` from your access control and `activityClient()` from your client.

## What this is not (yet)

Not in 0.1.0:

- Tamper evidence (hash chains, signatures, write-once storage): Pangea Secure Audit Log.
- Log streams to a SIEM or warehouse: WorkOS log streams. In your app, `onRecord` can forward rows.
- A cross-org staff console, and alerting on events: a notification when a role changes.
- Recording reads (who viewed what).
- Password resets (no session) and API-key-authenticated better-auth calls as `apiKey` actors: use `recordActivity`.
- `/sign-in/username` and `/sign-in/phone-number`: use `recordActivity`.

Later, when someone needs it:

- re-emitting captured auth actions as `ByoEvent`s, so notifications can send security alerts;
- a WorkOS bridge, when a user moves out;
- per-org retention, when plans promise different retention;
- log streams, when a user asks for SIEM delivery.

## License

MIT

> Community plugin — not affiliated with the better-auth team.
