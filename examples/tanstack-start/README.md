# @byo-oss/activity × TanStack Start

TanStack Start + better-auth (SQLite via `node:sqlite`, the organization plugin) +
`@byo-oss/support` + `@byo-oss/activity` on one event bus, with an end-to-end suite that proves the
wiring: a member sees a support ticket and a newly joined member in the feed, an admin filters the
audit log by actor and downloads a CSV whose rows match, and a user sees their own failed sign-in.

Needs Node 22.13+ (for `node:sqlite` and running `.ts` scripts; 22.18+ strips types by default).

```
pnpm install
pnpm migrate     # creates example.db (better-auth, organization, support and activity tables)
pnpm seed        # organization "acme-org": an owner and a member, plus a user to invite
pnpm dev         # http://localhost:3000
```

Sign-ins (the home page lists them): owner `alice@example.dev` / `alice-password-123`, member
`maya@example.dev` / `maya-password-123`, invitee `ivan@example.dev` / `ivan-password-123`.

## The setup steps

1. **Permissions and plugin.** `src/lib/access.ts` spreads `activityStatements` into
   `createAccessControl`: members get `activity: ["read"]`, owners and admins also `audit` and
   `export`. `src/lib/auth.ts` writes `const activityPlugin = activity(...)` first, builds
   `createEventBus([activityPlugin.record])`, and lists `organization()`, `activityPlugin` and
   `support({ onEvent })` in that order.
2. **Migration.** `scripts/migrate.ts` runs better-auth's `getMigrations`, which adds the one
   `activityEvent` table.
3. **Client plugin.** `src/lib/auth-client.ts` adds `activityClient()` next to
   `organizationClient()` and `supportClient()`.
4. **Components.** `src/routes/feed.tsx` renders `ActivityFeed`, `src/routes/audit.tsx` renders
   `AuditLog` (type, actor and date filters, CSV and JSON Lines export), and `src/routes/mine.tsx`
   lists `useMyActivity`.
5. **What feeds it.** better-auth's own actions are captured without any code (the invitation, the
   accepted invitation, sign-ins). `src/routes/tickets.tsx` opens a support ticket; support emits it on
   the bus and activity records it.

Other pages: `src/routes/team.tsx` invites a member (owner) and accepts an invitation (invitee).

## What shows where

- **Feed (members):** `support.ticket.created` for a ticket shared with the organization, and
  `auth.invitation.accepted`. A private ticket (the checkbox on **Tickets**) and sign-ins are for the
  user's own history only.
- **Audit log (owner, admin):** the feed's rows plus the admin-only ones, such as
  `auth.invitation.created`, with actor email and IP address.
- **My activity (everyone):** the user's own rows. A wrong password is recorded with no actor, and the
  account's owner sees it here with its IP address.

## Packed tarball

`@byo-oss/activity` comes from `.tarballs/byo-oss-activity-0.1.0.tgz` (git-ignored), packed from the
package's checkout, so the example runs against what would be published. Pack it into `.tarballs/`
before `pnpm install`. `@byo-oss/support` and `@byo-oss/core` come from npm.

The components use shadcn CSS variables and Tailwind classes. This example doesn't set Tailwind up,
so they render unstyled. With Tailwind v4, add the `@source` line from the package README.

## End-to-end tests

`tests/activity.e2e.ts` runs on [e2e](https://www.npmjs.com/package/e2e), with no agent steps, so it
needs no model or API key:

```
npx e2e-web install chromium   # once
pnpm test:e2e
```

The runner starts the app on a free port against a fresh `e2e.db` (migrated and seeded by
`e2e:serve`). It checks:

- the owner invites Ivan and Ivan accepts;
- Maya's wrong password, then her ticket: the feed shows the ticket and Ivan's accepted invitation,
  and none of the sign-in rows;
- Maya's **My activity** lists her failed sign-in;
- the owner's audit log, exported unfiltered as CSV, holds the invitation, its acceptance and the
  ticket, and filtered by the owner's id holds exactly the owner's row.

e2e needs Node 22.22.3+ or 24.8+.
