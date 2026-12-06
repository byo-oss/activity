import { useMyActivity } from "@byo-oss/activity/react";
import { createFileRoute } from "@tanstack/react-router";
import { authClient } from "../lib/auth-client";

export const Route = createFileRoute("/mine")({ component: MinePage });

function MinePage() {
  const { data: session, isPending } = authClient.useSession();
  if (isPending) return null;
  if (!session) return <p>Sign in to see your activity.</p>;
  return <Mine />;
}

// Your own account history: sign-ins (including failed attempts on your
// account, with the IP they came from), password changes and the like.
function Mine() {
  const mine = useMyActivity({ client: authClient });
  return (
    <section style={{ maxWidth: 640 }}>
      <h1>My activity</h1>
      {mine.error ? <p role="alert">Couldn't load your activity.</p> : null}
      {!mine.loading && !mine.error && mine.items.length === 0 ? (
        <p>Nothing yet.</p>
      ) : null}
      <ul aria-label="My activity">
        {mine.items.map((item) => (
          <li key={item.id}>
            <code>{item.type}</code> ({item.outcome}) at{" "}
            {new Date(item.occurredAt).toLocaleString()}
            {item.ipAddress ? <> from {item.ipAddress}</> : null}
          </li>
        ))}
      </ul>
      {mine.hasMore ? (
        <button type="button" onClick={() => void mine.loadMore()}>
          Load more
        </button>
      ) : null}
    </section>
  );
}
