import type { HookEndpointContext } from "@better-auth/core";
import type { ActivityInstance } from "../instance";
import type { ActivityDraft, AuthActivityType } from "../types";

/** What a `before` hook read: only the keys the matching `after` picks. */
export type Snapshot = Record<string, unknown>;

/**
 * What a rule's `after` hands the deferred write (`writeCapture`).
 * `userId` and `organizationId` may be null until the deferred lookups in
 * `resolve` run inside the tracked write.
 */
export interface CaptureDraft
  extends Omit<ActivityDraft, "userId" | "organizationId" | "source"> {
  userId: string | null;
  organizationId: string | null;
  resolve?: {
    userIdFromEmail?: string;
    orgCandidate?: string;
    apiKeyConfigId?: string;
  };
}

/** One captured path, or a set of paths that record the same types. */
export interface CaptureRule {
  types: readonly AuthActivityType[];
  matcher(ctx: HookEndpointContext): boolean;
  /** Reads via `ctx.context.internalAdapter`; calls `instance.snapshotFault?.()` first. */
  before?(
    ctx: HookEndpointContext,
    instance: ActivityInstance,
  ): Promise<Snapshot>;
  /**
   * Pure: picks only the data keys the rule names (ids and enums) and sets
   * the subject through `subjectOf`.
   */
  after(
    ctx: HookEndpointContext,
    snapshot: Snapshot | null,
  ): CaptureDraft | null;
}
