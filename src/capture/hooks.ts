import type { HookEndpointContext } from "@better-auth/core";
import type { AuthMiddleware } from "@better-auth/core/api";
import { runWithAdapter } from "@better-auth/core/context";
import { getIP } from "@better-auth/core/utils/ip";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { createAuthMiddleware, getOAuthState } from "better-auth/api";
import { type ActivityInstance, loggerOf } from "../instance";
import { writeActivity } from "../store";
import type { AuthActivityType, WriteResult } from "../types";
import type { CaptureDraft, CaptureRule, Snapshot } from "./types";

const PREFIX = "[@byo-oss/activity]";

/** The stored user agent is cut to this many characters. */
const MAX_USER_AGENT = 512;

/** A redirect's `error=` value is kept as the outcome only in this shape. */
const REDIRECT_ERROR = /^[A-Za-z0-9_.-]{1,64}$/;

type Hook = {
  matcher(ctx: HookEndpointContext): boolean;
  handler: AuthMiddleware;
};

// ---------------------------------------------------------------------------
// Helpers for the rule files: outcome, actor, subject
// ---------------------------------------------------------------------------

/** A session as better-auth hands it over: `ctx.context.session`, `newSession`, or `findSession`'s answer. */
export type SessionLike =
  | {
      session?: Record<string, unknown> | null;
      user?: Record<string, unknown> | null;
    }
  | null
  | undefined;

/** Who acted. `onBehalfOf` is the impersonated user, when an admin impersonates. */
export type Actor = {
  actorType: "user" | "system";
  actorId: string | null;
  onBehalfOf: string | null;
};

const SYSTEM: Actor = { actorType: "system", actorId: null, onBehalfOf: null };

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/**
 * The session's user, or the admin when the session has `impersonatedBy`
 * (then `onBehalfOf` is the impersonated user); `system` with no session.
 */
export function actorOf(session: SessionLike): Actor {
  const userId = session?.user?.id;
  if (!nonEmpty(userId)) return SYSTEM;
  const admin = session?.session?.impersonatedBy;
  if (nonEmpty(admin)) {
    return { actorType: "user", actorId: admin, onBehalfOf: userId };
  }
  return { actorType: "user", actorId: userId, onBehalfOf: null };
}

/** The user id of a session, or null. */
export function userIdOf(session: SessionLike): string | null {
  const id = session?.user?.id;
  return nonEmpty(id) ? id : null;
}

/** `ok`, or why the call failed. */
export type Outcome = { ok: boolean; outcome: string };

const OK: Outcome = { ok: true, outcome: "ok" };

/** The `Location` of a 3xx answer (a redirect flow), else null. */
export function locationOf(ctx: HookEndpointContext): string | null {
  const returned = ctx.context.returned;
  if (!isAPIError(returned)) return null;
  const status = returned.statusCode;
  if (status < 300 || status >= 400) return null;
  return (
    new Headers(returned.headers ?? undefined).get("location") ??
    ctx.context.responseHeaders?.get("location") ??
    null
  );
}

/**
 * The `error=` better-auth put on a redirect: the last value. On failure it
 * appends its code after whatever query the caller's URL carried (or, in
 * magic-link and SAML, replaces the caller's `error`), so an earlier value
 * is the caller's own text.
 */
function redirectError(location: string): string | null {
  try {
    const values = new URL(location, "http://localhost").searchParams.getAll(
      "error",
    );
    return values.at(-1) ?? null;
  } catch {
    return null;
  }
}

/**
 * - a returned value that is not an `APIError`: `ok`;
 * - a 3xx: `ok` unless better-auth put an `error=` on its `Location` (the
 *   last value, see `redirectError`), whose value is the outcome when it is
 *   a short token, else `redirect_error`;
 * - any other `APIError`: its body `code`, else its status.
 *
 * On success a redirect flow sends the browser to the caller's own
 * `callbackURL`, which may carry any `error=`. So a rule for a redirect
 * flow decides success from server state first (a new session, or the
 * link callback's stored `callbackURL`) and uses this only for the code of
 * a failure.
 */
export function outcomeOf(ctx: HookEndpointContext): Outcome {
  const returned = ctx.context.returned;
  if (!isAPIError(returned)) return OK;
  const status = returned.statusCode;
  if (status >= 300 && status < 400) {
    const location = locationOf(ctx);
    const error = location === null ? null : redirectError(location);
    if (error === null) return OK;
    return {
      ok: false,
      outcome: REDIRECT_ERROR.test(error) ? error : "redirect_error",
    };
  }
  const code = (returned.body as { code?: unknown } | undefined)?.code;
  return {
    ok: false,
    outcome: nonEmpty(code) ? code : String(returned.status),
  };
}

