import { APIError, createAuthEndpoint } from "better-auth/api";
import { ACTIVITY_ERROR_CODES } from "../error-codes";
import type { ActivityInstance } from "../instance";
import { writeActivity } from "../store";
import {
  type ActivityDraft,
  AUTH_ACTIVITY_TYPES,
  AUTH_APP_ACTIVITY_TYPES,
} from "../types";
import { recordBody } from "./inputs";

/** `<package>.<noun>.<past_tense_verb>`. */
const TYPE_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

/** The fixed BYO packages whose prefixes an app may not use. */
const RESERVED_PREFIXES = [
  "activity.",
  "support.",
  "notifications.",
  "entitlements.",
  "feedback.",
];

const APP_AUTH_TYPES: ReadonlySet<string> = new Set<string>([
  ...AUTH_ACTIVITY_TYPES,
  ...AUTH_APP_ACTIVITY_TYPES,
]);

const MAX_USER_AGENT = 512;

/**
 * `recordActivity`: server-only (no path). Takes an app row (`source: "app"`)
 * and answers `{ id }`, or `{ id: null }` when the audience rules drop the
 * row, its user or org no longer exists, or the write fails; only a failed
 * write is logged. Throws only on bad input: `ACTIVITY_TYPE_INVALID`,
 * `ACTIVITY_TYPE_RESERVED`, `ACTIVITY_AUDIENCE_INVALID` or a validation error
 * (400). A failed write never fails the caller's request.
 */
export function recordActivityEndpoint(instance: ActivityInstance) {
  return createAuthEndpoint.serverOnly(
    { method: "POST", body: recordBody },
    async (ctx): Promise<{ id: string | null }> => {
      const body = ctx.body;

      if (!TYPE_PATTERN.test(body.type)) {
        throw APIError.from(400, ACTIVITY_ERROR_CODES.ACTIVITY_TYPE_INVALID);
      }
      const pluginIds = (ctx.context.options.plugins ?? []).map(
        (plugin) => plugin.id,
      );
      const reserved =
        RESERVED_PREFIXES.some((prefix) => body.type.startsWith(prefix)) ||
        pluginIds.some((id) => body.type.startsWith(`${id}.`)) ||
        (body.type.startsWith("auth.") && !APP_AUTH_TYPES.has(body.type));
      if (reserved) {
        throw APIError.from(400, ACTIVITY_ERROR_CODES.ACTIVITY_TYPE_RESERVED);
      }

      // `recordIp: false` keeps both null, whoever supplies them
      const keepIp = instance.options.recordIp;
      const draft: ActivityDraft = {
        type: body.type,
        source: "app",
        occurredAt: body.occurredAt,
        organizationId: body.organizationId ?? null,
        actorType:
          body.actorType ?? (body.actorId === null ? "system" : "user"),
        actorId: body.actorId,
        userId: body.userId ?? null,
        subjectType: body.subject.type,
        subjectId: body.subject.id,
        data: body.data,
        outcome: body.outcome ?? "ok",
        ipAddress: keepIp ? (body.ipAddress ?? null) : null,
        userAgent: keepIp
          ? (body.userAgent?.slice(0, MAX_USER_AGENT) ?? null)
          : null,
        ...(body.audience === undefined ? {} : { audience: body.audience }),
      };

      // writeActivity has already logged a failed write
      const result = await writeActivity(instance, draft);
      if (result.id !== null) return { id: result.id };
      switch (result.reason) {
        case "dropped":
        case "failed":
          return { id: null };
        case "invalid":
          throw APIError.from(
            400,
            ACTIVITY_ERROR_CODES.ACTIVITY_AUDIENCE_INVALID,
          );
      }
    },
  );
}
