// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityClient } from "../client";
import {
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
  type TestRole,
  type TestUser,
} from "../test-utils";
import type { ActivityRow } from "../types";
import { ActivityFeed } from "./activity-feed";
import { type AuditExportFile, AuditLog } from "./audit-log";
import { defaultActivityLabels } from "./labels";

// The components run against a real better-auth server: the client's custom
// fetch hands each request to `auth.handler`, with the caller's cookie.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const BASE = Date.UTC(2026, 10, 1);
let seq = 0;

function row(overrides: Partial<ActivityRow> = {}): ActivityRow {
  seq += 1;
  return {
    id: `row_${String(seq).padStart(5, "0")}`,
    type: "acme.thing.happened",
    source: "app",
    occurredAt: new Date(BASE + seq * 1000),
    recordedAt: new Date(BASE + seq * 1000),
    organizationId: null,
    audience: "organization",
    actorType: "user",
    actorId: null,
    userId: null,
    subjectType: "thing",
    subjectId: `thing_${seq}`,
    data: {},
    outcome: "ok",
    ipAddress: "203.0.113.7",
    userAgent: "Agent/1.0",
    ...overrides,
  };
}

async function setup() {
  const ctx = makeAuth();
  await ctx.auth.$context;
  const { organizationId, owner } = await seedOrg(ctx.auth);
  const as = async (role: TestRole) => {
    const user = await seedUser(ctx.auth);
    await seedMember(ctx.auth, { organizationId, userId: user.user.id, role });
    return user;
  };
  const insert = async (...rows: ActivityRow[]) => {
    for (const r of rows) await ctx.instance.store.insert(r);
  };
  const clientFor = (caller: TestUser) => {
    const urls: string[] = [];
    const client = createAuthClient({
      baseURL: "http://localhost:3000",
      plugins: [organizationClient(), activityClient()],
      fetchOptions: {
        customFetchImpl: async (input, init) => {
          const request = new Request(input, init);
          urls.push(request.url);
          request.headers.set("cookie", caller.headers.get("cookie") ?? "");
          return ctx.auth.handler(request);
        },
      },
    });
    return { client, urls };
  };
  return { ctx, organizationId, owner, as, insert, clientFor };
}

const status = () => screen.getByText(/./, { selector: "[aria-live=polite]" });
const dayOf = (offsetMs: number) =>
  new Date(BASE + offsetMs).toISOString().slice(0, 10);

