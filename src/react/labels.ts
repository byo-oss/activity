/** What a sentence function gets: one row, with its actor already turned into a name. */
export type ActivitySentenceInput = {
  type: string;
  /** `actor.name`, or the "System" / "Deleted user" label. */
  actor: string;
  outcome: string;
  subjectType: string;
  subjectId: string;
  data: Record<string, unknown>;
};

/** Every string `ActivityFeed` and `AuditLog` render, with English defaults. */
export type ActivityLabels = {
  /** One sentence per known type, keyed by type. `labels.sentences` is merged key by key over the defaults. */
  sentences: Record<string, (input: ActivitySentenceInput) => string>;
  /** The sentence for a type with no entry in `sentences`. */
  unknownType: (input: ActivitySentenceInput) => string;
  /** Wraps a sentence whose row did not succeed (`outcome` is not "ok"). */
  failed: (sentence: string, outcome: string) => string;

  /** The actor of a system row. */
  system: string;
  /** A user id whose account no longer exists. */
  deletedUser: string;
  /** An API key actor. */
  apiKey: string;
  /** A user row with no actor id at all. */
  unknownActor: string;

  /** Text of the polite live region once rows are loaded. */
  count: (input: { count: number; hasMore: boolean }) => string;
  /** Text of the live region while the first page loads. */
  loading: string;
  /** Shown instead of the list when there is nothing to show. */
  empty: string;
  /** Shown when a request failed. */
  error: string;
  /** Shown when the server answered 403. */
  forbidden: string;
  /** The "load more" button. */
  loadMore: string;
  /** The "load more" button while the next page loads. */
  loadingMore: string;
  /** The text of a subject link (`onNavigate`). */
  subject: (input: { subjectType: string; subjectId: string }) => string;
  /** A timestamp. */
  formatDate: (date: Date) => string;

  /** `aria-label` of the feed list. */
  feedLabel: string;
  /** `aria-label` of the audit table. */
  tableLabel: string;
  /** Column headers of the audit table. */
  columns: {
    date: string;
    actor: string;
    type: string;
    subject: string;
    outcome: string;
    ipAddress: string;
  };

  /** `aria-label` of the filter form. */
  filtersLabel: string;
  typeFilter: string;
  allTypes: string;
  actorFilter: string;
  fromFilter: string;
  toFilter: string;
  applyFilters: string;
  clearFilters: string;

  exportCsv: string;
  exportJsonl: string;
  /** Both export buttons while the file is being fetched. */
  exporting: string;
  exportFailed: string;
  /** Shown when `from` and `to` are not both set, reversed, or more than 366 days apart. */
  exportRangeHint: string;
};

const text = (value: unknown, fallback = "") =>
  typeof value === "string" && value ? value : fallback;

const SUPPORT_TICKET = (verb: string) => (i: ActivitySentenceInput) =>
  `${verb} ticket ${i.subjectId}`;

