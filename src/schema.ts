import type { BetterAuthPlugin, InferOptionSchema } from "better-auth";
import { mergeSchema } from "better-auth/db";

type PluginSchema = NonNullable<BetterAuthPlugin["schema"]>;

/**
 * The one model. Actor, user and subject ids and `organizationId` are plain
 * strings with no `references`: a cascade would delete the row
 * that records a user's deletion. Every list read selects `id` and
 * `occurredAt` so Postgres can sort.
 */
const activityEvent = {
  fields: {
    type: { type: "string", required: true },
    source: { type: "string", required: true },
    occurredAt: { type: "date", required: true },
    recordedAt: { type: "date", required: true },
    organizationId: { type: "string", required: false },
    audience: { type: "string", required: true },
    actorType: { type: "string", required: true },
    actorId: { type: "string", required: false },
    userId: { type: "string", required: false },
    subjectType: { type: "string", required: true },
    subjectId: { type: "string", required: true },
    data: { type: "json", required: true },
    outcome: { type: "string", required: true },
    ipAddress: { type: "string", required: false },
    userAgent: { type: "string", required: false },
  },
  indexes: [
    // the feed and the audit log
    {
      name: "activity_event_org_audience_occurred_idx",
      fields: ["organizationId", "audience", "occurredAt"],
    },
    // listMyActivity
    {
      name: "activity_event_user_audience_occurred_idx",
      fields: ["userId", "audience", "occurredAt"],
    },
    // the audit actor filter
    {
      name: "activity_event_org_actor_occurred_idx",
      fields: ["organizationId", "actorId", "occurredAt"],
    },
    // user delete
    { name: "activity_event_actor_idx", fields: ["actorId"] },
    // retention
    { name: "activity_event_occurred_idx", fields: ["occurredAt"] },
  ],
} as const satisfies PluginSchema[string];

/** The model as declared (read-only reference; `buildSchema` copies it). */
export const fullSchema = { activityEvent } satisfies PluginSchema;

export type ActivitySchema = typeof fullSchema;

/** The model name. */
export const ACTIVITY_MODEL = "activityEvent";

/** `options.schema`: rename the table (`modelName`) and columns (`fields`). */
export type ActivitySchemaOption = InferOptionSchema<ActivitySchema>;

/**
 * The plugin schema with the app's renames applied. Returns a fresh deep
 * copy every call, because `mergeSchema` writes renames into its input.
 */
export function buildSchema(renames?: ActivitySchemaOption): ActivitySchema {
  return mergeSchema(structuredClone(fullSchema), renames);
}
