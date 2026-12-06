import { describe, expect, it } from "vitest";
import { audienceFor } from "./audience";
import { writeActivity } from "./store";
import {
  type AnyTestAuth,
  getContext,
  makeAuth,
  seedOrg,
  seedUser,
} from "./test-utils";
import type { ActivityDraft, Classify } from "./types";

// The audience rules. Every expected value is written from the rule table,
// never computed.

const ORG = "org_1";
const USER = "user_1";

function draft(overrides: Partial<ActivityDraft> = {}): ActivityDraft {
  return {
    type: "acme.thing.happened",
    source: "bus",
    occurredAt: new Date("2026-12-01T00:00:00.000Z"),
    organizationId: ORG,
    actorType: "user",
    actorId: "actor_1",
    userId: null,
    subjectType: "thing",
    subjectId: "thing_1",
    data: {},
    outcome: "ok",
    ipAddress: null,
    userAgent: null,
    ...overrides,
  };
}

type Expected = "organization" | "admin" | "user" | "drop" | "invalid";

function decide(d: ActivityDraft, classify?: Classify): Expected {
  const result = audienceFor(d, classify);
  if ("drop" in result) return "drop";
  if ("invalid" in result) return "invalid";
  return result.audience;
}

describe("audienceFor: one case per rule", () => {
  const cases: [string, ActivityDraft, Expected, Classify?][] = [
    // 1
    [
      "1. classify's answer wins",
      draft({ type: "auth.invitation.accepted" }),
      "admin",
      () => "admin",
    ],
    [
      "1. classify returning null drops",
      draft({ type: "auth.invitation.accepted" }),
      "drop",
      () => null,
    ],
    [
      "1. classify returning undefined falls through to the table",
      draft({ type: "auth.invitation.accepted" }),
      "organization",
      () => undefined,
    ],
    // 2
    [
      "2. support.note.added drops",
      draft({ type: "support.note.added" }),
      "drop",
    ],
    [
      "2. a note mention drops",
      draft({
        type: "support.agent.mentioned",
        userId: "agent_1",
        data: { kind: "note" },
      }),
      "drop",
    ],
    // 3
    [
      "3. notifications.* drops",
      draft({ type: "notifications.preference.updated", userId: USER }),
      "drop",
    ],
    // 4
    ...(
      [
        "support.ticket.created",
        "support.ticket.status_changed",
        "support.ticket.merged",
        "support.customer.replied",
        "support.agent.replied",
      ] as const
    ).map((type): [string, ActivityDraft, Expected] => [
      `4. private ${type} goes to the requester`,
      draft({ type, userId: USER, data: { visibility: "private" } }),
      "user",
    ]),
    // 5
    [
      "5. private support.ticket.assigned drops",
      draft({
        type: "support.ticket.assigned",
        userId: "agent_1",
        data: { visibility: "private" },
      }),
      "drop",
    ],
    [
      "5. private support.agent.mentioned drops",
      draft({
        type: "support.agent.mentioned",
        userId: "agent_1",
        data: { visibility: "private", kind: "reply" },
      }),
      "drop",
    ],
    // 4-5: a support row is private unless visibility is exactly "organization"
    [
      "4. support.ticket.created with no visibility goes to the requester",
      draft({ type: "support.ticket.created", userId: USER }),
      "user",
    ],
    [
      "4. support.customer.replied with an unknown visibility goes to the requester",
      draft({
        type: "support.customer.replied",
        userId: USER,
        data: { visibility: "public" },
      }),
      "user",
    ],
    [
      "5. support.ticket.assigned with no visibility drops",
      draft({ type: "support.ticket.assigned", userId: "agent_1" }),
      "drop",
    ],
    [
      "5. support.agent.mentioned with an unknown visibility drops",
      draft({
        type: "support.agent.mentioned",
        userId: "agent_1",
        data: { visibility: "Organization", kind: "reply" },
      }),
      "drop",
    ],
    // 6
    [
      "6. an app row's explicit audience",
      draft({
        source: "app",
        type: "acme.deal.closed",
        audience: "organization",
      }),
      "organization",
    ],
    [
      "6. an app row's explicit user audience",
      draft({
        source: "app",
        type: "auth.member.added",
        audience: "user",
        userId: USER,
      }),
      "user",
    ],
    [
      "6. a bus row can't pick its audience",
      draft({ type: "acme.deal.closed", audience: "organization" }),
      "admin",
    ],
    // 7
    [
      "7. a personal auth type with an org is user",
      draft({ source: "capture", type: "auth.passkey.added", userId: USER }),
      "user",
    ],
    [
      "7. a personal app-only auth type is user",
      draft({
        source: "app",
        type: "auth.user.password_reset",
        organizationId: null,
        userId: USER,
      }),
      "user",
    ],
    // 8
    [
      "8. a user-owned API key with no org goes to its owner",
      draft({
        source: "capture",
        type: "auth.api_key.created",
        organizationId: null,
        userId: USER,
      }),
      "user",
    ],
    [
      "8. an SSO provider with no org goes to the actor",
      draft({
        source: "capture",
        type: "auth.sso_provider.registered",
        organizationId: null,
        userId: "actor_1",
      }),
      "user",
    ],
    // 9
    [
      "9. a refused admin call with a stripped org",
      draft({
        source: "capture",
        type: "auth.member.role_changed",
        organizationId: null,
        userId: "actor_1",
        outcome: "FORBIDDEN",
      }),
      "user",
    ],
    [
      "9. a refused invitation acceptance with no org (before rule 10)",
      draft({
        source: "capture",
        type: "auth.invitation.accepted",
        organizationId: null,
        userId: "actor_1",
        outcome: "INVITATION_NOT_FOUND",
      }),
      "user",
    ],
    // 10
    [
      "10. auth.member.added that succeeded",
      draft({ source: "app", type: "auth.member.added", userId: USER }),
      "organization",
    ],
    [
      "10. entitlements.usage.limit_reached",
      draft({ type: "entitlements.usage.limit_reached" }),
      "organization",
    ],
    ...(
      [
        "support.ticket.created",
        "support.ticket.status_changed",
        "support.ticket.assigned",
        "support.ticket.merged",
        "support.customer.replied",
        "support.agent.replied",
      ] as const
    ).map((type): [string, ActivityDraft, Expected] => [
      `10. org-visible ${type}`,
      draft({ type, userId: USER, data: { visibility: "organization" } }),
      "organization",
    ]),
    [
      "10. a failed auth.invitation.accepted with an org falls to rule 12",
      draft({
        source: "capture",
        type: "auth.invitation.accepted",
        userId: USER,
        outcome: "FORBIDDEN",
      }),
      "admin",
    ],
    [
      "10. an org-visible support.agent.mentioned (not a note) isn't org-safe",
      draft({
        type: "support.agent.mentioned",
        userId: "agent_1",
        data: { visibility: "organization", kind: "reply" },
      }),
      "admin",
    ],
    // 11
    [
      "11. no org, with a userId",
      draft({
        type: "acme.profile.updated",
        organizationId: null,
        userId: USER,
      }),
      "user",
    ],
    // 12
    [
      "12. another admin auth type with an org",
      draft({
        source: "capture",
        type: "auth.member.role_changed",
        userId: USER,
      }),
      "admin",
    ],
    [
      "12. an entitlements override",
      draft({ type: "entitlements.override.granted" }),
      "admin",
    ],
    [
      "12. an app row with no audience",
      draft({ source: "app", type: "acme.deal.closed" }),
      "admin",
    ],
  ];

  it.each(cases)("%s", (_name, d, expected, classify) => {
    expect(decide(d, classify)).toBe(expected);
  });
});