describe("ActivityFeed", () => {
  it("shows a sentence per row, naming the actor, a deleted user or the system", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(
      row({
        organizationId,
        type: "auth.member.removed",
        actorId: owner.user.id,
      }),
      row({
        organizationId,
        type: "auth.invitation.created",
        actorId: "usr_gone",
        data: { role: "admin" },
      }),
      row({
        organizationId,
        type: "auth.user.sign_in_failed",
        actorType: "system",
        actorId: null,
      }),
      row({ organizationId, type: "acme.thing.happened", actorType: "system" }),
    );
    const { client } = clientFor(owner);
    render(<ActivityFeed client={client} organizationId={organizationId} />);

    const list = await screen.findByRole("list", { name: "Activity" });
    const items = within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    // Newest first.
    expect(items[0]).toContain("acme.thing.happened by System");
    expect(items[1]).toContain("A sign-in attempt for System failed");
    expect(items[2]).toContain("Deleted user invited someone as admin");
    expect(items[3]).toContain(`${owner.user.name} removed a member`);
  });

  it("announces the count in a polite live region as pages load", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(...Array.from({ length: 3 }, () => row({ organizationId })));
    const { client } = clientFor(owner);
    render(
      <ActivityFeed
        client={client}
        organizationId={organizationId}
        limit={2}
      />,
    );

    const live = document.querySelector("[aria-live=polite]");
    expect(live).not.toBeNull();
    expect(live?.textContent).toBe("Loading activity");
    await waitFor(() => expect(live?.textContent).toBe("2+ events"));

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(live?.textContent).toBe("3 events"));
    expect(screen.queryByRole("button", { name: /load more/i })).toBeNull();
    // The same element lived through every change, so each is announced.
    expect(document.querySelector("[aria-live=polite]")).toBe(live);
  });

  it("shows the empty text when there is nothing", async () => {
    const { organizationId, owner, clientFor } = await setup();
    const { client } = clientFor(owner);
    render(<ActivityFeed client={client} organizationId={organizationId} />);
    await waitFor(() => expect(status().textContent).toBe("No activity yet"));
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("says so when the caller may not read the feed", async () => {
    const { organizationId, as, clientFor } = await setup();
    const { client } = clientFor(await as("none"));
    render(<ActivityFeed client={client} organizationId={organizationId} />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      defaultActivityLabels.forbidden,
    );
  });

  it("takes every string from labels, and merges sentences key by key", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(
      row({ organizationId, type: "acme.thing.happened", actorType: "system" }),
      row({
        organizationId,
        type: "auth.member.left",
        actorId: "usr_gone",
      }),
    );
    const { client } = clientFor(owner);
    render(
      <ActivityFeed
        client={client}
        organizationId={organizationId}
        limit={1}
        labels={{
          sentences: {
            "auth.member.left": (i) => `${i.actor} verlässt`,
          },
          unknownType: (i) => `Ereignis ${i.type}`,
          deletedUser: "Gelöschter Nutzer",
          count: ({ count, hasMore }) =>
            `${count}${hasMore ? "+" : ""} Einträge`,
          loadMore: "Mehr laden",
          feedLabel: "Aktivität",
          formatDate: () => "gestern",
        }}
      />,
    );
    const list = await screen.findByRole("list", { name: "Aktivität" });
    expect(list.textContent).toContain("Gelöschter Nutzer verlässt");
    expect(list.textContent).toContain("gestern");
    expect(status().textContent).toBe("1+ Einträge");

    fireEvent.click(screen.getByRole("button", { name: "Mehr laden" }));
    await waitFor(() =>
      expect(list.textContent).toContain("Ereignis acme.thing.happened"),
    );
    // A default sentence not overridden still works next to the override.
    expect(status().textContent).toBe("2 Einträge");
  });

  it("calls onNavigate with the subject, and lets renderItem replace an item", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(
      row({
        organizationId,
        subjectType: "ticket",
        subjectId: "tkt_9",
        type: "support.ticket.created",
        actorType: "system",
      }),
    );
    const { client } = clientFor(owner);
    const onNavigate = vi.fn();
    const { unmount } = render(
      <ActivityFeed
        client={client}
        organizationId={organizationId}
        onNavigate={onNavigate}
      />,
    );
    const link = await screen.findByRole("button", { name: "ticket tkt_9" });
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith(
      { type: "ticket", id: "tkt_9" },
      expect.objectContaining({ subjectId: "tkt_9" }),
    );
    unmount();

    render(
      <ActivityFeed
        client={client}
        organizationId={organizationId}
        renderItem={(item, parts) => (
          <b data-testid="custom">{`${item.subjectId}: ${parts.sentence}`}</b>
        )}
      />,
    );
    expect((await screen.findByTestId("custom")).textContent).toBe(
      "tkt_9: Created ticket tkt_9",
    );
  });

  it("applies className and the part class props", async () => {
    const { organizationId, owner, insert, clientFor } = await setup();
    await insert(row({ organizationId }), row({ organizationId }));
    const { client } = clientFor(owner);
    const { container } = render(
      <ActivityFeed
        client={client}
        organizationId={organizationId}
        limit={1}
        className="outer-x"
        listClassName="list-x"
        itemClassName="item-x"
        statusClassName="status-x"
        buttonClassName="button-x"
      />,
    );
    await screen.findByRole("list");
    expect(container.firstElementChild?.className).toContain("outer-x");
    expect(screen.getByRole("list").className).toContain("list-x");
    expect(screen.getByRole("listitem").className).toContain("item-x");
    expect(status().className).toContain("status-x");
    expect(
      screen.getByRole("button", { name: "Load more" }).className,
    ).toContain("button-x");
  });
});

