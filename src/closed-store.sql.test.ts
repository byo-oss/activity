import { describe, expect, it, vi } from "vitest";
import { writeActivity } from "./store";
import { createSqlTestAuth } from "./test-sql";
import { seedOrg } from "./test-utils";

// A write that is still pending when the app closes its PGlite database
// fails once and is logged: activity's write path has no loop, and a closed
// driver or PGlite rejects every query. Run this file under `timeout`: a
// hang here is a CPU spin, which vitest's per-test timeout can't interrupt.
describe("a write pending when the database closes, on PGlite", () => {
  it("a captured deferred write fails once, logged, and the pending set drains", async () => {
    const harness = await createSqlTestAuth({ activity: { capture: true } });
    const { auth, instance, flush } = harness;
    await auth.$context;
    const { organizationId, owner } = await seedOrg(auth);
    const invitation = await auth.api.createInvitation({
      body: { email: "guest@acme.test", role: "member", organizationId },
      headers: owner.headers,
    });
    await flush();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await auth.api.cancelInvitation({
        body: { invitationId: invitation.id },
        headers: owner.headers,
      });
      expect(instance.pending.size).toBe(1);
      await harness.close();
      await Promise.all([...instance.pending]);
      expect(instance.pending.size).toBe(0);
      const failures = log.mock.calls.filter((call) =>
        call
          .join(" ")
          .includes("writing a auth.invitation.canceled row failed"),
      );
      expect(failures).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  }, 10_000);

  it("a direct writeActivity returns failed when the database closes before its insert", async () => {
    const harness = await createSqlTestAuth();
    await harness.auth.$context;
    const { organizationId } = await seedOrg(harness.auth);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const write = writeActivity(harness.instance, {
        type: "acme.deal.closed",
        source: "bus",
        occurredAt: new Date(),
        organizationId,
        actorType: "system",
        actorId: null,
        userId: null,
        subjectType: "deal",
        subjectId: "deal_1",
        data: {},
        outcome: "ok",
        ipAddress: null,
        userAgent: null,
      });
      await harness.close();
      expect(await write).toEqual({ id: null, reason: "failed" });
    } finally {
      log.mockRestore();
    }
  }, 10_000);

  // PGlite 0.5.10 spins at 100% CPU, forever, in `execProtocolRawSync` (its
  // `while (readOffset < message.length ...)` loop around
  // `_PostgresMainLoopOnce`, which swallows the ExitStatus the closed module
  // throws on every pass) when `close()` runs while two queries are in
  // flight. It needs no activity code: a deferred write plus any other query
  // is enough. Un-skip to reproduce, under `timeout`; the spin blocks vitest's
  // own timeout.
  it.skip("PGlite: close() with two queries in flight never returns (upstream)", async () => {
    const harness = await createSqlTestAuth({ activity: { capture: true } });
    const { auth, instance, flush } = harness;
    await auth.$context;
    const { organizationId, owner } = await seedOrg(auth);
    const invitation = await auth.api.createInvitation({
      body: { email: "guest@acme.test", role: "member", organizationId },
      headers: owner.headers,
    });
    await flush();
    await auth.api.cancelInvitation({
      body: { invitationId: invitation.id },
      headers: owner.headers,
    });
    const other = harness.pglite.query("select 1").catch(() => {});
    await harness.close(); // never returns: the worker spins here
    await Promise.all([...instance.pending, other]);
  }, 10_000);
});
