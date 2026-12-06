import type { HookEndpointContext } from "@better-auth/core";
import { instanceOf } from "../instance";
import type { AuthActivityType } from "../types";
import {
  actorOf,
  captureDraft,
  outcomeOf,
  type SessionLike,
  sessionFromCookie,
  userIdOf,
} from "./hooks";
import type { CaptureDraft, CaptureRule, Snapshot } from "./types";

// Every captured admin path, checked against better-auth 1.7.16 and its
// api-key, sso and admin plugins.

/** Provider ids are stored only in this shape (ids, never free text). */
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Roles are names; several are stored comma-joined (`admin,member`). */
const SAFE_ROLE = /^[A-Za-z0-9_.:,-]{1,128}$/;

const id = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const safeId = (value: unknown): string | undefined =>
  typeof value === "string" && SAFE_ID.test(value) ? value : undefined;

const safeRole = (value: unknown): string | undefined =>
  typeof value === "string" && SAFE_ROLE.test(value) ? value : undefined;

const onPath =
  (...paths: string[]) =>
  (ctx: HookEndpointContext) =>
    paths.includes(ctx.path ?? "");

const field = (source: unknown, key: string): unknown =>
  source && typeof source === "object"
    ? (source as Record<string, unknown>)[key]
    : undefined;

/** Only keys whose value is set. */
function pick(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
}

/** The current session as the endpoint left it (its session middleware sets it). */
const sessionOf = (ctx: HookEndpointContext): SessionLike =>
  ctx.context.session as SessionLike;

// ---------------------------------------------------------------------------
// The caller of an organization endpoint
// ---------------------------------------------------------------------------

/**
 * The caller's session, read before the handler. The organization plugin
 * runs its endpoints on a copy of `ctx.context` (better-auth
 * `utils/shim.mjs`), so the session they load never reaches the after hook.
 * The active org is kept for a refused call that names no org.
 */
async function callerSnapshot(ctx: HookEndpointContext): Promise<Snapshot> {
  const session = await sessionFromCookie(ctx);
  const userId = userIdOf(session);
  if (!userId) return {};
  return {
    userId,
    impersonatedBy: session?.session?.impersonatedBy ?? null,
    activeOrganizationId: session?.session?.activeOrganizationId ?? null,
  };
}

/** The session a `callerSnapshot` names, in `actorOf`'s shape. */
function callerOf(snapshot: Snapshot | null): SessionLike {
  const userId = id(field(snapshot, "userId"));
  if (!userId) return null;
  return {
    user: { id: userId },
    session: { impersonatedBy: field(snapshot, "impersonatedBy") },
  };
}

// ---------------------------------------------------------------------------
// One admin row
// ---------------------------------------------------------------------------

/** What a successful call says, picked from `returned` or a snapshot. */
type Success = {
  userId?: unknown;
  organizationId?: unknown;
  subjectId?: unknown;
  data?: Record<string, unknown>;
  resolve?: CaptureDraft["resolve"];
};

/**
 * An admin row:
 * - success: the user, org, subject and data `success` picks from the
 *   answer;
 * - refused: no data and no subject id. The org named by the input
 *   (`orgCandidate`) is kept by the deferred write only if the actor is a
 *   member of it; with none, `userId` is the actor (your own refused
 *   attempt is in your own history). A refused call with no known caller
 *   names nobody: no row.
 */
function adminRow(
  ctx: HookEndpointContext,
  type: AuthActivityType,
  caller: SessionLike,
  facts: { success: () => Success | null; orgCandidate?: unknown },
): CaptureDraft | null {
  const { ok, outcome } = outcomeOf(ctx);
  const actor = actorOf(caller);
  if (ok) {
    const success = facts.success();
    if (!success) return null;
    return captureDraft({
      type,
      outcome,
      actor,
      userId: id(success.userId) ?? null,
      organizationId: id(success.organizationId) ?? null,
      subjectId: id(success.subjectId) ?? null,
      data: pick(success.data ?? {}),
      resolve: success.resolve,
    });
  }
  if (!actor.actorId) return null;
  const orgCandidate = id(facts.orgCandidate);
  return captureDraft({
    type,
    outcome,
    actor,
    userId: orgCandidate ? null : actor.actorId,
    subjectId: null,
    ...(orgCandidate ? { resolve: { orgCandidate } } : {}),
  });
}

/** The org a refused call names: the body's, else the caller's active org. */
const namedOrg = (ctx: HookEndpointContext, snapshot: Snapshot | null) =>
  id(field(ctx.body, "organizationId")) ??
  id(field(snapshot, "activeOrganizationId"));

// ---------------------------------------------------------------------------
// Organizations
// ---------------------------------------------------------------------------

const organizationCreated: CaptureRule = {
  types: ["auth.organization.created"],
  matcher: onPath("/organization/create"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.organization.created", callerOf(snapshot), {
      success: () => {
        const org = field(ctx.context.returned, "id");
        return { organizationId: org, subjectId: org };
      },
    }),
};

