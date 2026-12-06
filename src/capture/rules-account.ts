import type { HookEndpointContext } from "@better-auth/core";
import type { AuthActivityType } from "../types";
import {
  actorOf,
  captureDraft,
  locationOf,
  outcomeOf,
  type SessionLike,
  sessionFromCookie,
  userIdOf,
} from "./hooks";
import type { CaptureDraft, CaptureRule, Snapshot } from "./types";

// Every captured personal path, checked against better-auth 1.7.16 and its
// passkey and sso plugins.

/** Provider and route ids are stored only in this shape (ids, never free text). */
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

const safeId = (value: unknown): string | undefined =>
  typeof value === "string" && SAFE_ID.test(value) ? value : undefined;

const onPath =
  (...paths: string[]) =>
  (ctx: HookEndpointContext) =>
    paths.includes(ctx.path ?? "");

const field = (source: unknown, key: string): unknown =>
  source && typeof source === "object"
    ? (source as Record<string, unknown>)[key]
    : undefined;

/** The current session as the endpoint left it (its session middleware sets it). */
const sessionOf = (ctx: HookEndpointContext): SessionLike =>
  ctx.context.session as SessionLike;

/** Only keys whose value is set. */
function pick(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
}

// ---------------------------------------------------------------------------
// Sign-ins
// ---------------------------------------------------------------------------

/**
 * A sign-in path. A new session (`ctx.context.newSession`, set by
 * `setSessionCookie`) is a sign-in, checked first: on success the redirect
 * flows send the browser to the caller's own `callbackURL`, which may carry
 * any `error=`, so the response can't decide it. Two-factor clears the new
 * session on the pending password step.
 *
 * With no new session, a successful answer (a redirect that only starts a
 * flow) records nothing, and a failure records `sign_in_failed` with the
 * code from `outcomeOf`. Only `/sign-in/email` can name the person, through
 * a deferred lookup of the body email.
 */
function signIn(
  ctx: HookEndpointContext,
  data: Record<string, unknown>,
  options: { emailLookup?: boolean } = {},
): CaptureDraft | null {
  const newSession = ctx.context.newSession as SessionLike;
  const userId = userIdOf(newSession);
  if (userId) {
    return captureDraft({
      type: "auth.user.signed_in",
      outcome: "ok",
      actor: actorOf(newSession),
      userId,
      subjectId: userId,
      data: pick(data),
    });
  }
  const { ok, outcome } = outcomeOf(ctx);
  if (ok) return null;
  const email = field(ctx.body, "email");
  return captureDraft({
    type: "auth.user.sign_in_failed",
    outcome,
    actor: actorOf(sessionOf(ctx)),
    userId: null,
    subjectId: null,
    data: pick(data),
    ...(options.emailLookup && typeof email === "string" && email
      ? { resolve: { userIdFromEmail: email } }
      : {}),
  });
}

const SIGN_IN_TYPES = [
  "auth.user.signed_in",
  "auth.user.sign_in_failed",
] as const satisfies readonly AuthActivityType[];

const signInEmail: CaptureRule = {
  types: SIGN_IN_TYPES,
  matcher: onPath("/sign-in/email"),
  after: (ctx) => signIn(ctx, { method: "email" }, { emailLookup: true }),
};

/** The `idToken` branch signs in here; the redirect branch only starts OAuth. */
const signInSocial: CaptureRule = {
  types: SIGN_IN_TYPES,
  matcher: onPath("/sign-in/social"),
  after: (ctx) =>
    signIn(ctx, {
      method: "social",
      provider: safeId(field(ctx.body, "provider")),
    }),
};

const methodOf = (ctx: HookEndpointContext): string | undefined =>
  (ctx.method ?? ctx.request?.method)?.toUpperCase();

/**
 * A link callback succeeded when it redirected to the `callbackURL` stored
 * in its OAuth state: better-auth sends a linked account there verbatim,
 * and adds an `error=` to every failure redirect. So an `error=` the caller
 * put in `callbackURL` can't make a link read as failed.
 */