describe("audienceFor: worked examples", () => {
  it("a note-mention isn't stored for the mentioned agent", () => {
    expect(
      decide(
        draft({
          type: "support.agent.mentioned",
          userId: "agent_1",
          data: { kind: "note", visibility: "organization" },
        }),
      ),
    ).toBe("drop");
  });

  it("notifications.notification.created with an org is dropped", () => {
    expect(
      decide(
        draft({ type: "notifications.notification.created", userId: USER }),
      ),
    ).toBe("drop");
  });

  it("a sign-in with an active org is user", () => {
    expect(
      decide(
        draft({ source: "capture", type: "auth.user.signed_in", userId: USER }),
      ),
    ).toBe("user");
  });

  it("impersonation with no org reaches the impersonated user", () => {
    expect(
      decide(
        draft({
          source: "capture",
          type: "auth.impersonation.started",
          organizationId: null,
          actorId: "admin_1",
          userId: "impersonated_1",
        }),
      ),
    ).toBe("user");
  });

  it("entitlements.plan.changed is admin", () => {
    expect(
      decide(
        draft({
          type: "entitlements.plan.changed",
          data: { status: "past_due" },
        }),
      ),
    ).toBe("admin");
  });

  it("auth.invitation.accepted is organization", () => {
    expect(
      decide(
        draft({
          source: "capture",
          type: "auth.invitation.accepted",
          userId: USER,
        }),
      ),
    ).toBe("organization");
  });

  it("an unknown bus type with an org is admin", () => {
    expect(decide(draft({ type: "billing.invoice.paid" }))).toBe("admin");
  });

  it("a refused admin call with a stripped org lands in the actor's own history", () => {
    expect(
      decide(
        draft({
          source: "capture",
          type: "auth.member.removed",
          organizationId: null,
          actorId: "actor_1",
          userId: "actor_1",
          outcome: "FORBIDDEN",
        }),
      ),
    ).toBe("user");
  });

  it("a failed sign-in for an unknown email (no userId) is dropped", () => {
    expect(
      decide(
        draft({
          source: "capture",
          type: "auth.user.sign_in_failed",
          organizationId: null,
          actorType: "system",
          actorId: null,
          userId: null,
          outcome: "INVALID_EMAIL_OR_PASSWORD",
        }),
      ),
    ).toBe("drop");
  });
});