const organizationUpdated: CaptureRule = {
  types: ["auth.organization.updated"],
  matcher: onPath("/organization/update"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.organization.updated", callerOf(snapshot), {
      success: () => {
        const org = field(ctx.context.returned, "id");
        return { organizationId: org, subjectId: org };
      },
      orgCandidate: namedOrg(ctx, snapshot),
    }),
};

/**
 * With `organizationCleanup` on (the default), a successful delete removes
 * the org's rows, so it isn't captured: only refused attempts are.
 * With cleanup off, a success is recorded too.
 */
const organizationDeleted: CaptureRule = {
  types: ["auth.organization.deleted"],
  matcher: onPath("/organization/delete"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.organization.deleted", callerOf(snapshot), {
      success: () => {
        if (cleanupOn(ctx)) return null;
        const org = field(ctx.context.returned, "id");
        return { organizationId: org, subjectId: org };
      },
      orgCandidate: id(field(ctx.body, "organizationId")),
    }),
};

/** Whether this auth's activity plugin cleans up after an org delete. */
const cleanupOn = (ctx: HookEndpointContext): boolean =>
  instanceOf(ctx.context.options.plugins ?? []).options.organizationCleanup;

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

/** A member row from a returned member: whom it is about, the org, its id and role. */
function memberFacts(member: unknown): Success {
  const memberId = field(member, "id");
  return {
    userId: field(member, "userId"),
    organizationId: field(member, "organizationId"),
    subjectId: memberId,
    data: { memberId: id(memberId), role: safeRole(field(member, "role")) },
  };
}

const memberRemoved: CaptureRule = {
  types: ["auth.member.removed"],
  matcher: onPath("/organization/remove-member"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.member.removed", callerOf(snapshot), {
      success: () => memberFacts(field(ctx.context.returned, "member")),
      orgCandidate: namedOrg(ctx, snapshot),
    }),
};

/** The previous role is gone after the handler, so a `before` snapshot reads it. */
const memberRoleChanged: CaptureRule = {
  types: ["auth.member.role_changed"],
  matcher: onPath("/organization/update-member-role"),
  async before(ctx) {
    const caller = await callerSnapshot(ctx);
    const memberId = id(field(ctx.body, "memberId"));
    if (!memberId) return caller;
    const member = await ctx.context.adapter.findOne<{ role?: unknown }>({
      model: "member",
      where: [{ field: "id", value: memberId }],
    });
    return member ? { ...caller, role: member.role ?? null } : caller;
  },
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.member.role_changed", callerOf(snapshot), {
      success: () => {
        const member = ctx.context.returned;
        const memberId = field(member, "id");
        return {
          userId: field(member, "userId"),
          organizationId: field(member, "organizationId"),
          subjectId: memberId,
          data: {
            memberId: id(memberId),
            from: safeRole(field(snapshot, "role")),
            to: safeRole(field(member, "role")),
          },
        };
      },
      orgCandidate: namedOrg(ctx, snapshot),
    }),
};

const memberLeft: CaptureRule = {
  types: ["auth.member.left"],
  matcher: onPath("/organization/leave"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.member.left", callerOf(snapshot), {
      success: () => memberFacts(ctx.context.returned),
      orgCandidate: id(field(ctx.body, "organizationId")),
    }),
};

// ---------------------------------------------------------------------------
// Invitations (the invitee's email is never read)
// ---------------------------------------------------------------------------

function invitationFacts(invitation: unknown): Success {
  const invitationId = field(invitation, "id");
  return {
    organizationId: field(invitation, "organizationId"),
    subjectId: invitationId,
    data: {
      invitationId: id(invitationId),
      role: safeRole(field(invitation, "role")),
    },
  };
}

const invitationCreated: CaptureRule = {
  types: ["auth.invitation.created"],
  matcher: onPath("/organization/invite-member"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.invitation.created", callerOf(snapshot), {
      success: () => invitationFacts(ctx.context.returned),
      orgCandidate: namedOrg(ctx, snapshot),
    }),
};

/** `.accepted` is about the accepting user (the session); the org's members may see it. */
const invitationAccepted: CaptureRule = {
  types: ["auth.invitation.accepted"],
  matcher: onPath("/organization/accept-invitation"),
  before: callerSnapshot,
  after: (ctx, snapshot) => {
    const caller = callerOf(snapshot);
    return adminRow(ctx, "auth.invitation.accepted", caller, {
      success: () => ({
        ...invitationFacts(field(ctx.context.returned, "invitation")),
        userId: userIdOf(caller),
      }),
    });
  },
};

const invitationRejected: CaptureRule = {
  types: ["auth.invitation.rejected"],
  matcher: onPath("/organization/reject-invitation"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.invitation.rejected", callerOf(snapshot), {
      success: () => invitationFacts(field(ctx.context.returned, "invitation")),
    }),
};

const invitationCanceled: CaptureRule = {
  types: ["auth.invitation.canceled"],
  matcher: onPath("/organization/cancel-invitation"),
  before: callerSnapshot,
  after: (ctx, snapshot) =>
    adminRow(ctx, "auth.invitation.canceled", callerOf(snapshot), {
      success: () => invitationFacts(ctx.context.returned),
    }),
};

