import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { INVITEE, MEMBER, OWNER } from "../src/lib/constants.ts";

// The example's directory: the app runs here against ./e2e.db (e2e.config.ts).
const root = fileURLToPath(new URL("../", import.meta.url));
const dbPath = `${root}e2e.db`;

/** RFC 4180: CRLF rows, quoted cells with doubled quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else {
      cell += char;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const records = (text: string) => {
  const [header = [], ...rows] = parseCsv(text);
  return rows.map((cells) =>
    Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ""])),
  );
};

test(
  "a member sees a ticket and a new member in the feed, an admin filters and exports the audit log, a user sees their failed sign-in",
  { timeout: 180_000 },
  async ({ app, browser, screen }) => {
    const signIn = async (user: { email: string; password: string }) => {
      await app.open("/");
      await screen.getByLabel("Email").fill(user.email);
      await screen.getByLabel("Password").fill(user.password);
      await screen.getByRole("button", "Sign in").tap();
      await expect(screen.getByTestId("whoami")).toHaveText(user.email);
    };
    const signOut = async () => {
      await screen.getByRole("button", "Sign out").tap();
      await expect(screen.getByRole("heading", "Sign in")).toBeVisible();
    };

    // the owner invites Ivan, who has an account and no organization
    await signIn(OWNER);
    await screen.getByRole("link", "Team").tap();
    await screen.getByLabel("Invitee email").fill(INVITEE.email);
    await screen.getByRole("button", "Invite member").tap();
    await expect(screen.getByText(`Invited ${INVITEE.email}.`)).toBeVisible();
    await signOut();

    // Ivan accepts: a newly joined member
    await signIn(INVITEE);
    await screen.getByRole("link", "Team").tap();
    await screen.getByRole("button", "Accept invitation to Acme").tap();
    await expect(screen.getByText("Joined Acme.")).toBeVisible();
    await signOut();

    // Maya mistypes her password once (a failed sign-in with no actor), signs in,
    // and opens a support ticket: support emits it on the shared bus
    await app.open("/");
    await screen.getByLabel("Email").fill(MEMBER.email);
    await screen.getByLabel("Password").fill("not-the-password-000");
    await screen.getByRole("button", "Sign in").tap();
    await expect(screen.getByRole("alert")).toBeVisible();
    await signIn(MEMBER);
    await screen.getByRole("link", "Tickets").tap();
    await screen.getByLabel("Subject").fill("Printer on fire");
    await screen.getByLabel("Message").fill("The office printer is smoking.");
    await screen.getByRole("button", "Open ticket").tap();
    await expect(screen.getByText("Ticket #1 opened.")).toBeVisible();

    // the feed, as a member: the ticket and the new member, but not the
    // sign-in rows, which are personal
    await screen.getByRole("link", "Feed").tap();
    const feed = screen.getByRole("list", "Activity");
    await expect(feed.getByText(/^Created ticket /)).toBeVisible();
    await expect(
      feed.getByText(`${INVITEE.name} accepted an invitation`),
    ).toBeVisible();
    await expect(feed.getByText(/signed in/)).toBeHidden();
    await expect(feed.getByText(/sign-in attempt/)).toBeHidden();

    // my activity: Maya's own failed sign-in, then her successful one
    await screen.getByRole("link", "My activity").tap();
    const mine = screen.getByRole("list", "My activity");
    await expect(mine.getByText("auth.user.sign_in_failed")).toBeVisible();
    await expect(mine.getByText("auth.user.signed_in")).toBeVisible();
    await signOut();

    // the owner's audit log, filtered by actor
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const ownerId = (
      db.prepare("select id from user where email = ?").get(OWNER.email) as {
        id: string;
      }
    ).id;
    db.close();
    const today = new Date().toISOString().slice(0, 10);

    await signIn(OWNER);
    await screen.getByRole("link", "Audit log").tap();
    const table = screen.getByRole("table", "Audit log");
    await screen.getByLabel("From (UTC)").fill(today);
    await screen.getByLabel("To (UTC)").fill(today);
    await screen.getByRole("button", "Apply filters").tap();
    // unfiltered: other people's rows are there too
    await expect(
      table.getByText(`${INVITEE.name} accepted an invitation`),
    ).toBeVisible();
    await expect(table.getByText("support.ticket.created")).toBeVisible();
    await expect(table.getByText("auth.invitation.created")).toBeVisible();

    const everything = await browser.waitForDownload(() =>
      screen.getByRole("button", "Export CSV").tap(),
    );
    expect(everything.suggestedFilename).toBe(`audit-log-${today}-${today}.csv`);
    const allRows = records(await readFile(everything.absolutePath, "utf8"));
    expect(new Set(allRows.map((row) => row.type))).toEqual(
      new Set([
        "auth.invitation.created",
        "auth.invitation.accepted",
        "support.ticket.created",
      ]),
    );

    await screen.getByLabel("Actor ID").fill(ownerId);
    await screen.getByRole("button", "Apply filters").tap();
    // header row plus the owner's one row
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table.getByText("auth.invitation.created")).toBeVisible();
    await expect(table.getByText("support.ticket.created")).toBeHidden();

    const filtered = await browser.waitForDownload(() =>
      screen.getByRole("button", "Export CSV").tap(),
    );
    const csv = await readFile(filtered.absolutePath, "utf8");
    expect(csv.split("\r\n")[0]).toBe(
      "id,occurred_at,type,source,outcome,actor_type,actor_id,actor_email,user_id,subject_type,subject_id,ip_address,user_agent,data",
    );
    const rows = records(csv);
    // exactly the filter's rows: the owner's invitation, none of the others'
    expect(rows).toHaveLength(1);
    expect(rows.map((row) => [row.type, row.actor_id, row.actor_email])).toEqual([
      ["auth.invitation.created", ownerId, OWNER.email],
    ]);
    expect(allRows.length).toBeGreaterThan(rows.length);
  },
);
