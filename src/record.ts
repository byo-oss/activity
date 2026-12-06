import type { ByoEventHandler } from "@byo-oss/core";
import { type ActivityInstance, loggerOf } from "./instance";
import { writeActivity } from "./store";
import type { ActivityDraft } from "./types";

const PREFIX = "[@byo-oss/activity]";

/**
 * The bus consumer: `plugin.record`. It writes inline,
 * since the bus already runs after the source write commits (§11.3), and it
 * never throws: a failure is logged and the bus carries on.
 *
 * - Before `init` it warns once and drops the event. It never waits, because
 *   the bus awaits each consumer inside the emitting request.
 * - `activity.*` events (no loops) and `auth.*` events (no bus producer can
 *   forge a captured security row) are dropped and logged.
 */
export function createRecorder(instance: ActivityInstance): ByoEventHandler {
  let warnedBeforeInit = false;

  return async (event) => {
    try {
      if (!instance.context) {
        if (!warnedBeforeInit) {
          warnedBeforeInit = true;
          console.warn(
            `${PREFIX} record() got an event before the plugin was initialized, so it was dropped: await auth.$context before the first event, or build the auth instance first`,
          );
        }
        return;
      }

      const { type } = event;
      if (type.startsWith("activity.") || type.startsWith("auth.")) {
        loggerOf(instance).warn(
          `${PREFIX} dropped a ${type} event: the activity. and auth. prefixes belong to activity's own rows`,
        );
        return;
      }

      const draft: ActivityDraft = {
        type,
        source: "bus",
        occurredAt: event.occurredAt,
        organizationId: event.organizationId ?? null,
        actorType: event.actorId === null ? "system" : "user",
        actorId: event.actorId,
        userId: event.userId ?? null,
        subjectType: event.subject.type,
        subjectId: event.subject.id,
        data: event.data,
        outcome: "ok",
        ipAddress: null,
        userAgent: null,
      };
      // writeActivity catches and logs its own errors; a drop is not an error
      await writeActivity(instance, draft);
    } catch (error) {
      loggerOf(instance).error(
        `${PREFIX} recording a ${event?.type} event failed`,
        error,
      );
    }
  };
}