/** The English defaults. */
export const defaultActivityLabels: ActivityLabels = {
  sentences: {
    "auth.user.signed_in": (i) => {
      const method = text(i.data.method);
      return method
        ? `${i.actor} signed in (${method.replace(/_/g, " ")})`
        : `${i.actor} signed in`;
    },
    "auth.user.sign_in_failed": (i) =>
      `A sign-in attempt for ${i.actor} failed`,
    "auth.user.signed_out": (i) => `${i.actor} signed out`,
    "auth.user.password_changed": (i) => `${i.actor} changed their password`,
    "auth.user.password_reset": (i) => `${i.actor} reset their password`,
    "auth.user.email_change_requested": (i) =>
      `${i.actor} asked to change their email`,
    "auth.user.sign_up_started": (i) => `${i.actor} started signing up`,
    "auth.two_factor.enabled": (i) =>
      `${i.actor} turned on two-factor authentication`,
    "auth.two_factor.disabled": (i) =>
      `${i.actor} turned off two-factor authentication`,
    "auth.passkey.added": (i) => `${i.actor} added a passkey`,
    "auth.passkey.removed": (i) => `${i.actor} removed a passkey`,
    "auth.session.revoked": (i) => {
      const scope = i.data.scope;
      if (scope === "all") return `${i.actor} signed out of every session`;
      if (scope === "others") return `${i.actor} signed out of other sessions`;
      return `${i.actor} signed out of a session`;
    },
    "auth.account.linked": (i) => {
      const provider = text(i.data.provider);
      return provider
        ? `${i.actor} linked a ${provider} account`
        : `${i.actor} linked an account`;
    },
    "auth.account.unlinked": (i) => {
      const provider = text(i.data.provider);
      return provider
        ? `${i.actor} unlinked a ${provider} account`
        : `${i.actor} unlinked an account`;
    },
    "auth.organization.created": (i) => `${i.actor} created the organization`,
    "auth.organization.updated": (i) => `${i.actor} updated the organization`,
    "auth.organization.deleted": (i) => `${i.actor} deleted the organization`,
    "auth.member.added": (i) => {
      const role = text(i.data.role);
      return role
        ? `${i.actor} added a member as ${role}`
        : `${i.actor} added a member`;
    },
    "auth.member.removed": (i) => `${i.actor} removed a member`,
    "auth.member.role_changed": (i) => {
      const from = text(i.data.from);
      const to = text(i.data.to);
      return from && to
        ? `${i.actor} changed a member's role from ${from} to ${to}`
        : `${i.actor} changed a member's role`;
    },
    "auth.member.left": (i) => `${i.actor} left the organization`,
    "auth.invitation.created": (i) => {
      const role = text(i.data.role);
      return role
        ? `${i.actor} invited someone as ${role}`
        : `${i.actor} invited someone`;
    },
    "auth.invitation.accepted": (i) => `${i.actor} accepted an invitation`,
    "auth.invitation.rejected": (i) => `${i.actor} declined an invitation`,
    "auth.invitation.canceled": (i) => `${i.actor} canceled an invitation`,
    "auth.api_key.created": (i) => `${i.actor} created an API key`,
    "auth.api_key.deleted": (i) => `${i.actor} deleted an API key`,
    "auth.sso_provider.registered": (i) =>
      `${i.actor} registered a single sign-on provider`,
    "auth.impersonation.started": (i) =>
      `${i.actor} started impersonating a user`,
    "auth.impersonation.stopped": (i) =>
      `${i.actor} stopped impersonating a user`,
    "entitlements.usage.limit_reached": (i) => {
      const key = text(i.data.limitKey ?? i.data.key);
      return key ? `The ${key} limit was reached` : "A usage limit was reached";
    },
    "support.ticket.created": SUPPORT_TICKET("Created"),
    "support.ticket.status_changed": SUPPORT_TICKET("Changed the status of"),
    "support.ticket.assigned": SUPPORT_TICKET("Assigned"),
    "support.ticket.merged": SUPPORT_TICKET("Merged"),
    "support.customer.replied": (i) => `The customer replied to ${i.subjectId}`,
    "support.agent.replied": (i) => `${i.actor} replied to ${i.subjectId}`,
  },
  unknownType: (i) => `${i.type} by ${i.actor}`,
  failed: (sentence, outcome) => `${sentence} (failed: ${outcome})`,

  system: "System",
  deletedUser: "Deleted user",
  apiKey: "API key",
  unknownActor: "Unknown",

  count: ({ count, hasMore }) =>
    `${count}${hasMore ? "+" : ""} ${count === 1 && !hasMore ? "event" : "events"}`,
  loading: "Loading activity",
  empty: "No activity yet",
  error: "Could not load activity",
  forbidden: "You do not have access to this activity",
  loadMore: "Load more",
  loadingMore: "Loading",
  subject: ({ subjectType, subjectId }) => `${subjectType} ${subjectId}`,
  formatDate: (date) =>
    date.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }),

  feedLabel: "Activity",
  tableLabel: "Audit log",
  columns: {
    date: "Date",
    actor: "Actor",
    type: "Event",
    subject: "Subject",
    outcome: "Outcome",
    ipAddress: "IP address",
  },

  filtersLabel: "Audit log filters",
  typeFilter: "Event type",
  allTypes: "All types",
  actorFilter: "Actor ID",
  fromFilter: "From (UTC)",
  toFilter: "To (UTC)",
  applyFilters: "Apply filters",
  clearFilters: "Clear",

  exportCsv: "Export CSV",
  exportJsonl: "Export JSON Lines",
  exporting: "Exporting",
  exportFailed: "Could not export the audit log",
  exportRangeHint:
    "Set both dates, at most 366 days apart, to export the audit log",
};

/** The caller's overrides: `sentences` and `columns` merge key by key, the rest replace. */
export type ActivityLabelOverrides = Partial<
  Omit<ActivityLabels, "sentences" | "columns">
> & {
  sentences?: Partial<ActivityLabels["sentences"]>;
  columns?: Partial<ActivityLabels["columns"]>;
};

/** Merges overrides over the defaults. Internal to the components. */
export function resolveLabels(
  overrides: ActivityLabelOverrides | undefined,
): ActivityLabels {
  return {
    ...defaultActivityLabels,
    ...overrides,
    sentences: {
      ...defaultActivityLabels.sentences,
      ...overrides?.sentences,
    } as ActivityLabels["sentences"],
    columns: { ...defaultActivityLabels.columns, ...overrides?.columns },
  };
}

type ActorFields = {
  actorType: "user" | "apiKey" | "system";
  actorId: string | null;
  actor: { name: string } | null;
};

/**
 * The name a row's actor is shown under: `actor.name`, else "Deleted user" for
 * an id with no account behind it, "System" for system rows. Internal.
 */
export function actorNameOf(row: ActorFields, labels: ActivityLabels): string {
  if (row.actor) return row.actor.name;
  if (row.actorType === "system") return labels.system;
  if (row.actorType === "apiKey") return labels.apiKey;
  return row.actorId ? labels.deletedUser : labels.unknownActor;
}

/** The sentence for a row. Internal. */
export function sentenceOf(
  row: ActorFields & {
    type: string;
    outcome?: string;
    subjectType: string;
    subjectId: string;
    data: Record<string, unknown>;
  },
  labels: ActivityLabels,
): string {
  const outcome = row.outcome ?? "ok";
  const input: ActivitySentenceInput = {
    type: row.type,
    actor: actorNameOf(row, labels),
    outcome,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    data: row.data ?? {},
  };
  const sentence = (labels.sentences[row.type] ?? labels.unknownType)(input);
  return outcome === "ok" || row.type === "auth.user.sign_in_failed"
    ? sentence
    : labels.failed(sentence, outcome);
}

/** Joins class names, skipping the empty ones. Internal. */
export const join = (...classes: (string | undefined | false)[]) =>
  classes.filter(Boolean).join(" ");

/** The message for a failed request. Internal. */
export function errorTextOf(error: Error, labels: ActivityLabels): string {
  return (error as Error & { status?: number }).status === 403
    ? labels.forbidden
    : labels.error;
}

/** A timestamp from the wire (a JSON string, though typed as a Date). Internal. */
export const asDate = (value: Date | string) => new Date(value);