function linkOutcome(ctx: HookEndpointContext, callbackURL: unknown): string {
  const location = locationOf(ctx);
  if (location !== null && location === callbackURL) return "ok";
  return outcomeOf(ctx).outcome;
}

/**
 * `/callback/:id`: with `oauthState.link.userId` a link, whose person and
 * actor is that user (the callback loads no session); otherwise a social
 * sign-in. The POST hop (a redirect to the GET form) is skipped.
 */
const oauthCallback: CaptureRule = {
  types: [...SIGN_IN_TYPES, "auth.account.linked"],
  matcher: onPath("/callback/:id"),
  after(ctx, snapshot) {
    if (methodOf(ctx) === "POST") return null;
    const provider = safeId(field(ctx.params, "id"));
    const oauthState = snapshot?.oauthState;
    const linkUserId = field(field(oauthState, "link"), "userId");
    if (typeof linkUserId === "string" && linkUserId) {
      return captureDraft({
        type: "auth.account.linked",
        outcome: linkOutcome(ctx, field(oauthState, "callbackURL")),
        actor: { actorType: "user", actorId: linkUserId, onBehalfOf: null },
        userId: linkUserId,
        subjectId: linkUserId,
        data: pick({ provider }),
      });
    }
    return signIn(ctx, { method: "social", provider });
  },
};

const magicLinkVerify: CaptureRule = {
  types: SIGN_IN_TYPES,
  matcher: onPath("/magic-link/verify"),
  after: (ctx) => signIn(ctx, { method: "magic_link" }),
};

const TWO_FACTOR_FACTORS: Record<string, string> = {
  "/two-factor/verify-totp": "totp",
  "/two-factor/verify-otp": "otp",
  "/two-factor/verify-backup-code": "backup_code",
};

/**
 * The step that ends a 2FA sign-in. Two-factor fills `ctx.context.session`
 * before the handler for a signed-in caller (setup, or a re-check), so only
 * a call that arrives with no session is a sign-in.
 */
const twoFactorSignIn: CaptureRule = {
  types: SIGN_IN_TYPES,
  matcher: onPath(...Object.keys(TWO_FACTOR_FACTORS)),
  after(ctx) {
    if (userIdOf(sessionOf(ctx))) return null;
    return signIn(ctx, {
      method: "two_factor",
      factor: TWO_FACTOR_FACTORS[ctx.path ?? ""],
    });
  },
};

const passkeySignIn: CaptureRule = {
  types: SIGN_IN_TYPES,
  matcher: onPath("/passkey/verify-authentication"),
  after: (ctx) => signIn(ctx, { method: "passkey" }),
};

const SAML_ACS = "/sso/saml2/sp/acs/:providerId";

/**
 * OIDC and SAML. `providerId` is the route param where the path has one.
 * A GET of the SAML ACS with no `SAMLResponse` only sends a signed-in user
 * on to the caller's `RelayState` (or refuses one with no session): never
 * a sign-in, so it is skipped like the POST hop of `/callback/:id`.
 */
const ssoSignIn: CaptureRule = {
  types: SIGN_IN_TYPES,
  matcher: onPath("/sso/callback/:providerId", "/sso/callback", SAML_ACS),
  after(ctx) {
    const redirectOnly =
      ctx.path === SAML_ACS &&
      methodOf(ctx) === "GET" &&
      !field(ctx.body, "SAMLResponse");
    if (redirectOnly) return null;
    return signIn(ctx, {
      method: "sso",
      providerId: safeId(field(ctx.params, "providerId")),
    });
  },
};

// ---------------------------------------------------------------------------
// Signed-in account actions
// ---------------------------------------------------------------------------

/**
 * A row about the signed-in user: `userId` and the subject are the session's
 * user, the actor is that user (or the impersonating admin). A call with no
 * session (refused by the session middleware) names nobody: no row.
 */
