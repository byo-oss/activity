import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { apiKey } from "@better-auth/api-key";
import type { HookEndpointContext } from "@better-auth/core";
import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { magicLink } from "better-auth/plugins/magic-link";
import { twoFactor } from "better-auth/plugins/two-factor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureHooks, writeCapture } from "./capture/hooks";
import { accountRules } from "./capture/rules-account";
import type { CaptureDraft, CaptureRule } from "./capture/types";
import { exportActivityData } from "./lifecycle";
import type { ActivityOptions } from "./options";
import {
  type AnyTestAuth,
  getContext,
  makeAuth,
  seedMember,
  seedOrg,
  seedUser,
  TEST_PASSWORD,
  type TestUser,
} from "./test-utils";
import type { ActivityRow } from "./types";

// Each captured personal path, on a real better-auth with the memory
// adapter behind the strict wrapper.

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** A fake GitHub: id tokens and OAuth codes name the profile by email. */
const github = {
  clientId: "test-client",
  clientSecret: "test-secret",
  verifyIdToken: async () => true,
  getUserInfo: async (token: { idToken?: string; accessToken?: string }) => {
    const email = token.idToken ?? token.accessToken ?? "";
    return {
      user: { email, name: email.split("@")[0] ?? email, emailVerified: true },
      // the provider identity lives in the raw profile (GitHub's numeric-ish id)
      data: { id: `gh-${email}`, email } as never,
    };
  },
};

/** The GitHub token endpoint answers with the code as the access token. */
function stubGithubTokenEndpoint() {
  const real = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://github.com/login/oauth/access_token")) {
        const code = new URLSearchParams(String(init?.body ?? "")).get("code");
        return new Response(
          JSON.stringify({
            access_token: code,
            token_type: "bearer",
            scope: "user:email",
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return real(input, init);
    },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

type Sent = { otps: Map<string, string>; magicTokens: Map<string, string> };

function setup(
  config: {
    activity?: ActivityOptions;
    authOptions?: Partial<BetterAuthOptions>;
    twoFactor?: Parameters<typeof twoFactor>[0];
    pluginsAfter?: BetterAuthPlugin[];
  } = {},
) {
  const sent: Sent = { otps: new Map(), magicTokens: new Map() };
  const made = makeAuth({
    activity: { capture: true, ...config.activity },
    authOptions: {
      socialProviders: { github },
      ...config.authOptions,
    },
    pluginsBefore: [
      twoFactor({
        otpOptions: {
          sendOTP: async ({ user, otp }) => {
            sent.otps.set(user.id, otp);
          },
        },
        ...config.twoFactor,
      }),
    ],
    pluginsAfter: [
      magicLink({
        sendMagicLink: async ({ email, token }) => {
          sent.magicTokens.set(email, token);
        },
      }),
      passkey(),
      ...(config.pluginsAfter ?? []),
    ],
  });
  const auth = made.auth as unknown as AnyTestAuth & {
    handler: (request: Request) => Promise<Response>;
  };
  return { ...made, auth, sent };
}

type Made = ReturnType<typeof setup>;

/** The fields of a stored row that capture decides. */
type Captured = Pick<
  ActivityRow,
  | "type"
  | "source"
  | "audience"
  | "outcome"
  | "actorType"
  | "actorId"
  | "userId"
  | "organizationId"
  | "subjectType"
  | "subjectId"
  | "data"
  | "ipAddress"
  | "userAgent"
>;

async function rows(made: Made): Promise<Captured[]> {
  await made.flush();
  const ctx = await getContext(made.auth);
  const stored = await ctx.adapter.findMany<ActivityRow>({
    model: "activityEvent",
    limit: 100,
    sortBy: { field: "occurredAt", direction: "asc" },
  });
  return stored.map((row) => ({
    type: row.type,
    source: row.source,
    audience: row.audience,
    outcome: row.outcome,
    actorType: row.actorType,
    actorId: row.actorId,
    userId: row.userId,
    organizationId: row.organizationId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    data: JSON.parse(JSON.stringify(row.data)),
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
  }));
}

/** The stored rows of one type: for tests that also seed org rows (captured by the org rules). */
async function rowsOf(made: Made, type: string): Promise<Captured[]> {
  return (await rows(made)).filter((row) => row.type === type);
}

/** A personal row about `userId`, acted on by them, from a call with only a cookie. */
function personal(
  userId: string,
  fields: Partial<Captured> & Pick<Captured, "type">,
): Captured {
  return {
    source: "capture",
    audience: "user",
    outcome: "ok",
    actorType: "user",
    actorId: userId,
    userId,
    organizationId: null,
    subjectType: "user",
    subjectId: userId,
    data: {},
    // a call with headers and no forwarding header: better-auth's test fallback
    ipAddress: "127.0.0.1",
    userAgent: null,
    ...fields,
  };
}

const cookieFrom = (headers: Headers, previous?: Headers): Headers => {
  const jar = new Map<string, string>();
  for (const part of previous?.get("cookie")?.split("; ") ?? []) {
    const [name, ...rest] = part.split("=");
    if (name) jar.set(name, rest.join("="));
  }
  for (const cookie of headers.getSetCookie()) {
    const [pair] = cookie.split(";");
    const [name, ...rest] = (pair ?? "").split("=");
    if (!name) continue;
    const value = rest.join("=");
    if (value === "" || /max-age=0/i.test(cookie)) jar.delete(name);
    else jar.set(name, value);
  }
  return new Headers({
    cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
  });
};

async function sessionToken(made: Made, user: TestUser): Promise<string> {
  const session = await made.auth.api.getSession({ headers: user.headers });
  return session.session.token as string;
}

/** Marks the session behind `user.headers` as an admin impersonating them. */
async function impersonate(made: Made, user: TestUser, adminId: string) {
  const ctx = await getContext(made.auth);
  await ctx.adapter.update({
    model: "session",
    where: [{ field: "token", value: await sessionToken(made, user) }],
    update: { impersonatedBy: adminId },
  });
}

/** Signs `user` in with a password while 2FA is on: returns the pending-2FA cookie. */
async function pendingTwoFactor(made: Made, user: TestUser): Promise<Headers> {
  const { headers, response } = await made.auth.api.signInEmail({
    body: { email: user.user.email, password: TEST_PASSWORD },
    returnHeaders: true,
  });
  expect(response.twoFactorRedirect).toBe(true);
  return cookieFrom(headers as Headers);
}

// A software WebAuthn authenticator: "none" attestation, ES256, so the
// passkey plugin's real verify-registration and verify-authentication run.

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function cbor(value: Cbor): Uint8Array {
  const head = (major: number, n: number): number[] => {
    if (n < 24) return [(major << 5) | n];
    if (n < 256) return [(major << 5) | 24, n];
    return [(major << 5) | 25, n >> 8, n & 255];
  };
  if (typeof value === "number") {
    return Uint8Array.from(value >= 0 ? head(0, value) : head(1, -1 - value));
  }
  if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    return Uint8Array.from([...head(3, bytes.length), ...bytes]);
  }
  if (value instanceof Uint8Array) {
    return Uint8Array.from([...head(2, value.length), ...value]);
  }
  const parts = [...value].flatMap(([k, v]) => [...cbor(k), ...cbor(v)]);
  return Uint8Array.from([...head(5, value.size), ...parts]);
}

const b64url = (bytes: Uint8Array | Buffer): string =>
  Buffer.from(bytes).toString("base64url");

const sha256 = (data: Uint8Array | string): Buffer =>
  createHash("sha256").update(data).digest();

class SoftAuthenticator {
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  private readonly credentialId = randomBytes(16);
  private counter = 0;
  constructor(private readonly rpId: string) {}

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(
      JSON.stringify({ type, challenge, origin: "http://localhost:3000" }),
    );
  }

  private authData(flags: number, attested?: Uint8Array): Uint8Array {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    return Uint8Array.from([
      ...sha256(this.rpId),
      flags,
      ...count,
      ...(attested ?? []),
    ]);
  }

  register(challenge: string) {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const coseKey = cbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x ?? "", "base64url")],
        [-3, Buffer.from(jwk.y ?? "", "base64url")],
      ]),
    );
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const attested = Uint8Array.from([
      ...Buffer.alloc(16),
      ...idLength,
      ...this.credentialId,
      ...coseKey,
    ]);
    const attestationObject = cbor(
      new Map<Cbor, Cbor>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", this.authData(0x45, attested)],
      ]),
    );
    const id = b64url(this.credentialId);
    return {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(this.clientData("webauthn.create", challenge)),
        attestationObject: b64url(attestationObject),
        transports: ["internal"],
      },
    };
  }

  authenticate(challenge: string) {
    this.counter += 1;
    const authenticatorData = this.authData(0x05);
    const clientDataJSON = this.clientData("webauthn.get", challenge);
    const signature = sign(
      "sha256",
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      this.keys.privateKey,
    );
    const id = b64url(this.credentialId);
    return {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authenticatorData),
        signature: b64url(signature),
      },
    };
  }
}

