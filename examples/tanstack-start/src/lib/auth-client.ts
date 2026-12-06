import { activityClient } from "@byo-oss/activity/client";
import { supportClient } from "@byo-oss/support/client";
import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

// Setup step 3: the client plugin, next to organizationClient().
export const authClient = createAuthClient({
  plugins: [organizationClient(), activityClient(), supportClient()],
});