/** The subject type of each captured type family, by prefix (`subjectOf`). */
const SUBJECT_TYPES: readonly (readonly [
  prefix: string,
  subjectType: string,
])[] = [
  ["auth.user.", "user"],
  ["auth.two_factor.", "user"],
  ["auth.session.", "user"],
  ["auth.account.", "user"],
  ["auth.passkey.", "passkey"],
  ["auth.organization.", "organization"],
  ["auth.member.", "member"],
  ["auth.invitation.", "invitation"],
  ["auth.api_key.", "apiKey"],
  ["auth.sso_provider.", "ssoProvider"],
  ["auth.impersonation.", "user"],
];

/**
 * The subject rule: the type family's subject with `id` (the user id for
 * `auth.user.*` and the like, the passkey id for `auth.passkey.*`, ...).
 * When the id is missing (a refused or failed call), `{ user, actorId }`.
 * For `auth.user.sign_in_failed` the deferred write sets `subjectId` from
 * the resolved user id.
 */
export function subjectOf(
  type: AuthActivityType,
  id: string | null | undefined,
  actorId: string | null,
): { subjectType: string; subjectId: string } {
  if (nonEmpty(id)) {
    const family = SUBJECT_TYPES.find(([prefix]) => type.startsWith(prefix));
    return { subjectType: family?.[1] ?? "user", subjectId: id };
  }
  return { subjectType: "user", subjectId: actorId ?? "" };
}

/**
 * A capture draft. `subjectId` is the id the subject rule names for this
 * type (null when the call failed before it existed); `data.onBehalfOf` is
 * added for an impersonated call. The IP and user agent are filled by the
 * after hook.
 */
export function captureDraft(input: {
  type: AuthActivityType;
  outcome: string;
  actor: Actor;
  userId: string | null;
  organizationId?: string | null;
  subjectId: string | null | undefined;
  data?: Record<string, unknown>;
  resolve?: CaptureDraft["resolve"];
}): CaptureDraft {
  const { actor } = input;
  return {
    type: input.type,
    occurredAt: new Date(),
    organizationId: input.organizationId ?? null,
    actorType: actor.actorType,
    actorId: actor.actorId,
    userId: input.userId,
    ...subjectOf(input.type, input.subjectId, actor.actorId),
    data: {
      ...input.data,
      ...(actor.onBehalfOf ? { onBehalfOf: actor.onBehalfOf } : {}),
    },
    outcome: input.outcome,
    ipAddress: null,
    userAgent: null,
    ...(input.resolve ? { resolve: input.resolve } : {}),
  };
}

/**
 * The session named by the request's session cookie, read through
 * better-auth's own `findSession` (it covers `secondaryStorage`). For
 * `before` snapshots: the session middleware hasn't run yet there.
 */
export async function sessionFromCookie(
  ctx: HookEndpointContext,
): Promise<SessionLike> {
  const token = await ctx.getSignedCookie?.(
    ctx.context.authCookies.sessionToken.name,
    ctx.context.secret,
  );
  if (!token) return null;
  return ctx.context.internalAdapter.findSession(token);
}

// ---------------------------------------------------------------------------
// The deferred write
// ---------------------------------------------------------------------------

/**
 * Runs a capture draft's deferred lookups, then `writeActivity`. Called
 * inside the tracked promise the after hook hands to `runInBackground`.
 * - `resolve.userIdFromEmail`: the user with that email becomes `userId`
 *   (and the subject of a failed sign-in); unknown leaves it null, so
 *   `writeActivity` drops the row (a personal row must name a user).
 * - `resolve.orgCandidate` (a refused call's org, from untrusted input):
 *   kept only if the actor is a member of it. Otherwise the row has no org
 *   and `userId` is the actor (the refusal lands in the actor's own
 *   history), set before `audienceFor` runs.
 * - `resolve.apiKeyConfigId` (a successful API-key call): `userId`
 *   carries the key's `referenceId`. It becomes the org when an org with
 *   that id exists, and otherwise stays the user who owns the key. The
 *   api-key plugin doesn't expose its configs' `references`.
 *
 * Catches and logs everything.
 */
export async function writeCapture(
  instance: ActivityInstance,
  draft: CaptureDraft,
): Promise<WriteResult> {
  const { resolve, ...rest } = draft;
  let { userId, organizationId, subjectId } = rest;
  try {
    if (resolve?.userIdFromEmail) {
      userId = await instance.store.userIdByEmail(resolve.userIdFromEmail);
      if (rest.type === "auth.user.sign_in_failed" && userId) {
        subjectId = userId;
      }
    }
    if (resolve?.apiKeyConfigId && userId) {
      if (await instance.store.orgExists(userId)) {
        organizationId = userId;
        userId = null;
      }
    }
    if (resolve?.orgCandidate) {
      const member = rest.actorId
        ? await instance.store.isMember(rest.actorId, resolve.orgCandidate)
        : false;
      if (member) {
        organizationId = resolve.orgCandidate;
      } else {
        organizationId = null;
        userId = rest.actorId;
      }
    }
  } catch (error) {
    loggerOf(instance).error(
      `${PREFIX} resolving a captured ${rest.type} row failed`,
      error,
    );
    return { id: null, reason: "failed" };
  }
  return writeActivity(instance, {
    ...rest,
    source: "capture",
    userId,
    organizationId,
    subjectId,
  });
}

