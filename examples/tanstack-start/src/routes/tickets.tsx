import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { authClient } from "../lib/auth-client";
import { ORGANIZATION_ID } from "../lib/constants";

export const Route = createFileRoute("/tickets")({ component: TicketsPage });

function TicketsPage() {
  const { data: session, isPending } = authClient.useSession();
  if (isPending) return null;
  if (!session) return <p>Sign in to open a ticket.</p>;
  return <OpenTicket />;
}

// A customer opens a support ticket. Support emits `support.ticket.created`
// on the shared bus. Activity records a ticket shared with the organization
// for the whole feed, and a private one only in the requester's own history.
function OpenTicket() {
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [shared, setShared] = useState(true);
  const [message, setMessage] = useState<string | null>(null);

  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        const { data, error } = await authClient.support.createTicket({
          organizationId: ORGANIZATION_ID,
          subject,
          body,
          visibility: shared ? "organization" : "private",
        });
        setMessage(
          error
            ? `Couldn't open the ticket: ${error.message}`
            : `Ticket #${data.ticket.number} opened.`,
        );
      }}
      style={{ display: "grid", gap: 8, maxWidth: 480 }}
    >
      <h1>Open a ticket</h1>
      <label>
        Subject
        <input value={subject} onChange={(e) => setSubject(e.target.value)} required />
      </label>
      <label>
        Message
        <textarea value={body} onChange={(e) => setBody(e.target.value)} required />
      </label>
      <label>
        <input
          type="checkbox"
          checked={shared}
          onChange={(e) => setShared(e.target.checked)}
        />{" "}
        Share with my organization
      </label>
      <button type="submit">Open ticket</button>
      {message ? <p role="status">{message}</p> : null}
    </form>
  );
}
