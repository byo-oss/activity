/**
 * The contract types of the activity package. Nothing here imports another
 * module of the package at runtime, so every node builds against it.
 */

/** Who may read a row. `user` rows are only the person's own. */
export type Audience = "organization" | "admin" | "user";

/** How a row got in: the event bus, better-auth capture, or `recordActivity`. */
export type ActivitySource = "bus" | "capture" | "app";

/** `apiKey` comes only from `recordActivity`. */
export type ActorType = "user" | "apiKey" | "system";

/** One `activityEvent` row, as the adapter returns it. */
export interface ActivityRow {
  id: string;
  /** `<package>.<noun>.<past-tense verb>`. */
  type: string;
  source: ActivitySource;
  occurredAt: Date;
  recordedAt: Date;
  organizationId: string | null;
  audience: Audience;
  actorType: ActorType;
  /** Null for `system`. A plain string, no foreign key. */
  actorId: string | null;
  /** Whom the row is about. A plain string, no foreign key. */
  userId: string | null;
  subjectType: string;
  subjectId: string;
  /** Ids and enums only. `Date` values are ISO strings; over 8 KB it is `{ truncated: true }`. */
  data: Record<string, unknown>;
  /** `ok`, or an error code. */
  outcome: string;
  ipAddress: string | null;
  /** At most 512 characters. */
  userAgent: string | null;
}

/** What a writer hands over: no id, no `recordedAt`, and the audience only on app rows. */
export type ActivityDraft = Omit<
  ActivityRow,
  "id" | "recordedAt" | "audience"
> & {
  audience?: Audience;
};

/** Every captured type that capture records (what the capture hooks write, and what `recordActivity` accepts). */
export const AUTH_ACTIVITY_TYPES = [
  "auth.user.signed_in",
  "auth.user.sign_in_failed",
  "auth.user.signed_out",
  "auth.user.password_changed",
  "auth.user.email_change_requested",
  "auth.two_factor.enabled",
  "auth.two_factor.disabled",
  "auth.passkey.added",
  "auth.passkey.removed",
  "auth.session.revoked",
  "auth.account.linked",
  "auth.account.unlinked",
  "auth.organization.created",
  "auth.organization.updated",
  "auth.organization.deleted",
  "auth.member.removed",
  "auth.member.role_changed",
  "auth.member.left",
  "auth.invitation.created",
  "auth.invitation.accepted",
  "auth.invitation.rejected",
  "auth.invitation.canceled",
  "auth.api_key.created",
  "auth.api_key.deleted",
  "auth.sso_provider.registered",
  "auth.impersonation.started",
  "auth.impersonation.stopped",
] as const;

/** `auth.*` types capture can't see; apps record them through `recordActivity`. */
export const AUTH_APP_ACTIVITY_TYPES = [
  "auth.user.password_reset",
  "auth.user.sign_up_started",
  "auth.member.added",
] as const;

export type AuthActivityType =
  | (typeof AUTH_ACTIVITY_TYPES)[number]
  | (typeof AUTH_APP_ACTIVITY_TYPES)[number];

/**
 * The personal `auth.*` types, captured or app-only: rows only the person
 * themselves sees. Their audience is `user`.
 */
export const PERSONAL_AUTH_TYPES: ReadonlySet<string> =
  new Set<AuthActivityType>([
    "auth.user.signed_in",
    "auth.user.sign_in_failed",
    "auth.user.signed_out",
    "auth.user.password_changed",
    "auth.user.email_change_requested",
    "auth.user.password_reset",
    "auth.user.sign_up_started",
    "auth.two_factor.enabled",
    "auth.two_factor.disabled",
    "auth.passkey.added",
    "auth.passkey.removed",
    "auth.session.revoked",
    "auth.account.linked",
    "auth.account.unlinked",
  ]);

/**
 * Known org-safe types: audience `organization`. The two
 * `auth.*` ones count only with `outcome: "ok"`; `audienceFor` checks that.
 * `support.agent.mentioned` is not here: it carries an agent's id.
 */
export const ORG_SAFE_TYPES: ReadonlySet<string> = new Set([
  "auth.invitation.accepted",
  "auth.member.added",
  "entitlements.usage.limit_reached",
  "support.ticket.created",
  "support.ticket.status_changed",
  "support.ticket.assigned",
  "support.ticket.merged",
  "support.customer.replied",
  "support.agent.replied",
]);

/**
 * What a write returns, and never throws instead. `failed` is a caught
 * adapter error, already logged.
 */
export type WriteResult =
  | { id: string }
  | { id: null; reason: "dropped" }
  | { id: null; reason: "invalid"; code: "ACTIVITY_AUDIENCE_INVALID" }
  | { id: null; reason: "failed" };

/** The app's `classify` option: a value other than `undefined` wins. */
export type Classify = (draft: ActivityDraft) => Audience | null | undefined;

// ---------------------------------------------------------------------------
// Wire shapes of the read endpoints. They are here so the hooks and components build against one shape.
// ---------------------------------------------------------------------------

/** A page of a list endpoint: newest first, `nextCursor` null on the last page. */
export type ActivityPage<T> = { items: T[]; nextCursor: string | null };

/** An actor as the feed shows them. Null for system rows and for deleted users. */
export type ActivityActor = { name: string; image: string | null };

/** `listActivity`'s item (audience `organization`). */
export type ActivityItem = {
  id: string;
  type: string;
  occurredAt: Date;
  actorType: ActorType;
  actorId: string | null;
  actor: ActivityActor | null;
  userId: string | null;
  subjectType: string;
  subjectId: string;
  data: Record<string, unknown>;
};

/** `listAuditLog`'s and `queryActivity`'s item: the feed fields plus the audit ones. */
export type AuditItem = Omit<ActivityItem, "actor"> & {
  actor: (ActivityActor & { email: string | null }) | null;
  source: ActivitySource;
  outcome: string;
  ipAddress: string | null;
  userAgent: string | null;
  audience: Audience;
};

/** `listMyActivity`'s item. `ipAddress` and `userAgent` only when the caller (or nobody) is the actor. */
export type MyActivityItem = {
  id: string;
  type: string;
  occurredAt: Date;
  outcome: string;
  actorType: ActorType;
  actorId: string | null;
  data: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
};
