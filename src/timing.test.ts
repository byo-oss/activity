import { memoryAdapter } from "@better-auth/memory-adapter";
import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins/two-factor";
import { describe, expect, it, vi } from "vitest";
import { activity } from "./index";
import {
  type AnyTestAuth,
  baseAuthOptions,
  makeAuth,
  seedUser,
  signIn,
  TEST_PASSWORD,
  testOrganization,
} from "./test-utils";
import { failActivityStore, hangActivityStore } from "./testing";

// Capture never holds or fails the request.

const PREFIX = "[@byo-oss/activity]";

/** Rejects when `promise` takes longer than `ms`: a held request fails here, not on the test timeout. */
function within<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms),
    ),
  ]);
}

async function captureAuth(config: Parameters<typeof makeAuth>[0] = {}) {
  const made = makeAuth({
    ...config,
    activity: { capture: true, ...config.activity },
  });
  const auth = made.auth as unknown as AnyTestAuth;
  await auth.$context;
  // activity logs through the context `init` captured
  const context = made.instance.context;
  if (!context) throw new Error("init didn't run");
  const logged = vi.spyOn(context.logger, "error");
  return { ...made, auth, logged };
}

const loggedText = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((call) => String(call[0])).join("\n");

describe("a hung activity store holds no request", () => {
  // each test hangs its own auth and never flushes it: a write started
  // while hung never settles

  it("/sign-in/email resolves for a known email while its write hangs", async () => {
    const { auth, instance } = await captureAuth();
    const alice = await seedUser(auth);
    hangActivityStore(auth as never);
    const response: Response = await within(
      auth.api.signInEmail({
        body: { email: alice.user.email, password: TEST_PASSWORD },
        asResponse: true,
      }),
    );
    expect(response.status).toBe(200);
    expect(instance.pending.size).toBeGreaterThanOrEqual(1);
  });

  it("/sign-in/email resolves for an unknown email while its lookup hangs", async () => {
    const { auth, instance } = await captureAuth();
    hangActivityStore(auth as never);
    const response: Response = await within(
      auth.api.signInEmail({
        body: { email: "nobody@acme.test", password: TEST_PASSWORD },
        asResponse: true,
      }),
    );
    expect(response.status).toBe(401);
    expect(instance.pending.size).toBeGreaterThanOrEqual(1);
  });

  it("/sign-out resolves while its write hangs", async () => {
    const { auth, instance } = await captureAuth();
    const alice = await seedUser(auth);
    hangActivityStore(auth as never);
    const response: Response = await within(
      auth.api.signOut({ headers: alice.headers, asResponse: true }),
    );
    expect(response.status).toBe(200);
    expect(instance.pending.size).toBeGreaterThanOrEqual(1);
  });
});

describe("a failing capture is logged and the request succeeds", () => {
  it("with failActivityStore, a throwing before snapshot is logged and /sign-out still succeeds", async () => {
    const { auth, logged, flush } = await captureAuth();
    const alice = await seedUser(auth);
    const restore = failActivityStore(auth as never);
    const response: Response = await within(
      auth.api.signOut({ headers: alice.headers, asResponse: true }),
    );
    await flush();
    restore();
    expect(response.status).toBe(200);
    expect(loggedText(logged)).toContain(
      `${PREFIX} a capture snapshot failed on /sign-out`,
    );
  });

  it("a throwing adapter is logged and the request succeeds", async () => {
    const { auth, logged, flush } = await captureAuth({
      adapter: {
        before: (call) => {
          if (call.model === "activityEvent" && call.method === "create") {
            throw new Error("adapter down");
          }
        },
      },
    });
    const alice = await seedUser(auth);
    const response: Response = await auth.api.signInEmail({
      body: { email: alice.user.email, password: TEST_PASSWORD },
      asResponse: true,
    });
    await flush();
    expect(response.status).toBe(200);
    expect(loggedText(logged)).toContain(
      `${PREFIX} writing a auth.user.signed_in row failed`,
    );
  });

  it("a throwing classify is logged and the request succeeds", async () => {
    const { auth, logged, flush } = await captureAuth({
      activity: {
        classify: () => {
          throw new Error("classify broke");
        },
      },
    });
    const alice = await seedUser(auth);
    const headers = await signIn(auth, alice.user.email);
    const response: Response = await auth.api.signOut({
      headers,
      asResponse: true,
    });
    await flush();
    expect(response.status).toBe(200);
    expect(loggedText(logged)).toContain(
      `${PREFIX} writing a auth.user.signed_out row failed`,
    );
  });

  it("a throwing onRecord is logged and the request succeeds", async () => {
    const { auth, logged, flush } = await captureAuth({
      activity: {
        onRecord: () => {
          throw new Error("onRecord broke");
        },
      },
    });
    const alice = await seedUser(auth);
    const response: Response = await auth.api.signOut({
      headers: alice.headers,
      asResponse: true,
    });
    await flush();
    expect(response.status).toBe(200);
    expect(loggedText(logged)).toContain(`${PREFIX} a deferred write failed`);
  });
});

describe("setup errors", () => {
  const memoryAuth = (plugins: unknown[]) =>
    betterAuth({
      ...baseAuthOptions,
      database: memoryAdapter({}),
      plugins: plugins as never,
    });

  it("init throws when two-factor is listed after activity", async () => {
    const auth = memoryAuth([testOrganization(), activity(), twoFactor()]);
    await expect(auth.$context).rejects.toThrow(
      `${PREFIX} list twoFactor() before activity()`,
    );
  });

  it("init throws when the organization plugin is missing", async () => {
    const auth = memoryAuth([activity()]);
    await expect(auth.$context).rejects.toThrow(
      `${PREFIX} ORGANIZATION_PLUGIN_REQUIRED`,
    );
  });

  it("init throws when one instance is initialised twice", async () => {
    const plugin = activity();
    await memoryAuth([testOrganization(), plugin]).$context;
    await expect(
      memoryAuth([testOrganization(), plugin]).$context,
    ).rejects.toThrow(
      `${PREFIX} this activity() instance is already initialised`,
    );
  });

  it("the factory throws on retentionDays: 0 and an unknown capture.exclude entry", () => {
    expect(() => activity({ retentionDays: 0 })).toThrow(
      `${PREFIX} retentionDays must be an integer of at least 1`,
    );
    expect(() =>
      activity({ capture: { exclude: ["auth.user.made_up" as never] } }),
    ).toThrow(`${PREFIX} capture.exclude has an unknown activity type`);
  });
});
