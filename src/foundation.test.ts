import { memoryAdapter } from "@better-auth/memory-adapter";
import { createEventBus } from "@byo-oss/core";
import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins/two-factor";
import { describe, expect, it } from "vitest";
import { captureHooks } from "./capture/hooks";
import { ACTIVITY_ERROR_CODES } from "./error-codes";
import { activity } from "./index";
import { ACTIVITY_INSTANCE, instanceOf } from "./instance";
import { createRecorder } from "./record";
import { buildSchema } from "./schema";
import { activityStatements } from "./statements";
import { createActivityStore } from "./store";
import {
  baseAuthOptions,
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
  signIn,
  takeStrictViolations,
  testOrganization,
  wrapAdapter,
} from "./test-utils";

const PREFIX = "[@byo-oss/activity]";

const memoryAuth = (plugins: unknown[]) =>
  betterAuth({
    ...baseAuthOptions,
    database: memoryAdapter({}),
    plugins: plugins as never,
  });

describe("the plugin builds", () => {
  it("has the pinned id, model, endpoints, hooks and error codes", () => {
    const plugin = activity();
    expect(plugin.id).toBe("activity");
    expect(Object.keys(plugin.schema)).toEqual(["activityEvent"]);
    expect(plugin.$ERROR_CODES).toBe(ACTIVITY_ERROR_CODES);
    expect(Object.keys(plugin.endpoints).sort()).toEqual(
      [
        "exportAuditLog",
        "listActivity",
        "listAuditLog",
        "listMyActivity",
        "processActivityRetention",
        "queryActivity",
        "recordActivity",
      ].sort(),
    );
    expect(typeof plugin.record).toBe("function");
    expect(plugin.hooks.before.length).toBeGreaterThanOrEqual(0);
    expect(plugin[ACTIVITY_INSTANCE].options.capture.enabled).toBe(true);
  });

  it("freezes the endpoint paths and methods", () => {
    const { endpoints } = activity();
    const route = (e: { path?: string; options: { method?: unknown } }) => [
      e.options.method,
      e.path,
    ];
    expect(route(endpoints.listActivity)).toEqual(["GET", "/activity/feed"]);
    expect(route(endpoints.listAuditLog)).toEqual(["GET", "/activity/audit"]);
    expect(route(endpoints.exportAuditLog)).toEqual([
      "GET",
      "/activity/audit/export",
    ]);
    expect(route(endpoints.listMyActivity)).toEqual(["GET", "/activity/mine"]);
    for (const key of [
      "recordActivity",
      "queryActivity",
      "processActivityRetention",
    ] as const) {
      expect(endpoints[key].path).toBeUndefined();
    }
  });

  it("declares the schema with the five indexes and no foreign keys", () => {
    const { activityEvent } = buildSchema();
    expect(activityEvent.indexes.map((i) => i.fields)).toEqual([
      ["organizationId", "audience", "occurredAt"],
      ["userId", "audience", "occurredAt"],
      ["organizationId", "actorId", "occurredAt"],
      ["actorId"],
      ["occurredAt"],
    ]);
    for (const field of Object.values(activityEvent.fields)) {
      expect(field).not.toHaveProperty("references");
    }
  });

  it("applies schema renames to a copy", () => {
    const renamed = buildSchema({ activityEvent: { modelName: "audit_log" } });
    expect((renamed.activityEvent as { modelName?: string }).modelName).toBe(
      "audit_log",
    );
    expect(buildSchema().activityEvent).not.toHaveProperty("modelName");
  });

  it("declares the permission statements", () => {
    expect(activityStatements).toEqual({
      activity: ["read", "audit", "export"],
    });
  });

  it("builds a working auth: the instance is found on the plugin and the adapter is the wrapper", async () => {
    const { auth, adapter, instance, flush } = makeAuth();
    expect(instanceOf(auth)).toBe(instance);
    expect(instanceOf(auth.options.plugins)).toBe(instance);
    const context = await auth.$context;
    expect(instance.context).toBe(context);
    expect(context.adapter).toBe(adapter);
    await flush();
  });

  it("works with the bus before init: record is a function the app can put in a bus", () => {
    const plugin = activity();
    const bus = createEventBus([plugin.record]);
    expect(typeof bus).toBe("function");
  });

  it("instanceOf throws without the plugin", () => {
    expect(() => instanceOf([{ id: "organization" }])).toThrow(
      `${PREFIX} this needs the activity plugin installed`,
    );
    expect(() => instanceOf({ options: {} })).toThrow(PREFIX);
  });
});

