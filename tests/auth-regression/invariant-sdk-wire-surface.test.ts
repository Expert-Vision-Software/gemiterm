// Invariant: the SDK wire surface sends the FULL gemini-routable cookie
// header (spec #38, ticket #41). Since Google's 2026-11-20 change the app
// host requires the whole cookie set — host-only OSID included — so a client
// wired with only __Secure-1PSID(+TS) 302s to ServiceLogin even on a perfect
// jar (the "hidden second break"). Pins:
//   - NO-DRIFT: the row set handed to the SDK config equals the session
//     classifier's routable header row set for the same jar (both route
//     through cookie-validation.ts:routableCookieRows).
//   - the wrapper hands that row set to the SDK's typed `cookies`
//     constructor option (gemini-web-sdk 3.0.0; no post-construction
//     mutation), which the SDK flattens into one Cookie header per request,
//     including the PSIDTS-null-but-binding-live case (OSID/SID/binding rows
//     still wired).
//   - arming semantics unchanged: ArmedSession still carries the FULL jar
//     cookies and keys on the routable PSIDTS value (or null).
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import type { Cookie } from "../../src/core/types.ts";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { buildCookieHeader } from "../../src/auth/session-classifier.ts";
import { toSdkCookieConfig, CookieSession } from "../../src/auth/cookie-session.ts";
import { GeminiClientService } from "../../src/services/gemini-client-wrapper.ts";
import { GEMINI_APP_URL } from "../../src/auth/auth-constants.ts";
import { postNovFullJar, bindingOnlyNoPsidtsJar } from "./fixtures.ts";
import {
  setupIsolation,
  teardownIsolation,
  makeSessionDeps,
  makeSession,
  makeLogger,
  psidtsValue,
} from "./harness.ts";

beforeEach(setupIsolation);
afterEach(teardownIsolation);

function headerPairs(jar: Cookie[]): string[] {
  return buildCookieHeader(jar, GEMINI_APP_URL)
    .split("; ")
    .filter((pair) => pair !== "");
}

function configPairs(jar: Cookie[]): string[] {
  return toSdkCookieConfig(jar).routableCookies.map((c) => `${c.name}=${c.value}`);
}

/** A youtube-scope-trap jar: PSIDTS exists only at .youtube.com. */
function scopeTrapJar(): Cookie[] {
  return postNovFullJar().filter(
    (c) => !(c.name === "__Secure-1PSIDTS" && c.domain === ".google.com"),
  );
}

/**
 * Minimal SDK reverse-mock that records the client.cookies map per instance.
 * Mirrors gemini-web-sdk 3.0.0: `secure_1psid` seeds the jar and the typed
 * `cookies` constructor option is merged on top.
 */
function wireSpyDeps() {
  const instances: Array<{ cookies: Record<string, string> }> = [];
  const constructorOpts: Array<{ secure_1psid?: string; cookies?: Record<string, string> }> = [];
  // Any write to client.cookies after construction is recorded: the ticket
  // deletes the post-construction mutation, and the wire must come from the
  // typed constructor option alone.
  const postConstructionWrites: string[] = [];
  function Gemini(this: unknown, opts?: { secure_1psid?: string; cookies?: Record<string, string> }) {
    constructorOpts.push(opts ?? {});
    const record: Record<string, string> = {};
    if (opts?.secure_1psid) record["__Secure-1PSID"] = opts.secure_1psid;
    Object.assign(record, opts?.cookies ?? {});
    let constructed = false;
    const observed = new Proxy(record, {
      set(target, property, value) {
        if (constructed) postConstructionWrites.push(String(property));
        return Reflect.set(target, property, value);
      },
    });
    const obj = {
      cookies: observed,
      init: async () => {},
      chats: async () => [] as unknown[],
      readChat: async (_cid: string) => null,
      newChat: () => ({}),
      deleteChat: async () => {},
      models: async () => [] as unknown[],
    };
    constructed = true;
    instances.push(obj);
    return obj;
  }
  const deps = {
    Gemini: Gemini as unknown as new (...args: unknown[]) => unknown,
    AuthError: class AuthErrorMock {},
    APIError: class APIErrorMock {},
    GeminiError: class GeminiErrorMock {},
    UsageLimitExceeded: class UsageLimitExceededMock {},
    ModelInvalid: class ModelInvalidMock {},
    TemporarilyBlocked: class TemporarilyBlockedMock {},
  };
  return { deps, instances, constructorOpts, postConstructionWrites };
}

