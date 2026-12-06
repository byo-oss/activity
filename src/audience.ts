import {
  type ActivityDraft,
  AUTH_ACTIVITY_TYPES,
  AUTH_APP_ACTIVITY_TYPES,
  type Audience,
  type Classify,
  ORG_SAFE_TYPES,
  PERSONAL_AUTH_TYPES,
} from "./types";

/** The admin `auth.*` types: every known `auth.*` type that isn't personal. */
const ADMIN_AUTH_TYPES: ReadonlySet<string> = new Set(
  [...AUTH_ACTIVITY_TYPES, ...AUTH_APP_ACTIVITY_TYPES].filter(
    (type) => !PERSONAL_AUTH_TYPES.has(type),
  ),
);

/** Private support types whose `userId` is the requester (rule 4). */
const PRIVATE_REQUESTER_SUPPORT_TYPES: ReadonlySet<string> = new Set([
  "support.ticket.created",
  "support.ticket.status_changed",
  "support.ticket.merged",
  "support.customer.replied",
  "support.agent.replied",
]);

type Decision = { audience: Audience } | { drop: true } | { invalid: true };

const DROP = { drop: true } as const;

/** The audience rules, first match wins, before the invariant. `null` drops. */
function byRule(draft: ActivityDraft, classify?: Classify): Audience | null {
  const { type, data } = draft;

  // 1. the app's classify, when it answers
  const classified = classify?.(draft);
  if (classified !== undefined) return classified;

  // 2. staff-internal support notes
  if (
    type === "support.note.added" ||
    (type === "support.agent.mentioned" && data?.kind === "note")
  ) {
    return null;
  }

  // 3. notifications: per recipient, no content, high volume
  if (type.startsWith("notifications.")) return null;

  // a support row is private unless it says `visibility: "organization"`, so
  // a missing or unknown value never reaches the org feed
  if (type.startsWith("support.") && data?.visibility !== "organization") {
    // 4. the requester's own private ticket
    if (PRIVATE_REQUESTER_SUPPORT_TYPES.has(type)) return "user";
    // 5. other private support rows name an agent
    return null;
  }

  // 6. an app row's explicit audience (only app rows may set one)
  if (draft.source === "app" && draft.audience !== undefined) {
    return draft.audience;
  }

  // 7. personal auth types, whatever the org
  if (PERSONAL_AUTH_TYPES.has(type)) return "user";

  if (ADMIN_AUTH_TYPES.has(type) && !draft.organizationId) {
    // 8. succeeded with no org: userId is the person it acts on
    if (draft.outcome === "ok") return "user";
    // 9. refused, org stripped: userId is the actor (set by the capture write)
    return "user";
  }

  // 10. known org-safe types; the auth ones only when they succeeded
  if (
    ORG_SAFE_TYPES.has(type) &&
    (!type.startsWith("auth.") || draft.outcome === "ok")
  ) {
    return "organization";
  }

  // 11. no org, about a user
  if (!draft.organizationId && draft.userId) return "user";

  // 12. everything else
  return "admin";
}

/**
 * The audience rules 1-12 and the invariant. `invalid` only for `source: "app"`.
 * Rule 9's `userId` (the actor) is set by the capture write before this runs.
 *
 * Invariant: a `user` audience needs a `userId`, and `organization` or
 * `admin` needs an `organizationId`. A bus or captured row that fails it is
 * dropped; an app row is `invalid`.
 */
export function audienceFor(
  draft: ActivityDraft,
  classify?: Classify,
): Decision {
  const audience = byRule(draft, classify);
  if (audience === null) return DROP;
  const scoped =
    audience === "user" ? Boolean(draft.userId) : Boolean(draft.organizationId);
  if (scoped) return { audience };
  return draft.source === "app" ? { invalid: true } : DROP;
}