describe("track", () => {
  it("adds the promise to pending, removes it when it settles, and never rejects", async () => {
    const { instance, flush } = makeAuth();
    let release: (v: number) => void = () => {};
    const slow = new Promise<number>((resolve) => {
      release = resolve;
    });
    const tracked = instance.track(slow);
    expect(instance.pending.size).toBe(1);
    release(7);
    expect(await tracked).toBe(7);
    await flush();
    expect(instance.pending.size).toBe(0);
  });

  it("returns undefined for a rejection and logs it", async () => {
    const { auth, instance, flush } = makeAuth();
    await auth.$context;
    const errors: unknown[][] = [];
    instance.context = {
      ...instance.context,
      logger: {
        ...instance.context?.logger,
        error: (...args: unknown[]) => errors.push(args),
      },
    } as never;
    expect(await instance.track(Promise.reject(new Error("boom")))).toBe(
      undefined,
    );
    await flush();
    expect(instance.pending.size).toBe(0);
    expect(errors).toHaveLength(1);
  });
});

describe("init checks", () => {
  it("throws for a missing organization plugin", async () => {
    const auth = memoryAuth([activity()]);
    await expect(auth.$context).rejects.toThrow(
      `${PREFIX} ORGANIZATION_PLUGIN_REQUIRED`,
    );
  });

  it("throws for organization listed after activity", async () => {
    const auth = memoryAuth([activity(), testOrganization()]);
    await expect(auth.$context).rejects.toThrow(
      `${PREFIX} list organization() before activity()`,
    );
  });

  it("throws for two-factor listed after activity", async () => {
    const auth = memoryAuth([testOrganization(), activity(), twoFactor()]);
    await expect(auth.$context).rejects.toThrow(
      `${PREFIX} list twoFactor() before activity()`,
    );
  });

  it("accepts two-factor listed before activity", async () => {
    const { auth } = makeAuth({ pluginsBefore: [twoFactor()] });
    await expect(auth.$context).resolves.toBeTruthy();
  });

  it("throws on a second init of the same instance", async () => {
    const plugin = activity();
    const first = memoryAuth([testOrganization(), plugin]);
    await first.$context;
    const second = memoryAuth([testOrganization(), plugin]);
    await expect(second.$context).rejects.toThrow(
      `${PREFIX} this activity() instance is already initialised`,
    );
    // the first auth keeps its context
    expect(plugin[ACTIVITY_INSTANCE].context).toBe(await first.$context);
  });
});

describe("byo", () => {
  it("declares sweep and deleteOrganizationData by default", () => {
    const { byo } = activity();
    expect(typeof byo.sweep).toBe("function");
    expect(
      typeof (byo as { deleteOrganizationData?: unknown })
        .deleteOrganizationData,
    ).toBe("function");
  });

  it("omits deleteOrganizationData with organizationCleanup: false", () => {
    const { byo } = activity({ organizationCleanup: false });
    expect(typeof byo.sweep).toBe("function");
    expect(byo).not.toHaveProperty("deleteOrganizationData");
  });

  it("registers the org cleanup hook only with cleanup on", () => {
    const on = activity({ capture: false });
    const off = activity({ capture: false, organizationCleanup: false });
    expect(on.hooks.after).toHaveLength(1);
    expect(off.hooks.after).toHaveLength(0);
  });
});