/** The raw TOTP secret behind an `otpauth://` URI (its `secret` is unpadded base32). */
function totpSecret(totpURI: string): string {
  const encoded = new URL(totpURI).searchParams.get("secret") ?? "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of encoded.toUpperCase()) {
    bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Turns TOTP 2FA on for `user` (enable, then the confirming verify). */
async function enableTotp(made: Made, user: TestUser) {
  const enabled = await made.auth.api.enableTwoFactor({
    body: { password: TEST_PASSWORD },
    headers: user.headers,
    returnHeaders: true,
  });
  const secret = totpSecret(enabled.response.totpURI);
  const { code } = await made.auth.api.generateTOTP({ body: { secret } });
  const confirmed = await made.auth.api.verifyTOTP({
    body: { code },
    headers: user.headers,
    returnHeaders: true,
  });
  return {
    secret,
    backupCodes: enabled.response.backupCodes as string[],
    headers: cookieFrom(confirmed.headers as Headers, user.headers),
  };
}

// ---------------------------------------------------------------------------
// Sign-in, sign-out
// ---------------------------------------------------------------------------

describe("sign-in and sign-out", () => {
  it("/sign-in/email records signed_in for the new session's user; a call with no headers stores no IP", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.signInEmail({
      body: { email: alice.user.email, password: TEST_PASSWORD },
    });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.user.signed_in",
        data: { method: "email" },
        ipAddress: null,
      }),
    ]);
  });

  it("a failed /sign-in/email for a known email records sign_in_failed with the user (system actor); an unknown email records nothing", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await expect(
      made.auth.api.signInEmail({
        body: { email: alice.user.email.toUpperCase(), password: "wrong-pass" },
        headers: new Headers(),
      }),
    ).rejects.toThrow();
    await expect(
      made.auth.api.signInEmail({
        body: { email: "nobody@acme.test", password: "wrong-pass" },
        headers: new Headers(),
      }),
    ).rejects.toThrow();
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.user.sign_in_failed",
        outcome: "INVALID_EMAIL_OR_PASSWORD",
        actorType: "system",
        actorId: null,
        data: { method: "email" },
      }),
    ]);
  });

  it("a 2FA-pending password step records nothing; the verify that ends it records the sign-in (totp, backup code, otp)", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const { secret, backupCodes } = await enableTotp(made, alice);
    const before = (await rows(made)).length;

    // totp
    let pending = await pendingTwoFactor(made, alice);
    expect((await rows(made)).length).toBe(before);
    const { code } = await made.auth.api.generateTOTP({ body: { secret } });
    await made.auth.api.verifyTOTP({ body: { code }, headers: pending });

    // backup code
    pending = await pendingTwoFactor(made, alice);
    await made.auth.api.verifyBackupCode({
      body: { code: backupCodes[0] },
      headers: pending,
    });

    // otp
    pending = await pendingTwoFactor(made, alice);
    await made.auth.api.sendTwoFactorOTP({ headers: pending });
    await made.auth.api.verifyTwoFactorOTP({
      body: { code: made.sent.otps.get(alice.user.id) },
      headers: pending,
    });

    const signIns = (await rows(made)).slice(before);
    expect(signIns).toEqual(
      ["totp", "backup_code", "otp"].map((factor) =>
        personal(alice.user.id, {
          type: "auth.user.signed_in",
          data: { method: "two_factor", factor },
        }),
      ),
    );
  });

  it("a failed 2FA verify with no session names nobody: nothing is stored", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await enableTotp(made, alice);
    const before = (await rows(made)).length;
    const pending = await pendingTwoFactor(made, alice);
    await expect(
      made.auth.api.verifyTOTP({ body: { code: "000000" }, headers: pending }),
    ).rejects.toThrow();
    expect((await rows(made)).length).toBe(before);
  });

  it("/sign-out records signed_out for the session it ended (a before snapshot)", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.signOut({ headers: alice.headers });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, { type: "auth.user.signed_out" }),
    ]);
  });

  it("/sign-out with no session records nothing", async () => {
    const made = setup();
    await made.auth.api.signOut({ headers: new Headers() });
    expect(await rows(made)).toEqual([]);
  });

  it("/magic-link/verify records signed_in with method magic_link", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.signInMagicLink({
      body: { email: alice.user.email },
      headers: new Headers(),
    });
    const token = made.sent.magicTokens.get(alice.user.email);
    await made.auth.api.magicLinkVerify({
      query: { token },
      headers: new Headers(),
    });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.user.signed_in",
        data: { method: "magic_link" },
      }),
    ]);
  });

  it("a failed /magic-link/verify (redirect with error=) names nobody: nothing is stored", async () => {
    const made = setup();
    const response = await made.auth.handler(
      new Request(
        "http://localhost:3000/api/auth/magic-link/verify?token=nope&callbackURL=/home",
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=INVALID_TOKEN");
    expect(await rows(made)).toEqual([]);
  });

  it("a /magic-link/verify whose callbackURL carries ?error=x still records signed_in ok (the new session decides)", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.signInMagicLink({
      body: { email: alice.user.email },
      headers: new Headers(),
    });
    const token = made.sent.magicTokens.get(alice.user.email) ?? "";
    const params = new URLSearchParams({ token, callbackURL: "/home?error=x" });
    const response = await made.auth.handler(
      new Request(`http://localhost:3000/api/auth/magic-link/verify?${params}`),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/home?error=x",
    );
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.user.signed_in",
        data: { method: "magic_link" },
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Social: id token, OAuth callback, link and unlink
// ---------------------------------------------------------------------------

describe("SSO", () => {
  const IDP = "https://idp.test";

  /** An OIDC provider whose token and userinfo endpoints answer for `email`. */
  function stubIdp(email: string) {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      if (url === `${IDP}/token`) {
        return json({ access_token: "idp-access", token_type: "Bearer" });
      }
      if (url === `${IDP}/userinfo`) {
        return json({ sub: `idp-${email}`, email, name: "Sam" });
      }
      return new Response("not found", { status: 404 });
    });
  }

  async function ssoSetup(ssoOptions?: Parameters<typeof sso>[0]) {
    const made = setup({
      authOptions: { trustedOrigins: [IDP] },
      pluginsAfter: [sso(ssoOptions)],
    });
    const admin = await seedUser(made.auth);
    await made.auth.api.registerSSOProvider({
      body: {
        providerId: "acme-idp",
        issuer: IDP,
        domain: "acme.test",
        oidcConfig: {
          clientId: "sso-client",
          clientSecret: "sso-secret",
          skipDiscovery: true,
          authorizationEndpoint: `${IDP}/authorize`,
          tokenEndpoint: `${IDP}/token`,
          jwksEndpoint: `${IDP}/jwks`,
          userInfoEndpoint: `${IDP}/userinfo`,
        },
      },
      headers: admin.headers,
    });
    return made;
  }

  async function ssoCallback(
    made: Made,
    path: string,
    code = "idp-code",
    callbackURL = "/home",
  ) {
    const started = await made.auth.api.signInSSO({
      body: { providerId: "acme-idp", callbackURL },
      headers: new Headers(),
      returnHeaders: true,
    });
    const state = new URL(started.response.url).searchParams.get("state");
    const cookie = cookieFrom(started.headers as Headers);
    const params = new URLSearchParams({ code, state: state ?? "" });
    return made.auth.handler(
      new Request(`http://localhost:3000/api/auth${path}?${params}`, {
        headers: { cookie: cookie.get("cookie") ?? "" },
      }),
    );
  }

  it("an OIDC sign-in through /sso/callback/:providerId records signed_in with method sso and the provider id", async () => {
    const made = await ssoSetup();
    stubIdp("sam@acme.test");
    const response = await ssoCallback(made, "/sso/callback/acme-idp");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/home");
    const ctx = await getContext(made.auth);
    const sam = await ctx.internalAdapter.findUserByEmail("sam@acme.test");
    expect(await rowsOf(made, "auth.user.signed_in")).toEqual([
      personal(sam?.user.id as string, {
        type: "auth.user.signed_in",
        data: { method: "sso", providerId: "acme-idp" },
      }),
    ]);
  });

  it("an OIDC sign-in whose callbackURL carries ?error=x still records signed_in ok", async () => {
    const made = await ssoSetup();
    stubIdp("sam@acme.test");
    const response = await ssoCallback(
      made,
      "/sso/callback/acme-idp",
      "idp-code",
      "/home?error=x",
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/home?error=x");
    const ctx = await getContext(made.auth);
    const sam = await ctx.internalAdapter.findUserByEmail("sam@acme.test");
    expect(await rowsOf(made, "auth.user.signed_in")).toEqual([
      personal(sam?.user.id as string, {
        type: "auth.user.signed_in",
        data: { method: "sso", providerId: "acme-idp" },
      }),
    ]);
  });

  describe("SAML ACS /sso/saml2/sp/acs/:providerId (a fake context: no signed assertion)", () => {
    const ACS = "/sso/saml2/sp/acs/:providerId";

    /** The after-hook context of an ACS call that redirected to `location`. */
    const acsContext = (fields: {
      location: string;
      newSession?: unknown;
      session?: unknown;
      method?: string;
      body?: Record<string, unknown>;
    }) =>
      ({
        path: ACS,
        method: fields.method ?? "POST",
        params: { providerId: "acme-saml" },
        body: fields.body ?? {},
        headers: new Headers(),
        context: {
          returned: new APIError("FOUND", undefined, {
            location: fields.location,
          }),
          responseHeaders: new Headers(),
          newSession: fields.newSession ?? null,
          session: fields.session ?? null,
        },
      }) as unknown as HookEndpointContext;

    const acsRules = (ctx: HookEndpointContext) =>
      accountRules.filter((rule) => rule.matcher(ctx));

    it("the path matches exactly one rule, for the sign-in types", () => {
      const rules = acsRules(acsContext({ location: "/app" }));
      expect(rules.map((rule) => rule.types)).toEqual([
        ["auth.user.signed_in", "auth.user.sign_in_failed"],
      ]);
    });

    it("a new session is a sign-in, whatever error= the caller's RelayState carries", () => {
      const ctx = acsContext({
        location: "/app?error=x",
        newSession: { user: { id: "sam" }, session: { id: "s1" } },
      });
      const [rule] = acsRules(ctx);
      expect(rule?.after(ctx, null)).toMatchObject({
        type: "auth.user.signed_in",
        outcome: "ok",
        actorType: "user",
        actorId: "sam",
        userId: "sam",
        subjectType: "user",
        subjectId: "sam",
        data: { method: "sso", providerId: "acme-saml" },
      });
    });

    it("with no new session, the failure code is the error= the sso plugin set (the stored row is dropped later: it names nobody)", () => {
      const ctx = acsContext({ location: "/app?error=invalid_response" });
      const [rule] = acsRules(ctx);
      expect(rule?.after(ctx, null)).toMatchObject({
        type: "auth.user.sign_in_failed",
        outcome: "invalid_response",
        actorId: null,
        userId: null,
        data: { method: "sso", providerId: "acme-saml" },
      });
    });

    it("a GET with no SAMLResponse (a signed-in user sent on to RelayState) is not a sign-in: nothing, even with error= in RelayState", () => {
      const ctx = acsContext({
        method: "GET",
        location: "/app?error=x",
        session: { user: { id: "sam" }, session: { id: "s1" } },
      });
      const [rule] = acsRules(ctx);
      expect(rule?.after(ctx, null)).toBeNull();
    });

    it("a GET that carries a SAMLResponse (a direct auth.api call defaults to GET) still records its sign-in", () => {
      const ctx = acsContext({
        method: "GET",
        body: { SAMLResponse: "assertion" },
        location: "/app",
        newSession: { user: { id: "sam" }, session: { id: "s1" } },
      });
      const [rule] = acsRules(ctx);
      expect(rule?.after(ctx, null)).toMatchObject({
        type: "auth.user.signed_in",
        outcome: "ok",
        userId: "sam",
      });
    });
  });

  it("with a shared redirectURI, /sso/callback records signed_in with no provider id", async () => {
    const made = await ssoSetup({ redirectURI: "/sso/callback" });
    stubIdp("sam@acme.test");
    const response = await ssoCallback(made, "/sso/callback");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/home");
    const ctx = await getContext(made.auth);
    const sam = await ctx.internalAdapter.findUserByEmail("sam@acme.test");
    expect(await rowsOf(made, "auth.user.signed_in")).toEqual([
      personal(sam?.user.id as string, {
        type: "auth.user.signed_in",
        data: { method: "sso" },
      }),
    ]);
  });
});

describe("social sign-in and account links", () => {
  it("/sign-in/social with an id token records signed_in with the provider", async () => {
    const made = setup();
    const result = await made.auth.api.signInSocial({
      body: { provider: "github", idToken: { token: "sam@acme.test" } },
      headers: new Headers(),
    });
    const userId = result.user.id as string;
    expect(await rows(made)).toEqual([
      personal(userId, {
        type: "auth.user.signed_in",
        data: { method: "social", provider: "github" },
      }),
    ]);
  });

  it("/sign-in/social's redirect branch only starts OAuth: nothing is stored", async () => {
    const made = setup();
    await made.auth.api.signInSocial({
      body: { provider: "github", callbackURL: "/home" },
      headers: new Headers(),
    });
    expect(await rows(made)).toEqual([]);
  });

  it("a social sign-in through /callback/:id records ok; the POST hop records nothing", async () => {
    stubGithubTokenEndpoint();
    const made = setup();
    const started = await made.auth.api.signInSocial({
      body: { provider: "github", callbackURL: "/home" },
      headers: new Headers(),
      returnHeaders: true,
    });
    const state = new URL(started.response.url).searchParams.get("state");
    const cookie = cookieFrom(started.headers as Headers);

    const hop = await made.auth.handler(
      new Request("http://localhost:3000/api/auth/callback/github", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: cookie.get("cookie") ?? "",
        },
        body: new URLSearchParams({
          code: "sam@acme.test",
          state: state ?? "",
        }).toString(),
      }),
    );
    expect(hop.status).toBe(302);
    expect(await rows(made)).toEqual([]);

    const response = await made.auth.handler(
      new Request(
        `http://localhost:3000/api/auth/callback/github?code=sam%40acme.test&state=${state}`,
        {
          headers: { cookie: cookie.get("cookie") ?? "", "user-agent": "UA/1" },
        },
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/home");
    const ctx = await getContext(made.auth);
    const user = await ctx.internalAdapter.findUserByEmail("sam@acme.test");
    const userId = user?.user.id as string;
    expect(await rows(made)).toEqual([
      personal(userId, {
        type: "auth.user.signed_in",
        data: { method: "social", provider: "github" },
        userAgent: "UA/1",
      }),
    ]);
  });

  it("a social callback whose callbackURL carries ?error=x still records signed_in ok", async () => {
    stubGithubTokenEndpoint();
    const made = setup();
    const started = await made.auth.api.signInSocial({
      body: { provider: "github", callbackURL: "/home?error=x" },
      headers: new Headers(),
      returnHeaders: true,
    });
    const state = new URL(started.response.url).searchParams.get("state");
    const cookie = cookieFrom(started.headers as Headers);
    const response = await made.auth.handler(
      new Request(
        `http://localhost:3000/api/auth/callback/github?code=sam%40acme.test&state=${state}`,
        { headers: { cookie: cookie.get("cookie") ?? "" } },
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/home?error=x");
    const ctx = await getContext(made.auth);
    const user = await ctx.internalAdapter.findUserByEmail("sam@acme.test");
    expect(await rows(made)).toEqual([
      personal(user?.user.id as string, {
        type: "auth.user.signed_in",
        data: { method: "social", provider: "github" },
      }),
    ]);
  });

  it("/link-social with an id token records account.linked; its redirect branch records nothing", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.linkSocialAccount({
      body: { provider: "github", callbackURL: "/home" },
      headers: alice.headers,
    });
    await made.auth.api.linkSocialAccount({
      body: { provider: "github", idToken: { token: alice.user.email } },
      headers: alice.headers,
    });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.account.linked",
        data: { provider: "github" },
      }),
    ]);
  });

  it("/callback/:id with oauthState link.userId records account.linked for that user; a provider error is the outcome", async () => {
    stubGithubTokenEndpoint();
    const made = setup();
    const alice = await seedUser(made.auth);
    const callback = async (
      query: Record<string, string>,
      urls: { callbackURL?: string; errorCallbackURL?: string } = {},
    ) => {
      const started = await made.auth.api.linkSocialAccount({
        body: { provider: "github", callbackURL: "/home", ...urls },
        headers: alice.headers,
        returnHeaders: true,
      });
      const state = new URL(started.response.url).searchParams.get("state");
      const cookie = cookieFrom(started.headers as Headers, alice.headers);
      const params = new URLSearchParams({ ...query, state: state ?? "" });
      return made.auth.handler(
        new Request(
          `http://localhost:3000/api/auth/callback/github?${params}`,
          {
            headers: { cookie: cookie.get("cookie") ?? "" },
          },
        ),
      );
    };
    expect((await callback({ code: alice.user.email })).status).toBe(302);
    expect((await callback({ error: "access_denied" })).status).toBe(302);
    expect((await callback({ error: "not a token!" })).status).toBe(302);

    // error= in the caller's own URLs: a success still reads ok, and a real
    // failure keeps the code better-auth appended after the caller's query
    const tricked = await callback(
      { code: alice.user.email },
      { callbackURL: "/home?error=x" },
    );
    expect(tricked.headers.get("location")).toBe("/home?error=x");
    const refused = await callback(
      { error: "access_denied" },
      { errorCallbackURL: "/oops?error=x" },
    );
    expect(refused.headers.get("location")).toBe(
      "/oops?error=x&error=access_denied",
    );

    const linked = (outcome: string) =>
      personal(alice.user.id, {
        type: "auth.account.linked",
        outcome,
        data: { provider: "github" },
      });
    expect(await rows(made)).toEqual([
      linked("ok"),
      linked("access_denied"),
      linked("redirect_error"),
      linked("ok"),
      linked("access_denied"),
    ]);
  });

  it("/unlink-account records account.unlinked with the account's provider (a before snapshot)", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.linkSocialAccount({
      body: { provider: "github", idToken: { token: alice.user.email } },
      headers: alice.headers,
    });
    const accounts = await made.auth.api.listUserAccounts({
      headers: alice.headers,
    });
    const linked = accounts.find(
      (account: { providerId: string }) => account.providerId === "github",
    );
    await made.auth.api.unlinkAccount({
      body: { accountId: linked.id },
      headers: alice.headers,
    });
    await expect(
      made.auth.api.unlinkAccount({
        body: { accountId: "no-such-account" },
        headers: alice.headers,
      }),
    ).rejects.toThrow();
    expect((await rows(made)).slice(1)).toEqual([
      personal(alice.user.id, {
        type: "auth.account.unlinked",
        data: { provider: "github" },
      }),
      personal(alice.user.id, {
        type: "auth.account.unlinked",
        outcome: "FAILED_TO_UNLINK_LAST_ACCOUNT",
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Signed-in account actions
// ---------------------------------------------------------------------------

describe("account actions", () => {
  it("/change-password records password_changed, and a refused one its error code", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.changePassword({
      body: { currentPassword: TEST_PASSWORD, newPassword: "password-5678" },
      headers: alice.headers,
    });
    await expect(
      made.auth.api.changePassword({
        body: { currentPassword: "wrong-pass", newPassword: "password-9999" },
        headers: alice.headers,
      }),
    ).rejects.toThrow();
    expect(await rows(made)).toEqual([
      personal(alice.user.id, { type: "auth.user.password_changed" }),
      personal(alice.user.id, {
        type: "auth.user.password_changed",
        outcome: "INVALID_PASSWORD",
      }),
    ]);
  });

  it("a call refused for having no session names nobody: nothing is stored", async () => {
    const made = setup();
    await expect(
      made.auth.api.changePassword({
        body: { currentPassword: TEST_PASSWORD, newPassword: "password-5678" },
        headers: new Headers(),
      }),
    ).rejects.toThrow();
    expect(await rows(made)).toEqual([]);
  });

  it("/reset-password is not captured (no session; apps record auth.user.password_reset)", async () => {
    const tokens = new Map<string, string>();
    const made = setup({
      authOptions: {
        emailAndPassword: {
          enabled: true,
          sendResetPassword: async ({ user, token }) => {
            tokens.set(user.email, token);
          },
        },
      },
    });
    const alice = await seedUser(made.auth);
    await made.auth.api.requestPasswordReset({
      body: { email: alice.user.email },
    });
    await made.auth.api.resetPassword({
      body: {
        newPassword: "password-5678",
        token: tokens.get(alice.user.email),
      },
    });
    expect(tokens.size).toBe(1);
    expect(await rows(made)).toEqual([]);
  });

  it("/change-email records email_change_requested with no email in the row", async () => {
    const made = setup({
      authOptions: {
        user: {
          changeEmail: { enabled: true, updateEmailWithoutVerification: true },
        },
      },
    });
    const alice = await seedUser(made.auth);
    await made.auth.api.changeEmail({
      body: { newEmail: "alice.new@acme.test" },
      headers: alice.headers,
    });
    const stored = await rows(made);
    expect(stored).toEqual([
      personal(alice.user.id, { type: "auth.user.email_change_requested" }),
    ]);
    expect(JSON.stringify(stored)).not.toContain("acme.test");
  });

  it("/revoke-session, /revoke-other-sessions and /revoke-sessions record session.revoked with their scope", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const { signIn } = await import("./test-utils");
    const second = await signIn(made.auth, alice.user.email);
    const third = await signIn(made.auth, alice.user.email);
    const before = (await rows(made)).length;
    const token = (await made.auth.api.getSession({ headers: second })).session
      .token;
    await made.auth.api.revokeSession({
      body: { token },
      headers: alice.headers,
    });
    await made.auth.api.revokeOtherSessions({ headers: alice.headers });
    await made.auth.api.revokeSessions({ headers: alice.headers });
    void third;
    expect((await rows(made)).slice(before)).toEqual(
      ["one", "others", "all"].map((scope) =>
        personal(alice.user.id, {
          type: "auth.session.revoked",
          data: { scope },
        }),
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Two-factor and passkeys
// ---------------------------------------------------------------------------

describe("two-factor", () => {
  it("TOTP /enable alone records nothing; the confirming verify-totp records enabled (and no sign-in)", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const enabled = await made.auth.api.enableTwoFactor({
      body: { password: TEST_PASSWORD },
      headers: alice.headers,
    });
    expect(await rows(made)).toEqual([]);
    const secret = totpSecret(enabled.totpURI);
    const { code } = await made.auth.api.generateTOTP({ body: { secret } });
    await made.auth.api.verifyTOTP({ body: { code }, headers: alice.headers });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.two_factor.enabled",
        data: { factor: "totp" },
      }),
    ]);
  });

  it("a verify-totp by a user whose 2FA is already verified records nothing", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const { secret, headers } = await enableTotp(made, alice);
    const before = (await rows(made)).length;
    const { code } = await made.auth.api.generateTOTP({ body: { secret } });
    await made.auth.api.verifyTOTP({ body: { code }, headers });
    expect((await rows(made)).length).toBe(before);
  });

  it("/two-factor/enable with method otp records enabled; a refused one its error code", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await expect(
      made.auth.api.enableTwoFactor({
        body: { password: "wrong-pass", method: "otp" },
        headers: alice.headers,
      }),
    ).rejects.toThrow();
    await made.auth.api.enableTwoFactor({
      body: { password: TEST_PASSWORD, method: "otp" },
      headers: alice.headers,
    });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.two_factor.enabled",
        outcome: "INVALID_PASSWORD",
        data: { factor: "otp" },
      }),
      personal(alice.user.id, {
        type: "auth.two_factor.enabled",
        data: { factor: "otp" },
      }),
    ]);
  });

  it("with skipVerificationOnEnable, TOTP /enable records enabled", async () => {
    const made = setup({ twoFactor: { skipVerificationOnEnable: true } });
    const alice = await seedUser(made.auth);
    await made.auth.api.enableTwoFactor({
      body: { password: TEST_PASSWORD },
      headers: alice.headers,
    });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.two_factor.enabled",
        data: { factor: "totp" },
      }),
    ]);
  });

  it("verify-otp with a session whose user had 2FA off records enabled with factor otp", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.api.sendTwoFactorOTP({ headers: alice.headers });
    await made.auth.api.verifyTwoFactorOTP({
      body: { code: made.sent.otps.get(alice.user.id) },
      headers: alice.headers,
    });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.two_factor.enabled",
        data: { factor: "otp" },
      }),
    ]);
  });

  it("/two-factor/disable records disabled", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const { headers } = await enableTotp(made, alice);
    const before = (await rows(made)).length;
    await made.auth.api.disableTwoFactor({
      body: { password: TEST_PASSWORD },
      headers,
    });
    expect((await rows(made)).slice(before)).toEqual([
      personal(alice.user.id, { type: "auth.two_factor.disabled" }),
    ]);
  });
});

