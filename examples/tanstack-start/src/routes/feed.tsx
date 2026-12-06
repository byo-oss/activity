import { ActivityFeed } from "@byo-oss/activity/react";
import { createFileRoute } from "@tanstack/react-router";
import { authClient } from "../lib/auth-client";
import { ORGANIZATION_ID } from "../lib/constants";

export const Route = createFileRoute("/feed")({ component: FeedPage });

// Setup step 4: the feed for an organization. Any member may read it.
function FeedPage() {
  const { data: session, isPending } = authClient.useSession();
  if (isPending) return null;
  if (!session) return <p>Sign in to see the organization's activity.</p>;
  return (
    <section style={{ maxWidth: 640 }}>
      <h1>Activity</h1>
      {/* A real app reads the active organization; the example has one. */}
      <ActivityFeed client={authClient} organizationId={ORGANIZATION_ID} />
    </section>
  );
}