describe("the stubs build", () => {
  it("builds with capture on and every stub in place", async () => {
    const { auth, flush } = makeAuth({ activity: { capture: true } });
    await auth.$context;
    await flush();
  });

  it("returns well-formed objects from the construction-time stubs", () => {
    const { instance } = makeAuth();
    const hooks = captureHooks(instance, []);
    for (const hook of [...hooks.before, ...hooks.after]) {
      expect(hook.matcher({ context: {} } as never)).toBe(false);
      expect(typeof hook.handler).toBe("function");
    }
    const store = createActivityStore(async () => {
      throw new Error("no adapter at construction");
    });
    for (const method of [
      "insert",
      "findMany",
      "deleteMany",
      "updateMany",
      "userExists",
      "orgExists",
      "isMember",
      "userIdByEmail",
      "users",
      "memberEmails",
    ] as const) {
      expect(typeof store[method]).toBe("function");
    }
    expect(typeof createRecorder(instance)).toBe("function");
  });
});

describe("the harness", () => {
  it("seeds users, organizations and members, and signs in again", async () => {
    const { auth } = makeAuth();
    const { organizationId, owner } = await seedOrg(auth);
    const member = await seedUser(auth);
    const added = await seedMember(auth, {
      organizationId,
      userId: member.user.id,
      role: "member",
    });
    expect(added.organizationId).toBe(organizationId);
    const headers = await signIn(auth, member.user.email);
    const session = await auth.api.getSession({ headers });
    expect(session?.user.id).toBe(member.user.id);
    expect(owner.user.id).not.toBe(member.user.id);
  });

  it("runs the before hook on every call, and the strict wrapper rejects an unbounded findMany", async () => {
    const seen: string[] = [];
    const { adapter } = makeAuth({
      adapter: {
        before: (call) => void seen.push(`${call.method} ${call.model}`),
      },
    });
    await adapter.findMany({ model: "activityEvent", limit: 1 });
    expect(seen).toEqual(["findMany activityEvent"]);
    await expect(adapter.findMany({ model: "activityEvent" })).rejects.toThrow(
      "without limit",
    );
    await expect(
      adapter.findMany({
        model: "activityEvent",
        limit: 5,
        where: [
          {
            field: "type",
            operator: "in",
            value: Array.from({ length: 91 }, (_, i) => `t${i}`),
          },
        ],
      }),
    ).rejects.toThrow("allowed 1..90");
    await expect(
      adapter.findMany({
        model: "activityEvent",
        limit: 5,
        where: [
          {
            field: "type",
            operator: "in",
            value: Array.from({ length: 90 }, (_, i) => `t${i}`),
          },
          {
            field: "organizationId",
            operator: "in",
            value: Array.from({ length: 10 }, (_, i) => `o${i}`),
          },
        ],
      }),
    ).rejects.toThrow("bound parameters");
    expect(takeStrictViolations()).toHaveLength(3);
  });

  it('leaves the adapter bare with adapter: "memory"', async () => {
    const { adapter } = makeAuth({ adapter: "memory" });
    await expect(adapter.findMany({ model: "activityEvent" })).resolves.toEqual(
      [],
    );
  });

  it("wrapAdapter hands a transaction's adapter to the callback wrapped", async () => {
    const calls: string[] = [];
    const base = {
      findMany: async (_args: unknown) => [],
      transaction: async (cb: (trx: unknown) => Promise<unknown>) =>
        cb({ findMany: async (_args: unknown) => [] }),
    };
    const wrapped = wrapAdapter(base as never, {
      before: (call) => void calls.push(call.scope),
    });
    await (wrapped as never as typeof base).transaction(async (trx) => {
      await (trx as typeof base).findMany({ model: "user" });
    });
    expect(calls).toEqual(["trx"]);
  });
});