describe("passkeys", () => {
  async function seedPasskey(made: Made, userId: string): Promise<string> {
    const ctx = await getContext(made.auth);
    const created = await ctx.adapter.create<{ id: string }>({
      model: "passkey",
      data: {
        name: "laptop",
        userId,
        credentialID: `cred-${userId}`,
        publicKey: "pk",
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
        transports: "internal",
        createdAt: new Date(),
      },
    });
    return created.id;
  }

  it("/passkey/delete-passkey records passkey.removed with the passkey as subject; a refused one has no passkey id", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const bob = await seedUser(made.auth);
    const own = await seedPasskey(made, alice.user.id);
    const bobs = await seedPasskey(made, bob.user.id);
    await made.auth.api.deletePasskey({
      body: { id: own },
      headers: alice.headers,
    });
    await expect(
      made.auth.api.deletePasskey({
        body: { id: bobs },
        headers: alice.headers,
      }),
    ).rejects.toThrow();
    const stored = await rows(made);
    expect(stored).toEqual([
      personal(alice.user.id, {
        type: "auth.passkey.removed",
        subjectType: "passkey",
        subjectId: own,
        data: { passkeyId: own },
      }),
      personal(alice.user.id, {
        type: "auth.passkey.removed",
        // requireResourceOwnership refuses another user's passkey
        outcome: "UNAUTHORIZED",
      }),
    ]);
  });

  it("a refused /passkey/verify-registration records passkey.added with no passkey id", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await expect(
      made.auth.api.verifyPasskeyRegistration({
        body: { response: {} },
        headers: alice.headers,
      }),
    ).rejects.toThrow();
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.passkey.added",
        outcome: "CHALLENGE_NOT_FOUND",
      }),
    ]);
  });

  it("a real WebAuthn registration records passkey.added, and signing in with it records signed_in with method passkey", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const authenticator = new SoftAuthenticator("localhost");

    const options = await made.auth.api.generatePasskeyRegistrationOptions({
      headers: alice.headers,
      returnHeaders: true,
    });
    const registered = await made.auth.api.verifyPasskeyRegistration({
      body: {
        response: authenticator.register(options.response.challenge),
      },
      headers: cookieFrom(options.headers as Headers, alice.headers),
    });
    const passkeyId = registered.id as string;

    const challenge = await made.auth.api.generatePasskeyAuthenticationOptions({
      headers: new Headers(),
      returnHeaders: true,
    });
    await made.auth.api.verifyPasskeyAuthentication({
      body: {
        response: authenticator.authenticate(challenge.response.challenge),
      },
      headers: cookieFrom(challenge.headers as Headers),
    });

    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.passkey.added",
        subjectType: "passkey",
        subjectId: passkeyId,
        data: { passkeyId },
      }),
      personal(alice.user.id, {
        type: "auth.user.signed_in",
        data: { method: "passkey" },
      }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Actor, client fields, options
// ---------------------------------------------------------------------------

describe("actor and client fields", () => {
  it("an impersonated call records the admin as actor and the user in data.onBehalfOf", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    const admin = await seedUser(made.auth);
    await impersonate(made, alice, admin.user.id);
    await made.auth.api.changePassword({
      body: { currentPassword: TEST_PASSWORD, newPassword: "password-5678" },
      headers: alice.headers,
    });
    await made.auth.api.signOut({ headers: alice.headers });
    const asAdmin = {
      actorId: admin.user.id,
      data: { onBehalfOf: alice.user.id },
    };
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.user.password_changed",
        ...asAdmin,
      }),
      personal(alice.user.id, { type: "auth.user.signed_out", ...asAdmin }),
    ]);
  });

  it("stores the IP from advanced.ipAddress.ipAddressHeaders and the user agent cut to 512 characters", async () => {
    const made = setup({
      authOptions: {
        advanced: { ipAddress: { ipAddressHeaders: ["x-client-ip"] } },
      },
    });
    const alice = await seedUser(made.auth);
    await made.auth.api.signInEmail({
      body: { email: alice.user.email, password: TEST_PASSWORD },
      headers: new Headers({
        "x-client-ip": "203.0.113.7",
        "user-agent": "u".repeat(600),
      }),
    });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, {
        type: "auth.user.signed_in",
        data: { method: "email" },
        ipAddress: "203.0.113.7",
        userAgent: "u".repeat(512),
      }),
    ]);
  });

  it("recordIp: false stores neither IP nor user agent", async () => {
    const made = setup({ activity: { recordIp: false } });
    const alice = await seedUser(made.auth);
    await made.auth.api.signInEmail({
      body: { email: alice.user.email, password: TEST_PASSWORD },
      headers: new Headers({
        "x-forwarded-for": "203.0.113.7",
        "user-agent": "UA/1",
      }),
    });
    const [row] = await rows(made);
    expect([row?.ipAddress, row?.userAgent]).toEqual([null, null]);
  });

  it("better-auth's disableIpTracking stores neither IP nor user agent", async () => {
    const made = setup({
      authOptions: { advanced: { ipAddress: { disableIpTracking: true } } },
    });
    const alice = await seedUser(made.auth);
    await made.auth.api.signInEmail({
      body: { email: alice.user.email, password: TEST_PASSWORD },
      headers: new Headers({
        "x-forwarded-for": "203.0.113.7",
        "user-agent": "UA/1",
      }),
    });
    const [row] = await rows(made);
    expect([row?.ipAddress, row?.userAgent]).toEqual([null, null]);
  });

  it("capture.exclude skips the excluded types and keeps the rest", async () => {
    const made = setup({
      activity: { capture: { exclude: ["auth.user.signed_in"] } },
    });
    const alice = await seedUser(made.auth);
    const headers = await (await import("./test-utils")).signIn(
      made.auth,
      alice.user.email,
    );
    await made.auth.api.signOut({ headers });
    expect(await rows(made)).toEqual([
      personal(alice.user.id, { type: "auth.user.signed_out" }),
    ]);
  });

  it("an org in the session's context doesn't put a personal row in the org", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    await made.auth.api.setActiveOrganization({
      body: { organizationId },
      headers: owner.headers,
    });
    await made.auth.api.changePassword({
      body: { currentPassword: TEST_PASSWORD, newPassword: "password-5678" },
      headers: owner.headers,
    });
    expect(await rowsOf(made, "auth.user.password_changed")).toEqual([
      personal(owner.user.id, { type: "auth.user.password_changed" }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// The deferred write's lookups, and refusals kept in the actor's own history
// ---------------------------------------------------------------------------

describe("the deferred write's lookups", () => {
  const base = (overrides: Partial<CaptureDraft>): CaptureDraft => ({
    type: "auth.user.sign_in_failed",
    occurredAt: new Date(),
    organizationId: null,
    actorType: "system",
    actorId: null,
    userId: null,
    subjectType: "user",
    subjectId: "",
    data: {},
    outcome: "UNAUTHORIZED",
    ipAddress: null,
    userAgent: null,
    ...overrides,
  });

  it("userIdFromEmail fills userId and a failed sign-in's subject; an unknown email is dropped", async () => {
    const made = setup();
    const alice = await seedUser(made.auth);
    await made.auth.$context;
    const known = await writeCapture(
      made.instance,
      base({ resolve: { userIdFromEmail: alice.user.email } }),
    );
    const unknown = await writeCapture(
      made.instance,
      base({ resolve: { userIdFromEmail: "nobody@acme.test" } }),
    );
    expect(known.id).toEqual(expect.any(String));
    expect(unknown).toEqual({ id: null, reason: "dropped" });
    const stored = await rows(made);
    expect(stored.map((row) => [row.userId, row.subjectId])).toEqual([
      [alice.user.id, alice.user.id],
    ]);
    expect(JSON.stringify(stored)).not.toContain(alice.user.email);
  });

  it("orgCandidate is kept when the actor is a member of it", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    await writeCapture(
      made.instance,
      base({
        type: "auth.member.removed",
        actorType: "user",
        actorId: owner.user.id,
        subjectId: owner.user.id,
        outcome: "FORBIDDEN",
        resolve: { orgCandidate: organizationId },
      }),
    );
    const [row] = await rowsOf(made, "auth.member.removed");
    expect([row?.audience, row?.organizationId, row?.userId]).toEqual([
      "admin",
      organizationId,
      null,
    ]);
  });

  it("a refused call naming an org the actor isn't in is stored in the actor's own history, with no org", async () => {
    const made = setup();
    const { organizationId } = await seedOrg(made.auth);
    const mallory = await seedUser(made.auth);
    await writeCapture(
      made.instance,
      base({
        type: "auth.member.removed",
        actorType: "user",
        actorId: mallory.user.id,
        subjectId: mallory.user.id,
        outcome: "FORBIDDEN",
        resolve: { orgCandidate: organizationId },
      }),
    );
    const [row] = await rowsOf(made, "auth.member.removed");
    expect([row?.audience, row?.organizationId, row?.userId]).toEqual([
      "user",
      null,
      mallory.user.id,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Guards: a broken rule never changes the response
// ---------------------------------------------------------------------------

describe("guards", () => {
  it("a throwing matcher, snapshot or rule is logged; the response is unchanged and the other rules still record", async () => {
    let probe: ReturnType<typeof captureHooks> | null = null;
    // a plugin that runs extra capture hooks, built once the instance exists
    const probePlugin = {
      id: "capture-probe",
      hooks: {
        before: [
          {
            matcher: (ctx: never) => probe?.before[0]?.matcher(ctx) ?? false,
            handler: createAuthMiddleware(async (ctx) => {
              await probe?.before[0]?.handler(ctx as never);
            }),
          },
        ],
        after: [
          {
            matcher: (ctx: never) => probe?.after[0]?.matcher(ctx) ?? false,
            handler: createAuthMiddleware(async (ctx) => {
              await probe?.after[0]?.handler(ctx as never);
            }),
          },
        ],
      },
    } as unknown as BetterAuthPlugin;
    const made = setup({ pluginsAfter: [probePlugin] });
    const boom = (): never => {
      throw new Error("boom");
    };
    const broken: CaptureRule[] = [
      { types: ["auth.user.signed_out"], matcher: boom, after: () => null },
      {
        types: ["auth.user.signed_out"],
        matcher: (ctx) => ctx.path === "/sign-out",
        before: async () => boom(),
        after: boom,
      },
    ];
    probe = captureHooks(made.instance, broken);
    await made.auth.$context;
    const context = made.instance.context;
    if (!context) throw new Error("init didn't run");
    const logged = vi.spyOn(context.logger, "error");

    const alice = await seedUser(made.auth);
    const response: Response = await made.auth.api.signOut({
      headers: alice.headers,
      asResponse: true,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    const text = logged.mock.calls.map((call) => String(call[0])).join("\n");
    expect(text).toContain("a capture matcher threw on /sign-out");
    expect(text).toContain("a capture snapshot failed on /sign-out");
    expect(text).toContain("a capture rule threw on /sign-out");
    expect(await rows(made)).toEqual([
      personal(alice.user.id, { type: "auth.user.signed_out" }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Admin rows: organizations, members,
// invitations, API keys, SSO providers and impersonation, refused calls
// included
// ---------------------------------------------------------------------------

/** Every stored row, read through activity's store (it normalises `data`), oldest first. */
async function stored(made: Made): Promise<Captured[]> {
  await made.flush();
  const found = await made.instance.store.findMany({
    where: [],
    limit: 100,
    sortBy: { field: "occurredAt", direction: "asc" },
  });
  return found.map((row) => ({
    type: row.type,
    source: row.source,
    audience: row.audience,
    outcome: row.outcome,
    actorType: row.actorType,
    actorId: row.actorId,
    userId: row.userId,
    organizationId: row.organizationId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    data: row.data,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
  }));
}

/** The stored rows of one type. */
async function storedOf(made: Made, type: string): Promise<Captured[]> {
  return (await stored(made)).filter((row) => row.type === type);
}

/** An admin row acted by `actorId` from a call with only a cookie: `fields` over a success's defaults. */
function adminCaptured(
  fields: Partial<Captured> & Pick<Captured, "type" | "actorId">,
): Captured {
  return {
    source: "capture",
    audience: "admin",
    outcome: "ok",
    actorType: "user",
    userId: null,
    organizationId: null,
    subjectType: "user",
    subjectId: fields.actorId as string,
    data: {},
    ipAddress: "127.0.0.1",
    userAgent: null,
    ...fields,
  };
}

/** A refused call kept out of every org: the actor's own history. */
function ownRefusal(type: string, actorId: string, outcome: string): Captured {
  return adminCaptured({
    type,
    actorId,
    outcome,
    audience: "user",
    userId: actorId,
  });
}

/** Awaits a call better-auth must refuse; returns the outcome capture stores for it. */
async function refusal(call: Promise<unknown>): Promise<string> {
  const error: unknown = await call.then(
    () => {
      throw new Error("the call was not refused");
    },
    (thrown: unknown) => thrown,
  );
  const { body, status } = error as {
    body?: { code?: unknown };
    status?: unknown;
  };
  const outcome = typeof body?.code === "string" ? body.code : String(status);
  expect(outcome).toMatch(/^[A-Z_]+$/);
  return outcome;
}

/** A user who is a member of `organizationId` with `role`; returns them and their member id. */
async function memberOf(
  made: Made,
  organizationId: string,
  role: "admin" | "member",
  email?: string,
): Promise<TestUser & { memberId: string }> {
  const user = await seedUser(made.auth, email);
  const member = await seedMember(made.auth, {
    organizationId,
    userId: user.user.id,
    role,
  });
  return { ...user, memberId: member.id };
}

describe("admin rows: organizations", () => {
  it("/organization/create and /update record created and updated in the org, the caller as actor", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    await made.auth.api.updateOrganization({
      body: { organizationId, data: { name: "Renamed" } },
      headers: owner.headers,
    });
    const asOrg = {
      actorId: owner.user.id,
      organizationId,
      subjectType: "organization",
      subjectId: organizationId,
    };
    expect(await storedOf(made, "auth.organization.created")).toEqual([
      adminCaptured({ type: "auth.organization.created", ...asOrg }),
    ]);
    expect(await storedOf(made, "auth.organization.updated")).toEqual([
      adminCaptured({ type: "auth.organization.updated", ...asOrg }),
    ]);
  });

  it("a refused /organization/update is recorded in the org for a member and in their own history for an outsider; a refused create, in the caller's own history", async () => {
    const made = setup();
    const { organizationId, owner } = await seedOrg(made.auth);
    const member = await memberOf(made, organizationId, "member");
    const outsider = await seedUser(made.auth);
    const update = (caller: TestUser) =>
      made.auth.api.updateOrganization({
        body: { organizationId, data: { name: "Mine" } },
        headers: caller.headers,
      });
    const asMember = await refusal(update(member));
    const asOutsider = await refusal(update(outsider));
    const taken = await refusal(
      made.auth.api.createOrganization({
        body: { name: "Copy", slug: await orgSlug(made, organizationId) },
        headers: outsider.headers,
      }),
    );
    expect(await storedOf(made, "auth.organization.updated")).toEqual([
      adminCaptured({
        type: "auth.organization.updated",
        actorId: member.user.id,
        outcome: asMember,
        organizationId,
      }),
      ownRefusal("auth.organization.updated", outsider.user.id, asOutsider),
    ]);
    expect(await storedOf(made, "auth.organization.created")).toEqual([
      adminCaptured({
        type: "auth.organization.created",
        actorId: owner.user.id,
        organizationId,
        subjectType: "organization",
        subjectId: organizationId,
      }),
      ownRefusal("auth.organization.created", outsider.user.id, taken),
    ]);
  });

  it("a successful /organization/delete records nothing while cleanup is on; a refused one by a member is recorded in the org", async () => {
    const made = setup();
    const kept = await seedOrg(made.auth);
    const member = await memberOf(made, kept.organizationId, "member");
    const outcome = await refusal(
      made.auth.api.deleteOrganization({
        body: { organizationId: kept.organizationId },
        headers: member.headers,
      }),
    );
    const gone = await seedOrg(made.auth);
    await made.auth.api.deleteOrganization({
      body: { organizationId: gone.organizationId },
      headers: gone.owner.headers,
    });
    expect(await storedOf(made, "auth.organization.deleted")).toEqual([
      adminCaptured({
        type: "auth.organization.deleted",
        actorId: member.user.id,
        outcome,
        organizationId: kept.organizationId,
      }),
    ]);
  });

  it("while cleanup is on, a successful /organization/delete makes no draft: classify never sees it, though it sees a refused one", async () => {
    const classify = vi.fn(
      (_draft: { type: string; outcome: string }) => undefined,
    );
    const made = setup({ activity: { classify } });
    const { owner, organizationId } = await seedOrg(made.auth);
    const member = await memberOf(made, organizationId, "member");
    const refused = await refusal(
      made.auth.api.deleteOrganization({
        body: { organizationId },
        headers: member.headers,
      }),
    );
    await made.auth.api.deleteOrganization({
      body: { organizationId },
      headers: owner.headers,
    });
    await made.flush();
    expect(
      classify.mock.calls
        .map(([draft]) => draft)
        .filter((draft) => draft.type === "auth.organization.deleted")
        .map((draft) => draft.outcome),
    ).toEqual([refused]);
  });

  it("with organizationCleanup: false, a successful /organization/delete records deleted", async () => {
    const made = setup({ activity: { organizationCleanup: false } });
    const { owner, organizationId } = await seedOrg(made.auth);
    await made.auth.api.deleteOrganization({
      body: { organizationId },
      headers: owner.headers,
    });
    expect(await storedOf(made, "auth.organization.deleted")).toEqual([
      adminCaptured({
        type: "auth.organization.deleted",
        actorId: owner.user.id,
        organizationId,
        subjectType: "organization",
        subjectId: organizationId,
      }),
    ]);
  });
});

/** The slug of an org, for a create that collides with it. */
async function orgSlug(made: Made, organizationId: string): Promise<string> {
  const ctx = await getContext(made.auth);
  const org = await ctx.adapter.findOne<{ slug: string }>({
    model: "organization",
    where: [{ field: "id", value: organizationId }],
  });
  return org?.slug as string;
}

describe("admin rows: members", () => {
  it("/update-member-role, /remove-member and /leave record role_changed (from, to), removed and left about the member", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const bob = await memberOf(made, organizationId, "member");
    const carol = await memberOf(made, organizationId, "member");
    await made.auth.api.updateMemberRole({
      body: { organizationId, memberId: bob.memberId, role: "admin" },
      headers: owner.headers,
    });
    await made.auth.api.removeMember({
      body: { organizationId, memberIdOrEmail: carol.memberId },
      headers: owner.headers,
    });
    await made.auth.api.leaveOrganization({
      body: { organizationId },
      headers: bob.headers,
    });
    const about = (member: TestUser & { memberId: string }) => ({
      userId: member.user.id,
      organizationId,
      subjectType: "member",
      subjectId: member.memberId,
    });
    expect(await storedOf(made, "auth.member.role_changed")).toEqual([
      adminCaptured({
        type: "auth.member.role_changed",
        actorId: owner.user.id,
        ...about(bob),
        data: { memberId: bob.memberId, from: "member", to: "admin" },
      }),
    ]);
    expect(await storedOf(made, "auth.member.removed")).toEqual([
      adminCaptured({
        type: "auth.member.removed",
        actorId: owner.user.id,
        ...about(carol),
        data: { memberId: carol.memberId, role: "member" },
      }),
    ]);
    expect(await storedOf(made, "auth.member.left")).toEqual([
      adminCaptured({
        type: "auth.member.left",
        actorId: bob.user.id,
        ...about(bob),
        data: { memberId: bob.memberId, role: "admin" },
      }),
    ]);
  });

  it("an impersonated member action records the admin as actor and the user in data.onBehalfOf", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const bob = await memberOf(made, organizationId, "member");
    const support = await seedUser(made.auth);
    await impersonate(made, owner, support.user.id);
    await made.auth.api.updateMemberRole({
      body: { organizationId, memberId: bob.memberId, role: "admin" },
      headers: owner.headers,
    });
    const [row] = await storedOf(made, "auth.member.role_changed");
    expect([row?.actorId, row?.data]).toEqual([
      support.user.id,
      {
        memberId: bob.memberId,
        from: "member",
        to: "admin",
        onBehalfOf: owner.user.id,
      },
    ]);
  });

  it("a refused /organization/remove-member naming another org appears in the actor's listMyActivity and not in that org; a member's refusal is in the org's audit log", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const bob = await memberOf(made, organizationId, "member");
    const carol = await memberOf(made, organizationId, "member");
    // Mallory runs an org of her own, and names Acme's org in the body
    const mallory = (await seedOrg(made.auth)).owner;
    const remove = (caller: TestUser) =>
      made.auth.api.removeMember({
        body: { organizationId, memberIdOrEmail: carol.memberId },
        headers: caller.headers,
      });
    const malloryOutcome = await refusal(remove(mallory));
    const bobOutcome = await refusal(remove(bob));
    await made.flush();

    const mine = await made.auth.api.listMyActivity({
      query: {},
      headers: mallory.headers,
    });
    expect(
      mine.items
        .filter((item: { type: string }) => item.type === "auth.member.removed")
        .map((item: { outcome: string; actorId: string }) => [
          item.outcome,
          item.actorId,
        ]),
    ).toEqual([[malloryOutcome, mallory.user.id]]);

    const audit = await made.auth.api.listAuditLog({
      query: { organizationId },
      headers: owner.headers,
    });
    const feed = await made.auth.api.listActivity({
      query: { organizationId },
      headers: owner.headers,
    });
    const removals = (items: { type: string; actorId: string | null }[]) =>
      items
        .filter((item) => item.type === "auth.member.removed")
        .map((item) => item.actorId);
    expect(removals(audit.items)).toEqual([bob.user.id]);
    expect(removals(feed.items)).toEqual([]);
    const inOrg = (await storedOf(made, "auth.member.removed")).filter(
      (row) => row.organizationId === organizationId,
    );
    expect(inOrg).toEqual([
      adminCaptured({
        type: "auth.member.removed",
        actorId: bob.user.id,
        outcome: bobOutcome,
        organizationId,
      }),
    ]);
  });
});

describe("admin rows: invitations", () => {
  it("invite-member, accept, reject and cancel record the invitation's id and role, never the email; accepted is org-safe and about the accepting user", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const dave = await seedUser(made.auth, "dave@invitee.test");
    const erin = await seedUser(made.auth, "erin@invitee.test");
    const invite = async (email: string) =>
      (await made.auth.api.createInvitation({
        body: { organizationId, email, role: "member" },
        headers: owner.headers,
      })) as { id: string };
    const forDave = await invite(dave.user.email);
    const forErin = await invite(erin.user.email);
    const forFrank = await invite("frank@invitee.test");
    await made.auth.api.acceptInvitation({
      body: { invitationId: forDave.id },
      headers: dave.headers,
    });
    await made.auth.api.rejectInvitation({
      body: { invitationId: forErin.id },
      headers: erin.headers,
    });
    await made.auth.api.cancelInvitation({
      body: { invitationId: forFrank.id },
      headers: owner.headers,
    });
    const of = (invitation: { id: string }) => ({
      organizationId,
      subjectType: "invitation",
      subjectId: invitation.id,
      data: { invitationId: invitation.id, role: "member" },
    });
    const created = "auth.invitation.created";
    expect(await storedOf(made, created)).toEqual(
      [forDave, forErin, forFrank].map((invitation) =>
        adminCaptured({
          type: created,
          actorId: owner.user.id,
          ...of(invitation),
        }),
      ),
    );
    expect(await storedOf(made, "auth.invitation.accepted")).toEqual([
      adminCaptured({
        type: "auth.invitation.accepted",
        actorId: dave.user.id,
        audience: "organization",
        userId: dave.user.id,
        ...of(forDave),
      }),
    ]);
    expect(await storedOf(made, "auth.invitation.rejected")).toEqual([
      adminCaptured({
        type: "auth.invitation.rejected",
        actorId: erin.user.id,
        ...of(forErin),
      }),
    ]);
    expect(await storedOf(made, "auth.invitation.canceled")).toEqual([
      adminCaptured({
        type: "auth.invitation.canceled",
        actorId: owner.user.id,
        ...of(forFrank),
      }),
    ]);
    const text = JSON.stringify(await stored(made));
    expect(text).not.toContain("@invitee.test");
  });

  it("an invitation accepted by someone else is refused into their own history, and isn't org-safe", async () => {
    const made = setup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const mallory = await seedUser(made.auth);
    const invitation = (await made.auth.api.createInvitation({
      body: { organizationId, email: "dave@invitee.test", role: "member" },
      headers: owner.headers,
    })) as { id: string };
    const outcome = await refusal(
      made.auth.api.acceptInvitation({
        body: { invitationId: invitation.id },
        headers: mallory.headers,
      }),
    );
    expect(await storedOf(made, "auth.invitation.accepted")).toEqual([
      ownRefusal("auth.invitation.accepted", mallory.user.id, outcome),
    ]);
  });
});

describe("admin rows: API keys", () => {
  /** A default config owned by users, and `org`, owned by organizations. */
  const keySetup = () =>
    setup({
      pluginsAfter: [
        apiKey([
          { configId: "default" },
          { configId: "org", references: "organization" },
        ]),
      ],
    });

  type CreatedKey = { id: string; key: string; referenceId: string };

  it("a user-owned key's created and deleted rows are in the owner's own history", async () => {
    const made = keySetup();
    const alice = await seedUser(made.auth);
    const key = (await made.auth.api.createApiKey({
      body: {},
      headers: alice.headers,
    })) as CreatedKey;
    expect(key.referenceId).toBe(alice.user.id);
    await made.auth.api.deleteApiKey({
      body: { keyId: key.id },
      headers: alice.headers,
    });
    const own = (type: string) =>
      adminCaptured({
        type,
        actorId: alice.user.id,
        audience: "user",
        userId: alice.user.id,
        subjectType: "apiKey",
        subjectId: key.id,
        data: { apiKeyId: key.id },
      });
    expect(await storedOf(made, "auth.api_key.created")).toEqual([
      own("auth.api_key.created"),
    ]);
    expect(await storedOf(made, "auth.api_key.deleted")).toEqual([
      own("auth.api_key.deleted"),
    ]);
  });

  it("an org-owned key's created and deleted rows are in its org", async () => {
    const made = keySetup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const key = (await made.auth.api.createApiKey({
      body: { configId: "org", organizationId },
      headers: owner.headers,
    })) as CreatedKey;
    expect(key.referenceId).toBe(organizationId);
    await made.auth.api.deleteApiKey({
      body: { configId: "org", keyId: key.id },
      headers: owner.headers,
    });
    const inOrg = (type: string) =>
      adminCaptured({
        type,
        actorId: owner.user.id,
        organizationId,
        subjectType: "apiKey",
        subjectId: key.id,
        data: { apiKeyId: key.id },
      });
    expect(await storedOf(made, "auth.api_key.created")).toEqual([
      inOrg("auth.api_key.created"),
    ]);
    expect(await storedOf(made, "auth.api_key.deleted")).toEqual([
      inOrg("auth.api_key.deleted"),
    ]);
  });

  it("refused key calls carry no key id: an outsider's lands in their own history, a member's in the org", async () => {
    const made = keySetup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const outsider = await seedUser(made.auth);
    const key = (await made.auth.api.createApiKey({
      body: { configId: "org", organizationId },
      headers: owner.headers,
    })) as CreatedKey;
    const createAsOutsider = await refusal(
      made.auth.api.createApiKey({
        body: { configId: "org", organizationId },
        headers: outsider.headers,
      }),
    );
    const deleteAsOutsider = await refusal(
      made.auth.api.deleteApiKey({
        body: { configId: "org", keyId: key.id },
        headers: outsider.headers,
      }),
    );
    const member = await memberOf(made, organizationId, "member");
    const deleteAsMember = await refusal(
      made.auth.api.deleteApiKey({
        body: { configId: "org", keyId: key.id },
        headers: member.headers,
      }),
    );
    expect(
      (await storedOf(made, "auth.api_key.created")).filter(
        (row) => row.outcome !== "ok",
      ),
    ).toEqual([
      ownRefusal("auth.api_key.created", outsider.user.id, createAsOutsider),
    ]);
    expect(await storedOf(made, "auth.api_key.deleted")).toEqual([
      ownRefusal("auth.api_key.deleted", outsider.user.id, deleteAsOutsider),
      adminCaptured({
        type: "auth.api_key.deleted",
        actorId: member.user.id,
        outcome: deleteAsMember,
        organizationId,
      }),
    ]);
  });

  it("a created API key's secret appears nowhere in the stored rows, exportAuditLog or exportActivityData", async () => {
    const made = keySetup();
    const { owner, organizationId } = await seedOrg(made.auth);
    const from = new Date(Date.now() - 60_000);
    const orgKey = (await made.auth.api.createApiKey({
      body: { configId: "org", organizationId },
      headers: owner.headers,
    })) as CreatedKey;
    const userKey = (await made.auth.api.createApiKey({
      body: {},
      headers: owner.headers,
    })) as CreatedKey;
    const secrets = [orgKey.key, userKey.key];
    for (const secret of secrets) expect(secret.length).toBeGreaterThan(16);
    const absent = (text: string) => {
      for (const secret of secrets) expect(text).not.toContain(secret);
    };

    const created = await storedOf(made, "auth.api_key.created");
    expect(created.map((row) => row.subjectId)).toEqual([
      orgKey.id,
      userKey.id,
    ]);
    absent(JSON.stringify(await stored(made)));

    const exported = async (format: "csv" | "jsonl") => {
      const response = (await made.auth.api.exportAuditLog({
        query: {
          organizationId,
          format,
          from,
          to: new Date(Date.now() + 60_000),
        },
        headers: owner.headers,
      })) as Response;
      return response.text();
    };
    const csv = await exported("csv");
    expect(csv).toContain(orgKey.id);
    absent(csv);
    const jsonl = await exported("jsonl");
    const keyEvents = jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { action: string; targets: unknown })
      .filter((event) => event.action === "auth.api_key.created");
    expect(JSON.stringify(keyEvents)).toContain(orgKey.id);
    absent(jsonl);

    const data = await exportActivityData(made.auth as never, {});
    expect(data.nextCursor).toBeNull();
    const all = JSON.stringify(data.rows);
    expect(all).toContain(orgKey.id);
    expect(all).toContain(userKey.id);
    absent(all);
  });
});

describe("admin rows: SSO providers", () => {
  const provider = (providerId: string, organizationId?: string) => ({
    providerId,
    issuer: "https://idp.test",
    domain: `${providerId}.test`,
    ...(organizationId ? { organizationId } : {}),
    oidcConfig: {
      clientId: "sso-client",
      clientSecret: "sso-secret",
      skipDiscovery: true,
      authorizationEndpoint: "https://idp.test/authorize",
      tokenEndpoint: "https://idp.test/token",
      jwksEndpoint: "https://idp.test/jwks",
    },
  });

  it("/sso/register records sso_provider.registered in the org when the provider has one, else in the registering user's own history", async () => {
    const made = setup({
      authOptions: { trustedOrigins: ["https://idp.test"] },
      pluginsAfter: [sso()],
    });
    const { owner, organizationId } = await seedOrg(made.auth);
    await made.auth.api.registerSSOProvider({
      body: provider("acme-org", organizationId),
      headers: owner.headers,
    });
    await made.auth.api.registerSSOProvider({
      body: provider("acme-own"),
      headers: owner.headers,
    });
    const registered = "auth.sso_provider.registered";
    const of = (providerId: string) => ({
      type: registered,
      actorId: owner.user.id,
      userId: owner.user.id,
      subjectType: "ssoProvider",
      subjectId: providerId,
      data: { providerId },
    });
    expect(await storedOf(made, registered)).toEqual([
      adminCaptured({ ...of("acme-org"), organizationId }),
      adminCaptured({ ...of("acme-own"), audience: "user" }),
    ]);
    expect(JSON.stringify(await stored(made))).not.toContain("sso-secret");
  });

  it("a refused /sso/register naming an org the caller isn't in lands in their own history", async () => {
    const made = setup({
      authOptions: { trustedOrigins: ["https://idp.test"] },
      pluginsAfter: [sso()],
    });
    const { organizationId } = await seedOrg(made.auth);
    const outsider = await seedUser(made.auth);
    const outcome = await refusal(
      made.auth.api.registerSSOProvider({
        body: provider("intruder", organizationId),
        headers: outsider.headers,
      }),
    );
    expect(await storedOf(made, "auth.sso_provider.registered")).toEqual([
      ownRefusal("auth.sso_provider.registered", outsider.user.id, outcome),
    ]);
  });
});

describe("admin rows: impersonation", () => {
  async function adminSetup() {
    const made = setup({ pluginsAfter: [admin()] });
    const staff = await seedUser(made.auth);
    const ctx = await getContext(made.auth);
    await ctx.adapter.update({
      model: "user",
      where: [{ field: "id", value: staff.user.id }],
      update: { role: "admin" },
    });
    return { made, staff };
  }

  it("impersonate-user and stop-impersonating record started and stopped in the impersonated user's history, the admin as actor", async () => {
    const { made, staff } = await adminSetup();
    const alice = await seedUser(made.auth);
    const started = await made.auth.api.impersonateUser({
      body: { userId: alice.user.id },
      headers: staff.headers,
      returnHeaders: true,
    });
    const asAlice = cookieFrom(started.headers as Headers, staff.headers);
    await made.auth.api.stopImpersonating({ headers: asAlice });
    const about = {
      actorId: staff.user.id,
      audience: "user" as const,
      userId: alice.user.id,
      subjectType: "user",
      subjectId: alice.user.id,
    };
    expect(await storedOf(made, "auth.impersonation.started")).toEqual([
      adminCaptured({ type: "auth.impersonation.started", ...about }),
    ]);
    expect(await storedOf(made, "auth.impersonation.stopped")).toEqual([
      adminCaptured({
        type: "auth.impersonation.stopped",
        ...about,
        data: { onBehalfOf: alice.user.id },
      }),
    ]);
  });

  it("a refused impersonate-user lands in the caller's own history and names nobody else", async () => {
    const { made } = await adminSetup();
    const alice = await seedUser(made.auth);
    const mallory = await seedUser(made.auth);
    const outcome = await refusal(
      made.auth.api.impersonateUser({
        body: { userId: alice.user.id },
        headers: mallory.headers,
      }),
    );
    expect(await storedOf(made, "auth.impersonation.started")).toEqual([
      ownRefusal("auth.impersonation.started", mallory.user.id, outcome),
    ]);
  });
});