describe("audienceFor: the invariant", () => {
  it("drops a user row with no userId", () => {
    expect(
      decide(
        draft({
          type: "support.ticket.created",
          userId: null,
          data: { visibility: "private" },
        }),
      ),
    ).toBe("drop");
  });

  it("drops an admin row with no org", () => {
    expect(
      decide(draft({ type: "billing.invoice.paid", organizationId: null })),
    ).toBe("drop");
  });

  it("rejects an app row with no audience and no org or userId", () => {
    expect(
      decide(
        draft({
          source: "app",
          type: "acme.deal.closed",
          organizationId: null,
        }),
      ),
    ).toBe("invalid");
  });

  it("rejects an app row with audience organization and no org", () => {
    expect(
      decide(
        draft({
          source: "app",
          type: "acme.deal.closed",
          audience: "organization",
          organizationId: null,
          userId: USER,
        }),
      ),
    ).toBe("invalid");
  });

  it("rejects an app row with audience user and no userId", () => {
    expect(
      decide(
        draft({ source: "app", type: "acme.deal.closed", audience: "user" }),
      ),
    ).toBe("invalid");
  });

  it("checks classify's answer: a user audience with no userId", () => {
    expect(decide(draft(), () => "user")).toBe("drop");
    expect(decide(draft({ source: "app" }), () => "user")).toBe("invalid");
  });

  it("checks classify's answer: an organization audience with no org", () => {
    expect(
      decide(
        draft({ organizationId: null, userId: USER }),
        () => "organization",
      ),
    ).toBe("drop");
  });

  it("classify returning null drops an app row, never rejects it", () => {
    expect(decide(draft({ source: "app" }), () => null)).toBe("drop");
  });
});