describe("AuditLog", () => {
  async function auditSetup() {
    const s = await setup();
    const auditor = await s.as("auditor");
    await s.insert(
      row({
        organizationId: s.organizationId,
        type: "auth.member.removed",
        actorId: s.owner.user.id,
        audience: "admin",
        occurredAt: new Date(BASE - 10 * 86400_000),
        ipAddress: "198.51.100.4",
      }),
      row({
        organizationId: s.organizationId,
        type: "auth.api_key.created",
        actorId: "usr_gone",
        audience: "admin",
        outcome: "forbidden",
        occurredAt: new Date(BASE - 5 * 86400_000),
      }),
      row({
        organizationId: s.organizationId,
        type: "auth.user.sign_in_failed",
        actorType: "system",
        outcome: "INVALID_PASSWORD",
        occurredAt: new Date(BASE - 2 * 86400_000),
      }),
    );
    return { ...s, auditor };
  }

  const tableText = () =>
    screen.getByRole("table", { name: "Audit log" }).textContent;

  it("lists rows with actor, email, outcome and IP, naming deleted users and the system", async () => {
    const { organizationId, owner, clientFor } = await auditSetup();
    const { client } = clientFor(owner);
    render(<AuditLog client={client} organizationId={organizationId} />);

    const table = await screen.findByRole("table", { name: "Audit log" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);
    // Newest first.
    expect(rows[0]?.textContent).toContain("System");
    expect(rows[0]?.textContent).toContain("INVALID_PASSWORD");
    expect(rows[1]?.textContent).toContain("Deleted user");
    expect(rows[2]?.textContent).toContain(owner.user.name);
    expect(rows[2]?.textContent).toContain(owner.user.email);
    expect(rows[2]?.textContent).toContain("198.51.100.4");
    expect(status().textContent).toBe("3 events");
  });

  it("filters by type, actor and dates, and announces the new count", async () => {
    const { organizationId, owner, clientFor } = await auditSetup();
    const { client, urls } = clientFor(owner);
    render(<AuditLog client={client} organizationId={organizationId} />);
    await screen.findByRole("table");
    expect(status().textContent).toBe("3 events");

    // The type filter: choose, then apply.
    fireEvent.change(screen.getByLabelText("Event type"), {
      target: { value: "auth.api_key.created" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() => expect(status().textContent).toBe("1 event"));
    expect(tableText()).toContain("auth.api_key.created");
    expect(tableText()).not.toContain("auth.member.removed");
    expect(decodeURIComponent(urls.at(-1) ?? "")).toContain(
      "types=auth.api_key.created",
    );

    // The date range, in UTC days.
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(status().textContent).toBe("3 events"));
    fireEvent.change(screen.getByLabelText("From (UTC)"), {
      target: { value: dayOf(-6 * 86400_000) },
    });
    fireEvent.change(screen.getByLabelText("To (UTC)"), {
      target: { value: dayOf(-3 * 86400_000) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() => expect(status().textContent).toBe("1 event"));
    expect(tableText()).toContain("auth.api_key.created");

    // The actor.
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(status().textContent).toBe("3 events"));
    fireEvent.change(screen.getByLabelText("Actor ID"), {
      target: { value: owner.user.id },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() => expect(status().textContent).toBe("1 event"));
    expect(tableText()).toContain("auth.member.removed");
  });

  it("works from the keyboard: labelled native controls, and Enter in a field applies", async () => {
    const { organizationId, owner, clientFor } = await auditSetup();
    const { client } = clientFor(owner);
    render(<AuditLog client={client} organizationId={organizationId} />);
    await screen.findByRole("table");

    const form = screen.getByRole("form", { name: "Audit log filters" });
    const controls = [
      screen.getByRole("combobox", { name: "Event type" }),
      screen.getByRole("textbox", { name: "Actor ID" }),
      screen.getByLabelText("From (UTC)"),
      screen.getByLabelText("To (UTC)"),
      screen.getByRole("button", { name: "Apply filters" }),
      screen.getByRole("button", { name: "Clear" }),
    ];
    for (const control of controls) {
      expect(form.contains(control)).toBe(true);
      expect(control.getAttribute("tabindex")).not.toBe("-1");
      (control as HTMLElement).focus();
      expect(document.activeElement).toBe(control);
    }

    // Enter in the actor field applies the filters (implicit form submission).
    const actor = screen.getByRole("textbox", { name: "Actor ID" });
    fireEvent.change(actor, { target: { value: owner.user.id } });
    actor.focus();
    fireEvent.keyDown(actor, { key: "Enter", code: "Enter" });
    fireEvent.keyPress(actor, { key: "Enter", code: "Enter", charCode: 13 });
    fireEvent.keyUp(actor, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(status().textContent).toBe("1 event"));
  });

  it("takes strings from labels, and calls onNavigate", async () => {
    const { organizationId, owner, clientFor } = await auditSetup();
    const { client } = clientFor(owner);
    const onNavigate = vi.fn();
    render(
      <AuditLog
        client={client}
        organizationId={organizationId}
        onNavigate={onNavigate}
        labels={{
          tableLabel: "Prüfprotokoll",
          columns: { date: "Datum", actor: "Akteur" },
          typeFilter: "Ereignistyp",
          allTypes: "Alle",
          applyFilters: "Anwenden",
          system: "Das System",
          deletedUser: "Gelöscht",
          count: ({ count }) => `${count} Zeilen`,
          failed: (sentence, outcome) => `${sentence} [${outcome}]`,
          sentences: {
            "auth.api_key.created": (i) =>
              `${i.actor} erzeugte einen Schlüssel`,
          },
        }}
      />,
    );
    const table = await screen.findByRole("table", { name: "Prüfprotokoll" });
    expect(within(table).getByText("Datum")).toBeTruthy();
    expect(within(table).getByText("Akteur")).toBeTruthy();
    expect(within(table).getByText("Outcome")).toBeTruthy();
    expect(table.textContent).toContain("Das System");
    expect(table.textContent).toContain("Gelöscht");
    // A row that did not succeed gets the failed wrapper; the rest keep the default sentence.
    expect(table.textContent).toContain(
      "Gelöscht erzeugte einen Schlüssel [forbidden]",
    );
    expect(table.textContent).toContain("removed a member");
    expect(screen.getByLabelText("Ereignistyp")).toBeTruthy();
    expect(screen.getByRole("option", { name: "Alle" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Anwenden" })).toBeTruthy();
    expect(status().textContent).toBe("3 Zeilen");

    fireEvent.click(within(table).getAllByRole("button")[0] as HTMLElement);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("lets renderRow replace a row's cells", async () => {
    const { organizationId, owner, clientFor } = await auditSetup();
    const { client } = clientFor(owner);
    render(
      <AuditLog
        client={client}
        organizationId={organizationId}
        renderRow={(item) => <td>{`row:${item.type}`}</td>}
      />,
    );
    const table = await screen.findByRole("table");
    expect(table.textContent).toContain("row:auth.member.removed");
    expect(table.textContent).not.toContain("198.51.100.4");
  });

  describe("export", () => {
    const pickRange = () => {
      fireEvent.change(screen.getByLabelText("From (UTC)"), {
        target: { value: dayOf(-11 * 86400_000) },
      });
      fireEvent.change(screen.getByLabelText("To (UTC)"), {
        target: { value: dayOf(0) },
      });
      fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    };

    it("is off, with the reason shown, until both dates are applied", async () => {
      const { organizationId, owner, clientFor } = await auditSetup();
      const { client } = clientFor(owner);
      render(<AuditLog client={client} organizationId={organizationId} />);
      await screen.findByRole("table");

      const csv = screen.getByRole("button", {
        name: "Export CSV",
      }) as HTMLButtonElement;
      expect(csv.disabled).toBe(true);
      expect(screen.getByText(defaultActivityLabels.exportRangeHint).id).toBe(
        csv.getAttribute("aria-describedby"),
      );

      pickRange();
      await waitFor(() => expect(csv.disabled).toBe(false));
      expect(
        screen.queryByText(defaultActivityLabels.exportRangeHint),
      ).toBeNull();

      // Too long a range turns it off again.
      fireEvent.change(screen.getByLabelText("From (UTC)"), {
        target: { value: dayOf(-400 * 86400_000) },
      });
      fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
      await waitFor(() => expect(csv.disabled).toBe(true));
    });

    it("gives each AuditLog on a page its own hint id", async () => {
      const { organizationId, owner, clientFor } = await auditSetup();
      const { client } = clientFor(owner);
      render(
        <>
          <AuditLog client={client} organizationId={organizationId} />
          <AuditLog client={client} organizationId={organizationId} />
        </>,
      );
      await waitFor(() => expect(screen.getAllByRole("table")).toHaveLength(2));

      const hints = screen.getAllByText(defaultActivityLabels.exportRangeHint);
      expect(hints).toHaveLength(2);
      const [first, second] = hints as [HTMLElement, HTMLElement];
      expect(first.id).not.toBe("");
      expect(first.id).not.toBe(second.id);
      const buttons = screen.getAllByRole("button", { name: "Export CSV" });
      expect(buttons[0]?.getAttribute("aria-describedby")).toBe(first.id);
      expect(buttons[1]?.getAttribute("aria-describedby")).toBe(second.id);
    });

    it("downloads the range as CSV", async () => {
      const { organizationId, owner, clientFor } = await auditSetup();
      const { client, urls } = clientFor(owner);
      const files: AuditExportFile[] = [];
      render(
        <AuditLog
          client={client}
          organizationId={organizationId}
          onDownload={(file) => files.push(file)}
        />,
      );
      await screen.findByRole("table");
      pickRange();
      await waitFor(() =>
        expect(
          (
            screen.getByRole("button", {
              name: "Export CSV",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      await waitFor(() => expect(files).toHaveLength(1));

      const [file] = files as [AuditExportFile];
      expect(file.filename).toBe(
        `audit-log-${dayOf(-11 * 86400_000)}-${dayOf(0)}.csv`,
      );
      expect(file.blob.type).toContain("text/csv");
      const lines = (await file.blob.text()).trim().split(/\r?\n/);
      expect(lines[0]).toBe(
        "id,occurred_at,type,source,outcome,actor_type,actor_id,actor_email,user_id,subject_type,subject_id,ip_address,user_agent,data",
      );
      expect(lines).toHaveLength(4);
      expect(lines[1]).toContain("auth.member.removed");
      expect(lines[1]).toContain(owner.user.email);
      const request = new URL(urls.at(-1) ?? "");
      expect(request.pathname).toBe("/api/auth/activity/audit/export");
      expect(request.searchParams.get("format")).toBe("csv");
      expect(request.searchParams.get("organizationId")).toBe(organizationId);
    });

    it("downloads JSON Lines with the type filter applied", async () => {
      const { organizationId, owner, clientFor } = await auditSetup();
      const { client } = clientFor(owner);
      const files: AuditExportFile[] = [];
      render(
        <AuditLog
          client={client}
          organizationId={organizationId}
          onDownload={(file) => files.push(file)}
        />,
      );
      await screen.findByRole("table");
      fireEvent.change(screen.getByLabelText("Event type"), {
        target: { value: "auth.api_key.created" },
      });
      pickRange();
      await waitFor(() =>
        expect(
          (
            screen.getByRole("button", {
              name: "Export JSON Lines",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Export JSON Lines" }),
      );
      await waitFor(() => expect(files).toHaveLength(1));

      const [file] = files as [AuditExportFile];
      expect(file.filename.endsWith(".jsonl")).toBe(true);
      const events = (await file.blob.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events.map((e) => e.action)).toEqual(["auth.api_key.created"]);
    });

    it("saves through the browser when no onDownload is given", async () => {
      const { organizationId, owner, clientFor } = await auditSetup();
      const { client } = clientFor(owner);
      const createObjectURL = vi.fn(() => "blob:test");
      const revokeObjectURL = vi.fn();
      Object.assign(URL, { createObjectURL, revokeObjectURL });
      const clicked: string[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
        function (this: HTMLAnchorElement) {
          clicked.push(`${this.download} ${this.href}`);
        },
      );
      render(<AuditLog client={client} organizationId={organizationId} />);
      await screen.findByRole("table");
      pickRange();
      await waitFor(() =>
        expect(
          (
            screen.getByRole("button", {
              name: "Export CSV",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      await waitFor(() => expect(clicked).toHaveLength(1));
      expect(clicked[0]).toBe(
        `audit-log-${dayOf(-11 * 86400_000)}-${dayOf(0)}.csv blob:test`,
      );
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:test");
    });

    it("says so when the caller may audit but not export", async () => {
      const { organizationId, auditor, clientFor } = await auditSetup();
      const { client } = clientFor(auditor);
      const files: AuditExportFile[] = [];
      render(
        <AuditLog
          client={client}
          organizationId={organizationId}
          onDownload={(file) => files.push(file)}
        />,
      );
      await screen.findByRole("table");
      pickRange();
      await waitFor(() =>
        expect(
          (
            screen.getByRole("button", {
              name: "Export CSV",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        defaultActivityLabels.exportFailed,
      );
      expect(files).toEqual([]);
    });
  });

  it("says so when the caller may not read the audit log", async () => {
    const { organizationId, as, clientFor } = await auditSetup();
    const { client } = clientFor(await as("member"));
    render(<AuditLog client={client} organizationId={organizationId} />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      defaultActivityLabels.forbidden,
    );
  });
});
