import { getCurrentAdapter } from "@better-auth/core/context";
import type { GenericEndpointContext, Session, User } from "better-auth";
import { APIError } from "better-auth/api";
import {
  hasPermission,
  type OrganizationOptions,
} from "better-auth/plugins/organization";
import { ACTIVITY_ERROR_CODES } from "./error-codes";
import { type ActivityInstance, requireContext } from "./instance";
import type { ActivityAction } from "./statements";
import { markActivityQuery } from "./store";

/**
 * The `authorize` option (SPEC §4.3). Every permission-gated endpoint calls
 * it. The default checks the caller is a member of the organization and
 * that the member's role holds the permissions (`hasPermission`), and denies
 * when there is no organization.
 */
export type ActivityAuthorize = (ctx: {
  session: { user: User; session: Session };
  headers: Headers;
  organizationId?: string;
  permissions: Record<string, string[]>;
}) => Promise<boolean>;

type AuthorizeInput = Parameters<ActivityAuthorize>[0];

// The organization plugin's own options, so `hasPermission` sees the app's
// `ac`, `roles` and dynamic access control
function organizationOptions(
  instance: ActivityInstance,
): OrganizationOptions | undefined {
  const context = requireContext(instance) as unknown as {
    getPlugin?: (id: string) => { options?: unknown } | null | undefined;
    options: { plugins?: readonly { id: string; options?: unknown }[] };
  };
  const plugin =
    context.getPlugin?.("organization") ??
    context.options.plugins?.find((p) => p.id === "organization");
  return plugin?.options as OrganizationOptions | undefined;
}

/**
 * The default `authorize`: no `organizationId` denies (vendor staff need a
 * replacement); otherwise the caller's `member` row in that organization,
 * and the organization plugin's `hasPermission` for its role. Never looks at
 * role names or at the session's active organization.
 */
export async function defaultAuthorize(
  instance: ActivityInstance,
  input: AuthorizeInput,
): Promise<boolean> {
  const { organizationId } = input;
  if (!organizationId) return false;
  const options = organizationOptions(instance);
  if (!options) return false;
  const context = requireContext(instance);
  const adapter = await getCurrentAdapter(context.adapter);
  const member = await adapter.findOne<{ id: string; role: string }>(
    markActivityQuery({
      model: "member",
      where: [
        { field: "userId", value: input.session.user.id },
        { field: "organizationId", value: organizationId },
      ],
      select: ["id", "role"],
    }),
  );
  if (!member) return false;
  // `hasPermission` reads dynamic roles through `ctx.context.adapter`
  const ctx = {
    context: Object.assign(Object.create(context), { adapter }),
  } as unknown as GenericEndpointContext;
  return hasPermission(
    {
      role: member.role,
      options,
      permissions: input.permissions,
      organizationId,
    },
    ctx,
  );
}

/**
 * The gate of every permission-gated endpoint: the app's `authorize` (or
 * the default) with `{ activity: [action] }` in `organizationId`. A refusal
 * is 403 `ACTIVITY_FORBIDDEN`. Needs `sessionMiddleware` on the endpoint.
 */
export async function requireActivityPermission(
  instance: ActivityInstance,
  ctx: {
    context: { session: { user: User; session: Session } };
    headers?: Headers;
  },
  organizationId: string,
  action: ActivityAction,
): Promise<void> {
  const input: AuthorizeInput = {
    session: ctx.context.session,
    headers: ctx.headers ?? new Headers(),
    organizationId,
    permissions: { activity: [action] },
  };
  const authorize = instance.options.authorize;
  const allowed = authorize
    ? await authorize(input)
    : await defaultAuthorize(instance, input);
  if (allowed !== true) {
    throw APIError.from(403, ACTIVITY_ERROR_CODES.ACTIVITY_FORBIDDEN);
  }
}