function sessionRow(
  ctx: HookEndpointContext,
  type: AuthActivityType,
  data: Record<string, unknown> = {},
  subjectId?: string,
): CaptureDraft | null {
  const session = sessionOf(ctx);
  const userId = userIdOf(session);
  if (!userId) return null;
  const actor = actorOf(session);
  return captureDraft({
    type,
    outcome: outcomeOf(ctx).outcome,
    actor,
    userId,
    subjectId: subjectId === undefined ? userId : subjectId,
    data: pick(data),
  });
}

/** `/sign-out`: the session is gone after the handler, so a `before` snapshot names it. */
const signOut: CaptureRule = {
  types: ["auth.user.signed_out"],
  matcher: onPath("/sign-out"),
  async before(ctx) {
    const session = await sessionFromCookie(ctx);
    const userId = userIdOf(session);
    if (!userId) return {};
    return { userId, impersonatedBy: session?.session?.impersonatedBy ?? null };
  },
  after(ctx, snapshot) {
    const { ok, outcome } = outcomeOf(ctx);
    const userId = field(snapshot, "userId");
    if (!ok || typeof userId !== "string" || !userId) return null;
    const actor = actorOf({
      user: { id: userId },
      session: { impersonatedBy: field(snapshot, "impersonatedBy") },
    });
    return captureDraft({
      type: "auth.user.signed_out",
      outcome,
      actor,
      userId,
      subjectId: userId,
    });
  },
};

const changePassword: CaptureRule = {
  types: ["auth.user.password_changed"],
  matcher: onPath("/change-password"),
  after: (ctx) => sessionRow(ctx, "auth.user.password_changed"),
};

const changeEmail: CaptureRule = {
  types: ["auth.user.email_change_requested"],
  matcher: onPath("/change-email"),
  after: (ctx) => sessionRow(ctx, "auth.user.email_change_requested"),
};

const twoFactorOptions = (
  ctx: HookEndpointContext,
): { skipVerificationOnEnable?: boolean } | undefined =>
  (
    ctx.context.getPlugin?.("two-factor" as never) as
      | { options?: { skipVerificationOnEnable?: boolean } }
      | null
      | undefined
  )?.options;

/**
 * `/two-factor/enable` turns 2FA on with `method: "otp"`, or with
 * `skipVerificationOnEnable`. TOTP without it only stores an unverified
 * secret: nothing is recorded until the confirming verify. `body.method`
 * is the raw input (the endpoint defaults it to `totp`), so a success reads
 * the answer's `method`.
 */
const twoFactorEnable: CaptureRule = {
  types: ["auth.two_factor.enabled"],
  matcher: onPath("/two-factor/enable"),
  after(ctx) {
    const { ok } = outcomeOf(ctx);
    const method = ok
      ? field(ctx.context.returned, "method")
      : (field(ctx.body, "method") ?? "totp");
    const skip = twoFactorOptions(ctx)?.skipVerificationOnEnable === true;
    if (method === "otp") {
      return sessionRow(ctx, "auth.two_factor.enabled", { factor: "otp" });
    }
    if (method === "totp" && skip) {
      return sessionRow(ctx, "auth.two_factor.enabled", { factor: "totp" });
    }
    return null;
  },
};

/**
 * A signed-in verify that turns 2FA on:
 * - `/two-factor/verify-totp` confirming setup (the user's two-factor row
 *   was unverified before the call);
 * - `/two-factor/verify-otp` for a user who had 2FA off.
 * Both facts come from a `before` snapshot, used only on success.
 */
const twoFactorConfirm: CaptureRule = {
  types: ["auth.two_factor.enabled"],
  matcher: onPath("/two-factor/verify-totp", "/two-factor/verify-otp"),
  async before(ctx) {
    const session = await sessionFromCookie(ctx);
    const userId = userIdOf(session);
    if (!userId) return {};
    if (ctx.path === "/two-factor/verify-otp") {
      return {
        twoFactorEnabled: Boolean(field(session?.user, "twoFactorEnabled")),
      };
    }
    const row = await ctx.context.adapter.findOne<{ verified?: unknown }>({
      model: "twoFactor",
      where: [{ field: "userId", value: userId }],
    });
    return row ? { twoFactorVerified: row.verified ?? null } : {};
  },
  after(ctx, snapshot) {
    if (!outcomeOf(ctx).ok) return null;
    const confirms =
      ctx.path === "/two-factor/verify-otp"
        ? field(snapshot, "twoFactorEnabled") === false
        : field(snapshot, "twoFactorVerified") === false;
    if (!confirms) return null;
    return sessionRow(ctx, "auth.two_factor.enabled", {
      factor: TWO_FACTOR_FACTORS[ctx.path ?? ""],
    });
  },
};

