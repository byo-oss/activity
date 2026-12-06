import { DatabaseSync } from "node:sqlite";
import { activity } from "@byo-oss/activity";
import { createEventBus } from "@byo-oss/core";
import { support } from "@byo-oss/support";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { ac, roles } from "./access.ts";

// Setup step 1: `activity()` goes in a const first, because its `record` is the
// bus consumer and `betterAuth` needs the same plugin object.
const activityPlugin = activity({ retentionDays: 365 });

// One bus for every BYO package: each takes this `onEvent`. Support's ticket
// events reach activity's `record`, so they show up in the feed.
const onEvent = createEventBus([activityPlugin.record]);

// Shared with scripts/migrate.ts and scripts/seed.ts, which run under plain
// Node, so this file imports nothing from TanStack.
export const auth = betterAuth({
  // node:sqlite ships with Node; better-auth's Kysely adapter takes it as is
  database: new DatabaseSync(process.env.DB_PATH ?? "./example.db"),
  secret: process.env.BETTER_AUTH_SECRET ?? "test-secret-not-for-production-0000",
  emailAndPassword: { enabled: true },
  plugins: [
    organization({ ac, roles }), // required, and listed before activity()
    activityPlugin,
    // No staff organization: this example has customers only, so no agent
    // endpoints. A customer opening a ticket is what activity records.
    support({ staffOrganizationId: null, onEvent }),
  ],
});
