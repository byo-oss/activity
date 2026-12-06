import { describe, expect, it } from "vitest";
import { activity } from "./index";
import { ACTIVITY_DEFAULTS, resolveOptions } from "./options";
import { AUTH_ACTIVITY_TYPES, AUTH_APP_ACTIVITY_TYPES } from "./types";

const PREFIX = "[@byo-oss/activity]";

describe("resolveOptions defaults", () => {
  it("applies the defaults to no options", () => {
    const resolved = resolveOptions();
    expect(resolved.capture.enabled).toBe(true);
    expect([...resolved.capture.exclude]).toEqual([]);
    expect(resolved.retentionDays).toBeNull();
    expect(resolved.organizationCleanup).toBe(true);
    expect(resolved.recordIp).toBe(true);
    expect(resolved.authorize).toBeNull();
    expect(resolved.classify).toBeNull();
    expect(resolved.onRecord).toBeNull();
    expect(resolved.onEvent).toBeNull();
    expect(ACTIVITY_DEFAULTS.capture).toBe(true);
  });

  it("keeps what the app sets", () => {
    const onRecord = () => {};
    const resolved = resolveOptions({
      retentionDays: 30,
      capture: { exclude: ["auth.user.signed_out"] },
      organizationCleanup: false,
      recordIp: false,
      onRecord,
    });
    expect(resolved.retentionDays).toBe(30);
    expect(resolved.capture.enabled).toBe(true);
    expect(resolved.capture.exclude.has("auth.user.signed_out")).toBe(true);
    expect(resolved.organizationCleanup).toBe(false);
    expect(resolved.recordIp).toBe(false);
    expect(resolved.onRecord).toBe(onRecord);
  });

  it("turns capture off with false", () => {
    expect(resolveOptions({ capture: false }).capture.enabled).toBe(false);
  });

  it("accepts every captured and app-only type in capture.exclude", () => {
    const resolved = resolveOptions({
      capture: {
        exclude: [...AUTH_ACTIVITY_TYPES, ...AUTH_APP_ACTIVITY_TYPES],
      },
    });
    expect(resolved.capture.exclude.size).toBe(
      AUTH_ACTIVITY_TYPES.length + AUTH_APP_ACTIVITY_TYPES.length,
    );
  });
});

describe("resolveOptions validation", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "30"])(
    "rejects retentionDays %s",
    (value) => {
      expect(() => resolveOptions({ retentionDays: value as number })).toThrow(
        /^\[@byo-oss\/activity\] retentionDays must be/,
      );
    },
  );

  it("rejects an unknown capture.exclude entry", () => {
    expect(() =>
      resolveOptions({
        capture: { exclude: ["auth.user.made_up" as never] },
      }),
    ).toThrow(`${PREFIX} capture.exclude has an unknown activity type`);
    expect(() =>
      resolveOptions({ capture: { exclude: [42 as never] } }),
    ).toThrow(PREFIX);
  });

  it("rejects a capture.exclude that is not a list", () => {
    expect(() =>
      resolveOptions({ capture: { exclude: "auth.user.signed_in" as never } }),
    ).toThrow(`${PREFIX} capture.exclude must be an array`);
  });

  it("rejects a bad capture value", () => {
    expect(() => resolveOptions({ capture: "yes" as never })).toThrow(
      `${PREFIX} capture must be`,
    );
  });

  it.each(["onEvent", "onRecord", "authorize", "classify"])(
    "rejects a %s that is not a function",
    (name) => {
      expect(() => resolveOptions({ [name]: "nope" } as never)).toThrow(
        `${PREFIX} ${name} must be a function`,
      );
    },
  );

  it.each(["organizationCleanup", "recordIp"])(
    "rejects a %s that is not a boolean",
    (name) => {
      expect(() => resolveOptions({ [name]: "false" } as never)).toThrow(
        `${PREFIX} ${name} must be true or false`,
      );
    },
  );

  it("is thrown when the plugin is created", () => {
    expect(() => activity({ retentionDays: 0 })).toThrow(PREFIX);
  });
});