describe("writeActivity applies the audience", () => {
  async function rows(auth: AnyTestAuth) {
    const ctx = await getContext(auth);
    return ctx.adapter.findMany<{ id: string; type: string; audience: string }>(
      { model: "activityEvent", limit: 100 },
    );
  }

  it("rejects a failing app row with ACTIVITY_AUDIENCE_INVALID and stores nothing", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    const result = await writeActivity(
      instance,
      draft({
        source: "app",
        type: "acme.deal.closed",
        audience: "organization",
        organizationId: null,
      }),
    );
    expect(result).toEqual({
      id: null,
      reason: "invalid",
      code: "ACTIVITY_AUDIENCE_INVALID",
    });
    expect(await rows(auth)).toEqual([]);
  });

  it("stores no note-mention, and stores the audience the table gives", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    const { organizationId } = await seedOrg(auth);
    const agent = await seedUser(auth);
    expect(
      await writeActivity(
        instance,
        draft({
          type: "support.agent.mentioned",
          organizationId,
          userId: agent.user.id,
          data: { kind: "note" },
        }),
      ),
    ).toEqual({ id: null, reason: "dropped" });
    const accepted = await writeActivity(
      instance,
      draft({
        source: "capture",
        type: "auth.invitation.accepted",
        organizationId,
        userId: agent.user.id,
      }),
    );
    expect(await rows(auth)).toEqual([
      expect.objectContaining({
        id: (accepted as { id: string }).id,
        type: "auth.invitation.accepted",
        audience: "organization",
      }),
    ]);
  });

  it("uses the classify option", async () => {
    const { auth, instance } = makeAuth({
      activity: {
        classify: (d) =>
          d.type === "acme.deal.closed" ? "organization" : undefined,
      },
    });
    await auth.$context;
    const { organizationId } = await seedOrg(auth);
    await writeActivity(
      instance,
      draft({ type: "acme.deal.closed", organizationId }),
    );
    await writeActivity(
      instance,
      draft({ type: "acme.deal.lost", organizationId }),
    );
    const stored = await rows(auth);
    expect(Object.fromEntries(stored.map((r) => [r.type, r.audience]))).toEqual(
      {
        "acme.deal.closed": "organization",
        "acme.deal.lost": "admin",
      },
    );
  });
});

describe("the audience reaches the readers", () => {
  it("a private ticket's rows never reach listActivity for another member", async () => {
    const { auth, instance } = makeAuth();
    await auth.$context;
    const { organizationId } = await seedOrg(auth);
    const requester = await seedUser(auth);
    const other = await seedUser(auth);
    for (const user of [requester, other]) {
      await auth.api.addMember({
        body: { organizationId, userId: user.user.id, role: "member" },
      });
    }
    const ticket = (id: string, visibility: string, type: string) =>
      draft({
        type,
        organizationId,
        actorId: requester.user.id,
        userId: requester.user.id,
        subjectType: "ticket",
        subjectId: id,
        data: { visibility },
      });
    const written = [
      await writeActivity(
        instance,
        ticket("t_private", "private", "support.ticket.created"),
      ),
      await writeActivity(
        instance,
        ticket("t_private", "private", "support.customer.replied"),
      ),
      await writeActivity(
        instance,
        ticket("t_public", "organization", "support.ticket.created"),
      ),
    ];
    for (const result of written) expect(result.id).toEqual(expect.any(String));

    const feed = await auth.api.listActivity({
      query: { organizationId },
      headers: other.headers,
    });
    // the public ticket shows, so the feed is read; the private one never does
    expect(feed.items.map((i) => i.subjectId)).toEqual(["t_public"]);
    // the private rows are the requester's own history
    const mine = await auth.api.listMyActivity({
      query: {},
      headers: requester.headers,
    });
    expect(mine.items.map((i) => i.type).sort()).toEqual([
      "support.customer.replied",
      "support.ticket.created",
    ]);
  });
});
