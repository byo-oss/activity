import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { authClient } from "../lib/auth-client";
import { ORGANIZATION_ID } from "../lib/constants";

export const Route = createFileRoute("/team")({ component: TeamPage });

function TeamPage() {
  const { data: session, isPending } = authClient.useSession();
  if (isPending) return null;
  if (!session) return <p>Sign in to manage your team.</p>;
  return (
    <div style={{ display: "grid", gap: 24, maxWidth: 480 }}>
      <Invite />
      <Invitations />
    </div>
  );
}

// Owners and admins invite. Better-auth records `auth.invitation.created`.
function Invite() {
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        const { error } = await authClient.organization.inviteMember({
          organizationId: ORGANIZATION_ID,
          email,
          role: "member",
        });
        setMessage(error ? `Couldn't invite: ${error.message}` : `Invited ${email}.`);
      }}
      style={{ display: "grid", gap: 8 }}
    >
      <h1>Invite a member</h1>
      <label>
        Invitee email
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
      </label>
      <button type="submit">Invite member</button>
      {message ? <p role="status">{message}</p> : null}
    </form>
  );
}

// Invitations addressed to the signed-in user. Accepting records
// `auth.invitation.accepted`, which the whole organization sees in the feed.
function Invitations() {
  const [invitations, setInvitations] = useState<
    { id: string; organizationName: string }[] | null
  >(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data } = await authClient.organization.listUserInvitations();
    setInvitations(
      (data ?? [])
        .filter((invitation) => invitation.status === "pending")
        .map((invitation) => ({
          id: invitation.id,
          organizationName: invitation.organizationName,
        })),
    );
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section style={{ display: "grid", gap: 8 }}>
      <h2>Your invitations</h2>
      {invitations?.length === 0 ? <p>No pending invitations.</p> : null}
      <ul>
        {invitations?.map((invitation) => (
          <li key={invitation.id}>
            {invitation.organizationName}{" "}
            <button
              type="button"
              onClick={async () => {
                const { error } = await authClient.organization.acceptInvitation({
                  invitationId: invitation.id,
                });
                setMessage(
                  error
                    ? `Couldn't accept: ${error.message}`
                    : `Joined ${invitation.organizationName}.`,
                );
                await load();
              }}
            >
              Accept invitation to {invitation.organizationName}
            </button>
          </li>
        ))}
      </ul>
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
