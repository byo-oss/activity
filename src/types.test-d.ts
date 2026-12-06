/**
 * Type-level checks, compiled by `pnpm typecheck` (strict, no emit). The
 * Wiring sample: `activity()` first, its `.record` in the bus, then
 * `betterAuth`. Nothing refers to `auth`, so no annotation is needed.
 */

import { memoryAdapter } from "@better-auth/memory-adapter";
import { createEventBus } from "@byo-oss/core";
import { support } from "@byo-oss/support";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { activity } from "./index";
import type {
  ActivityItem,
  ActivityPage,
  ActivityRow,
  AuditItem,
  AuthActivityType,
  MyActivityItem,
} from "./types";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

const activityPlugin = activity({ retentionDays: 365 });
const onEvent = createEventBus([activityPlugin.record]);

export const auth = betterAuth({
  database: memoryAdapter({}),
  plugins: [organization(), activityPlugin, support({ onEvent })],
});

// the endpoints are typed on `auth.api`, and the sample has no annotation
// that mentions `auth`
type Api = typeof auth.api;
assert<
  Equal<
    keyof Api extends infer K
      ? "listActivity" extends K
        ? true
        : false
      : false,
    true
  >
>();
assert<Equal<"listAuditLog" extends keyof Api ? true : false, true>>();
assert<Equal<"exportAuditLog" extends keyof Api ? true : false, true>>();
assert<Equal<"listMyActivity" extends keyof Api ? true : false, true>>();
assert<Equal<"recordActivity" extends keyof Api ? true : false, true>>();
assert<Equal<"queryActivity" extends keyof Api ? true : false, true>>();
assert<
  Equal<"processActivityRetention" extends keyof Api ? true : false, true>
>();

// the stub endpoints keep the wire types
type FeedResult = Awaited<ReturnType<Api["listActivity"]>>;
assert<Equal<FeedResult, ActivityPage<ActivityItem>>>();
type AuditResult = Awaited<ReturnType<Api["listAuditLog"]>>;
assert<Equal<AuditResult, ActivityPage<AuditItem>>>();
type MineResult = Awaited<ReturnType<Api["listMyActivity"]>>;
assert<Equal<MineResult, ActivityPage<MyActivityItem>>>();

// `record` is a ByoEventHandler
assert<
  Equal<
    typeof activityPlugin.record,
    (event: import("@byo-oss/core").ByoEvent) => void | Promise<void>
  >
>();

// the options reject an unknown capture type
// @ts-expect-error not an AuthActivityType
activity({ capture: { exclude: ["auth.user.made_up"] } });
const exclude: AuthActivityType[] = ["auth.user.signed_in"];
activity({ capture: { exclude } });

// a row's nullable columns are `| null`, not optional
assert<Equal<ActivityRow["organizationId"], string | null>>();