describe("auth-regression: SDK wire surface (no-drift)", () => {
  test("postNovFullJar: config row set == classifier header row set, OSID included", () => {
    const jar = postNovFullJar();
    expect(configPairs(jar)).toEqual(headerPairs(jar));
    expect(configPairs(jar).some((p) => p.startsWith("OSID="))).toBe(true);
    expect(toSdkCookieConfig(jar).secure1psid).toBe("synthetic.1psid.value");
    expect(toSdkCookieConfig(jar).secure1psidts).toBe(psidtsValue(jar) ?? null);
  });

  test("bindingOnlyNoPsidtsJar: OSID/SID/binding rows still wired, no PSIDTS row, psidts null", () => {
    const jar = bindingOnlyNoPsidtsJar();
    expect(configPairs(jar)).toEqual(headerPairs(jar));
    const config = toSdkCookieConfig(jar);
    const names = config.routableCookies.map((c) => c.name);
    for (const required of ["OSID", "SID", "__Secure-1PSID", "APISID", "SAPISID", "SIDCC"]) {
      expect(names, required).toContain(required);
    }
    // LSID lives on accounts.google.com (host-only) — routing excludes it from
    // the app-host header, as the classifier's header does.
    expect(names.some((n) => n.includes("PSIDTS"))).toBe(false);
    expect(config.secure1psidts).toBeNull();
  });

  test("scope-trap jar: non-routable youtube rows are never wired to the SDK", () => {
    const jar = scopeTrapJar();
    const pairs = configPairs(jar);
    expect(pairs).toEqual(headerPairs(jar));
    for (const pair of pairs) {
      expect(pair).not.toContain("1psidts.youtube.value");
    }
    expect(headerPairs(jar).some((p) => p.startsWith("__Secure-1PSIDTS="))).toBe(false);
  });
});

describe("auth-regression: SDK wire surface (wrapper population)", () => {
  test("constructor cookies option receives every routed row (OSID included), not just PSID(+PSIDTS)", () => {
    const { deps, instances, constructorOpts, postConstructionWrites } = wireSpyDeps();
    const config = toSdkCookieConfig(postNovFullJar());
    new GeminiClientService(
      { secure1psid: config.secure1psid, secure1psidts: config.secure1psidts, routableCookies: config.routableCookies },
      makeLogger() as never,
      undefined,
      undefined,
      deps as never,
    );

    expect(instances).toHaveLength(1);
    const cookies = instances[0]!.cookies;
    for (const pair of headerPairs(postNovFullJar())) {
      const [name, value] = pair.split("=");
      expect(cookies[name!]).toBe(value);
    }
    expect(cookies["OSID"]).toBe("synthetic.osid.value");
    expect(cookies["SID"]).toBe("synthetic.sid.value");
    // The map arrives via the typed constructor option; nothing is mutated
    // on the client afterwards. Equality (not containment) proves the
    // constructor map is exactly the classifier row set.
    const opts = constructorOpts[0]!;
    const expectedMap = Object.fromEntries(
      headerPairs(postNovFullJar()).map((pair) => pair.split("=") as [string, string]),
    );
    expect(opts.cookies).toEqual(expectedMap);
    expect(postConstructionWrites).toEqual([]);
  });

  test("PSIDTS-null-but-binding-live: full row set wired, no PSIDTS key on the client", () => {
    const { deps, instances } = wireSpyDeps();
    const config = toSdkCookieConfig(bindingOnlyNoPsidtsJar());
    new GeminiClientService(
      { secure1psid: config.secure1psid, secure1psidts: config.secure1psidts, routableCookies: config.routableCookies },
      makeLogger() as never,
      undefined,
      undefined,
      deps as never,
    );

    const cookies = instances[0]!.cookies;
    expect(cookies["OSID"]).toBeDefined();
    expect(cookies["SID"]).toBeDefined();
    expect(cookies["__Secure-1PSID"]).toBeDefined();
    expect(cookies["__Secure-1PSIDTS"]).toBeUndefined();
  });
});

describe("auth-regression: SDK wire surface (arming semantics unchanged)", () => {
  test("ArmedSession still carries the full jar and keys on the routable PSIDTS (or null)", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());
    const deps = makeSessionDeps({
      cookieStore: {
        load: (profile: string) => store.load(profile),
        saveFullJar: (profile: string, cookies: Cookie[]) => store.saveFullJar(profile, cookies),
        getJarMtime: async () => new Date(),
      },
    });
    const session = makeSession(deps);

    const armed = await session.ensureSession("p");

    expect(armed.cookies).toEqual(postNovFullJar());
    expect(armed.secure_1psidts).toBe(psidtsValue(postNovFullJar()) ?? null);

    await store.saveFullJar("p2", bindingOnlyNoPsidtsJar());
    const deps2 = makeSessionDeps({
      cookieStore: {
        load: (profile: string) => store.load(profile),
        saveFullJar: (profile: string, cookies: Cookie[]) => store.saveFullJar(profile, cookies),
        getJarMtime: async () => new Date(),
      },
    });
    const armed2 = await makeSession(deps2).ensureSession("p2");
    expect(armed2.secure_1psidts).toBeNull();
    expect(armed2.cookies).toEqual(bindingOnlyNoPsidtsJar());
    expect(session.rotationInFlight("p")).toBe(false);
  });
});