const twoFactorDisable: CaptureRule = {
  types: ["auth.two_factor.disabled"],
  matcher: onPath("/two-factor/disable"),
  after: (ctx) => sessionRow(ctx, "auth.two_factor.disabled"),
};

/** `passkeyId` only on success: the returned passkey's id, or the deleted one's body id. */
const passkeyAdded: CaptureRule = {
  types: ["auth.passkey.added"],
  matcher: onPath("/passkey/verify-registration"),
  after(ctx) {
    const id = outcomeOf(ctx).ok
      ? safeId(field(ctx.context.returned, "id"))
      : undefined;
    return sessionRow(ctx, "auth.passkey.added", { passkeyId: id }, id ?? "");
  },
};

const passkeyRemoved: CaptureRule = {
  types: ["auth.passkey.removed"],
  matcher: onPath("/passkey/delete-passkey"),
  after(ctx) {
    const id = outcomeOf(ctx).ok ? safeId(field(ctx.body, "id")) : undefined;
    return sessionRow(ctx, "auth.passkey.removed", { passkeyId: id }, id ?? "");
  },
};

const REVOKE_SCOPES: Record<string, string> = {
  "/revoke-session": "one",
  "/revoke-sessions": "all",
  "/revoke-other-sessions": "others",
};

const revokeSessions: CaptureRule = {
  types: ["auth.session.revoked"],
  matcher: onPath(...Object.keys(REVOKE_SCOPES)),
  after: (ctx) =>
    sessionRow(ctx, "auth.session.revoked", {
      scope: REVOKE_SCOPES[ctx.path ?? ""],
    }),
};

/**
 * `/link-social` links here only in the `idToken` branch (`status: true`);
 * a `{ url, redirect }` answer starts OAuth, and the callback records it.
 */
const linkSocial: CaptureRule = {
  types: ["auth.account.linked"],
  matcher: onPath("/link-social"),
  after(ctx) {
    const { ok } = outcomeOf(ctx);
    if (ok && field(ctx.context.returned, "status") !== true) return null;
    return sessionRow(ctx, "auth.account.linked", {
      provider: safeId(field(ctx.body, "provider")),
    });
  },
};

/** The body names the account by id; a `before` snapshot finds its provider. */
const unlinkAccount: CaptureRule = {
  types: ["auth.account.unlinked"],
  matcher: onPath("/unlink-account"),
  async before(ctx): Promise<Snapshot> {
    const userId = userIdOf(await sessionFromCookie(ctx));
    const accountId = field(ctx.body, "accountId");
    if (!userId || typeof accountId !== "string") return {};
    const accounts = await ctx.context.internalAdapter.findAccounts(userId);
    const account = accounts.find((candidate) => candidate.id === accountId);
    return account ? { provider: account.providerId } : {};
  },
  after(ctx, snapshot) {
    const provider = outcomeOf(ctx).ok
      ? safeId(field(snapshot, "provider"))
      : undefined;
    return sessionRow(ctx, "auth.account.unlinked", { provider });
  },
};

/** Every captured personal path. */
export const accountRules: CaptureRule[] = [
  signInEmail,
  signInSocial,
  oauthCallback,
  magicLinkVerify,
  twoFactorSignIn,
  passkeySignIn,
  ssoSignIn,
  signOut,
  changePassword,
  changeEmail,
  twoFactorEnable,
  twoFactorConfirm,
  twoFactorDisable,
  passkeyAdded,
  passkeyRemoved,
  revokeSessions,
  linkSocial,
  unlinkAccount,
];