// ---------------------------------------------------------------------------
// The hooks
// ---------------------------------------------------------------------------

/** IP and user agent per `recordIp`, `disableIpTracking` and the request. */
function stampClient(
  instance: ActivityInstance,
  ctx: HookEndpointContext,
  draft: CaptureDraft,
): void {
  draft.ipAddress = null;
  draft.userAgent = null;
  const options = ctx.context.options;
  if (!instance.options.recordIp) return;
  if (options.advanced?.ipAddress?.disableIpTracking) return;
  const source = ctx.request ?? ctx.headers;
  if (!source) return;
  draft.ipAddress = getIP(source, options);
  const userAgent = (ctx.request?.headers ?? ctx.headers)?.get("user-agent");
  draft.userAgent = userAgent ? userAgent.slice(0, MAX_USER_AGENT) : null;
}

/** better-auth's OAuth state for this request, or null outside one. */
async function readOAuthState(): Promise<unknown> {
  try {
    return await getOAuthState();
  } catch {
    return null;
  }
}

/**
 * The capture hooks for `rules`. Every part is guarded: a throwing matcher,
 * snapshot or rule is logged and never changes the endpoint's response.
 * - before: for rules with a `before`, takes their snapshots (through
 *   `instance.snapshotFault` first, then better-auth's own reads), kept
 *   per call for the after hook.
 * - after: each matching rule builds its draft synchronously from the
 *   response, the snapshot and `oauthState`; the write runs later, as a
 *   promise tracked by the instance and handed to `runInBackground`.
 * Rules whose types are all in `capture.exclude` never match, and a draft
 * of an excluded type is skipped.
 */
export function captureHooks(
  instance: ActivityInstance,
  rules: readonly CaptureRule[],
): { before: Hook[]; after: Hook[] } {
  const { exclude } = instance.options.capture;
  const active = rules.filter((rule) =>
    rule.types.some((type) => !exclude.has(type)),
  );
  const snapshotting = active.filter((rule) => rule.before);

  const log = (message: string, error: unknown) =>
    loggerOf(instance).error(`${PREFIX} ${message}`, error);

  const matches = (rule: CaptureRule, ctx: HookEndpointContext) => {
    try {
      return rule.matcher(ctx);
    } catch (error) {
      log(`a capture matcher threw on ${String(ctx.path)}`, error);
      return false;
    }
  };

  // keyed on the per-call `ctx.context`, which the before hook, the
  // endpoint and the after hook share; a nested call gets its own
  const snapshots = new WeakMap<object, Map<CaptureRule, Snapshot>>();

  const before: Hook = {
    matcher: (ctx) => snapshotting.some((rule) => matches(rule, ctx)),
    handler: createAuthMiddleware(async (ctx) => {
      try {
        for (const rule of snapshotting) {
          if (!matches(rule, ctx)) continue;
          try {
            instance.snapshotFault?.();
            const snapshot = await rule.before?.(ctx, instance);
            if (!snapshot) continue;
            let taken = snapshots.get(ctx.context);
            if (!taken) {
              taken = new Map();
              snapshots.set(ctx.context, taken);
            }
            taken.set(rule, snapshot);
          } catch (error) {
            log(`a capture snapshot failed on ${String(ctx.path)}`, error);
          }
        }
      } catch (error) {
        log(`the capture before hook failed on ${String(ctx.path)}`, error);
      }
    }),
  };

  const after: Hook = {
    matcher: (ctx) => active.some((rule) => matches(rule, ctx)),
    handler: createAuthMiddleware(async (ctx) => {
      try {
        const taken = snapshots.get(ctx.context);
        snapshots.delete(ctx.context);
        const oauthState = await readOAuthState();
        for (const rule of active) {
          if (!matches(rule, ctx)) continue;
          let draft: CaptureDraft | null;
          try {
            const own = taken?.get(rule);
            const snapshot: Snapshot | null =
              own || oauthState
                ? { ...own, ...(oauthState ? { oauthState } : {}) }
                : null;
            draft = rule.after(ctx, snapshot);
          } catch (error) {
            log(`a capture rule threw on ${String(ctx.path)}`, error);
            continue;
          }
          if (!draft || exclude.has(draft.type as AuthActivityType)) continue;
          stampClient(instance, ctx, draft);
          // on the base adapter: a caller's transaction may be over by now
          const write = instance.track(
            runWithAdapter(ctx.context.adapter, () =>
              writeCapture(instance, draft),
            ),
          );
          try {
            ctx.context.runInBackground(write);
          } catch (error) {
            log("runInBackground threw; the write still runs", error);
          }
        }
      } catch (error) {
        log(`the capture after hook failed on ${String(ctx.path)}`, error);
      }
    }),
  };

  return { before: [before], after: [after] };
}
