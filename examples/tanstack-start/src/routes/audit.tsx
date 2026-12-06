import { AuditLog } from "@byo-oss/activity/react";
import { createFileRoute } from "@tanstack/react-router";
import { authClient } from "../lib/auth-client";
import { ORGANIZATION_ID } from "../lib/constants";

export const Route = createFileRoute("/audit")({ component: AuditPage });

// Owners and admins hold `activity:audit` and `activity:export`; a member
// sees the component's "no access" message instead.
function AuditPage() {
  const { data: session, isPending } = authClient.useSession();
  if (isPending) return null;
  if (!session) return <p>Sign in to see the audit log.</p>;
  return (
    <section>
      <h1>Audit log</h1>
      <AuditLog
        client={authClient}
        organizationId={ORGANIZATION_ID}
        // the types the bus adds besides better-auth's own
        typeOptions={[
          "auth.invitation.created",
          "auth.invitation.accepted",
          "auth.user.sign_in_failed",
          "support.ticket.created",
        ]}
      />
    </section>
  );
}