// ---------------------------------------------------------------------------
// API keys: the owner is the key's `referenceId`, carried as `userId`.
// The deferred write makes it the org when an org with that id exists (the
// plugin doesn't expose its configs' `references`). The key secret in the
// create answer is never read.
// ---------------------------------------------------------------------------

/** The key's owner and config, for the deferred write's `apiKeyConfigId` branch. */
function apiKeyOwner(referenceId: unknown, configId: unknown): Success {
  return {
    userId: referenceId,
    resolve: { apiKeyConfigId: id(configId) ?? "default" },
  };
}

const apiKeyCreated: CaptureRule = {
  types: ["auth.api_key.created"],
  matcher: onPath("/api-key/create"),
  after(ctx) {
    const returned = ctx.context.returned;
    const keyId = field(returned, "id");
    return adminRow(ctx, "auth.api_key.created", sessionOf(ctx), {
      success: () => ({
        ...apiKeyOwner(
          field(returned, "referenceId"),
          field(returned, "configId"),
        ),
        subjectId: keyId,
        data: { apiKeyId: id(keyId) },
      }),
      orgCandidate: id(field(ctx.body, "organizationId")),
    });
  },
};

/**
 * `returned` is only `{ success: true }`, so a `before` snapshot reads the
 * key's owner. A key kept only in secondary storage isn't found: its row
 * is dropped.
 */
const apiKeyDeleted: CaptureRule = {
  types: ["auth.api_key.deleted"],
  matcher: onPath("/api-key/delete"),
  async before(ctx) {
    const keyId = id(field(ctx.body, "keyId"));
    if (!keyId) return {};
    const key = await ctx.context.adapter.findOne<{
      referenceId?: unknown;
      configId?: unknown;
    }>({ model: "apikey", where: [{ field: "id", value: keyId }] });
    if (!key) return {};
    return {
      referenceId: key.referenceId ?? null,
      configId: key.configId ?? null,
    };
  },
  after(ctx, snapshot) {
    const keyId = id(field(ctx.body, "keyId"));
    const referenceId = id(field(snapshot, "referenceId"));
    return adminRow(ctx, "auth.api_key.deleted", sessionOf(ctx), {
      success: () =>
        referenceId
          ? {
              ...apiKeyOwner(referenceId, field(snapshot, "configId")),
              subjectId: keyId,
              data: { apiKeyId: keyId },
            }
          : null,
      orgCandidate: referenceId,
    });
  },
};

// ---------------------------------------------------------------------------
// SSO providers and impersonation
// ---------------------------------------------------------------------------

/** About the session's user, whose provider it is; in its org when it has one. */
const ssoProviderRegistered: CaptureRule = {
  types: ["auth.sso_provider.registered"],
  matcher: onPath("/sso/register"),
  after(ctx) {
    const session = sessionOf(ctx);
    const returned = ctx.context.returned;
    const providerId = safeId(field(returned, "providerId"));
    return adminRow(ctx, "auth.sso_provider.registered", session, {
      success: () => ({
        userId: userIdOf(session),
        organizationId: field(returned, "organizationId"),
        subjectId: providerId,
        data: { providerId },
      }),
      orgCandidate: id(field(ctx.body, "organizationId")),
    });
  },
};

/**
 * The admin's session acts; the row is about the impersonated user, who
 * sees it in their own history.
 */
const impersonationStarted: CaptureRule = {
  types: ["auth.impersonation.started"],
  matcher: onPath("/admin/impersonate-user"),
  after(ctx) {
    const target = field(field(ctx.context.returned, "user"), "id");
    return adminRow(ctx, "auth.impersonation.started", sessionOf(ctx), {
      success: () => ({ userId: target, subjectId: target }),
    });
  },
};

/** The impersonation session is deleted by the handler, so a `before` snapshot names it. */
const impersonationStopped: CaptureRule = {
  types: ["auth.impersonation.stopped"],
  matcher: onPath("/admin/stop-impersonating"),
  async before(ctx) {
    const session = await sessionFromCookie(ctx);
    const userId = userIdOf(session);
    if (!userId) return {};
    return { userId, impersonatedBy: session?.session?.impersonatedBy ?? null };
  },
  after(ctx, snapshot) {
    const caller = callerOf(snapshot);
    const target = userIdOf(caller);
    return adminRow(ctx, "auth.impersonation.stopped", caller, {
      success: () => ({ userId: target, subjectId: target }),
    });
  },
};

/** Every captured admin path. */
export const orgRules: CaptureRule[] = [
  organizationCreated,
  organizationUpdated,
  organizationDeleted,
  memberRemoved,
  memberRoleChanged,
  memberLeft,
  invitationCreated,
  invitationAccepted,
  invitationRejected,
  invitationCanceled,
  apiKeyCreated,
  apiKeyDeleted,
  ssoProviderRegistered,
  impersonationStarted,
  impersonationStopped,
];
